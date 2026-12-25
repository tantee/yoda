import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { emitKeypressEvents } from 'node:readline'
import type { Fetch } from './api.js'
import { AGENT_CHOICES, isAgentChoice, type AgentChoice } from './agent-info.js'
import {
  agentGuidance,
  agentStatusLine,
  agentStatuses,
  resolvedCodexHome,
  switchAgent as applyAgentSwitch,
  type AgentDeps,
  type AgentStatus,
} from './agent.js'
import { ConfigError, configPath, readConfigFile, resolveConfig, type RunnerConfig } from './config.js'
import { defaultRun, formatChecks, runDoctor, type AgentCheckConfig, type Check, type DoctorDeps } from './doctor.js'
import { autoUpdateStatus } from './auto-update.js'
import { INFRA_DIR } from './infra-place.js'
import { runService, serviceState, type ServiceState, type ServiceStateDeps } from './service.js'
import { scanReport, setSetupScan } from './setup-scan-cli.js'
import { RUNNER_VERSION } from './version.js'

export const TUI_USAGE = 'usage: yoda-runner tui (interactive menu; needs a terminal)'

export type TuiMenuId = 'switch' | 'guidance' | 'doctor' | 'restart' | 'setup-scan-toggle' | 'setup-scan-run' | 'refresh' | 'exit'
export const TUI_MENU: readonly { id: TuiMenuId; label: string }[] = [
  { id: 'switch', label: 'Switch coding agent' },
  { id: 'guidance', label: 'Show sign-in / install guidance' },
  { id: 'doctor', label: 'Run doctor' },
  { id: 'restart', label: 'Restart background service' },
  { id: 'setup-scan-toggle', label: 'Setup scan' },
  { id: 'setup-scan-run', label: 'Scan Claude Code setup (shown here, nothing sent)' },
  { id: 'refresh', label: 'Refresh status' },
  { id: 'exit', label: 'Exit' },
]

/** A menu entry as shown: the setup scan's says whether it is on, and what choosing it does. */
const menuLabel = (item: (typeof TUI_MENU)[number], status: TuiStatus): string =>
  item.id !== 'setup-scan-toggle' ? item.label : status.setupScan === null ? `${item.label}: not configured` : `${item.label}: ${status.setupScan ? 'on (turn off)' : 'off (turn on)'}`

export type TuiStatus = {
  version: string
  configPath: string
  configError: string | null
  instances: { name: string; coreUrl: string }[]
  executor: string
  agents: AgentStatus[]
  codexHome: string
  service: ServiceState
  /** Auto-update: on or off, and its last check; null without a configured instance. */
  autoUpdate: string | null
  /** Whether an admin may list this host's Claude Code setup (allowSetupScan); null without a configured instance. */
  setupScan: boolean | null
  doctor: Check[]
  doctorError: string | null
  /** 1.124.0: an infra runner is installed here too, with its own menu. */
  infraHere?: boolean
}

export type TuiDeps = {
  env: NodeJS.ProcessEnv
  input: NodeJS.ReadStream
  output: NodeJS.WriteStream
  version?: string
  fetch?: Fetch
  platform?: NodeJS.Platform
  home?: string
  run?: DoctorDeps['run']
  doctor?: (deps: DoctorDeps) => Promise<Check[]>
  serviceState?: (deps: ServiceStateDeps) => ServiceState
  restartService?: () => number
  /** Where an infra runner would be (tests replace it). */
  infraDir?: string
  install?: AgentDeps['install']
  /** Tests replace the whole status gathering. */
  gather?: (deps: TuiDeps) => Promise<TuiStatus>
  /** Tests replace the agent switch. */
  switch?: (agent: AgentChoice, deps: AgentDeps, opts?: { allowInstall?: boolean }) => Promise<number>
}

/** A key as readline reports it (or as tests emit it). */
export type TuiKey = { name?: string; str?: string; ctrl?: boolean }

