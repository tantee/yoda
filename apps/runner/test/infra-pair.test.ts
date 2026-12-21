import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runnerKeyFingerprint } from '@yoda/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Fetch } from '../src/api.js'
import { runCommand } from '../src/commands.js'
import { accountRefusal, machineAddresses, pairInfoLines, runInfraPair, type HostAccount } from '../src/infra-pair.js'
import { tempDir, TOKEN } from './helpers.js'

// 1.114.0 (docs/design/2026-12-21-infra-easy-setup.md E1–E3): the infra runner's sealing key goes with the pairing code.

const INFRA = { id: '00000000-0000-4000-8000-0000000000e1', name: 'dc-a-ssh', kind: 'infra', accountType: 'api-key', capabilities: ['infra', 'infra-ssh'], mode: 'unattended', maxConcurrent: 1 }
const TASK = { id: '00000000-0000-4000-8000-0000000000d1', name: 'build-02', kind: 'dev-machine', accountType: 'org-plan', capabilities: ['code-change'], mode: 'unattended', maxConcurrent: 2 }
const ADDRS = [{ address: '10.20.0.15', prefix: 24, family: 'IPv4' as const, route: true }]

type Sent = { path: string; body: Record<string, unknown> }

/** Core behind the portal's /api: code ABCD-2345 is for `main` (an infra runner, or a task runner allowing one). */
function fakeCore(main: typeof INFRA | typeof TASK, ssh: Record<string, unknown> = {}) {
  const sent: Sent[] = []
  const f: Fetch = async (input, init) => {
    const url = new URL(String(input))
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    if (!url.pathname.startsWith('/api')) return new Response('', { status: 404 })
    const path = url.pathname.slice(4)
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
    sent.push({ path, body })
    if (path.startsWith('/runner-pairing') && String(body.code).toUpperCase().replace('-', '') !== 'ABCD2345') return json(401, { error: 'invalid_code' })
    if (path === '/runner-pairing/info') {
      return json(200, { runner: { name: main.name, kind: main.kind, capabilities: main.capabilities }, infra: { allowed: main.kind !== 'infra', used: false }, siteName: null, expiresAt: new Date(Date.now() + 60_000).toISOString() })
    }
    if (path === '/runner-pairing') {
      const k = body.ssh as { publicKey: string } | undefined
      const runner = body.role === 'infra' ? { ...INFRA, name: `${main.name}-infra`, capabilities: (body.infra as { apply?: boolean })?.apply ? ['infra', 'infra-ssh', 'infra-apply'] : ['infra', 'infra-ssh'] } : main
      const out = k && runner.kind === 'infra' ? { ssh: { fingerprint: await runnerKeyFingerprint(k.publicKey), status: 'confirmed', siteId: '00000000-0000-4000-8000-0000000000f1', siteName: '10.20.0.0/24', siteCreated: true, ...ssh } } : {}
      return json(200, { token: TOKEN, coreUrl: null, runner, ...out })
    }
    if (path === '/runner/info') return json(200, { runner: main, repos: [], serverTime: new Date().toISOString() })
    return json(404, { error: 'not_found' })
  }
  return { f, sent }
}

let tmp: ReturnType<typeof tempDir>
let home: string | undefined
let cfg: string
let said: string[]
beforeEach(() => {
  tmp = tempDir()
  home = process.env.HOME
  // The sealing key's default path is under the home directory: this user's, for the test.
  process.env.HOME = tmp.dir
  cfg = join(tmp.dir, '.config', 'yoda-runner', 'config.json')
  said = []
})
afterEach(() => {
  process.env.HOME = home
  tmp.remove()
})

