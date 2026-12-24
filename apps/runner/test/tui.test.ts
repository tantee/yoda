import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Check, RunResult } from '../src/doctor.js'
import { unitPath } from '../src/service.js'
import {
  TUI_MENU,
  TUI_USAGE,
  doctorSummaryLines,
  formatTuiStatus,
  gatherTuiStatus,
  initialTuiState,
  reduceTui,
  renderTui,
  runTui,
  tuiGuidanceLines,
  type TuiStatus,
} from '../src/tui.js'
import { tempDir, TOKEN } from './helpers.js'

let tmp: ReturnType<typeof tempDir>
beforeEach(() => {
  tmp = tempDir('yoda-runner-tui-')
})
afterEach(() => tmp.remove())

const ok = (what: string): Check => ({ level: 'ok', what, detail: 'ok' })
const warn = (what: string, detail: string): Check => ({ level: 'warn', what, detail })

function sampleStatus(over: Partial<TuiStatus> = {}): TuiStatus {
  return {
    version: '1.117.3',
    configPath: '/home/runner/.config/yoda-runner/config.json',
    configError: null,
    instances: [{ name: 'yoda', coreUrl: 'https://yoda.example.invalid/api' }],
    executor: 'codex',
    agents: [
      { agent: 'claude', installed: true, version: '2.1.332 (Claude Code)', signedIn: true, checks: [] },
      { agent: 'codex', installed: true, version: 'codex-cli 0.179.0', signedIn: false, checks: [] },
      { agent: 'opencode', installed: false, version: null, signedIn: false, checks: [] },
    ],
    codexHome: '/home/runner/.config/yoda-runner/codex-home',
    service: { installed: true, running: true, detail: 'running (systemd --user)' },
    autoUpdate: 'on, about every 6 h; not checked yet',
    setupScan: false,
    doctor: [ok('config'), ok('git'), warn('codex login', 'not signed in to the runner Codex home')],
    doctorError: null,
    ...over,
  }
}

