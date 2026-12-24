import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Fetch } from '../src/api.js'
import { formatChecks, runDoctor, type RunResult } from '../src/doctor.js'
import { launchdPlist, runService, systemdUnit, unitPath, type ServiceSpec } from '../src/service.js'
import { tempDir, TOKEN } from './helpers.js'

let tmp: ReturnType<typeof tempDir>
beforeEach(() => {
  tmp = tempDir()
})
afterEach(() => tmp.remove())

const RUNNER = { id: '00000000-0000-4000-8000-0000000000d1', name: 'laptop', kind: 'dev-machine', accountType: 'org-plan', capabilities: ['code-change'], mode: 'unattended', maxConcurrent: 1 }

function infoFetch(skewMs: number): Fetch {
  return async (input, init) => {
    const auth = (init?.headers as Record<string, string>).authorization
    if (String(input).includes('bad.example.invalid') || auth !== `Bearer ${TOKEN}`) return new Response('{"error":"unauthorized"}', { status: 401 })
    return new Response(
      JSON.stringify({ runner: RUNNER, repos: [{ path: 'g/app', host: 'git.invalid', webUrl: 'https://git.invalid/g/app', cloneUrl: 'https://git.invalid/g/app.git', projects: ['P'] }], serverTime: new Date(Date.now() + skewMs).toISOString() }),
      { status: 200 },
    )
  }
}

const noConfig = async (): Promise<[string, string][]> => []

const runner =
  (fail: string[] = []) =>
  (cmd: string, args: string[]): RunResult => {
    const line = [cmd, ...args].join(' ')
    if (fail.some((f) => line.includes(f))) return { status: 1, stdout: '', stderr: 'fatal: could not read Username' }
    return { status: 0, stdout: line.startsWith('claude --version') ? '2.1.332 (Claude Code)\n' : 'ok\n', stderr: '' }
  }