/** A system account on Linux, as install-runner.sh makes (yoda-infra). */
const SYSTEM_USER: HostAccount = { platform: 'linux', release: '6.1.0-28-amd64', uid: 998, shell: '/usr/sbin/nologin', uidMin: 1000 }
const deps = (f: Fetch, host: HostAccount = SYSTEM_USER) => ({ env: { YODA_RUNNER_CONFIG: cfg }, say: (l: string) => void said.push(l), fetch: f, addresses: async () => ADDRS, hostname: () => 'dc-a-ssh', host: () => host })
const keyPath = (name = 'yoda') => join(tmp.dir, '.config', 'yoda-runner', `infra-ssh-${name}.key.json`)

describe('runInfraPair', () => {
  it('makes the sealing key first, sends its public half with the code, and writes an SSH runner config', async () => {
    const core = fakeCore(INFRA)
    expect(await runInfraPair(deps(core.f), { url: 'https://yoda.example.invalid', code: 'ABCD-2345', role: 'main' })).toBe(0)
    const key = JSON.parse(readFileSync(keyPath(), 'utf8')) as { publicKey: string }
    if (process.platform !== 'win32') expect(statSync(keyPath()).mode & 0o777).toBe(0o600)
    const pairing = core.sent.find((s) => s.path === '/runner-pairing')!
    expect(pairing.body).toEqual({ code: 'ABCD-2345', role: 'main', ssh: { publicKey: key.publicKey, hostname: 'dc-a-ssh', addresses: ADDRS } })
    expect(JSON.stringify(pairing.body)).not.toContain('privateKey')
    const saved = JSON.parse(readFileSync(cfg, 'utf8'))
    expect(saved).toEqual({ version: 2, instances: [{ name: 'yoda', coreUrl: 'https://yoda.example.invalid/api', token: TOKEN }], infra: { ssh: true } })
    const fp = await runnerKeyFingerprint(key.publicKey)
    const text = said.join('\n')
    expect(text).toContain(`fingerprint ${fp}`)
    expect(text).toContain('sealing key confirmed by the pairing code')
    expect(text).toContain('site "10.20.0.0/24" (new, named after this network')
    expect(text).not.toContain(TOKEN)
  })

  it('registers the infra runner a task runner code allows (--infra), with infra-apply when asked', async () => {
    const core = fakeCore(TASK)
    expect(await runInfraPair(deps(core.f), { url: 'https://yoda.example.invalid', code: 'ABCD-2345', role: 'infra', apply: true, runnerName: 'dc-a' })).toBe(0)
    expect(core.sent.find((s) => s.path === '/runner-pairing')!.body).toMatchObject({ role: 'infra', infra: { apply: true, name: 'dc-a' } })
    expect(JSON.parse(readFileSync(cfg, 'utf8')).infra).toEqual({ ssh: true, apply: true })
    expect(said.join('\n')).toContain('paired as the infra runner "build-02-infra" (infra, infra-ssh, infra-apply)')
  })

  it('refuses an OS user that already runs another runner; pairing the same runner again replaces its token and keeps the key', async () => {
    mkdirSync(join(tmp.dir, '.config', 'yoda-runner'), { recursive: true })
    writeFileSync(cfg, JSON.stringify({ version: 2, instances: [{ name: 'tasks', coreUrl: 'https://yoda.example.invalid/api', token: 'yoda_rt_old' }] }))
    expect(await runInfraPair(deps(fakeCore(TASK).f), { url: 'https://yoda.example.invalid', code: 'ABCD-2345', role: 'infra' })).toBe(1)
    expect(said.join('\n')).toMatch(/must be the only runner of its OS user.*install-runner\.sh --abilities infra-ssh/)

    said = []
    writeFileSync(cfg, JSON.stringify({ version: 2, instances: [{ name: 'dc', coreUrl: 'https://yoda.example.invalid/api', token: 'yoda_rt_old' }], infra: { ssh: true, sshPeers: [] } }))
    expect(await runInfraPair(deps(fakeCore(INFRA).f), { url: 'https://yoda.example.invalid', code: 'ABCD-2345', role: 'main' })).toBe(0)
    const first = readFileSync(keyPath('dc'), 'utf8')
    expect(JSON.parse(readFileSync(cfg, 'utf8'))).toEqual({ version: 2, instances: [{ name: 'dc', coreUrl: 'https://yoda.example.invalid/api', token: TOKEN }], infra: { ssh: true, sshPeers: [] } })
    expect(await runInfraPair(deps(fakeCore(INFRA).f), { url: 'https://yoda.example.invalid', code: 'ABCD-2345', role: 'main' })).toBe(0)
    expect(readFileSync(keyPath('dc'), 'utf8')).toBe(first)
    expect(said.join('\n')).toContain('ssh sealing key found')

    // Another runner config file next to it: refused too.
    writeFileSync(join(tmp.dir, '.config', 'yoda-runner', 'other.json'), JSON.stringify({ coreUrl: 'https://x.example.invalid', token: 'yoda_rt_x' }))
    expect(await runInfraPair(deps(fakeCore(INFRA).f), { url: 'https://yoda.example.invalid', code: 'ABCD-2345', role: 'main' })).toBe(1)
  })

  it('says why a key was left for an admin, and what an old core means', async () => {
    expect(await runInfraPair(deps(fakeCore(INFRA, { status: 'pending', siteId: null, siteName: null, siteCreated: false, reason: 'not_admin' }).f), { url: 'https://yoda.example.invalid', code: 'ABCD-2345', role: 'main' })).toBe(0)
    expect(said.join('\n')).toMatch(/registered but not confirmed \(the pairing code was not made by an admin\): an admin confirms fingerprint SHA256:/)
  })

  it('stops on a wrong code and writes no config', async () => {
    expect(await runInfraPair(deps(fakeCore(INFRA).f), { url: 'https://yoda.example.invalid', code: 'WXYZ-2345', role: 'main' })).toBe(1)
    expect(said.join('\n')).toContain('wrong, used or expired')
    expect(() => readFileSync(cfg)).toThrow()
  })
})

