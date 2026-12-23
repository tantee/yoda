import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agentGuidance, handleAgent, statusFromChecks, switchAgent, type AgentDeps } from '../src/agent.js'
import { AGENT_INSTALL } from '../src/agent-info.js'
import { runCommand } from '../src/commands.js'
import { agentChecks, type Check, type DoctorDeps, type RunResult } from '../src/doctor.js'
import { defaultsPrompter, linePrompter, type Prompter } from '../src/prompt-io.js'
import { systemdUnit, unitPath } from '../src/service.js'
import { tempDir, TOKEN } from './helpers.js'

let tmp: ReturnType<typeof tempDir>
let configPath: string
let out: string[]
let said: string[]

beforeEach(() => {
  tmp = tempDir('yoda-runner-agent-')
  configPath = join(tmp.dir, 'config.json')
  out = []
  said = []
})
afterEach(() => tmp.remove())

function writeConfig(over: Record<string, unknown> = {}, instance: Record<string, unknown> = {}) {
  const file = {
    version: 2,
    executor: 'claude',
    maxTurnsMinutes: 45,
    extraArgs: ['--model', 'sonnet'],
    codexHome: join(tmp.dir, 'codex-home'),
    agentTools: { python: ['sandbox'] },
    permissionMode: 'acceptEdits',
    instances: [
      {
        name: 'yoda',
        coreUrl: 'https://core.example.invalid/api',
        token: TOKEN,
        repos: { 'gitlab.example.invalid/group/app': { cloneUrl: 'https://gitlab.example.invalid/group/app.git' } },
        maxConcurrent: 1,
        pollSeconds: 30,
        ...instance,
      },
    ],
    ...over,
  }
  writeFileSync(configPath, `${JSON.stringify(file, null, 2)}\n`)
  chmodSync(configPath, 0o600)
  return file
}

/** A fake CLI runner: which agents' CLIs exist, their versions, and whether their login checks pass. */
function cliRun(o: { missing?: string[]; signedOut?: string[]; versions?: Record<string, string> } = {}): NonNullable<DoctorDeps['run']> {
  return (cmd: string, args: string[]): RunResult => {
    if (args[0] === '--version') {
      if (o.missing?.includes(cmd)) return { status: 127, stdout: '', stderr: 'not found' }
      const version = o.versions?.[cmd] ?? ({ claude: '2.1.332 (Claude Code)', codex: 'codex-cli 0.179.0', opencode: '1.2.26' } as Record<string, string>)[cmd] ?? '1.0.0'
      return { status: 0, stdout: `${version}\n`, stderr: '' }
    }
    if (cmd === 'claude' && args[0] === 'auth') return { status: o.signedOut?.includes('claude') ? 1 : 0, stdout: o.signedOut?.includes('claude') ? '' : 'logged in', stderr: '' }
    if (cmd === 'codex' && args[0] === 'login') return { status: o.signedOut?.includes('codex') ? 1 : 0, stdout: o.signedOut?.includes('codex') ? '' : 'logged in', stderr: '' }
    if (cmd === 'opencode' && args[0] === 'auth') {
      if (args.includes('--format')) {
        const empty = o.signedOut?.includes('opencode')
        return {
          status: 0,
          stdout: JSON.stringify(empty ? [] : [{ id: 'opencode', name: 'OpenCode', connections: [{ type: 'credential', id: 'cred_1', label: 'API key', method: 'key' }] }]),
          stderr: '',
        }
      }
      return { status: 0, stdout: o.signedOut?.includes('opencode') ? '0 credentials\n' : '2 credentials\n', stderr: '' }
    }
    return { status: 0, stdout: 'ok\n', stderr: '' }
  }
}

function answers(lines: string[]): Prompter {
  const input = new PassThrough()
  input.end(lines.map((l) => `${l}\n`).join(''))
  return linePrompter(input, new PassThrough())
}

const okCheck = (what = 'config'): Check => ({ level: 'ok', what, detail: 'ok' })
const failCheck = (what = 'codex CLI'): Check => ({ level: 'fail', what, detail: 'not installed' })

