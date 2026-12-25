import { runBaselineCommand } from './setup-scan-cli.js'
import { runSshCommand } from './ssh-peers-cli.js'
import { pairingInfo, type Fetch } from './api.js'
import {
  ConfigError,
  loadConfig,
  maskedFile,
  maskToken,
  mcpConfig,
  migrateConfigFile,
  readConfigFile,
  resolveConfig,
  updateConfigFile,
  warnConfigOnce,
  writeConfigFile,
  type RawFile,
  type RunnerConfig,
} from './config.js'
import { connectCore, McpToolError, type CoreClient } from './core.js'
import { formatChecks, runDoctor } from './doctor.js'
import { collectOnce, collectorDeps } from './infra/loop.js'
import type { CollectorDeps } from './infra/collectors.js'
import { createExecutor } from './executors/index.js'
import { Slots, stopOnSignals } from './loop.js'
import { repoSync } from './auto-repos.js'
import { runAutoUpdateCommand, serviceUpdater, withAutoUpdate } from './auto-update.js'
import { defaultsPrompter, linePrompter, type Prompter } from './prompt-io.js'
import { runInstances } from './scheduler.js'
import { installedServicePath, runService } from './service.js'
import { runSetup, type SetupOptions } from './setup.js'
import { plain, PLAIN_LINE } from './plain.js'
import { runUpgrade, UPGRADE_USAGE, type UpgradeDeps } from './upgrade.js'
import { workTask } from './work.js'
import { tokenSaverStatus } from './token-saver.js'
import {
  applyDetection,
  changeLines,
  DETECTABLE_TOOLS,
  detectTools,
  disableTool,
  enableHostTool,
  HOST_RULES,
  hostWarning,
  TOOL_NEEDS,
  toolTable,
  undisableTool,
  type DetectableTool,
  type DetectDeps,
} from './tool-detect.js'

import { RUNNER_VERSION } from './version.js'
import { runInfraPair, runPairInfo, type InfraPairDeps } from './infra-pair.js'
import { handleAgent, type AgentDeps } from './agent.js'
import { runTui, TUI_USAGE, type TuiDeps } from './tui.js'
import { infraDrain, updateReporter } from './infra-drain.js'
import type { InfraFactsDeps } from './infra-doctor.js'
import { atInfraPlace, INFRA_COMMAND, isInfraRole, readUpdateState, autoLine, infraAuto } from './infra-place.js'
import { contactProblem, infraStatusWriter } from './infra-status.js'
import { runInfraTui } from './infra-tui.js'
import { INFRA_UPDATE_USAGE, runInfraUpdate } from './infra-update.js'

export { RUNNER_VERSION }