export type TuiScreen = 'menu' | 'agents' | 'guidance' | 'doctor' | 'message'
export type TuiState = { screen: TuiScreen; menuIndex: number; agentIndex: number; busy: boolean; lines: string[] }

export type TuiEffect =
  | { type: 'switch'; agent: AgentChoice }
  | { type: 'doctor' }
  | { type: 'restart' }
  | { type: 'setup-scan-toggle' }
  | { type: 'setup-scan-run' }
  | { type: 'refresh' }
  | { type: 'quit' }

export const initialTuiState = (): TuiState => ({ screen: 'menu', menuIndex: 0, agentIndex: 0, busy: false, lines: [] })

const isUp = (k: TuiKey) => k.name === 'up' || k.name === 'k'
const isDown = (k: TuiKey) => k.name === 'down' || k.name === 'j'
const isEnter = (k: TuiKey) => k.name === 'return' || k.name === 'enter'
const isEscape = (k: TuiKey) => k.name === 'escape'
const isQuit = (k: TuiKey) => (k.ctrl && k.name === 'c') || k.str === '\u0003' || k.name === 'q' || k.str === 'q'
const digitOf = (k: TuiKey): number | null => {
  const s = k.str ?? k.name ?? ''
  return /^[1-9]$/.test(s) ? Number(s) : null
}
const wrap = (i: number, n: number, delta: number) => ((i + delta) % n + n) % n

function activateMenu(index: number, state: TuiState): { state: TuiState; effect?: TuiEffect } {
  const item = TUI_MENU[index]
  if (!item) return { state }
  switch (item.id) {
    case 'switch':
      return { state: { ...state, screen: 'agents', menuIndex: index } }
    case 'guidance':
      return { state: { ...state, screen: 'guidance', menuIndex: index } }
    case 'doctor':
      return { state: { ...state, screen: 'doctor', menuIndex: index, busy: true, lines: ['Running yoda-runner doctor…'] }, effect: { type: 'doctor' } }
    case 'restart':
      return { state: { ...state, screen: 'message', menuIndex: index, busy: true, lines: ['Restarting the background service…'] }, effect: { type: 'restart' } }
    case 'setup-scan-toggle':
      return { state: { ...state, screen: 'message', menuIndex: index, busy: true, lines: ['Changing the setup scan setting…'] }, effect: { type: 'setup-scan-toggle' } }
    case 'setup-scan-run':
      return { state: { ...state, screen: 'message', menuIndex: index, busy: true, lines: ['Scanning this host’s Claude Code setup…'] }, effect: { type: 'setup-scan-run' } }
    case 'refresh':
      return { state: { ...state, screen: 'menu', menuIndex: index, busy: true }, effect: { type: 'refresh' } }
    case 'exit':
      return { state: { ...state, menuIndex: index }, effect: { type: 'quit' } }
  }
}

/** Pure keyboard/menu logic: the next state and any asynchronous action the runtime should run. */
export function reduceTui(state: TuiState, key: TuiKey): { state: TuiState; effect?: TuiEffect } {
  if (isQuit(key)) return { state, effect: { type: 'quit' } }
  // Ctrl+C is handled above even while busy; other keys wait for the running action.
  if (state.busy) return { state }
  if (state.screen === 'menu') {
    const n = TUI_MENU.length
    if (isUp(key)) return { state: { ...state, menuIndex: wrap(state.menuIndex, n, -1) } }
    if (isDown(key)) return { state: { ...state, menuIndex: wrap(state.menuIndex, n, 1) } }
    const d = digitOf(key)
    if (d !== null && d <= n) return activateMenu(d - 1, state)
    if (isEnter(key)) return activateMenu(state.menuIndex, state)
    if (isEscape(key)) return { state, effect: { type: 'quit' } }
    return { state }
  }
  if (state.screen === 'agents') {
    const n = AGENT_CHOICES.length
    if (isUp(key)) return { state: { ...state, agentIndex: wrap(state.agentIndex, n, -1) } }
    if (isDown(key)) return { state: { ...state, agentIndex: wrap(state.agentIndex, n, 1) } }
    if (isEscape(key) || key.name === 'backspace') return { state: { ...state, screen: 'menu' } }
    const d = digitOf(key)
    const chosen = d !== null && d <= n ? AGENT_CHOICES[d - 1] : isEnter(key) ? AGENT_CHOICES[state.agentIndex] : undefined
    if (chosen) {
      return {
        state: { ...state, screen: 'message', busy: true, lines: [`Switching coding agent to ${chosen}…`] },
        effect: { type: 'switch', agent: chosen },
      }
    }
    return { state }
  }
  // guidance, doctor and message sub-screens.
  if (isEscape(key) || isEnter(key) || key.name === 'backspace') return { state: { ...state, screen: 'menu', busy: false, lines: [] } }
  return { state }
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s
}