const io = (f: Fetch, host: HostAccount = SYSTEM_USER) => {
  const out: string[] = []
  return {
    out,
    io: {
      env: { YODA_RUNNER_CONFIG: cfg },
      stdout: (s: string) => void out.push(s),
      stderr: (s: string) => void said.push(s),
      fetch: f,
      infraPair: { addresses: async () => ADDRS, hostname: () => 'dc-a-ssh', host: () => host },
      // Setup's tool detection finds no container engine here (nothing is run on this machine).
      detect: { run: async () => ({ code: null, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false, spawnError: 'ENOENT' }), platform: 'linux' as const },
      prompter: { interactive: false, ask: async (_q: string, d?: string) => d ?? '', confirm: async (_q: string, d?: boolean) => !!d, close: () => undefined },
    },
  }
}

describe('yoda-runner pair and pair-info', () => {
  it('pair-info prints what the code would pair', async () => {
    const t = io(fakeCore(TASK).f)
    expect(await runCommand(['pair-info', 'https://yoda.example.invalid', 'ABCD-2345'], t.io as never)).toBe(0)
    expect(t.out.join('')).toBe('kind=dev-machine\nname=build-02\ncapabilities=code-change\ninfra_allowed=yes\ninfra_apply=no\nmain_kind=tasks\nsite=\n')
    expect(pairInfoLines({ runner: { name: 'x', kind: 'infra', capabilities: ['infra'] }, infra: { allowed: true, used: true }, siteName: 'DC-A', expiresAt: '' })).toContain('infra_allowed=no')
    expect(await runCommand(['pair-info', 'https://yoda.example.invalid', 'WXYZ-2345'], io(fakeCore(TASK).f).io as never)).toBe(1)
  })

  it('pairs an infra runner code with its key, and --infra registers the companion; a task code goes to setup', async () => {
    const infra = io(fakeCore(INFRA).f)
    const r = await runCommand(['pair', 'https://yoda.example.invalid', 'ABCD-2345'], infra.io as never)
    expect(r, said.join('')).toBe(0)
    expect(JSON.parse(readFileSync(cfg, 'utf8')).infra).toEqual({ ssh: true })

    tmp.remove()
    tmp = tempDir()
    process.env.HOME = tmp.dir
    cfg = join(tmp.dir, '.config', 'yoda-runner', 'config.json')
    const companion = io(fakeCore(TASK).f)
    expect(await runCommand(['pair', 'https://yoda.example.invalid', 'ABCD-2345', '--infra', '--apply'], companion.io as never)).toBe(0)
    expect(JSON.parse(readFileSync(cfg, 'utf8')).infra).toEqual({ ssh: true, apply: true })

    tmp.remove()
    tmp = tempDir()
    process.env.HOME = tmp.dir
    cfg = join(tmp.dir, '.config', 'yoda-runner', 'config.json')
    const task = io(fakeCore(TASK).f)
    said = []
    expect(await runCommand(['pair', 'https://yoda.example.invalid', 'ABCD-2345', '--yes'], task.io as never), said.join('')).toBe(0)
    const saved = JSON.parse(readFileSync(cfg, 'utf8'))
    expect(saved.infra).toBeUndefined()
    expect(saved.instances[0]).toMatchObject({ name: 'yoda', token: TOKEN })
    expect(said.join('')).toContain('paired with the runner "build-02"')
  })
})