describe('TUI menu logic (pure)', () => {
  it('moves with arrows (wrapping), runs number/Enter actions, and quits with q/Esc/Ctrl+C', () => {
    let s = initialTuiState()
    expect(TUI_MENU.map((m) => m.id)).toEqual(['switch', 'guidance', 'doctor', 'restart', 'setup-scan-toggle', 'setup-scan-run', 'refresh', 'exit'])
    s = reduceTui(s, { name: 'down' }).state
    expect(s.menuIndex).toBe(1)
    s = reduceTui(s, { name: 'up' }).state
    expect(s.menuIndex).toBe(0)
    s = reduceTui(s, { name: 'up' }).state
    expect(s.menuIndex).toBe(TUI_MENU.length - 1)
    s = reduceTui(s, { name: 'down' }).state
    expect(s.menuIndex).toBe(0)

    expect(reduceTui(s, { name: 'escape' }).effect).toEqual({ type: 'quit' })
    expect(reduceTui(s, { name: 'q', str: 'q' }).effect).toEqual({ type: 'quit' })
    expect(reduceTui(s, { name: 'c', ctrl: true }).effect).toEqual({ type: 'quit' })
    expect(reduceTui(s, { str: '\u0003' }).effect).toEqual({ type: 'quit' })

    const guidance = reduceTui(s, { str: '2', name: '2' })
    expect(guidance.state.screen).toBe('guidance')
    expect(guidance.effect).toBeUndefined()

    const doctor = reduceTui(s, { name: 'return' }).state
    expect(doctor.screen).toBe('agents')
    const d3 = reduceTui(initialTuiState(), { str: '3', name: '3' })
    expect(d3.state.screen).toBe('doctor')
    expect(d3.state.busy).toBe(true)
    expect(d3.effect).toEqual({ type: 'doctor' })
    const r4 = reduceTui(initialTuiState(), { str: '4', name: '4' })
    expect(r4.state.screen).toBe('message')
    expect(r4.effect).toEqual({ type: 'restart' })
    const r5 = reduceTui(initialTuiState(), { str: '5', name: '5' })
    expect(r5.state).toMatchObject({ screen: 'message', busy: true })
    expect(r5.effect).toEqual({ type: 'setup-scan-toggle' })
    const r6 = reduceTui(initialTuiState(), { str: '6', name: '6' })
    expect(r6.state).toMatchObject({ screen: 'message', busy: true })
    expect(r6.effect).toEqual({ type: 'setup-scan-run' })
    const r7 = reduceTui(initialTuiState(), { str: '7', name: '7' })
    expect(r7.effect).toEqual({ type: 'refresh' })
    const r8 = reduceTui(initialTuiState(), { str: '8', name: '8' })
    expect(r8.effect).toEqual({ type: 'quit' })
  })

  it('agents sub-screen: arrows/numbers/Enter choose an agent; Esc returns to the menu', () => {
    const agents = reduceTui(initialTuiState(), { name: 'return' }).state
    expect(agents.screen).toBe('agents')
    const down = reduceTui(agents, { name: 'down' }).state
    expect(down.agentIndex).toBe(1)
    const picked = reduceTui(down, { name: 'return' })
    expect(picked.state.busy).toBe(true)
    expect(picked.effect).toEqual({ type: 'switch', agent: 'codex' })
    const byNumber = reduceTui(agents, { str: '3', name: '3' })
    expect(byNumber.effect).toEqual({ type: 'switch', agent: 'opencode' })
    const back = reduceTui(down, { name: 'escape' })
    expect(back.state.screen).toBe('menu')
    expect(back.effect).toBeUndefined()
    expect(reduceTui(down, { name: 'q', str: 'q' }).effect).toEqual({ type: 'quit' })
    // Busy ignores ordinary keys but not Ctrl+C.
    const busy = { ...down, busy: true }
    expect(reduceTui(busy, { name: 'down' }).state).toBe(busy)
    expect(reduceTui(busy, { name: 'c', ctrl: true }).effect).toEqual({ type: 'quit' })
  })

  it('doctor and message screens return to the menu on Enter/Esc', () => {
    const doctor = { ...initialTuiState(), screen: 'doctor' as const, lines: ['ok'] }
    const back = reduceTui(doctor, { name: 'escape' })
    expect(back.state.screen).toBe('menu')
    const msg = { ...initialTuiState(), screen: 'message' as const, lines: ['done'] }
    expect(reduceTui(msg, { name: 'return' }).state.screen).toBe('menu')
    expect(reduceTui(msg, { name: 'q', str: 'q' }).effect).toEqual({ type: 'quit' })
  })
})