function deps(extra: Partial<AgentDeps> = {}): AgentDeps {
  return {
    env: { YODA_RUNNER_CONFIG: configPath },
    out: (l) => void out.push(l),
    say: (l) => void said.push(l),
    prompter: defaultsPrompter(),
    run: cliRun(),
    doctor: vi.fn(async () => [okCheck()]),
    serviceInstalled: () => false,
    restartService: vi.fn(() => 0),
    install: vi.fn(() => true),
    ...extra,
  }
}

describe('agent status and guidance', () => {
  it('reports each CLI (version or missing) and its sign-in from doctor checks', () => {
    const cfg = { workRoot: tmp.dir, codexHome: join(tmp.dir, 'codex-home') }
    const env = { YODA_RUNNER_CONFIG: configPath }
    const checks = agentChecks('codex', cfg, env, cliRun({ missing: ['opencode'], signedOut: ['codex'] }))
    const status = statusFromChecks('codex', checks)
    expect(status).toMatchObject({ agent: 'codex', installed: true, version: 'codex-cli 0.179.0', signedIn: false })
    const missing = statusFromChecks('opencode', agentChecks('opencode', cfg, env, cliRun({ missing: ['opencode'] })))
    expect(missing).toMatchObject({ agent: 'opencode', installed: false, version: null, signedIn: false })
  })

  it('gives exact pinned install and sign-in guidance for each agent', () => {
    const claude = agentGuidance('claude').join('\n')
    expect(claude).toContain('@anthropic-ai/claude-code@2.1.332')
    expect(claude).toContain('install-runner.sh --executor claude')
    expect(claude).toContain('claude (then /login)')
    expect(claude).toContain('ANTHROPIC_API_KEY')
    const codex = agentGuidance('codex', { codexHome: '/home/runner/.config/yoda-runner/codex-home' }).join('\n')
    expect(codex).toContain('@openai/codex@0.179.0')
    expect(codex).toContain('install-runner.sh --executor codex')
    expect(codex).toContain('CODEX_HOME=/home/runner/.config/yoda-runner/codex-home codex login')
    expect(codex).toContain('CODEX_API_KEY')
    const opencode = agentGuidance('opencode').join('\n')
    expect(opencode).toContain('opencode-ai@1.2.26')
    expect(opencode).toContain('install-runner.sh --executor opencode')
    expect(opencode).toContain('opencode auth login')
    expect(opencode).toContain('ANTHROPIC_API_KEY')
    expect(AGENT_INSTALL.claude).toContain('@anthropic-ai/claude-code@2.1.332')
    expect(AGENT_INSTALL.codex).toContain('@openai/codex@0.179.0')
    expect(AGENT_INSTALL.opencode).toContain('opencode-ai@1.2.26')
  })

  it('doctor hints to switch agents on missing CLI and sign-in warnings', () => {
    const cfg = { workRoot: tmp.dir, codexHome: join(tmp.dir, 'codex-home') }
    const missing = agentChecks('codex', cfg, {}, cliRun({ missing: ['codex'] }))[0]!
    expect(missing.level).toBe('fail')
    expect(missing.detail).toContain('@openai/codex@0.179.0')
    expect(missing.detail).toContain('switch with yoda-runner agent')
    const signedOut = agentChecks('claude', cfg, {}, cliRun({ signedOut: ['claude'] })).find((c) => c.what === 'claude login')!
    expect(signedOut.level).toBe('warn')
    expect(signedOut.detail).toContain('switch with yoda-runner agent')
  })

  it('shows OpenCode v2.6.7 as signed in and advises the pinned version without failing', () => {
    const cfg = { workRoot: tmp.dir, codexHome: join(tmp.dir, 'codex-home') }
    const json = JSON.stringify([{ id: 'opencode', name: 'OpenCode', connections: [{ type: 'credential', id: 'cred_1', label: 'API key', method: 'key' }] }])
    const run: NonNullable<DoctorDeps['run']> = (cmd, args) => {
      if (cmd === 'opencode' && args[0] === '--version') return { status: 0, stdout: 'opencode v2.6.7\n', stderr: '' }
      if (cmd === 'opencode' && args[0] === 'auth' && args.includes('--format')) return { status: 0, stdout: json, stderr: '' }
      return { status: 0, stdout: '', stderr: '' }
    }
    const checks = agentChecks('opencode', cfg, {}, run)
    expect(checks.find((c) => c.what === 'opencode login')).toMatchObject({ level: 'ok', detail: expect.stringContaining('signed in') })
    expect(checks.find((c) => c.what === 'opencode version')).toMatchObject({
      level: 'warn',
      detail: expect.stringContaining('opencode-ai@1.2.26'),
    })
    expect(checks.filter((c) => c.level === 'fail')).toEqual([])
    expect(statusFromChecks('opencode', checks)).toMatchObject({ installed: true, version: 'opencode v2.6.7', signedIn: true })
    expect(agentGuidance('opencode', {}, statusFromChecks('opencode', checks)).join('\n')).toContain('opencode-ai@1.2.26')
  })
})