export const USAGE = `Usage: yoda-runner <command>

Set up:
  setup                          Connect this machine to Yoda (pairing code or token), pick the agent and repos
  pair <url> <code>              Pair with the code the portal shows (Runners → Add runner), then setup. The code of
                                 an infra runner pairs it with its SSH sealing key (confirmed by the code)
  pair <url> <code> --infra [--apply] [--runner-name NAME]
                                 Register the infra runner the code also allows (server operations over SSH), in
                                 this OS user, which must hold no other runner (install-runner.sh makes one). An SSH
                                 runner pairs on Linux only, never as root, and in a login account only with
                                 --dedicated-user (the account is kept for this runner alone)
  pair-info <url> <code>         What a code would pair, without using it (key=value lines)
  instance add|list|remove NAME  Manage the Yoda instances this runner works for
  doctor                         Check the config, tokens, agent CLI and login, git access and the clock
  tools [list]                   The tool tags (agentTools): what is enabled and what this machine has (only looks:
                                 nothing is downloaded or run)
  tools detect [--no-tool TAG]   Test them and opt in to what runs sandboxed (setup does this too; may download
                                 about 1 GB per image); never removes a tag set by hand. --no-tool (repeatable) opts
                                 out of a tag for good. --quick: only look (the upgrade)
  tools enable TAG [--host]      Opt in again (tests it first); --host: python, node or office on this machine,
                                 unsandboxed (only in projects that allow agent commands)
  tools disable TAG              Opt out (removes it, even one set by hand); detection never enables it again
  upgrade [--version X.Y.Z]      Install the latest (or that) release in place: signature and checksum checked,
                                 config kept, the background service restarted; asks nothing
  auto-update [status|on|off]    The background service installs new releases by itself when nothing runs (on by
                                 default; "autoUpdateHours": how often it looks): show it, or turn it on or off
  service install|uninstall|start|stop|restart|status|logs [-f]
                                 Run in the background (systemd --user on Linux, launchd on macOS)

Work:
  start                          Poll every instance for tasks and work them (unattended) until SIGINT / SIGTERM
  work <taskId>                  Claim and work one task now (on demand)
  infra collect [--all]          Infra runners: collect the due sources (or all of them) once and report them
  ssh invite                     SSH runners: a one-time invite for a second runner of this site (30 minutes)
  ssh join [-]                   SSH runners: join the site's runners with an invite made on one of them
  ssh peers [list|add|remove FP] SSH runners: the runner keys this one seals to besides its own

Other:
  mcp-config [--with-token]      Print the Claude Code MCP config for core (the token only with --with-token)
  baseline [status]              Whether a Yoda admin may list this host's Claude Code setup (off by default), and
                                 what a scan sends
  baseline allow [on|off]        Allow it, or stop allowing it (also: baseline enable | disable); keeps the rest of
                                 the config and restarts an installed service
  baseline scan                  List here what an admin could import (names, sources and sizes; nothing is sent)
  config show                    Print the runner config (tokens masked)
  agent [claude|codex|opencode]  Show the coding agent (Claude Code, Codex or OpenCode) and each CLI and sign-in,
                                 then switch it (without a name, on a terminal, asks). The current agent is kept in the
                                 runner config; Codex signs in to codexHome. Restarts an installed service, runs doctor
  tui                            Terminal menu: status, switch agent, sign-in/install guidance, run doctor, restart
                                 service, allow and run the setup scan (also bare yoda-runner on a terminal; scripts and non-terminals keep the usage)
  version                        Print the runner's version

Options: --instance NAME (work, mcp-config, setup), --yes (setup, pair: take every default, ask nothing),
         --no-tool TAG (setup, pair, tools detect: never enable that tool tag)
`

/** The same for the infra runner (1.124.0): only what it does, and nothing about a coding agent. */
export const INFRA_USAGE = `Usage: sudo yoda-runner-infra [command]

The infra runner of this machine: server operations over SSH, as its own user. Without a command, on a terminal: its menu.

  doctor                         Check the config, user, sealing key, ssh, Yoda, site, service, contact and updates
  infra collect [--all]          Collect the due sources (or all of them) once and report them
  ssh invite                     A one-time invite for a second runner of this site (30 minutes)
  ssh join [-]                   Join the site's runners with an invite made on one of them
  ssh peers [list|add|remove FP] The runner keys this one seals to besides its own
  update                         Install the latest release now: signature checked, when no job runs, and the old version
                                 comes back if the new one does not work (also: upgrade)
  auto-update [status|on|off]    Do that by itself, checked about every 6 hours
  restart                        Restart the service (a job longer than a minute is cut off)
  logs [-f]                      The service's log
  config show                    Print the runner config (tokens masked)
  version                        Print the runner's version
`
/** Commands of a coding agent's runner, which the infra runner has none of. */
const TASK_COMMANDS = new Set(['agent', 'tools', 'baseline', 'setup', 'work', 'mcp-config'])