describe('TUI rendering (pure)', () => {
  it('main screen shows version, config, instances, agent CLI/sign-in, service, doctor summary and actions', () => {
    const status = sampleStatus()
    const text = renderTui(initialTuiState(), status)
    for (const s of [
      'Yoda runner 1.117.3 — terminal UI',
      'Config: /home/runner/.config/yoda-runner/config.json',
      'Instances: yoda (https://yoda.example.invalid/api)',
      'Coding agent: codex',
      '> codex     CLI codex-cli 0.179.0 · not signed in',
      '  claude    CLI 2.1.332 (Claude Code) · signed in',
      '  opencode  CLI not installed · not signed in',
      'Service: running (systemd --user)',
      'Doctor: 2 ok, 1 warn, 0 fail',
      'warn codex login: not signed in',
      '> 1. Switch coding agent',
      '  2. Show sign-in / install guidance',
      '  3. Run doctor',
      '  4. Restart background service',
      'Setup scan: off (a scan a Yoda admin asks for is refused)',
      '  5. Setup scan: off (turn on)',
      '  6. Scan Claude Code setup',
      '  7. Refresh status',
      '  8. Exit',
      '↑/↓ move · Enter select · 1-8 choose',
    ]) {
      expect(text).toContain(s)
    }
    const on = renderTui(initialTuiState(), sampleStatus({ setupScan: true }))
    expect(on).toContain('Setup scan: on (a Yoda admin may list')
    expect(on).toContain('  5. Setup scan: on (turn off)')
    expect(renderTui(initialTuiState(), sampleStatus({ setupScan: null }))).toContain('  5. Setup scan: not configured')
    const moved = renderTui({ ...initialTuiState(), menuIndex: 2 }, status)
    expect(moved).toContain('> 3. Run doctor')
    const agents = renderTui({ ...initialTuiState(), screen: 'agents', agentIndex: 2 }, status)
    expect(agents).toContain('Switch coding agent (current: codex)')
    expect(agents).toContain('> 3. opencode  CLI not installed · not signed in')
    expect(agents).toContain('(current)')
    expect(agents).toContain('Esc back')
  })

  it('guidance screen shows the current agent install and sign-in steps (with resolved codexHome)', () => {
    const status = sampleStatus()
    const lines = tuiGuidanceLines(status).join('\n')
    expect(lines).toContain('Coding agent: codex (Codex)')
    expect(lines).toContain('@openai/codex@0.179.0')
    expect(lines).toContain('CODEX_HOME=/home/runner/.config/yoda-runner/codex-home codex login')
    expect(lines).toContain('yoda-runner agent claude|codex|opencode')
    const text = renderTui({ ...initialTuiState(), screen: 'guidance' }, status)
    expect(text).toContain('Sign-in and install guidance')
    expect(text).toContain('CODEX_HOME=/home/runner/.config/yoda-runner/codex-home codex login')
    const fake = tuiGuidanceLines(sampleStatus({ executor: 'fake' })).join('\n')
    expect(fake).toContain('Current executor: fake')
    expect(fake).toContain('yoda-runner agent claude|codex|opencode')
    const opencode = tuiGuidanceLines(sampleStatus({ executor: 'opencode' })).join('\n')
    expect(opencode).toContain('@opencode/cli@2.6.7')
    expect(opencode).toContain('opencode auth login')
    const claude = tuiGuidanceLines(sampleStatus({ executor: 'claude' })).join('\n')
    expect(claude).toContain('@anthropic-ai/claude-code@2.1.332')
    expect(claude).toContain('/login')
  })

  it('shows config errors, missing instances and doctor issues compactly', () => {
    const broken = sampleStatus({ instances: [], configError: 'invalid runner config: bad field', doctor: [] })
    const statusLines = formatTuiStatus(broken)
    expect(statusLines.join('\n')).toContain('invalid runner config: bad field')
    expect(statusLines.join('\n')).toContain('none configured — run yoda-runner setup')
    expect(statusLines.join('\n')).toContain('Doctor: not run')
    expect(statusLines.join('\n')).not.toContain('token')
    const many = sampleStatus({ doctor: Array.from({ length: 8 }, (_, i) => warn(`w${i}`, 'detail')) })
    const summary = doctorSummaryLines(many.doctor)
    expect(summary[0]).toBe('Doctor: 0 ok, 8 warn, 0 fail')
    expect(summary).toContain('  … and 3 more (Run doctor)')
    const doctorScreen = renderTui({ ...initialTuiState(), screen: 'doctor', lines: ['ok config'] }, sampleStatus())
    expect(doctorScreen).toContain('Doctor')
    expect(doctorScreen).toContain('ok config')
    expect(reduceTui({ ...initialTuiState(), screen: 'doctor' }, { name: 'escape' }).state.screen).toBe('menu')
  })
})