describe('doctor', () => {
  const write = (instances: unknown[]) => {
    const path = join(tmp.dir, 'config.json')
    writeFileSync(path, JSON.stringify({ version: 2, executor: 'claude', instances }))
    return { YODA_RUNNER_CONFIG: path }
  }

  it('passes a healthy setup: config, git, executor and login, token, clock, repos', async () => {
    const env = write([{ name: 'a', coreUrl: 'https://a.example.invalid/api', token: TOKEN, repos: { 'g/app': { cloneUrl: 'https://git.invalid/g/app.git' } } }])
    const checks = await runDoctor({ env, fetch: infoFetch(2_000), run: runner(), gitConfig: noConfig })
    expect(checks.filter((c) => c.level !== 'ok')).toEqual([])
    const text = formatChecks(checks)
    expect(text).toContain('claude CLI: 2.1.332')
    expect(text).toContain('[a] token: https://a.example.invalid/api: runner "laptop"')
    expect(text).toContain('[a] clock: within 2 s of core')
    expect(text).toContain('time limit: an agent is stopped after 60 min without output (idleMinutes), and after 480 min in any case (maxTurnsMinutes)')
    // Off is the default: said with how to turn it on, not a warning.
    expect(text).toContain('ok    allowSetupScan: off — enable with yoda-runner baseline allow on')
    writeFileSync(env.YODA_RUNNER_CONFIG, JSON.stringify({ ...JSON.parse(readFileSync(env.YODA_RUNNER_CONFIG, 'utf8')), allowSetupScan: true }))
    const on = await runDoctor({ env, fetch: infoFetch(2_000), run: runner(), gitConfig: noConfig })
    expect(on.find((c) => c.what === 'allowSetupScan')).toMatchObject({ level: 'ok', detail: expect.stringMatching(/^on: /) })
    expect(text).not.toContain(TOKEN)
  })

  it('1.117.0: checks Codex in the runner\'s own Codex home, and OpenCode\'s sign-in, with no experimental warning', async () => {
    const codexHome = join(tmp.dir, 'codex-home')
    const path = join(tmp.dir, 'config.json')
    const inst = [{ name: 'a', coreUrl: 'https://a.example.invalid/api', token: TOKEN, repos: { 'g/app': { cloneUrl: 'https://git.invalid/g/app.git' } } }]
    writeFileSync(path, JSON.stringify({ version: 2, executor: 'codex', codexHome, instances: inst }))
    const seen: { args: string[]; env?: NodeJS.ProcessEnv }[] = []
    const run = (cmd: string, args: string[], o?: { env?: NodeJS.ProcessEnv }): RunResult => {
      seen.push({ args: [cmd, ...args], env: o?.env })
      if (cmd === 'opencode' && args[0] === 'auth') return { status: 0, stdout: '\u001b[0m└  1 credentials\n', stderr: '' }
      return { status: 0, stdout: 'ok\n', stderr: '' }
    }
    let checks = await runDoctor({ env: { YODA_RUNNER_CONFIG: path }, fetch: infoFetch(0), run, gitConfig: noConfig })
    expect(checks.filter((c) => c.level !== 'ok')).toEqual([])
    expect(checks.find((c) => c.what === 'codex home')?.detail).toBe(codexHome)
    expect(seen.find((x) => x.args.join(' ') === 'codex login status')?.env?.CODEX_HOME).toBe(codexHome)
    // Settings of the user's in that home fail the check (Codex would run its hooks.json).
    mkdirSync(codexHome, { recursive: true })
    writeFileSync(join(codexHome, 'hooks.json'), '{}')
    checks = await runDoctor({ env: { YODA_RUNNER_CONFIG: path }, fetch: infoFetch(0), run, gitConfig: noConfig })
    expect(checks.find((c) => c.what === 'codex home')).toMatchObject({ level: 'fail', detail: expect.stringContaining('hooks.json') })

    writeFileSync(path, JSON.stringify({ version: 2, executor: 'opencode', instances: inst }))
    checks = await runDoctor({ env: { YODA_RUNNER_CONFIG: path }, fetch: infoFetch(0), run, gitConfig: noConfig })
    expect(checks.filter((c) => c.level !== 'ok')).toEqual([])
    expect(checks.find((c) => c.what === 'opencode login')?.detail).toContain('signed in')
    const none = (cmd: string, args: string[]): RunResult => (cmd === 'opencode' && args[0] === 'auth' ? { status: 0, stdout: '0 credentials\n', stderr: '' } : { status: 0, stdout: 'ok\n', stderr: '' })
    checks = await runDoctor({ env: { YODA_RUNNER_CONFIG: path }, fetch: infoFetch(0), run: none, gitConfig: noConfig })
    expect(checks.find((c) => c.what === 'opencode login')?.level).toBe('warn')
  })

  it('1.117.12: detects OpenCode v2.6.7 JSON sign-in; 1.117.19: it is the tested version', async () => {
    const path = join(tmp.dir, 'config.json')
    const inst = [{ name: 'a', coreUrl: 'https://a.example.invalid/api', token: TOKEN, repos: { 'g/app': { cloneUrl: 'https://git.invalid/g/app.git' } } }]
    writeFileSync(path, JSON.stringify({ version: 2, executor: 'opencode', instances: inst }))
    const seen: string[] = []
    const json = JSON.stringify([
      { id: 'opencode', name: 'OpenCode', connections: [{ type: 'credential', id: 'cred_1', label: 'poompis@yahoo.com', method: 'oauth' }] },
      { id: 'rama-ollama', name: 'Ramathibodi Ollama', connections: [] },
    ])
    const run = (cmd: string, args: string[]): RunResult => {
      seen.push([cmd, ...args].join(' '))
      if (cmd === 'opencode' && args[0] === '--version') return { status: 0, stdout: 'opencode v2.6.7\n', stderr: '' }
      if (cmd === 'opencode' && args[0] === 'auth' && args.includes('--format')) return { status: 0, stdout: json, stderr: '' }
      return { status: 0, stdout: 'ok\n', stderr: '' }
    }
    const checks = await runDoctor({ env: { YODA_RUNNER_CONFIG: path }, fetch: infoFetch(0), run, gitConfig: noConfig })
    expect(checks.filter((c) => c.level === 'fail')).toEqual([])
    expect(checks.find((c) => c.what === 'opencode login')).toMatchObject({ level: 'ok', detail: expect.stringContaining('signed in') })
    expect(checks.some((c) => c.what === 'opencode version')).toBe(false)
    expect(checks.filter((c) => c.level === 'warn' && c.what.startsWith('opencode'))).toEqual([])
    expect(formatChecks(checks)).not.toMatch(/warn\s+opencode/)
    expect(seen).toContain('opencode auth list --format json')
    expect(seen).not.toContain('opencode auth list')
    expect(formatChecks(checks)).not.toContain('poompis@yahoo.com')
  })

  it('fails a rejected token, clock skew, unreachable repos and a missing CLI; warns about an unlinked repo', async () => {
    const env = write([
      { name: 'a', coreUrl: 'https://a.example.invalid/api', token: TOKEN, repos: { 'g/app': { cloneUrl: 'https://git.invalid/g/app.git' }, 'g/other': { clonePath: '/nope' } } },
      { name: 'b', coreUrl: 'https://bad.example.invalid/api', token: TOKEN },
    ])
    const checks = await runDoctor({ env, fetch: infoFetch(-300_000), run: runner(['claude --version', 'ls-remote', '-C /nope']), gitConfig: noConfig })
    const fails = checks.filter((c) => c.level === 'fail').map((c) => c.what)
    expect(fails).toEqual(expect.arrayContaining(['claude CLI', '[a] clock', '[a] g/app', '[a] g/other', '[b] token']))
    expect(checks.find((c) => c.what === '[a] g/other' && c.level === 'warn')?.detail).toMatch(/not linked/)
    expect(checks.find((c) => c.what === '[b] repos')?.level).toBe('warn')
  })

  it('reaches each repo with the runner\'s credentialed git (config as read at start, no config files, no core token), and says how to add credentials', async () => {
    const env = { ...write([{ name: 'a', coreUrl: 'https://a.example.invalid/api', token: TOKEN, repos: { 'g/app': { cloneUrl: 'https://git.invalid/g/app.git' }, 'g/local': { clonePath: tmp.dir } } }]), YODA_RUNNER_TOKEN: TOKEN }
    const calls: { args: string[]; opts?: { cwd?: string; env?: NodeJS.ProcessEnv } }[] = []
    const run = (cmd: string, args: string[], opts?: { cwd?: string; env?: NodeJS.ProcessEnv }): RunResult => {
      calls.push({ args, opts })
      if (args.includes('ls-remote')) return { status: 128, stdout: '', stderr: "fatal: could not read Username for 'https://git.invalid': terminal prompts disabled\n" }
      if (args.includes('remote.origin.url')) return { status: 0, stdout: 'https://git.invalid/g/local.git\n', stderr: '' }
      return { status: 0, stdout: cmd === 'claude' ? '2.1.332 (Claude Code)\n' : 'ok\n', stderr: '' }
    }
    const checks = await runDoctor({ env, fetch: infoFetch(0), run, gitConfig: async () => [['credential.https://other.invalid.helper', 'osxkeychain']] })
    const lsRemote = calls.filter((c) => c.args.includes('ls-remote'))
    expect(lsRemote.map((c) => c.args.at(-1))).toEqual(['https://git.invalid/g/app.git', 'https://git.invalid/g/local.git'])
    for (const c of lsRemote) {
      expect(c.opts?.env).toMatchObject({ GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_KEY_0: 'credential.https://other.invalid.helper', GIT_TERMINAL_PROMPT: '0' })
      expect(c.opts?.env?.YODA_RUNNER_TOKEN).toBeUndefined()
      expect(c.opts?.cwd).toBeTruthy()
      expect(c.args).not.toContain('-C')
    }
    const app = checks.find((c) => c.what === '[a] g/app')!
    expect(app.level).toBe('fail')
    expect(app.detail).toMatch(/runner's git cannot reach https:\/\/git\.invalid\/g\/app\.git: fatal: could not read Username.*\(no git credentials for git\.invalid: configure a credential helper/)
    expect(checks.find((c) => c.what === '[a] g/local' && c.level === 'fail')?.detail).toMatch(/origin of .* \(https:\/\/git\.invalid\/g\/local\.git\)/)
    expect(formatChecks(checks)).not.toContain(TOKEN)
  })

  it('fails without any instance', async () => {
    const checks = await runDoctor({ env: { YODA_RUNNER_CONFIG: join(tmp.dir, 'none.json') }, run: runner(), gitConfig: noConfig })
    expect(checks.map((c) => c.level)).toEqual(['fail', 'fail'])
  })
})

describe('service', () => {
  const spec: ServiceSpec = { node: '/opt/node 22/bin/node', script: '/home/u/.local/lib/yoda-runner/yoda-runner.mjs', path: '/usr/bin:/bin', configPath: '/home/u/c "x".json', home: '' }

  it('renders a systemd user unit that quotes paths and does not restart what a restart cannot fix', () => {
    const unit = systemdUnit(spec)
    expect(unit).toContain('ExecStart="/opt/node 22/bin/node" "/home/u/.local/lib/yoda-runner/yoda-runner.mjs" start')
    expect(unit).toContain('Environment="PATH=/usr/bin:/bin"')
    expect(unit).toContain('Environment="YODA_RUNNER_CONFIG=/home/u/c \\"x\\".json"')
    expect(unit).toContain('RestartPreventExitStatus=1 2')
  })

  it('renders a launchd agent with escaped values and a log file', () => {
    const plist = launchdPlist({ ...spec, home: '/Users/u', configPath: '/Users/u/a&b.json' })
    expect(plist).toContain('<string>/opt/node 22/bin/node</string>')
    expect(plist).toContain('<string>/Users/u/a&amp;b.json</string>')
    expect(plist).toContain('<string>/Users/u/Library/Logs/yoda-runner.log</string>')
    expect(plist).toContain('<key>SuccessfulExit</key><false/>')
  })

  it('install writes the unit and enables it with systemctl --user; uninstall removes it', () => {
    const calls: string[] = []
    const run = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args].join(' '))
      return { status: 0, stdout: 'Linger=yes' }
    }
    const said: string[] = []
    const s = { ...spec, home: tmp.dir }
    expect(runService('install', [], { platform: 'linux', env: {}, say: (l) => void said.push(l), run, spec: s })).toBe(0)
    expect(readFileSync(unitPath(tmp.dir), 'utf8')).toBe(systemdUnit(s))
    expect(calls).toEqual(expect.arrayContaining(['systemctl --user daemon-reload', 'systemctl --user enable --now yoda-runner']))
    expect(runService('uninstall', [], { platform: 'linux', env: {}, say: () => undefined, run, spec: s })).toBe(0)
    expect(existsSync(unitPath(tmp.dir))).toBe(false)
  })

  it('explains when systemd --user is missing (WSL without systemd) and on other platforms', () => {
    const said: string[] = []
    const run = () => ({ status: 1, stdout: '' })
    expect(runService('install', [], { platform: 'linux', env: {}, say: (l) => void said.push(l), run, spec: { ...spec, home: tmp.dir } })).toBe(1)
    expect(said.join('\n')).toMatch(/wsl\.conf/)
    expect(runService('install', [], { platform: 'win32', env: {}, say: (l) => void said.push(l), run, spec })).toBe(1)
    expect(said.join('\n')).toMatch(/WSL/)
  })
})