export type CommandIo = {
  env: NodeJS.ProcessEnv
  stdout: (s: string) => void
  stderr: (s: string) => void
  /** Questions for setup (tests script them); default: the terminal, or none without one. */
  prompter?: Prompter
  fetch?: Fetch
  platform?: NodeJS.Platform
  /** Tests: where the runner is installed, and the installer run in place of sh. */
  upgrade?: Pick<UpgradeDeps, 'script' | 'home' | 'latestUrl' | 'runInstaller' | 'infra' | 'runInfraUpdate'>
  /** Tool detection (tests replace it: no engine, PATH or image is touched). */
  detect?: Pick<DetectDeps, 'run' | 'ensureImage' | 'uid' | 'gid' | 'platform'>
  /** Infra pairing: this machine's addresses and name (tests replace them). */
  infraPair?: Pick<InfraPairDeps, 'addresses' | 'hostname' | 'host'>
  /** `yoda-runner ssh join -`: the invite on stdin (tests replace it). */
  readStdin?: () => Promise<string>
  /** Core and the collectors' reach (tests replace them). */
  connect?: (cfg: RunnerConfig) => Promise<CoreClient>
  collectors?: (cfg: RunnerConfig) => CollectorDeps
  /** Whether stdin and stdout are a terminal (tests replace it; default: both areTTY). */
  tty?: boolean
  /** `yoda-runner agent` and TUI dependencies (tests replace the CLI runner, doctor and service). */
  agent?: Partial<Pick<AgentDeps, 'run' | 'doctor' | 'serviceInstalled' | 'restartService' | 'install' | 'home' | 'platform'>>
  /** Where the infra runner and its updater are (tests replace them). */
  infra?: Partial<InfraFactsDeps>
  /** TUI dependencies beyond `agent` (tests replace status gathering and switching). */
  tui?: Partial<Pick<TuiDeps, 'gather' | 'switch' | 'serviceState'>>
}

/** The invite for `ssh join`: one line typed or pasted on a terminal (asked on stderr), or all of stdin when piped. */
async function readAllStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    const { createInterface } = await import('node:readline/promises')
    const rl = createInterface({ input: process.stdin, output: process.stderr })
    try {
      return (await rl.question('yoda-runner: paste the invite (YODA-PEER-…), then Enter: ')).slice(0, 1000)
    } finally {
      rl.close()
    }
  }
  const parts: Buffer[] = []
  for await (const c of process.stdin) parts.push(c as Buffer)
  return Buffer.concat(parts).toString('utf8').slice(0, 1000)
}

