import { scanHost } from './setup-scan.js'
import type { Fetch } from './api.js'
import {
  ConfigError,
  loadConfig,
  maskedFile,
  maskToken,
  mcpConfig,
  migrateConfigFile,
  readConfigFile,
  resolveConfig,
  warnConfigOnce,
  writeConfigFile,
  type RunnerConfig,
} from './config.js'
import { connectCore, McpToolError, type CoreClient } from './core.js'
import { formatChecks, runDoctor } from './doctor.js'
import { collectOnce, collectorDeps } from './infra/loop.js'
import type { CollectorDeps } from './infra/collectors.js'
import { createExecutor } from './executors/index.js'
import { stopOnSignals } from './loop.js'
import { defaultsPrompter, linePrompter, type Prompter } from './prompt-io.js'
import { runInstances } from './scheduler.js'
import { runService } from './service.js'
import { runSetup, type SetupOptions } from './setup.js'
import { runUpgrade, UPGRADE_USAGE, type UpgradeDeps } from './upgrade.js'
import { workTask } from './work.js'
import { tokenSaverStatus } from './token-saver.js'

import { RUNNER_VERSION } from './version.js'

export { RUNNER_VERSION }

export const USAGE = `Usage: yoda-runner <command>

Set up:
  setup                          Connect this machine to Yoda (pairing code or token), pick the agent and repos
  pair <url> <code>              Pair with the code the portal shows (Runners → Add runner), then setup
  instance add|list|remove NAME  Manage the Yoda instances this runner works for
  doctor                         Check the config, tokens, agent CLI and login, git access and the clock
  upgrade [--version X.Y.Z]      Install the latest (or that) release in place: signature and checksum checked,
                                 config kept, the background service restarted; asks nothing
  service install|uninstall|start|stop|restart|status|logs [-f]
                                 Run in the background (systemd --user on Linux, launchd on macOS)

Work:
  start                          Poll every instance for tasks and work them (unattended) until SIGINT / SIGTERM
  work <taskId>                  Claim and work one task now (on demand)
  infra collect [--all]          Infra runners: collect the due sources (or all of them) once and report them

Other:
  mcp-config [--with-token]      Print the Claude Code MCP config for core (the token only with --with-token)
  baseline scan                  List this host's Claude Code setup an admin could import (names only, nothing sent)
  config show                    Print the runner config (tokens masked)
  version                        Print the runner's version

Options: --instance NAME (work, mcp-config, setup), --yes (setup, pair: take every default, ask nothing)
`

export type CommandIo = {
  env: NodeJS.ProcessEnv
  stdout: (s: string) => void
  stderr: (s: string) => void
  /** Questions for setup (tests script them); default: the terminal, or none without one. */
  prompter?: Prompter
  fetch?: Fetch
  platform?: NodeJS.Platform
  /** Tests: where the runner is installed, and the installer run in place of sh. */
  upgrade?: Pick<UpgradeDeps, 'script' | 'home' | 'latestUrl' | 'runInstaller'>
  /** Core and the collectors' reach (tests replace them). */
  connect?: (cfg: RunnerConfig) => Promise<CoreClient>
  collectors?: (cfg: RunnerConfig) => CollectorDeps
}

const defaultIo: CommandIo = {
  env: process.env,
  stdout: (s) => void process.stdout.write(s),
  stderr: (s) => void process.stderr.write(s),
}

/** `--name value` from args (removing both), or undefined. */
function takeOption(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  if (i < 0) return undefined
  const v = args[i + 1]
  args.splice(i, v === undefined ? 1 : 2)
  return v
}
function takeFlag(args: string[], name: string): boolean {
  const i = args.indexOf(name)
  if (i < 0) return false
  args.splice(i, 1)
  return true
}

function prompterFor(io: CommandIo, yes: boolean): Prompter {
  if (io.prompter) return io.prompter
  if (yes || !process.stdin.isTTY) return defaultsPrompter()
  return linePrompter(process.stdin, process.stderr)
}

async function withCore<T>(cfg: RunnerConfig, fn: (core: CoreClient) => Promise<T>, connect: (cfg: RunnerConfig) => Promise<CoreClient> = connectCore): Promise<T> {
  const core = await connect(cfg)
  try {
    return await fn(core)
  } finally {
    await core.close().catch(() => undefined)
  }
}