/** A compact summary of doctor's checks for the status panel. */
export function doctorSummaryLines(checks: Check[], maxIssues = 5): string[] {
  if (checks.length === 0) return ['Doctor: not run']
  const ok = checks.filter((c) => c.level === 'ok').length
  const warn = checks.filter((c) => c.level === 'warn').length
  const fail = checks.filter((c) => c.level === 'fail').length
  const out = [`Doctor: ${ok} ok, ${warn} warn, ${fail} fail`]
  const issues = checks.filter((c) => c.level !== 'ok')
  for (const c of issues.slice(0, maxIssues)) out.push(`  ${c.level} ${c.what}: ${truncate(c.detail, 100)}`)
  if (issues.length > maxIssues) out.push(`  … and ${issues.length - maxIssues} more (Run doctor)`)
  return out
}

const maskCoreUrl = (u: string) => u.replace(/\/\/[^/@\s]+@/, '//***@')

/** The status panel of the main menu: version, config and instances, each agent's CLI and sign-in, service and doctor. */
export function formatTuiStatus(status: TuiStatus): string[] {
  const lines = [`Yoda runner ${status.version} — terminal UI`]
  if (status.infraHere) lines.push('This menu is for the runner that works tasks. The infra runner of this machine has its own: sudo yoda-runner-infra')
  lines.push(`Config: ${status.configPath}${status.configError ? ` — ${status.configError}` : ''}`)
  lines.push(
    `Instances: ${status.instances.length ? status.instances.map((i) => `${i.name} (${maskCoreUrl(i.coreUrl)})`).join(', ') : 'none configured — run yoda-runner setup'}`,
  )
  lines.push(`Coding agent: ${status.executor}`)
  for (const s of status.agents) lines.push(`  ${s.agent === status.executor ? '>' : ' '} ${agentStatusLine(s)}`)
  lines.push(`Service: ${status.service.detail}`)
  if (status.autoUpdate) lines.push(`Auto-update: ${status.autoUpdate}`)
  if (status.setupScan !== null) lines.push(`Setup scan: ${status.setupScan ? 'on (a Yoda admin may list this host’s Claude Code setup)' : 'off (a scan a Yoda admin asks for is refused)'}`)
  if (status.doctorError) lines.push(`Doctor: ${status.doctorError}`)
  else lines.push(...doctorSummaryLines(status.doctor))
  return lines
}

/** Sign-in and install guidance for the current agent (or how to choose one when the config uses fake). */
export function tuiGuidanceLines(status: TuiStatus): string[] {
  if (!isAgentChoice(status.executor)) {
    return [
      `Current executor: ${status.executor} (testing only; runs no coding agent)`,
      'Choose an agent with: yoda-runner agent claude|codex|opencode',
    ]
  }
  const agent = status.executor
  const current = status.agents.find((s) => s.agent === agent)
  return agentGuidance(agent, { codexHome: status.codexHome }, current)
}

