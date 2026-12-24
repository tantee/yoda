import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Fetch } from './api.js'
import {
  AGENT_CHOICES,
  AGENT_INSTALL,
  AGENT_LABEL,
  AGENT_PACKAGES,
  OPENCODE1_PACKAGE,
  defaultCodexHome,
  isAgentChoice,
  signInHint,
  type AgentChoice,
} from './agent-info.js'
import {
  ConfigError,
  expandHome,
  migrateConfigFile,
  readConfigFile,
  resolveConfig,
  updateConfigFile,
  type RunnerConfig,
} from './config.js'
import {
  agentChecks,
  defaultRun,
  formatChecks,
  runDoctor,
  type AgentCheckConfig,
  type Check,
  type DoctorDeps,
} from './doctor.js'
import type { Prompter } from './prompt-io.js'
import { installedServicePath, runService } from './service.js'

export const AGENT_USAGE = 'usage: yoda-runner agent [claude|codex|opencode]'

/** The checks of one agent by `yoda-runner agent` and the TUI: installed (version) and signed in. */
export type AgentStatus = {
  agent: AgentChoice
  installed: boolean
  /** The CLI's reported version, when installed. */
  version: string | null
  signedIn: boolean
  checks: Check[]
}

export type AgentDeps = {
  env: NodeJS.ProcessEnv
  /** Results (the status, doctor's summary). One line each. */
  out: (line: string) => void
  /** Progress and guidance (install, sign-in, service, errors). One line each. */
  say: (line: string) => void
  fetch?: Fetch
  prompter?: Prompter
  platform?: NodeJS.Platform
  home?: string
  run?: DoctorDeps['run']
  doctor?: (deps: DoctorDeps) => Promise<Check[]>
  /** Whether a background service is installed (tests replace it). */
  serviceInstalled?: () => boolean
  /** Restarts the background service (tests replace it). */
  restartService?: () => number
  /** Installs an agent CLI with npm (tests replace it). */
  install?: (agent: AgentChoice, env: NodeJS.ProcessEnv, home: string) => boolean
}

/** The checks of one agent, from doctor's checks for it. */
export function statusFromChecks(agent: AgentChoice, checks: Check[]): AgentStatus {
  const cli = checks.find((c) => c.what === `${agent} CLI`)
  const login = checks.find((c) => c.what === `${agent} login`)
  const installed = cli?.level === 'ok'
  return { agent, installed, version: installed ? cli.detail : null, signedIn: login?.level === 'ok', checks }
}

/** Checks claude, codex and opencode (CLI version and sign-in) with whatever config is known. */
export function agentStatuses(cfg: AgentCheckConfig, env: NodeJS.ProcessEnv, run: DoctorDeps['run'] = defaultRun): AgentStatus[] {
  return AGENT_CHOICES.map((agent) => statusFromChecks(agent, agentChecks(agent, cfg, env, run ?? defaultRun)))
}

/** One agent's CLI and sign-in, for switching without checking the other two. */
export function agentStatus(agent: AgentChoice, cfg: AgentCheckConfig, env: NodeJS.ProcessEnv, run: DoctorDeps['run'] = defaultRun): AgentStatus {
  return statusFromChecks(agent, agentChecks(agent, cfg, env, run ?? defaultRun))
}

/** One line per agent: name, CLI version (or not installed) and sign-in. */
export function agentStatusLine(s: AgentStatus): string {
  return `${s.agent.padEnd(8)}  CLI ${s.installed ? (s.version ?? 'installed') : 'not installed'} · ${s.signedIn ? 'signed in' : 'not signed in'}`
}

/** The Codex home as an absolute path, default `~/.config/yoda-runner/codex-home`. */
export function resolvedCodexHome(cfg: { codexHome?: string }): string {
  return cfg.codexHome ? resolve(expandHome(cfg.codexHome)) : defaultCodexHome()
}

/** The step-by-step guidance for one agent (TUI's guidance screen and `agent`). */
export function agentGuidance(agent: AgentChoice, cfg: { codexHome?: string } = {}, status?: AgentStatus): string[] {
  const lines = [
    `Coding agent: ${agent} (${AGENT_LABEL[agent]})`,
    `Install: ${AGENT_INSTALL[agent]}${status?.installed ? ' (installed)' : ''}`,
    `Sign in: ${signInHint(agent, resolvedCodexHome(cfg))}`,
    'Switch: yoda-runner agent claude|codex|opencode',
  ]
  return lines
}

function defaultInstall(agent: AgentChoice, env: NodeJS.ProcessEnv, home: string): boolean {
  const prefix = join(home, '.local')
  // No stdin: the line prompter owns the terminal while setup/agent asks; npm itself needs no input.
  if (agent === 'opencode' && existsSync(join(prefix, 'lib', 'node_modules', OPENCODE1_PACKAGE))) {
    spawnSync('npm', ['uninstall', '-g', '--prefix', prefix, OPENCODE1_PACKAGE], { stdio: ['ignore', 'inherit', 'inherit'], env })
  }
  const r = spawnSync('npm', ['install', '-g', '--prefix', prefix, AGENT_PACKAGES[agent]], { stdio: ['ignore', 'inherit', 'inherit'], env })
  return !r.error && r.status === 0
}

/**
 * Switches the machine's coding agent in the runner config (everything else kept, validated, written 0600 and
 * atomically), then prints how to install or sign in the chosen agent, offers an install on a terminal, restarts an
 * installed background service and runs doctor for the new agent. Returns the exit code.
 */