describe('TUI status gathering and service state', () => {
  it('gathers instances, current agent, each CLI/sign-in, service state and doctor', async () => {
    const path = join(tmp.dir, 'config.json')
    const codexHome = join(tmp.dir, 'codex-home')
    writeFileSync(
      path,
      JSON.stringify({
        version: 2,
        executor: 'codex',
        codexHome,
        instances: [{ name: 'yoda', coreUrl: 'https://core.example.invalid/api', token: TOKEN }],
      }),
    )
    const run = (cmd: string, args: string[]): RunResult => {
      if (args[0] === '--version') return cmd === 'opencode' ? { status: 127, stdout: '', stderr: '' } : { status: 0, stdout: `${cmd} 1.2.3\n`, stderr: '' }
      if (cmd === 'codex' && args[0] === 'login') return { status: 1, stdout: '', stderr: '' }
      if (cmd === 'claude' && args[0] === 'auth') return { status: 0, stdout: 'signed in\n', stderr: '' }
      return { status: 0, stdout: '1 credential\n', stderr: '' }
    }
    const doctor = vi.fn(async () => [ok('config'), ok('git')])
    const status = await gatherTuiStatus({
      env: { YODA_RUNNER_CONFIG: path },
      input: process.stdin,
      output: process.stdout,
      version: '9.9.9',
      run,
      doctor,
      serviceState: () => ({ installed: true, running: false, detail: 'installed, not running (failed)' }),
    })
    expect(status.version).toBe('9.9.9')
    expect(status.configError).toBeNull()
    expect(status.configPath).toBe(path)
    expect(status.instances).toEqual([{ name: 'yoda', coreUrl: 'https://core.example.invalid/api' }])
    expect(status.executor).toBe('codex')
    expect(status.codexHome).toBe(codexHome)
    expect(status.agents.find((a) => a.agent === 'claude')).toMatchObject({ installed: true, signedIn: true })
    expect(status.agents.find((a) => a.agent === 'codex')).toMatchObject({ installed: true, signedIn: false })
    expect(status.agents.find((a) => a.agent === 'opencode')).toMatchObject({ installed: false, signedIn: false })
    expect(status.service).toEqual({ installed: true, running: false, detail: 'installed, not running (failed)' })
    expect(status.doctor).toHaveLength(2)
    expect(status.doctorError).toBeNull()
    expect(status.setupScan).toBe(false)
    expect(doctor).toHaveBeenCalledTimes(1)
    const text = formatTuiStatus(status).join('\n')
    expect(text).not.toContain(TOKEN)
    expect(text).toContain('yoda (https://core.example.invalid/api)')
  })

  it('shows OpenCode v2.6.7 signed in from its JSON auth list', async () => {
    const path = join(tmp.dir, 'config.json')
    writeFileSync(path, JSON.stringify({ version: 2, executor: 'opencode', instances: [{ name: 'yoda', coreUrl: 'https://core.example.invalid/api', token: TOKEN }] }))
    const json = JSON.stringify([{ id: 'opencode', name: 'OpenCode', connections: [{ type: 'credential', id: 'cred_1', label: 'API key', method: 'key' }] }])
    const run = (cmd: string, args: string[]): RunResult => {
      if (args[0] === '--version') return { status: 0, stdout: cmd === 'opencode' ? 'opencode v2.6.7\n' : `${cmd} 1.2.3\n`, stderr: '' }
      if (cmd === 'opencode' && args[0] === 'auth' && args.includes('--format')) return { status: 0, stdout: json, stderr: '' }
      if (cmd === 'codex' && args[0] === 'login') return { status: 1, stdout: '', stderr: '' }
      return { status: 0, stdout: 'signed in\n', stderr: '' }
    }
    const status = await gatherTuiStatus({
      env: { YODA_RUNNER_CONFIG: path },
      input: process.stdin,
      output: process.stdout,
      version: '1.117.12',
      run,
      doctor: async () => [ok('config')],
      serviceState: () => ({ installed: false, running: false, detail: 'not installed' }),
    })
    expect(status.agents.find((a) => a.agent === 'opencode')).toMatchObject({ installed: true, version: 'opencode v2.6.7', signedIn: true })
    expect(formatTuiStatus(status).join('\n')).toContain('> opencode  CLI opencode v2.6.7 · signed in')
  })

  it('reports config errors and doctor failures without throwing', async () => {
    const path = join(tmp.dir, 'bad.json')
    writeFileSync(path, JSON.stringify({ version: 2, executor: 'bogus', instances: [{ name: 'yoda', coreUrl: 'https://core.example.invalid/api', token: TOKEN }] }))
    const status = await gatherTuiStatus({
      env: { YODA_RUNNER_CONFIG: path },
      input: process.stdin,
      output: process.stdout,
      run: () => ({ status: 0, stdout: 'ok', stderr: '' }),
      doctor: async () => {
        throw new Error('doctor unavailable')
      },
      serviceState: () => ({ installed: false, running: false, detail: 'not installed' }),
    })
    expect(status.configError).toMatch(/invalid runner config/)
    expect(status.doctorError).toContain('doctor unavailable')
    expect(formatTuiStatus(status).join('\n')).toContain('Doctor: doctor unavailable')
  })

  it('serviceState reads the unit/plist and asks systemd/launchctl whether it is active', async () => {
    const { serviceState } = await import('../src/service.js')
    const home = join(tmp.dir, 'home')
    expect(serviceState({ platform: 'linux', env: {}, home })).toEqual({ installed: false, running: false, detail: 'not installed' })
    mkdirSync(join(home, '.config', 'systemd', 'user'), { recursive: true })
    writeFileSync(unitPath(home), '')
    const active = serviceState({ platform: 'linux', env: {}, home, run: (cmd, args) => ({ status: args.includes('is-active') ? 0 : 1, stdout: 'active\n' }) })
    expect(active).toEqual({ installed: true, running: true, detail: 'running (systemd --user)' })
    const inactive = serviceState({ platform: 'linux', env: {}, home, run: () => ({ status: 3, stdout: 'inactive\n' }) })
    expect(inactive).toEqual({ installed: true, running: false, detail: 'installed, not running (inactive)' })
    expect(serviceState({ platform: 'win32', env: {}, home }).detail).toContain('no background service')
  })
})

