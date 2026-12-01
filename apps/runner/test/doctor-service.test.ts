import { existsSync, readFileSync, writeFileSync } from 'node:fs'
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
    const checks = await runDoctor({ env, fetch: infoFetch(2_000), run: runner() })
    expect(checks.filter((c) => c.level !== 'ok')).toEqual([])
    const text = formatChecks(checks)
    expect(text).toContain('claude CLI: 2.1.332')
    expect(text).toContain('[a] token: https://a.example.invalid/api: runner "laptop"')
    expect(text).toContain('[a] clock: within 2 s of core')
    expect(text).not.toContain(TOKEN)
  })

  it('fails a rejected token, clock skew, unreachable repos and a missing CLI; warns about an unlinked repo', async () => {
    const env = write([
      { name: 'a', coreUrl: 'https://a.example.invalid/api', token: TOKEN, repos: { 'g/app': { cloneUrl: 'https://git.invalid/g/app.git' }, 'g/other': { clonePath: '/nope' } } },
      { name: 'b', coreUrl: 'https://bad.example.invalid/api', token: TOKEN },
    ])
    const checks = await runDoctor({ env, fetch: infoFetch(-300_000), run: runner(['claude --version', 'ls-remote', '-C /nope']) })
    const fails = checks.filter((c) => c.level === 'fail').map((c) => c.what)
    expect(fails).toEqual(expect.arrayContaining(['claude CLI', '[a] clock', '[a] g/app', '[a] g/other', '[b] token']))
    expect(checks.find((c) => c.what === '[a] g/other' && c.level === 'warn')?.detail).toMatch(/not linked/)
    expect(checks.find((c) => c.what === '[b] repos')?.level).toBe('warn')
  })

  it('fails without any instance', async () => {
    const checks = await runDoctor({ env: { YODA_RUNNER_CONFIG: join(tmp.dir, 'none.json') }, run: runner() })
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