export async function switchAgent(target: AgentChoice, deps: AgentDeps, opts: { allowInstall?: boolean } = {}): Promise<number> {
  const { env, out, say } = deps
  const run = deps.run ?? defaultRun
  const platform = deps.platform ?? process.platform
  const home = deps.home ?? homedir()
  let cfg: RunnerConfig
  try {
    const migrated = migrateConfigFile(env)
    if (migrated) say(migrated)
    const loaded = readConfigFile(env)
    const resolved = resolveConfig(env, loaded)
    if (resolved.instances.length === 0) {
      say(`yoda-runner: no Yoda instance configured in ${resolved.path}: run yoda-runner setup first`)
      return 1
    }
    const current = resolved.instances[0]!.executor
    if (current !== target) {
      // Validate the changed file with the schema before it is written (updateConfigFile writes only after).
      updateConfigFile(env, (file, path) => {
        file.executor = target
        resolveConfig(env, { path, exists: true, legacy: false, file })
      })
      say(`yoda-runner: coding agent: ${current} -> ${target} (${loaded.path})`)
    } else {
      say(`yoda-runner: coding agent is already ${target} (${loaded.path})`)
    }
    cfg = resolveConfig(env).instances[0]!
  } catch (err) {
    if (err instanceof ConfigError) {
      say(`yoda-runner: ${err.message}`)
      return 1
    }
    throw err
  }

  let status = agentStatus(target, cfg, env, run)
  if (!status.installed) {
    say(`yoda-runner: the ${target} CLI is not installed: install it with ${AGENT_INSTALL[target]}`)
    if (deps.prompter?.interactive && opts.allowInstall !== false) {
      const pkg = AGENT_PACKAGES[target]
      const yes = await deps.prompter.confirm(`Install ${AGENT_LABEL[target]} now (npm install -g --prefix ~/.local ${pkg})?`, false)
      if (yes) {
        say(`yoda-runner: installing ${pkg}...`)
        const ok = (deps.install ?? defaultInstall)(target, env, home)
        if (ok) {
          say(`yoda-runner: installed ${pkg}`)
          status = agentStatus(target, cfg, env, run)
          if (!status.installed) say(`yoda-runner: installed, but ${target} is still not on PATH: check that ~/.local/bin is on the service's PATH`)
        } else {
          say(`yoda-runner: the install failed: install it with ${AGENT_INSTALL[target]}`)
        }
      }
    }
  }

  say(`yoda-runner: ${signInHint(target, resolvedCodexHome(cfg))}`)

  const serviceInstalled = deps.serviceInstalled ? deps.serviceInstalled() : installedServicePath(platform, home) !== null
  if (serviceInstalled) {
    const restart = deps.restartService ?? (() => runService('restart', [], { platform, env, say }))
    const code = restart()
    if (code === 0) say('yoda-runner: restarted the background service')
    else say(`yoda-runner: the background service did not restart (exit ${code}): run yoda-runner service restart`)
  }

  const checks = await (deps.doctor ?? runDoctor)({ env, fetch: deps.fetch, run: deps.run })
  out(formatChecks(checks))
  out('')
  const failed = checks.filter((c) => c.level === 'fail').length
  out(failed ? `${failed} problem(s) to fix` : 'All checks passed')
  return failed ? 1 : 0
}

/** `yoda-runner agent [claude|codex|opencode]`: without an argument shows each agent's CLI and sign-in, then asks. */
export async function handleAgent(args: string[], deps: AgentDeps): Promise<number> {
  const { env, out, say } = deps
  if (args.length === 1 && (args[0] === 'help' || args[0] === '--help' || args[0] === '-h')) {
    say(AGENT_USAGE)
    return 0
  }
  if (args.length > 1) {
    say(AGENT_USAGE)
    return 1
  }
  const arg = args[0]
  if (arg !== undefined) {
    if (!isAgentChoice(arg)) {
      say(`yoda-runner: "${arg}" is not a coding agent (claude, codex or opencode)`)
      say(AGENT_USAGE)
      return 1
    }
    return switchAgent(arg, deps)
  }

  let resolved
  try {
    const migrated = migrateConfigFile(env)
    if (migrated) say(migrated)
    const loaded = readConfigFile(env)
    resolved = resolveConfig(env, loaded)
  } catch (err) {
    if (err instanceof ConfigError) {
      say(`yoda-runner: ${err.message}`)
      return 1
    }
    throw err
  }
  if (resolved.instances.length === 0) {
    say(`yoda-runner: no Yoda instance configured in ${resolved.path}: run yoda-runner setup first`)
    return 1
  }
  const cfg = resolved.instances[0]!
  const run = deps.run ?? defaultRun
  const current = cfg.executor
  const statuses = agentStatuses(cfg, env, run)
  out(`Current coding agent: ${current}`)
  statuses.forEach((s, i) => out(`  ${i + 1}) ${agentStatusLine(s)}`))

  if (!deps.prompter?.interactive) {
    say('yoda-runner: no terminal to choose an agent: run yoda-runner agent <claude|codex|opencode>')
    return 1
  }
  const fallback = isAgentChoice(current) ? current : AGENT_CHOICES[0]
  let target: AgentChoice | undefined
  for (;;) {
    const a = (await deps.prompter.ask('Switch to which coding agent? (name or 1-3; Enter keeps the current one)', fallback)).trim().toLowerCase()
    const picked = isAgentChoice(a) ? a : /^[1-3]$/.test(a) ? AGENT_CHOICES[Number(a) - 1] : undefined
    if (picked) {
      target = picked
      break
    }
    say('yoda-runner: answer 1, 2, 3 or claude, codex, opencode')
    if (!deps.prompter.interactive) return 1
  }
  return switchAgent(target, deps)
}