/** Full-screen text for the current state (ANSI clear home, no alternate screen). Pure, so tests can read it. */
export function renderTui(state: TuiState, status: TuiStatus): string {
  const lines: string[] = []
  let footer = `↑/↓ move · Enter select · 1-${TUI_MENU.length} choose · q/Esc quit`
  if (state.screen === 'menu') {
    lines.push(...formatTuiStatus(status))
    lines.push('-'.repeat(64))
    TUI_MENU.forEach((m, i) => lines.push(`${i === state.menuIndex ? '>' : ' '} ${i + 1}. ${menuLabel(m, status)}`))
    lines.push('-'.repeat(64))
    if (state.busy) footer = 'working… (Ctrl+C exits)'
  } else if (state.screen === 'agents') {
    lines.push(`Switch coding agent (current: ${status.executor})`)
    lines.push('')
    status.agents.forEach((s, i) => {
      lines.push(`${i === state.agentIndex ? '>' : ' '} ${i + 1}. ${agentStatusLine(s)}${s.agent === status.executor ? '  (current)' : ''}`)
    })
    lines.push('')
    lines.push('Enter switches to the highlighted agent; a missing CLI can be installed after switching.')
    lines.push('-'.repeat(64))
    footer = '↑/↓ move · Enter switch · 1-3 choose · Esc back · q quit'
  } else if (state.screen === 'guidance') {
    lines.push('Sign-in and install guidance')
    lines.push('')
    lines.push(...tuiGuidanceLines(status))
    lines.push('')
    lines.push('Install an agent CLI with the pinned package above, then sign in once for the runner user.')
    lines.push('-'.repeat(64))
    footer = 'Enter/Esc back · q quit'
  } else if (state.screen === 'doctor') {
    lines.push('Doctor')
    lines.push('')
    lines.push(...(state.lines.length ? state.lines : ['Running yoda-runner doctor…']))
    lines.push('-'.repeat(64))
    footer = state.busy ? 'working… (Ctrl+C exits)' : 'Enter/Esc back · q quit'
  } else {
    lines.push('Result')
    lines.push('')
    lines.push(...(state.lines.length ? state.lines : ['Done.']))
    lines.push('-'.repeat(64))
    footer = state.busy ? 'working… (Ctrl+C exits)' : 'Enter/Esc back · q quit'
  }
  lines.push(footer)
  return `\u001b[2J\u001b[H${lines.join('\n')}\n`
}

/** Gathers the menu status: config and instances, each agent's CLI and sign-in, the service and doctor. */
export async function gatherTuiStatus(deps: TuiDeps): Promise<TuiStatus> {
  const env = deps.env
  const run = deps.run ?? defaultRun
  const platform = deps.platform ?? process.platform
  const home = deps.home ?? homedir()
  const path = configPath(env)
  let configError: string | null = null
  let instances: { name: string; coreUrl: string }[] = []
  let executor = 'claude'
  let cfg: AgentCheckConfig = {}
  let codexHome = resolvedCodexHome({})
  let autoUpdate: string | null = null
  let setupScan: boolean | null = null
  try {
    const loaded = readConfigFile(env)
    const resolved = resolveConfig(env, loaded)
    instances = resolved.instances.map((i) => ({ name: i.name, coreUrl: i.coreUrl }))
    const first: RunnerConfig | undefined = resolved.instances[0]
    if (first) {
      executor = first.executor
      cfg = first
      autoUpdate = autoUpdateStatus({ env, platform, home }, first)
      setupScan = first.allowSetupScan
      codexHome = resolvedCodexHome(first)
    } else if (typeof loaded.file.executor === 'string') {
      executor = loaded.file.executor
      if (typeof loaded.file.codexHome === 'string') cfg = { codexHome: loaded.file.codexHome }
      if (typeof loaded.file.workRoot === 'string') cfg = { ...cfg, workRoot: loaded.file.workRoot }
      if (typeof loaded.file.agentSettings === 'string') cfg = { ...cfg, agentSettings: loaded.file.agentSettings as AgentCheckConfig['agentSettings'] }
      codexHome = resolvedCodexHome({ codexHome: cfg.codexHome })
    }
  } catch (err) {
    if (err instanceof ConfigError) configError = err.message
    else throw err
  }
  const agents = agentStatuses(cfg, env, run)
  const stateFn = deps.serviceState ?? serviceState
  const service = stateFn({ platform, env, home })
  let doctor: Check[] = []
  let doctorError: string | null = null
  try {
    doctor = await (deps.doctor ?? runDoctor)({ env, fetch: deps.fetch, run: deps.run })
  } catch (err) {
    doctorError = err instanceof Error ? err.message : String(err)
  }
  return {
    version: deps.version ?? RUNNER_VERSION,
    configPath: path,
    configError,
    instances,
    executor,
    agents,
    codexHome,
    service,
    autoUpdate,
    setupScan,
    doctor,
    doctorError,
    ...(existsSync(join(deps.infraDir ?? INFRA_DIR, 'yoda-runner.mjs')) ? { infraHere: true } : {}),
  }
}