const defaultIo: CommandIo = {
  env: process.env,
  stdout: (s) => void process.stdout.write(s),
  stderr: (s) => void process.stderr.write(s),
  tty: Boolean(process.stdin.isTTY && process.stdout.isTTY),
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

/** Every `--no-tool TAG` (removed from args). */
function takeAll(args: string[], name: string): string[] {
  const out: string[] = []
  for (let v = takeOption(args, name); v !== undefined; v = takeOption(args, name)) out.push(v)
  return out
}

const TAG_RE = /^[a-z][a-z0-9-]{0,39}$/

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
  const noTools = takeAll(rest, '--no-tool')
  const bad = noTools.find((t) => !TAG_RE.test(t))
  if (bad !== undefined) {
    log(`yoda-runner: --no-tool: "${bad}" is not a tool tag (lower case, e.g. browser)`)
    return 1
  }
  const detectDeps: DetectDeps = {
    env: io.env,
    say: log,
    platform: io.platform ?? process.platform,
    ...(process.getuid ? { uid: process.getuid(), gid: process.getgid?.() } : {}),
    ...io.detect,
  }

  if (cmd === 'version' || cmd === '--version' || cmd === '-v') {
    io.stdout(`${RUNNER_VERSION}\n`)
    return 0
  }

  // Root's updater and its check (infra-update.ts); not in the usage: the yoda-runner-infra command runs them.
  if (cmd === 'infra-update') return runInfraUpdate(rest, { current: RUNNER_VERSION, env: io.env, say: log })
  if (cmd === 'infra-contact') {
    const problem = contactProblem(Number(rest[0]), rest[1] ?? '')
    if (problem) log(`yoda-runner: ${problem}`)
    return problem ? 1 : 0
  }

  const infraRole = infraRoleOf(io.env)
  if (infraRole) {
    const placed = atInfraPlace(io.infra?.script, io.infra?.dir)
    if (TASK_COMMANDS.has(cmd ?? '') || (cmd === 'instance' && rest[0] === 'add')) {
      log(`yoda-runner: this is the infra runner: it works no tasks and has no coding agent, so there is no "${cmd}" here (${INFRA_COMMAND} help). The runner for tasks is yoda-runner, as its own user`)
      return 1
    }
    if (placed && (cmd === 'upgrade' || cmd === 'update' || (cmd === 'auto-update' && ['on', 'off'].includes(rest[0] ?? '')))) {
      log(`yoda-runner: only root replaces the infra runner's program: sudo yoda-runner-infra ${[cmd === 'auto-update' ? cmd : 'update', ...rest].join(' ')}`)
      return 1
    }
    if (placed && cmd === 'service') {
      log('yoda-runner: the infra runner is a system service: sudo systemctl status yoda-runner-infra, sudo yoda-runner-infra restart, sudo yoda-runner-infra logs')
      return 1
    }
    if (placed && cmd === 'auto-update') {
      if (rest.length > 1 || (rest[0] ?? 'status') !== 'status') {
        log(INFRA_UPDATE_USAGE)
        return 1
      }
      io.stdout(`auto-update: ${autoLine(infraAuto(io.infra?.dir, io.infra?.timerLink, io.infra?.run), readUpdateState(io.infra?.dir))}\n`)
      return 0
    }
    if (cmd === 'tui' || (cmd === undefined && io.tty)) {
      if (!io.tty) {
        io.stderr('usage: sudo yoda-runner-infra (a menu; needs a terminal)\n')
        return 1
      }
      return runInfraTui({ env: io.env, input: process.stdin, output: process.stdout, fetch: io.fetch, facts: io.infra, command: capture(io) })
    }
    if (cmd === undefined || cmd === 'help' || cmd === '--help') {
      io.stderr(INFRA_USAGE)
      return 0
    }
  }

  if (cmd === 'config' && rest[0] === 'show') {
    const loaded = readConfigFile(io.env)
    for (const cfg of resolveConfig(io.env, loaded).instances) warnConfigOnce(cfg, io.stderr)
    io.stdout(`${JSON.stringify(maskedFile(loaded.file), null, 2)}\n`)
    return 0
  }

  if (cmd === 'agent') {
    const p = prompterFor(io, yes)
    try {
      return await handleAgent(rest, {
        env: io.env,
        out: (l) => io.stdout(`${l}\n`),
        say: log,
        fetch: io.fetch,
        prompter: p,
        ...io.agent,
      })
    } finally {
      p.close()
    }
  }

  if (cmd === 'tui') {
    if (!io.tty) {
      io.stderr(`${TUI_USAGE}\n`)
      return 1
    }
    return runTui({
      env: io.env,
      input: process.stdin,
      output: process.stdout,
      fetch: io.fetch,
      ...(io.platform ? { platform: io.platform } : {}),
      ...io.agent,
      ...io.tui,
    })
  }

  if (cmd === 'pair-info') {
    if (!rest[0] || !rest[1]) {
      log('usage: yoda-runner pair-info <yoda url> <pairing code>')
      return 1
    }
    return runPairInfo({ fetch: io.fetch, out: (l) => io.stdout(`${l}\n`), say: log }, rest[0], rest[1])
  }

  if (cmd === 'setup' || cmd === 'pair' || (cmd === 'instance' && rest[0] === 'add')) {
    const opts: SetupOptions = { name: instance }
    if (cmd === 'pair') {
      // 1.114.0: --infra registers the infra runner the code allows next to its task runner (E3); --apply gives it
      // infra-apply; --runner-name names it in Yoda. A code for an infra runner pairs it with its sealing key (E1).
      const infra = takeFlag(rest, '--infra')
      const apply = takeFlag(rest, '--apply')
      const runnerName = takeOption(rest, '--runner-name')
      const dedicatedUser = takeFlag(rest, '--dedicated-user')
      if (!rest[0] || !rest[1]) {
        log('usage: yoda-runner pair <yoda url> <pairing code> [--instance NAME] [--infra [--apply] [--runner-name NAME]] [--dedicated-user]')
        return 1
      }
      const pairDeps = { env: io.env, say: log, fetch: io.fetch, ...io.infraPair }
      if (infra) return runInfraPair(pairDeps, { url: rest[0], code: rest[1], role: 'infra', apply, name: instance, runnerName, dedicatedUser })
      // The code of an infra runner: pair it with its sealing key, no agent or repos to ask. A core that cannot say
      // (older than 1.114.0) or a code it does not know goes on as before (setup reports the error).
      const kind = await pairingInfo(rest[0], rest[1], io.fetch).then((i) => i.runner.kind, () => null)
      if (kind === 'infra') return runInfraPair(pairDeps, { url: rest[0], code: rest[1], role: 'main', name: instance, dedicatedUser })
      opts.url = rest[0]
      opts.code = rest[1]
    }
    if (cmd === 'instance') {
      opts.add = true
      if (rest[1]) opts.name = rest[1]
    }
    const prompter = prompterFor(io, yes)
    try {
      return await runSetup({ env: io.env, prompter, say: log, fetch: io.fetch, detect: detectDeps }, { ...opts, noTools })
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

  if (cmd === 'tools') {
    return runTools(rest, noTools, detectDeps, io)
  }

  if (cmd === 'doctor') {
    const checks = await runDoctor({ env: io.env, fetch: io.fetch, infra: io.infra })
    io.stdout(`${formatChecks(checks)}\n`)
    const failed = checks.filter((c) => c.level === 'fail').length
    io.stdout(failed ? `\n${failed} problem(s) to fix\n` : '\nAll checks passed\n')
    return failed ? 1 : 0
  }

  if (cmd === 'ssh') {
    return runSshCommand(rest, instance, { env: io.env, out: (l) => io.stdout(`${l}\n`), say: log, readStdin: io.readStdin ?? readAllStdin })
  }

  if (cmd === 'upgrade') {
    const version = takeOption(rest, '--version')
    const baseUrl = takeOption(rest, '--base-url')
    const allowTestHooks = takeFlag(rest, '--allow-test-hooks')
    if (rest.length) {
      log(UPGRADE_USAGE)
      return 1
    }
    return runUpgrade({ version, baseUrl, allowTestHooks }, { env: io.env, say: log, fetch: io.fetch, current: RUNNER_VERSION, script: io.upgrade?.script, home: io.upgrade?.home, latestUrl: io.upgrade?.latestUrl, runInstaller: io.upgrade?.runInstaller, infra: io.upgrade?.infra, runInfraUpdate: io.upgrade?.runInfraUpdate })
  }

  if (cmd === 'auto-update') {
    return runAutoUpdateCommand(rest, { env: io.env, platform: io.platform, home: io.upgrade?.home, script: io.upgrade?.script, out: (l) => io.stdout(`${l}\n`), say: log })
  }

  if (cmd === 'service') {
    return runService(rest[0], rest.slice(1), { platform: io.platform ?? process.platform, env: io.env, say: log })
  }

  if (cmd === 'baseline') {
    return runBaselineCommand(rest, {
      env: io.env,
      out: (l) => io.stdout(`${l}\n`),
      say: log,
      platform: io.agent?.platform ?? io.platform,
      home: io.agent?.home,
      serviceInstalled: io.agent?.serviceInstalled,
      restartService: io.agent?.restartService,
    })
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
    // Before anything else: root's updater may signal at any time, and the default would end this process.
    const drain = infraRole && atInfraPlace(io.infra?.script, io.infra?.dir) ? infraDrain() : null
    const migrated = migrateConfigFile(io.env)
    if (migrated) log(migrated)
    const resolved = resolveConfig(io.env)
    if (resolved.instances.length === 0) throw new ConfigError(`no Yoda instance configured in ${resolved.path}: run yoda-runner setup`)
    for (const cfg of resolved.instances) warnConfigOnce(cfg, io.stderr)
    // 1.81.0: the token saver is found (and pinned) once, now.
    if (!infraRole) for (const cfg of resolved.instances) log(`yoda-runner: [${cfg.name}] tokenSaver: ${tokenSaverStatus(cfg).detail}`)
    const first = resolved.instances[0]!
    const stop = new AbortController()
    const dispose = stopOnSignals(stop)
    // 1.124.0: what the infra runner's menu and the check after an update read.
    const status = infraRole ? infraStatusWriter({ version: RUNNER_VERSION }) : null
    const runLog = status ? (l: string) => (log(l), status.line(l)) : log
    const report = updateReporter({ cfg: first, fetch: io.fetch, dir: io.infra?.dir, timerLink: io.infra?.timerLink, run: io.infra?.run })
    const infra = status ? { onContact: () => status.contact(), ...(drain ? { afterRound: report } : {}) } : undefined
    try {
      return await withAutoUpdate({
        slots: new Slots(resolved.maxConcurrent),
        stop,
        updater: drain
          ? (slots, signal) => drain({ cfg: first, slots, signal, log: runLog, fetch: io.fetch }).then((ready) => (ready ? RUNNER_VERSION : null))
          : serviceUpdater({ env: io.env, instances: resolved.instances, log: runLog, fetch: io.fetch }),
        log: runLog,
        work: (slots, signal) =>
          runInstances({
            instances: resolved.instances,
            maxConcurrent: resolved.maxConcurrent,
            connect: (cfg: RunnerConfig) => connectCore(cfg),
            executor: (cfg: RunnerConfig) => createExecutor(cfg),
            log: runLog,
            signal,
            slots,
            infra,
            syncRepos: repoSync({ env: io.env, fetch: io.fetch }),
          }),
      })
    } finally {
      dispose()
      status?.flush()
    }
  }

  if (cmd === undefined && io.tty) {
    return runTui({
      env: io.env,
      input: process.stdin,
      output: process.stdout,
      fetch: io.fetch,
      ...(io.platform ? { platform: io.platform } : {}),
      ...io.agent,
      ...io.tui,
    })
  }
  io.stderr(infraRole ? INFRA_USAGE : USAGE)
  return cmd === undefined || cmd === 'help' || cmd === '--help' ? 0 : 1
}

/** Whether this is the infra runner (infra-place.ts); a config that does not read is reported by the command itself. */
function infraRoleOf(env: NodeJS.ProcessEnv): boolean {
  try {
    return isInfraRole(env, readConfigFile(env).file)
  } catch {
    return isInfraRole(env)
  }
}

/** Runs a command for the menu and returns what it printed, without control characters: Yoda names much of it. */
const capture = (io: CommandIo) => async (argv: string[], stdin?: string) => {
  let text = ''
  const add = (s: string) => void (text += s)
  let code = 1
  try {
    code = await runCommand(argv, { ...io, tty: false, stdout: add, stderr: add, readStdin: async () => stdin ?? '' })
  } catch (err) {
    add(`yoda-runner: ${err instanceof Error ? err.message : String(err)}`)
  }
  return { code, lines: text.trimEnd().split('\n').map((l) => plain(l, PLAIN_LINE)) }
}

/** `yoda-runner tools [list | detect [--quick] | enable TAG [--host] | disable TAG]` (1.99.0). */
async function runTools(rest: string[], noTools: string[], deps: DetectDeps, io: CommandIo): Promise<number> {
  const log = (l: string) => io.stderr(`${l}\n`)
  const quick = takeFlag(rest, '--quick')
  const host = takeFlag(rest, '--host')
  const [sub = 'list', tag, ...extra] = rest
  const restart = 'yoda-runner: the runner reads its tools when it starts: yoda-runner service restart (if it runs as a service)'
  if (
    extra.length ||
    !['list', 'detect', 'enable', 'disable'].includes(sub) ||
    (sub === 'enable' || sub === 'disable') !== !!tag ||
    ((sub === 'list' || sub === 'detect') && tag) ||
    (quick && sub !== 'detect') ||
    (host && sub !== 'enable')
  ) {
    log('usage: yoda-runner tools [list] | tools detect [--quick] [--no-tool TAG] | tools enable TAG [--host] | tools disable TAG')
    return 1
  }
  if (tag !== undefined && !TAG_RE.test(tag)) {
    log(`yoda-runner: "${tag}" is not a tool tag (lower case, e.g. browser)`)
    return 1
  }
  // Security review of PR #194, L3: detection looks with the PATH the installed service runs with.
  const servicePath = io.env.HOME ? installedServicePath(deps.platform ?? process.platform, io.env.HOME) : null
  const d: DetectDeps = servicePath ? { ...deps, env: { ...deps.env, PATH: servicePath } } : deps
  const off = (file: RawFile): string[] => (Array.isArray(file.agentToolsOff) ? (file.agentToolsOff as string[]) : [])

  if (sub === 'list') {
    // M2: only looks (no migration, no download, no container run).
    const file = readConfigFile(io.env).file
    const found = await detectTools(file, d, { skip: off(file), quick: true })
    for (const l of toolTable(file, found)) io.stdout(`${l}\n`)
    return 0
  }
  const migrated = migrateConfigFile(io.env)
  if (migrated) log(migrated)
  if (servicePath && servicePath !== deps.env.PATH) log('yoda-runner: looking with the PATH of the installed service (yoda-runner service install sets it)')
  if (sub === 'disable') {
    const had = updateConfigFile(io.env, (file) => disableTool(file, tag!))
    log(`yoda-runner: tool ${tag}: ${had ? 'disabled' : 'was not enabled'}; detection will not enable it again (yoda-runner tools enable ${tag})`)
    if (had) log(restart)
    return 0
  }
  if (sub === 'detect') {
    if (!quick) log('yoda-runner: testing the tool tags in the sandbox container (the first time this may download about 1 GB per image)')
    // The probes take a while: the file is read again, under its lock, to apply them (security review L6).
    const before = readConfigFile(io.env).file
    const found = await detectTools(before, d, { skip: [...off(before), ...noTools], quick })
    const { changes, now, path } = updateConfigFile(io.env, (file, path) => {
      const changes = applyDetection(file, found, { off: noTools })
      return { changes, now: Object.keys((file.agentTools as Record<string, unknown>) ?? {}).sort(), path }
    })
    for (const l of changeLines(changes)) log(l)
    log(`yoda-runner: tool tags now: ${now.join(', ') || 'none'} (${path})`)
    if (changes.some((c) => c.action === 'added' || c.action === 'updated' || c.action === 'removed')) log(restart)
    return 0
  }
  // enable
  if (!(DETECTABLE_TOOLS as readonly string[]).includes(tag!)) {
    const path = updateConfigFile(io.env, (file, path) => {
      undisableTool(file, tag!)
      return path
    })
    log(`yoda-runner: ${tag} is not detected: ${TOOL_NEEDS[tag!] ?? `set it by hand in ${path}: "agentTools": { "${tag}": ["Bash(<command>:*)"] }`}`)
    return 1
  }
  if (host) {
    if (!HOST_RULES[tag as DetectableTool]) {
      log(`yoda-runner: ${tag} has no --host: it runs only in the sandbox container${tag === 'office' ? ' (LibreOffice and pandoc on this machine could write any file as you: soffice --convert-to with --outdir, pandoc filters). It needs Docker or Podman: yoda-runner tools enable office tests the image (the release names one, or "toolImages": { "office": "<image>" })' : ''}`)
      return 1
    }
    log(`yoda-runner: warning: ${hostWarning(tag!)}`)
    const rules = updateConfigFile(io.env, (file) => enableHostTool(file, tag as DetectableTool))
    log(`yoda-runner: tool ${tag}: enabled by hand on this machine (${(rules ?? []).join(', ')}); detection never changes it. yoda-runner tools disable ${tag} takes it away`)
    log(restart)
    return 0
  }
  const found = await detectTools(readConfigFile(io.env).file, d, { only: [tag!] })
  const changes = updateConfigFile(io.env, (file) => {
    undisableTool(file, tag!)
    return applyDetection(file, found)
  })
  for (const l of changeLines(changes)) log(l)
  const r = found[0]
  if (!r?.detected) {
    log(`yoda-runner: ${tag} needs ${TOOL_NEEDS[tag!]}; it was not enabled`)
    return 1
  }
  log(restart)
  return 0
}