/** Runs one CLI command and returns its exit code. */
export async function runCommand(argv: string[], io: CommandIo = defaultIo): Promise<number> {
  const [cmd, ...rest] = argv
  const log = (l: string) => io.stderr(`${l}\n`)
  const instance = takeOption(rest, '--instance')
  const yes = takeFlag(rest, '--yes') || takeFlag(rest, '-y')

  if (cmd === 'version' || cmd === '--version' || cmd === '-v') {
    io.stdout(`${RUNNER_VERSION}\n`)
    return 0
  }

  if (cmd === 'config' && rest[0] === 'show') {
    const loaded = readConfigFile(io.env)
    for (const cfg of resolveConfig(io.env, loaded).instances) warnConfigOnce(cfg, io.stderr)
    io.stdout(`${JSON.stringify(maskedFile(loaded.file), null, 2)}\n`)
    return 0
  }

  if (cmd === 'setup' || cmd === 'pair' || (cmd === 'instance' && rest[0] === 'add')) {
    const opts: SetupOptions = { name: instance }
    if (cmd === 'pair') {
      if (!rest[0] || !rest[1]) {
        log('usage: yoda-runner pair <yoda url> <pairing code> [--instance NAME]')
        return 1
      }
      opts.url = rest[0]
      opts.code = rest[1]
    }
    if (cmd === 'instance') {
      opts.add = true
      if (rest[1]) opts.name = rest[1]
    }
    const prompter = prompterFor(io, yes)
    try {
      return await runSetup({ env: io.env, prompter, say: log, fetch: io.fetch }, opts)
    } finally {
      prompter.close()
    }
  }

  if (cmd === 'instance' && rest[0] === 'list') {
    const loaded = readConfigFile(io.env)
    if (loaded.file.instances.length === 0) log(`yoda-runner: no instances in ${loaded.path} (yoda-runner setup)`)
    for (const i of loaded.file.instances) {
      io.stdout(`${i.name}\t${i.coreUrl ?? '(URL from env)'}\t${i.token ? maskToken(i.token) : '(token from env)'}\t${Object.keys(i.repos ?? {}).length} repos\tmax ${i.maxConcurrent ?? 1}\n`)
    }
    return 0
  }

  if (cmd === 'instance' && rest[0] === 'remove') {
    const name = rest[1]
    const migrated = migrateConfigFile(io.env)
    if (migrated) log(migrated)
    const loaded = readConfigFile(io.env)
    const at = loaded.file.instances.findIndex((i) => i.name === name)
    if (!name || at < 0) {
      log(`yoda-runner: no instance "${name ?? ''}" (yoda-runner instance list)`)
      return 1
    }
    loaded.file.instances.splice(at, 1)
    writeConfigFile(loaded.path, loaded.file)
    log(`yoda-runner: removed instance "${name}"; revoke its runner in that Yoda's portal if the machine no longer works for it`)
    return 0
  }

  if (cmd === 'doctor') {
    const checks = await runDoctor({ env: io.env, fetch: io.fetch })
    io.stdout(`${formatChecks(checks)}\n`)
    const failed = checks.filter((c) => c.level === 'fail').length
    io.stdout(failed ? `\n${failed} problem(s) to fix\n` : '\nAll checks passed\n')
    return failed ? 1 : 0
  }

  if (cmd === 'upgrade') {
    const version = takeOption(rest, '--version')
    const baseUrl = takeOption(rest, '--base-url')
    if (rest.length) {
      log(UPGRADE_USAGE)
      return 1
    }
    return runUpgrade({ version, baseUrl }, { env: io.env, say: log, fetch: io.fetch, current: RUNNER_VERSION, script: io.upgrade?.script, home: io.upgrade?.home, latestUrl: io.upgrade?.latestUrl, runInstaller: io.upgrade?.runInstaller })
  }

  if (cmd === 'service') {
    return runService(rest[0], rest.slice(1), { platform: io.platform ?? process.platform, env: io.env, say: log })
  }

  if (cmd === 'baseline' && rest[0] === 'scan') {
    // 1.83.0: what an admin's import would list from this host (names, sources, sizes; never a secret). Nothing is sent.
    const items = scanHost(io.env as NodeJS.ProcessEnv)
    for (const i of items) io.stdout(`${i.advice.padEnd(10)} ${i.kind.padEnd(12)} ${i.name}${i.source ? `  [${i.source}]` : ''}${i.why ? `  — ${i.why}` : ''}\n`)
    log(`yoda-runner: ${items.length} item(s). An admin imports them from the portal (ชุดตั้งค่าเอเจนต์ → นำเข้าจากเครื่อง runner) when allowSetupScan is on.`)
    return 0
  }

  if (cmd === 'mcp-config') {
    const cfg = loadConfig(io.env, instance)
    const withToken = rest.includes('--with-token')
    // Claude Code expands ${VAR} in MCP configs, so by default the token stays in the environment.
    io.stdout(`${JSON.stringify(mcpConfig({ coreUrl: cfg.coreUrl, token: withToken ? cfg.token : '${YODA_RUNNER_TOKEN}' }), null, 2)}\n`)
    if (!withToken) log('yoda-runner: set YODA_RUNNER_TOKEN in the environment of Claude Code, or pass --with-token')
    return 0
  }

  if (cmd === 'work' && rest[0]) {
    const taskId = rest[0]
    const cfg = loadConfig(io.env, instance)
    warnConfigOnce(cfg, io.stderr)
    const stop = new AbortController()
    const dispose = stopOnSignals(stop)
    try {
      return await withCore(cfg, async (core) => {
        // The capability comes from the context pack (an owner's own assigned task is not in the available list).
        const result = await workTask({ cfg, core, executor: createExecutor(cfg), log, signal: stop.signal }, { taskId })
        if (result.status === 'submitted') log(`yoda-runner: submitted (${result.outcome})${result.mrUrl ? `, merge request ${result.mrUrl}` : ''}`)
        if (result.status === 'parked') log('yoda-runner: the run is waiting for a person (or was ended in core)')
        if (result.status === 'failed') log(`yoda-runner: failed: ${result.error}`)
        if (result.status === 'environment') log(`yoda-runner: this runner cannot work the task (released, no strike): ${result.error}`)
        if (result.status === 'unavailable') log('yoda-runner: the task is no longer available (cancelled, reassigned or done); released')
        if (result.status === 'stopped') log('yoda-runner: stopped; the task was released')
        return result.status === 'failed' || result.status === 'environment' ? 1 : 0
      })
    } catch (err) {
      if (err instanceof McpToolError) {
        log(`yoda-runner: core refused: ${err.message}`)
        return 1
      }
      throw err
    } finally {
      dispose()
    }
  }

  if (cmd === 'infra' && rest[0] === 'collect') {
    const cfg = loadConfig(io.env, instance)
    try {
      return await withCore(
        cfg,
        async (core) => {
          if (!(await core.isInfraRunner())) {
            log('yoda-runner: this runner is not an infra runner (Runners → kind "infra" in the portal)')
            return 1
          }
          const done = await collectOnce(core, io.collectors?.(cfg) ?? collectorDeps(cfg, io.env), log, { all: rest.includes('--all') })
          if (!done.length) log('yoda-runner: no source is due (--all collects every source)')
          return done.some((d) => d.error) ? 1 : 0
        },
        io.connect,
      )
    } catch (err) {
      if (err instanceof McpToolError) {
        log(`yoda-runner: core refused: ${err.message}`)
        return 1
      }
      throw err
    }
  }

  if (cmd === 'start') {
    const migrated = migrateConfigFile(io.env)
    if (migrated) log(migrated)
    const resolved = resolveConfig(io.env)
    if (resolved.instances.length === 0) throw new ConfigError(`no Yoda instance configured in ${resolved.path}: run yoda-runner setup`)
    for (const cfg of resolved.instances) warnConfigOnce(cfg, io.stderr)
    // 1.81.0: the token saver is found (and pinned) once, now.
    for (const cfg of resolved.instances) log(`yoda-runner: [${cfg.name}] tokenSaver: ${tokenSaverStatus(cfg).detail}`)
    const first = resolved.instances[0]!
    if (first.executor === 'codex' && !first.allowExperimentalCodex) {
      log('yoda-runner: the codex executor is experimental and is not run unattended; set "allowExperimentalCodex": true in the runner config to allow it, or use `yoda-runner work <taskId>`')
      return 1
    }
    const stop = new AbortController()
    const dispose = stopOnSignals(stop)
    try {
      return await runInstances({
        instances: resolved.instances,
        maxConcurrent: resolved.maxConcurrent,
        connect: (cfg: RunnerConfig) => connectCore(cfg),
        executor: (cfg: RunnerConfig) => createExecutor(cfg),
        log,
        signal: stop.signal,
      })
    } finally {
      dispose()
    }
  }

  io.stderr(USAGE)
  return cmd === undefined || cmd === 'help' || cmd === '--help' ? 0 : 1
}