describe('yoda-runner agent switch', () => {
  it('switches executor in the runner config, keeps everything else and writes 0600 atomically', async () => {
    const before = writeConfig()
    const doctor = vi.fn(async (_deps: DoctorDeps) => [okCheck()])
    const restart = vi.fn(() => 0)
    const install = vi.fn(() => true)
    const d = deps({ doctor, serviceInstalled: () => true, restartService: restart, install })
    expect(await handleAgent(['codex'], d)).toBe(0)
    const saved = JSON.parse(readFileSync(configPath, 'utf8'))
    expect(saved).toEqual({ ...before, executor: 'codex' })
    expect(existsSync(configPath)).toBe(true)
    if (process.platform !== 'win32') expect(statSync(configPath).mode & 0o777).toBe(0o600)
    expect(install).not.toHaveBeenCalled()
    expect(restart).toHaveBeenCalledTimes(1)
    expect(doctor).toHaveBeenCalledTimes(1)
    expect(doctor.mock.calls[0]![0]).toMatchObject({ env: d.env, run: d.run })
    const text = said.join('\n')
    expect(text).toContain('coding agent: claude -> codex')
    expect(text).toContain(`CODEX_HOME=${join(tmp.dir, 'codex-home')} codex login`)
    expect(text).toContain('restarted the background service')
    expect(out.join('\n')).toContain('All checks passed')
  })

  it('keeps the file untouched when the agent is already selected', async () => {
    writeConfig({ executor: 'claude' })
    const raw = readFileSync(configPath, 'utf8')
    const d = deps()
    expect(await handleAgent(['claude'], d)).toBe(0)
    expect(readFileSync(configPath, 'utf8')).toBe(raw)
    expect(said.join('\n')).toContain('coding agent is already claude')
    expect(out.join('\n')).toContain('All checks passed')
  })

  it('refuses an unknown agent and a runner that is not configured yet', async () => {
    writeConfig()
    const raw = readFileSync(configPath, 'utf8')
    expect(await handleAgent(['fake'], deps())).toBe(1)
    expect(said.join('\n')).toContain('"fake" is not a coding agent')
    expect(readFileSync(configPath, 'utf8')).toBe(raw)

    said = []
    writeFileSync(configPath, JSON.stringify({ version: 2, executor: 'claude', instances: [] }))
    const empty = readFileSync(configPath, 'utf8')
    expect(await handleAgent(['codex'], deps())).toBe(1)
    expect(said.join('\n')).toContain('no Yoda instance configured')
    expect(said.join('\n')).toContain('yoda-runner setup')
    expect(readFileSync(configPath, 'utf8')).toBe(empty)

    said = []
    const missingPath = join(tmp.dir, 'missing.json')
    expect(await handleAgent(['codex'], deps({ env: { YODA_RUNNER_CONFIG: missingPath } }))).toBe(1)
    expect(said.join('\n')).toContain('no Yoda instance configured')
    expect(existsSync(missingPath)).toBe(false)
  })

  it('validates the config against the schema and leaves a bad file unchanged', async () => {
    writeConfig({ maxTurnsMinutes: 0 })
    const raw = readFileSync(configPath, 'utf8')
    const d = deps()
    expect(await handleAgent(['codex'], d)).toBe(1)
    expect(said.join('\n')).toMatch(/maxTurnsMinutes/)
    expect(readFileSync(configPath, 'utf8')).toBe(raw)
    expect(out.join('\n')).toBe('')
    expect(d.doctor).not.toHaveBeenCalled()
  })

  it('missing CLI: prints pinned install instructions, does not install without a terminal, restarts service and reports doctor', async () => {
    writeConfig()
    const restart = vi.fn(() => 0)
    const install = vi.fn(() => true)
    const doctor = vi.fn(async () => [failCheck()])
    expect(
      await switchAgent('codex', deps({ run: cliRun({ missing: ['codex'] }), serviceInstalled: () => true, restartService: restart, install, doctor })),
    ).toBe(1)
    const text = said.join('\n')
    expect(text).toContain('the codex CLI is not installed')
    expect(text).toContain('@openai/codex@0.179.0')
    expect(text).toContain('install-runner.sh --executor codex')
    expect(text).toContain(`CODEX_HOME=${join(tmp.dir, 'codex-home')} codex login`)
    expect(install).not.toHaveBeenCalled()
    expect(restart).toHaveBeenCalledTimes(1)
    expect(out.join('\n')).toContain('1 problem(s) to fix')
    expect(JSON.parse(readFileSync(configPath, 'utf8')).executor).toBe('codex')
  })

  it('interactive missing CLI: default no does not install; yes runs the injected installer and rechecks', async () => {
    writeConfig()
    const install = vi.fn(() => true)
    const no = await switchAgent(
      'opencode',
      deps({ run: cliRun({ missing: ['opencode'] }), prompter: answers(['n']), install, doctor: vi.fn(async () => [okCheck()]) }),
    )
    expect(no).toBe(0)
    expect(install).not.toHaveBeenCalled()
    expect(said.join('\n')).toContain('opencode-ai@1.2.26')

    said = []
    let installed = false
    const run = (cmd: string, args: string[]): RunResult => {
      if (!installed && cmd === 'opencode' && args[0] === '--version') return { status: 127, stdout: '', stderr: 'not found' }
      return cliRun()(cmd, args)
    }
    const yesInstall = vi.fn(() => {
      installed = true
      return true
    })
    const yes = await switchAgent(
      'opencode',
      deps({ run, prompter: answers(['y']), install: yesInstall, doctor: vi.fn(async () => [okCheck()]) }),
    )
    expect(yes).toBe(0)
    expect(yesInstall).toHaveBeenCalledWith('opencode', { YODA_RUNNER_CONFIG: configPath }, expect.any(String))
    expect(said.join('\n')).toContain('installing opencode-ai@1.2.26')
    expect(said.join('\n')).toContain('installed opencode-ai@1.2.26')
    expect(said.join('\n')).toContain('opencode auth login')
  })

  it('failed interactive install tells the user to install it themselves', async () => {
    writeConfig()
    const install = vi.fn(() => false)
    const code = await switchAgent(
      'codex',
      deps({ run: cliRun({ missing: ['codex'] }), prompter: answers(['y']), install, doctor: vi.fn(async () => [failCheck()]) }),
    )
    expect(code).toBe(1)
    expect(install).toHaveBeenCalledTimes(1)
    expect(said.join('\n')).toContain('the install failed')
    expect(said.join('\n')).toContain('@openai/codex@0.179.0')
  })

  it('restarts only an installed background service (detected from the unit/plist on disk)', async () => {
    writeConfig()
    const restart = vi.fn(() => 0)
    const home = join(tmp.dir, 'home')
    mkdirSync(dirname(unitPath(home)), { recursive: true })
    writeFileSync(unitPath(home), systemdUnit({ node: '/usr/bin/node', script: '/x/yoda-runner.mjs', path: '/usr/bin:/bin', home }))
    expect(
      await switchAgent('codex', deps({ serviceInstalled: undefined, platform: 'linux', home, restartService: restart })),
    ).toBe(0)
    expect(restart).toHaveBeenCalledTimes(1)

    const noRestart = vi.fn(() => 0)
    expect(
      await switchAgent('claude', deps({ serviceInstalled: undefined, platform: 'linux', home: join(tmp.dir, 'empty'), restartService: noRestart })),
    ).toBe(0)
    expect(noRestart).not.toHaveBeenCalled()
  })
})