/**
 * The terminal UI: a menu with runner status and actions (switch agent, guidance, doctor, restart service). Raw mode
 * gives arrow/number/Enter keys; Ctrl+C always exits; the terminal is restored in every path.
 */
export async function runTui(deps: TuiDeps): Promise<number> {
  const { input, output, env } = deps
  if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== 'function') {
    output.write(`${TUI_USAGE}\n`)
    return 1
  }
  const write = (s: string) => output.write(s)
  write('\u001b[?25l')
  const platform = deps.platform ?? process.platform
  const home = deps.home ?? homedir()
  const gather = deps.gather ?? gatherTuiStatus
  let status: TuiStatus
  try {
    status = await gather(deps)
  } catch (err) {
    write(`\u001b[?25h\nyoda-runner: ${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }

  let state = initialTuiState()
  // Start the cursors on the current agent.
  if (isAgentChoice(status.executor)) state.agentIndex = AGENT_CHOICES.indexOf(status.executor)
  let closed = false
  let rawOn = false
  let resolveDone!: (code: number) => void
  const done = new Promise<number>((r) => (resolveDone = r))
  const render = () => {
    if (!closed) write(renderTui(state, status))
  }
  const cleanup = () => {
    if (closed) return
    closed = true
    input.removeListener('keypress', onKey)
    input.removeListener('end', onEnd)
    process.removeListener('SIGINT', onSignal)
    process.removeListener('SIGTERM', onSignal)
    process.removeListener('SIGHUP', onSignal)
    if (rawOn) {
      try {
        input.setRawMode?.(false)
      } catch {
        // terminal already gone
      }
      rawOn = false
    }
    try {
      input.pause()
    } catch {
      // ignore
    }
    write('\u001b[?25h\n')
    resolveDone(0)
  }
  const onSignal = () => cleanup()
  const onEnd = () => cleanup()
  let chain: Promise<void> = Promise.resolve()

  const refresh = async (): Promise<TuiStatus> => {
    const next = await gather(deps)
    return next
  }

  const runEffect = async (effect: TuiEffect): Promise<void> => {
    if (closed || effect.type === 'quit') {
      cleanup()
      return
    }
    try {
      if (effect.type === 'switch') {
        state = { ...state, screen: 'message', busy: true, lines: [`Switching coding agent to ${effect.agent}…`] }
        render()
        const lines: string[] = []
        const switchFn = deps.switch ?? applyAgentSwitch
        // No prompter: the TUI never installs anything unasked; guidance tells the user what to run.
        const code = await switchFn(effect.agent, {
          env,
          out: (l) => lines.push(l),
          say: (l) => lines.push(l),
          fetch: deps.fetch,
          platform: deps.platform ?? process.platform,
          home,
          run: deps.run,
          doctor: deps.doctor,
          install: deps.install,
          restartService: deps.restartService,
          serviceInstalled: () => status.service.installed,
        })
        if (closed) return
        status = await refresh()
        if (closed) return
        lines.push('', `Exit code ${code}. Status refreshed.`)
        state = { ...state, screen: 'message', busy: false, lines }
        render()
        return
      }
      if (effect.type === 'refresh') {
        state = { ...state, busy: true }
        render()
        status = await refresh()
        if (closed) return
        state = { ...state, screen: 'menu', busy: false, lines: [] }
        render()
        return
      }
      if (effect.type === 'doctor') {
        state = { ...state, screen: 'doctor', busy: true, lines: ['Running yoda-runner doctor…'] }
        render()
        let checks: Check[] = []
        let error: string | null = null
        try {
          checks = await (deps.doctor ?? runDoctor)({ env, fetch: deps.fetch, run: deps.run })
        } catch (err) {
          error = err instanceof Error ? err.message : String(err)
        }
        if (closed) return
        status = { ...status, doctor: checks, doctorError: error }
        const lines = error ? [`yoda-runner: ${error}`] : formatChecks(checks).split('\n')
        if (!error) {
          const failed = checks.filter((c) => c.level === 'fail').length
          lines.push('', failed ? `${failed} problem(s) to fix` : 'All checks passed')
        }
        state = { ...state, screen: 'doctor', busy: false, lines }
        render()
        return
      }
      if (effect.type === 'setup-scan-run') {
        state = { ...state, screen: 'message', busy: false, lines: scanReport(env, status.setupScan) }
        render()
        return
      }
      if (effect.type === 'setup-scan-toggle') {
        const lines: string[] = []
        const say = (l: string) => void lines.push(l)
        // Unknown (no instance, or a config that does not read) never turns it on.
        if (status.setupScan === null) say(`yoda-runner: ${status.configError ?? 'no Yoda instance configured: run yoda-runner setup first'}`)
        else setSetupScan(!status.setupScan, { env, out: say, say, platform, home, serviceInstalled: () => status.service.installed, restartService: deps.restartService })
        status = await refresh()
        if (closed) return
        state = { ...state, screen: 'message', busy: false, lines }
        render()
        return
      }
      if (effect.type === 'restart') {
        state = { ...state, screen: 'message', busy: true, lines: ['Restarting the background service…'] }
        render()
        const lines: string[] = []
        let code = 1
        if (!status.service.installed) {
          lines.push('yoda-runner: no background service is installed here (yoda-runner service install)')
        } else {
          const restart =
            deps.restartService ?? (() => runService('restart', [], { platform, env, say: (l) => lines.push(l) }))
          code = restart()
          if (code === 0) lines.push('yoda-runner: restarted the background service')
          else lines.push(`yoda-runner: the background service did not restart (exit ${code}): yoda-runner service restart`)
        }
        if (closed) return
        status = await refresh()
        if (closed) return
        state = { ...state, screen: 'message', busy: false, lines }
        render()
      }
    } catch (err) {
      if (closed) return
      state = { ...state, screen: 'message', busy: false, lines: [`yoda-runner: ${err instanceof Error ? err.message : String(err)}`] }
      render()
    }
  }

  const onKey = (str: string, key: { name?: string; ctrl?: boolean } = {}) => {
    const k: TuiKey = { name: key.name, str, ctrl: key.ctrl }
    // Ctrl+C exits even while an action is running.
    if ((k.ctrl && k.name === 'c') || str === '\u0003') {
      cleanup()
      return
    }
    if (state.busy) return
    const { state: next, effect } = reduceTui(state, k)
    state = next
    render()
    if (!effect) return
    if (effect.type === 'quit') {
      cleanup()
      return
    }
    chain = chain.then(() => runEffect(effect)).catch(() => undefined)
  }

  try {
    input.setRawMode?.(true)
    rawOn = true
    input.resume()
    emitKeypressEvents(input)
    input.on('keypress', onKey)
    input.on('end', onEnd)
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)
    process.on('SIGHUP', onSignal)
    render()
    return await done
  } finally {
    cleanup()
  }
}