describe('runTui terminal runtime', () => {
  function fakeTty() {
    const setRawMode = vi.fn()
    const input = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode: (b: boolean) => void; resume: () => void; pause: () => void }
    input.isTTY = true
    input.setRawMode = setRawMode
    input.resume = vi.fn()
    input.pause = vi.fn()
    const output = new PassThrough() as PassThrough & { isTTY?: boolean }
    output.isTTY = true
    let text = ''
    output.on('data', (d) => (text += String(d)))
    return { input, output, setRawMode, text: () => text }
  }

  async function waitFor(cond: () => boolean, ms = 1000) {
    const until = Date.now() + ms
    while (!cond()) {
      if (Date.now() > until) throw new Error('timed out waiting for TUI output')
      await new Promise((r) => setTimeout(r, 5))
    }
  }

  it('non-TTY falls back to usage and exits 1 without raw mode or hanging', async () => {
    const input = new PassThrough() as PassThrough & { isTTY?: boolean }
    const output = new PassThrough() as PassThrough & { isTTY?: boolean }
    let text = ''
    output.on('data', (d) => (text += String(d)))
    const gather = vi.fn(async () => sampleStatus())
    expect(await runTui({ env: {}, input: input as unknown as NodeJS.ReadStream, output: output as unknown as NodeJS.WriteStream, gather })).toBe(1)
    expect(text).toContain(TUI_USAGE)
    expect(gather).not.toHaveBeenCalled()
  })

  it('renders, navigates, runs doctor and restart actions, restores raw mode and exits on q', async () => {
    const t = fakeTty()
    const gather = vi.fn(async () => sampleStatus())
    const doctor = vi.fn(async () => [ok('config'), ok('git')])
    const restart = vi.fn(() => 0)
    const before = process.listenerCount('SIGINT')
    const p = runTui({
      env: {},
      input: t.input as unknown as NodeJS.ReadStream,
      output: t.output as unknown as NodeJS.WriteStream,
      gather,
      doctor,
      restartService: restart,
      switch: async () => 0,
    })
    await waitFor(() => t.text().includes('Yoda runner 1.117.3'))
    expect(t.setRawMode).toHaveBeenCalledWith(true)

    // 3 = Run doctor
    t.input.emit('keypress', '3', { name: '3' })
    await waitFor(() => t.text().includes('All checks passed'))
    expect(doctor).toHaveBeenCalledTimes(1)
    expect(t.text()).toContain('Doctor')
    // Esc back to menu
    t.input.emit('keypress', '', { name: 'escape' })
    await waitFor(() => t.text().includes('> 3. Run doctor') || t.text().includes('Yoda runner 1.117.3'))
    // 4 = Restart service
    t.input.emit('keypress', '4', { name: '4' })
    await waitFor(() => t.text().includes('restarted the background service'))
    expect(restart).toHaveBeenCalledTimes(1)
    expect(gather).toHaveBeenCalledTimes(2)
    t.input.emit('keypress', '', { name: 'escape' })
    // 8 = Exit
    t.input.emit('keypress', '8', { name: '8' })
    expect(await p).toBe(0)
    expect(t.setRawMode.mock.calls.map((c) => c[0])).toEqual([true, false])
    expect(t.text()).toContain('\u001b[?25h')
    expect(process.listenerCount('SIGINT')).toBe(before)
  })

  it('turns the setup scan on (config and service) and off again, and scans this host without sending', async () => {
    const path = join(tmp.dir, 'config.json')
    writeFileSync(path, JSON.stringify({ version: 2, instances: [{ name: 'yoda', coreUrl: 'https://core.example.invalid/api', token: TOKEN }] }))
    const home = join(tmp.dir, 'home')
    mkdirSync(join(home, '.claude', 'skills', 'my-skill'), { recursive: true })
    writeFileSync(join(home, '.claude', 'skills', 'my-skill', 'SKILL.md'), '---\nname: my-skill\n---\nSKILL-TEXT')
    const saved = () => (JSON.parse(readFileSync(path, 'utf8')) as { allowSetupScan?: boolean }).allowSetupScan
    const t = fakeTty()
    const restart = vi.fn(() => 0)
    const p = runTui({
      env: { YODA_RUNNER_CONFIG: path, HOME: home },
      input: t.input as unknown as NodeJS.ReadStream,
      output: t.output as unknown as NodeJS.WriteStream,
      gather: async () => sampleStatus({ setupScan: saved() ?? false }),
      restartService: restart,
    })
    const back = async (menu: string) => {
      const from = t.text().length
      t.input.emit('keypress', '', { name: 'escape' })
      await waitFor(() => t.text().slice(from).includes(menu))
    }
    await waitFor(() => t.text().includes('5. Setup scan: off (turn on)'))
    t.input.emit('keypress', '6', { name: '6' })
    await waitFor(() => t.text().includes('1 item(s): skill 1'))
    expect(t.text()).toContain('Nothing was sent')
    expect(t.text()).toContain('An admin cannot import from here yet')
    expect(t.text()).not.toContain('SKILL-TEXT')
    await back('5. Setup scan: off (turn on)')
    t.input.emit('keypress', '5', { name: '5' })
    await waitFor(() => t.text().includes('setup scan turned on') && t.text().includes('restarted the background service'))
    expect(saved()).toBe(true)
    await back('5. Setup scan: on (turn off)')
    t.input.emit('keypress', '5', { name: '5' })
    await waitFor(() => t.text().includes('setup scan turned off'))
    expect(saved()).toBe(false)
    expect(restart).toHaveBeenCalledTimes(2)
    expect(t.text()).not.toContain(TOKEN)
    t.input.emit('keypress', 'q', { name: 'q' })
    expect(await p).toBe(0)
  })

  it('never turns the setup scan on when the config could not be read', async () => {
    const path = join(tmp.dir, 'config.json')
    const text = JSON.stringify({ version: 2, allowSetupScan: 'no', instances: [{ name: 'yoda', coreUrl: 'https://core.example.invalid/api', token: TOKEN }] })
    writeFileSync(path, text)
    const t = fakeTty()
    const restart = vi.fn(() => 0)
    const p = runTui({
      env: { YODA_RUNNER_CONFIG: path },
      input: t.input as unknown as NodeJS.ReadStream,
      output: t.output as unknown as NodeJS.WriteStream,
      gather: async () => sampleStatus({ setupScan: null, configError: 'invalid runner config: allowSetupScan' }),
      restartService: restart,
    })
    await waitFor(() => t.text().includes('Setup scan: not configured'))
    t.input.emit('keypress', '5', { name: '5' })
    await waitFor(() => t.text().includes('yoda-runner: invalid runner config: allowSetupScan'))
    expect(readFileSync(path, 'utf8')).toBe(text)
    expect(restart).not.toHaveBeenCalled()
    t.input.emit('keypress', 'q', { name: 'q' })
    expect(await p).toBe(0)
  })

  it('switch action calls the agent switch without prompting and shows its result', async () => {
    const t = fakeTty()
    const switchFn = vi.fn(async (agent, deps) => {
      deps.say(`switched to ${agent}`)
      deps.out('All checks passed')
      return 0
    })
    const p = runTui({
      env: {},
      input: t.input as unknown as NodeJS.ReadStream,
      output: t.output as unknown as NodeJS.WriteStream,
      gather: async () => sampleStatus(),
      doctor: async () => [ok('config')],
      switch: switchFn,
    })
    await waitFor(() => t.text().includes('Yoda runner 1.117.3'))
    t.input.emit('keypress', '1', { name: '1' })
    await waitFor(() => t.text().includes('Switch coding agent (current: codex)'))
    t.input.emit('keypress', '3', { name: '3' })
    await waitFor(() => t.text().includes('switched to opencode'))
    expect(switchFn).toHaveBeenCalledTimes(1)
    expect(switchFn.mock.calls[0]![0]).toBe('opencode')
    expect(switchFn.mock.calls[0]![1]).not.toHaveProperty('prompter')
    expect(switchFn.mock.calls[0]![1].serviceInstalled).toEqual(expect.any(Function))
    t.input.emit('keypress', '', { name: 'escape' })
    await waitFor(() => t.text().includes('Yoda runner 1.117.3'))
    t.input.emit('keypress', 'q', { name: 'q' })
    expect(await p).toBe(0)
  })

  it('Ctrl+C exits at once even while an action is pending, restoring the terminal', async () => {
    const t = fakeTty()
    let resolveSwitch!: (code: number) => void
    const switchFn = vi.fn(
      () =>
        new Promise<number>((r) => {
          resolveSwitch = r
        }),
    )
    const p = runTui({
      env: {},
      input: t.input as unknown as NodeJS.ReadStream,
      output: t.output as unknown as NodeJS.WriteStream,
      gather: async () => sampleStatus(),
      doctor: async () => [ok('config')],
      switch: switchFn,
    })
    await waitFor(() => t.text().includes('Yoda runner 1.117.3'))
    t.input.emit('keypress', '1', { name: '1' })
    await waitFor(() => t.text().includes('Switch coding agent'))
    t.input.emit('keypress', '2', { name: '2' })
    await waitFor(() => switchFn.mock.calls.length === 1)
    expect(t.text()).toContain('working…')
    t.input.emit('keypress', '\u0003', { name: 'c', ctrl: true })
    expect(await p).toBe(0)
    expect(t.setRawMode.mock.calls.map((c) => c[0])).toEqual([true, false])
    resolveSwitch(0)
    await new Promise((r) => setTimeout(r, 10))
  })
})