describe('yoda-runner agent (interactive and non-interactive)', () => {
  it('with no argument, non-interactive shows current agent and every CLI/sign-in, then hints, without changing config', async () => {
    writeConfig({ executor: 'codex' })
    const raw = readFileSync(configPath, 'utf8')
    const restart = vi.fn(() => 0)
    const doctor = vi.fn(async () => [okCheck()])
    const code = await handleAgent(
      [],
      deps({ run: cliRun({ missing: ['opencode'], signedOut: ['codex'] }), prompter: defaultsPrompter(), restartService: restart, doctor }),
    )
    expect(code).toBe(1)
    const text = out.join('\n')
    expect(text).toContain('Current coding agent: codex')
    expect(text).toContain('1) claude')
    expect(text).toContain('2) codex')
    expect(text).toContain('3) opencode')
    expect(text).toContain('2.1.332 (Claude Code)')
    expect(text).toContain('not installed')
    expect(text).toContain('not signed in')
    expect(said.join('\n')).toContain('no terminal to choose an agent')
    expect(said.join('\n')).toContain('yoda-runner agent <claude|codex|opencode>')
    expect(restart).not.toHaveBeenCalled()
    expect(doctor).not.toHaveBeenCalled()
    expect(readFileSync(configPath, 'utf8')).toBe(raw)
  })

  it('with no argument on a terminal lists statuses and lets the user pick by number or name', async () => {
    writeConfig()
    const doctor = vi.fn(async () => [okCheck()])
    const code = await handleAgent([], deps({ prompter: answers(['nope', '2']), doctor }))
    expect(code).toBe(0)
    expect(said.join('\n')).toContain('answer 1, 2, 3 or claude, codex, opencode')
    expect(said.join('\n')).toContain('coding agent: claude -> codex')
    expect(JSON.parse(readFileSync(configPath, 'utf8')).executor).toBe('codex')
    expect(doctor).toHaveBeenCalledTimes(1)
  })
})