describe('which account may hold an SSH runner (review L4)', () => {
  it('refuses macOS, WSL, root and a login account without --dedicated-user, before anything is made', async () => {
    const mac: HostAccount = { platform: 'darwin', release: '25.6.0', uid: 501, shell: '/bin/zsh', uidMin: 500 }
    const t = io(fakeCore(INFRA).f, mac)
    expect(await runCommand(['pair', 'https://yoda.example.invalid', 'ABCD-2345'], t.io as never)).toBe(1)
    expect(said.join('')).toContain('pairing an SSH runner is for Linux')
    expect(existsSync(cfg)).toBe(false)
    expect(existsSync(keyPath())).toBe(false)
    const companion = io(fakeCore(TASK).f, mac)
    expect(await runCommand(['pair', 'https://yoda.example.invalid', 'ABCD-2345', '--infra', '--dedicated-user'], companion.io as never)).toBe(1)
    expect(existsSync(cfg)).toBe(false)

    expect(accountRefusal({ ...SYSTEM_USER, release: '5.15.153.1-microsoft-standard-WSL2' }, true)).toContain('WSL')
    expect(accountRefusal({ ...SYSTEM_USER, uid: 0, shell: '/bin/bash' }, true)).toContain('never runs as root')
    const person: HostAccount = { ...SYSTEM_USER, uid: 1000, shell: '/bin/bash' }
    expect(accountRefusal(person, false)).toContain('--dedicated-user')
    expect(accountRefusal(person, true)).toBeNull()
    expect(accountRefusal({ ...person, shell: '/usr/bin/false' }, false)).toBeNull()
    expect(accountRefusal(SYSTEM_USER, false)).toBeNull()

    said = []
    const login = io(fakeCore(INFRA).f, person)
    expect(await runCommand(['pair', 'https://yoda.example.invalid', 'ABCD-2345'], login.io as never)).toBe(1)
    expect(existsSync(cfg)).toBe(false)
    expect(await runCommand(['pair', 'https://yoda.example.invalid', 'ABCD-2345', '--dedicated-user'], login.io as never), said.join('')).toBe(0)
    expect(JSON.parse(readFileSync(cfg, 'utf8')).infra).toEqual({ ssh: true })
  })
})

describe('machineAddresses', () => {
  it('lists non-internal addresses with their prefix, without sending anything', async () => {
    const list = await machineAddresses('https://127.0.0.1')
    for (const a of list) {
      expect(a.address).not.toBe('127.0.0.1')
      expect(a.prefix).toBeGreaterThanOrEqual(0)
    }
  })
})