describe('runCommand wiring', () => {
  it('routes agent, agent --help, tui without a terminal and bare non-TTY usage', async () => {
    writeConfig()
    let stdout = ''
    let stderr = ''
    const io = () => ({ env: { YODA_RUNNER_CONFIG: configPath }, stdout: (s: string) => void (stdout += s), stderr: (s: string) => void (stderr += s), tty: false })
    const agent = { run: cliRun(), doctor: async () => [okCheck()], serviceInstalled: () => false }
    expect(await runCommand(['agent', 'too', 'many'], io())).toBe(1)
    expect(stderr).toContain('usage: yoda-runner agent')

    stdout = ''
    stderr = ''
    expect(await runCommand(['agent', '--help'], io())).toBe(0)
    expect(stderr).toContain('usage: yoda-runner agent')

    stdout = ''
    stderr = ''
    expect(await runCommand(['agent', 'codex'], { ...io(), agent })).toBe(0)
    expect(stdout).toContain('All checks passed')
    expect(stderr).toContain('coding agent: claude -> codex')
    expect(JSON.parse(readFileSync(configPath, 'utf8')).executor).toBe('codex')

    stdout = ''
    stderr = ''
    expect(await runCommand(['tui'], io())).toBe(1)
    expect(stderr).toContain('usage: yoda-runner tui')

    stdout = ''
    stderr = ''
    expect(await runCommand([], io())).toBe(0)
    expect(stderr).toContain('agent [claude|codex|opencode]')
    expect(stderr).toContain('tui')
  })
})
