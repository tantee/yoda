import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import fs, { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { assertRootOnly, BAD_VERSION_MS, IDLE_LIMIT_MS, InfraUpdater, runInfraUpdate, type Exec, type InfraUpdateDeps } from '../src/infra-update.js'
import { infraAuto, readUpdateState } from '../src/infra-place.js'
import { tempDir } from './helpers.js'

// Root's updater of the infra runner, with systemd, the clock and the network replaced; for real: infra-update-systemd.test.ts.

const makeKey = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const id = randomBytes(8)
  return { pub: Buffer.concat([Buffer.from('Ed'), id, publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)]).toString('base64'), priv: privateKey, id }
}
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const MIRROR = 'https://mirror.example.invalid/{version}'
const NODE = 'node-v22.1.0-linux-x64'

let tmp: ReturnType<typeof tempDir>
let dir: string
let key: ReturnType<typeof makeKey>
let latest: string
let files: Record<string, Buffer | string>
let log: string[]
let calls: string[]
let clock: number
/** The machine: what runs, what each version does when started, and whether the infra user's process says "in contact". */
let m: { active: string; pid: number; version: string; drains: boolean; contact: (v: string) => boolean; starts: (v: string) => string; timer: boolean; onSleep?: () => void; onStart?: () => void }

function release(v: string, o: { signer?: typeof key; comment?: string; node?: string; body?: string; installer?: string } = {}) {
  const signer = o.signer ?? key
  const installer = o.installer ?? `#!/bin/sh\n  NODE_VERSION='x'\nNODE_VERSION='${o.node ?? '22.1.0'}'\nNODE_SHA256_X64='${sha(`tar ${o.node ?? '22.1.0'}`)}'\n`
  const sums = `${sha(`program ${v}`)}  yoda-runner-${v}.mjs\n${sha(installer)}  install-runner.sh\n`
  const comment = o.comment ?? `yoda release ${v}`
  const sig = sign(null, createHash('blake2b512').update(sums).digest(), signer.priv)
  const base = `https://mirror.example.invalid/${v}/`
  files[`${base}SHA256SUMS`] = sums
  files[`${base}SHA256SUMS.minisig`] = `untrusted comment: t\n${Buffer.concat([Buffer.from('ED'), signer.id, sig]).toString('base64')}\ntrusted comment: ${comment}\n${sign(null, Buffer.concat([sig, Buffer.from(comment)]), signer.priv).toString('base64')}\n`
  files[`${base}yoda-runner-${v}.mjs`] = o.body ?? `program ${v}`
  files[`${base}install-runner.sh`] = installer
}
const programOf = (path: string) => readFileSync(path, 'utf8').replace('program ', '')

const exec: Exec = (cmd, args, opts) => {
  calls.push([opts?.user ? `as ${opts.user.user}:` : '', cmd.split('/').pop(), ...args.map((a) => a.replace(`${dir}/`, ''))].filter(Boolean).join(' '))
  const res = (status: number, stdout = '') => ({ status, stdout })
  if (cmd === 'tar') {
    writeFileSync(join(dir, 'update', 'node'), 'new node')
    return res(0)
  }
  if (cmd !== 'systemctl') {
    // Node.js as the infra user: the staged program's version, or infra-contact.
    if (args[1] === 'version') return res(0, `${m.starts(programOf(args[0]!)) === 'no start' ? '' : programOf(args[0]!)}\n`)
    return res(args[1] === 'infra-contact' && Number(args[2]) === m.pid && args[3] === m.version && m.contact(m.version) ? 0 : 1)
  }
  switch (args[0]) {
    case 'show':
      return res(0, `ActiveState=${m.active}\nMainPID=${m.pid}\n`)
    case 'is-enabled':
      return res(m.timer ? 0 : 1)
    case 'kill':
      if (m.drains) Object.assign(m, { active: 'activating', pid: 0 })
      return res(0)
    case 'stop':
      Object.assign(m, { active: 'inactive', pid: 0 })
      return res(0)
    case 'start': {
      const v = programOf(join(dir, 'yoda-runner.mjs'))
      const ends = m.starts(v)
      Object.assign(m, ends === 'crash' ? { active: 'failed', pid: 0 } : { active: 'active', pid: m.pid + 1000 + clock % 7, version: v })
      m.onStart?.()
      return res(0)
    }
  }
  return res(0)
}
const deps = (over: Partial<InfraUpdateDeps> = {}): InfraUpdateDeps => ({
  dir,
  current: programOf(join(dir, 'yoda-runner.mjs')),
  env: {},
  say: (l) => void log.push(l),
  exec,
  fetch: (async (url: string) => {
    calls.push(`GET ${url}`)
    if (url === 'https://mirror.example.invalid/LATEST') return new Response(latest)
    const f = files[url]
    return f === undefined ? new Response('', { status: 404 }) : new Response(new Uint8Array(Buffer.from(f)))
  }) as typeof fetch,
  now: () => clock,
  sleep: async (ms) => {
    clock += ms
    m.onSleep?.()
  },
  uid: process.getuid!(),
  arch: 'x64',
  ...over,
})
const run = (over?: Partial<InfraUpdateDeps>) => new InfraUpdater(deps(over)).run()
const installed = () => programOf(join(dir, 'yoda-runner.mjs'))
const state = () => readUpdateState(dir)!
const config = (c: object) => writeFileSync(join(dir, 'update.json'), JSON.stringify({ user: 'yoda-infra', home: '/var/lib/yoda-infra', baseUrl: MIRROR, test: { pubkey: key.pub }, ...c }), { mode: 0o644 })
const restarts = () => calls.filter((c) => /^systemctl (stop|start|kill|restart)/.test(c))

beforeEach(() => {
  tmp = tempDir()
  dir = join(realpathSync(tmp.dir), 'opt')
  mkdirSync(join(dir, 'node/bin'), { recursive: true })
  key = makeKey()
  files = {}
  log = []
  calls = []
  clock = Date.parse('2026-12-24T00:00:00Z')
  latest = '1.1.0'
  writeFileSync(join(dir, 'yoda-runner.mjs'), 'program 1.0.0')
  writeFileSync(join(dir, 'node/bin/node'), 'old node')
  writeFileSync(join(dir, 'node/.yoda-node'), `${NODE}\n`)
  config({})
  m = { active: 'active', pid: 100, version: '1.0.0', drains: true, contact: () => true, starts: () => 'ok', timer: true }
  release('1.1.0')
})
afterEach(() => tmp.remove())

describe('the infra runner\u2019s updater (root)', () => {
  it('installs a verified release once the service is idle, and leaves nothing behind', async () => {
    expect(await run()).toBe(0)
    expect(installed()).toBe('1.1.0')
    expect(state()).toMatchObject({ result: 'updated', latest: '1.1.0' })
    expect(readdirSync(dir).sort()).toEqual(['node', 'update-state.json', 'update.json', 'yoda-runner.mjs'])
    // The new program ran only as the infra user, and the service was asked, not cut off.
    expect(calls.some((c) => /^node .*version/.test(c))).toBe(false)
    expect(restarts()).toEqual(['systemctl kill --kill-who=main --signal=SIGUSR2 yoda-runner-infra.service', 'systemctl stop yoda-runner-infra.service', 'systemctl start yoda-runner-infra.service'])
  })

  it('brings the release\u2019s Node.js along, checked against the signed installer', async () => {
    release('1.1.0', { node: '22.2.0' })
    files['https://nodejs.org/dist/v22.2.0/node-v22.2.0-linux-x64.tar.gz'] = 'tar 22.2.0'
    expect(await run()).toBe(0)
    expect(readFileSync(join(dir, 'node/bin/node'), 'utf8')).toBe('new node')
    expect(readFileSync(join(dir, 'node/.yoda-node'), 'utf8').trim()).toBe('node-v22.2.0-linux-x64')

    writeFileSync(join(dir, 'yoda-runner.mjs'), 'program 1.0.0')
    release('1.1.0', { node: '22.3.0' })
    files['https://nodejs.org/dist/v22.3.0/node-v22.3.0-linux-x64.tar.gz'] = 'another tar'
    expect(await run()).toBe(1)
    expect(state().result).toBe('refused')
    expect(state().detail).toContain('checksum mismatch for node-v22.3.0-linux-x64.tar.gz')
  })

  it.each([
    ['another key', () => release('1.1.0', { signer: makeKey() }), /signature check FAILED/],
    ['a signature of another release', () => release('1.1.0', { comment: 'yoda release 1.0.9' }), /was not signed for release 1\.1\.0/],
    ['a changed program', () => release('1.1.0', { body: 'program 6.6.6' }), /checksum mismatch for yoda-runner-1\.1\.0\.mjs/],
  ])('refuses %s: nothing is replaced, the service is not touched', async (_n, make, why) => {
    make()
    expect(await run()).toBe(1)
    expect(state().result).toBe('refused')
    expect(state().detail).toMatch(why)
    expect(installed()).toBe('1.0.0')
    expect(restarts()).toEqual([])
  })

  it('never goes back, never takes a pre-release, and does nothing when it is the latest', async () => {
    for (const [v, why] of [['0.9.0', 'never goes back'], ['1.2.0-rc.1', 'pre-release'], ['1.0.0', 'is the latest release']] as const) {
      latest = v
      expect(await run(), v).toBe(0)
      expect(state()).toMatchObject({ result: 'current' })
      expect(state().detail).toContain(why)
    }
    expect(installed()).toBe('1.0.0')
    expect(restarts()).toEqual([])
  })

  it.each(['YODA_RELEASE_PUBKEY', 'YODA_RELEASE_BASE_URL', 'YODA_LATEST_URL', 'YODA_NODE_DIST', 'YODA_INFRA_ROOT', 'NODE_OPTIONS'])('refuses %s from the environment before it asks anything', async (name) => {
    expect(await run({ env: { [name]: 'x' } })).toBe(1)
    expect(state().result).toBe('refused')
    expect(calls).toEqual([])
  })

  it('a runner that never becomes idle only delays: 3 hours, then a clear message, and nothing is forced', async () => {
    m.drains = false
    const began = clock
    expect(await run()).toBe(1)
    expect(clock - began).toBeGreaterThanOrEqual(IDLE_LIMIT_MS)
    expect(clock - began).toBeLessThan(IDLE_LIMIT_MS + 60_000)
    expect(state().result).toBe('busy')
    expect(state().detail).toContain('did not become free')
    expect(installed()).toBe('1.0.0')
    expect(restarts().filter((c) => !c.includes('SIGUSR2'))).toEqual([])
  })

  it('a service that does not say it is in contact is never signalled (an older one would be cut off by it)', async () => {
    m.contact = () => false
    expect(await run()).toBe(1)
    expect(state().result).toBe('busy')
    expect(restarts()).toEqual([])
  })

  it('turned off, or the service stopped by a person, while it waits: not installed, and the service stays stopped', async () => {
    m.drains = false
    m.onSleep = () => void (m.timer = false)
    expect(await run()).toBe(0)
    expect(state().detail).toContain('turned off meanwhile')
    m.timer = true
    m.onSleep = () => Object.assign(m, { active: 'inactive', pid: 0 })
    expect(await run()).toBe(0)
    expect(state().result).toBe('stopped')
    expect(m.active).toBe('inactive')
    // Stopped before: not even downloaded.
    calls = []
    expect(await run()).toBe(0)
    expect(calls.filter((c) => c.startsWith('GET'))).toEqual(['GET https://mirror.example.invalid/LATEST'])
    expect(installed()).toBe('1.0.0')
  })

  it('a new version that crashes, or never reaches Yoda: the old one is back, and the timer waits a day', async () => {
    for (const [ends, contact] of [['crash', true], ['ok', false]] as const) {
      m.starts = (v) => (v === '1.1.0' ? ends : 'ok')
      m.contact = (v) => v === '1.0.0' || contact
      expect(await run()).toBe(1)
      expect(installed()).toBe('1.0.0')
      expect(m).toMatchObject({ active: 'active', version: '1.0.0' })
      expect(state()).toMatchObject({ result: 'rolled_back', bad: { version: '1.1.0' } })
      const before = calls.length
      expect(await run()).toBe(1)
      expect(calls.slice(before)).toEqual(['GET https://mirror.example.invalid/LATEST'])
      expect(state().bad?.version).toBe('1.1.0')
      clock += BAD_VERSION_MS
    }
    // By hand: at once.
    m.starts = () => 'ok'
    m.contact = () => true
    clock -= BAD_VERSION_MS
    writeFileSync(join(dir, 'update-now'), '')
    expect(await run()).toBe(0)
    expect(installed()).toBe('1.1.0')
    expect(state().bad).toBeUndefined()
    expect(existsSync(join(dir, 'update-now'))).toBe(false)
  })

  it('says so when the old version does not come back either', async () => {
    m.starts = () => 'crash'
    expect(await run()).toBe(1)
    // The staged program could say its version, so it was tried.
    expect(state().result).toBe('broken')
    expect(installed()).toBe('1.0.0')
  })

  it('a program that does not start on this machine is never put in place', async () => {
    m.starts = (v) => (v === '1.1.0' ? 'no start' : 'ok')
    expect(await run()).toBe(1)
    expect(state().result).toBe('failed')
    expect(restarts()).toEqual([])
  })

  it('an update cut off half way: the next run puts the old version back, or keeps a new one that works', async () => {
    const cut = () => {
      writeFileSync(join(dir, 'yoda-runner.mjs.previous'), 'program 1.0.0')
      writeFileSync(join(dir, 'yoda-runner.mjs'), 'program 1.1.0')
      writeFileSync(join(dir, 'update-journal.json'), JSON.stringify({ from: '1.0.0', to: '1.1.0', node: false }))
      Object.assign(m, { active: 'active', pid: 300, version: '1.1.0' })
    }
    cut()
    expect(await run()).toBe(0)
    expect(state().result).toBe('updated')
    expect(installed()).toBe('1.1.0')
    cut()
    m.contact = (v) => v === '1.0.0'
    expect(await run()).toBe(1)
    expect(state().result).toBe('rolled_back')
    expect(installed()).toBe('1.0.0')
    expect(existsSync(join(dir, 'update-journal.json'))).toBe(false)
  })

  // --- the security review of #289 ---
  it('every file is on the disk before the rename that puts it in place, the journal first (S2, N6)', async () => {
    // What the updater asks of the file system, in order; a rename of a file that was not flushed could leave it empty.
    const did: string[] = []
    const name = (p: unknown) => String(p).replace(dir, '').replace(/^\//, '') || '.'
    const fds = new Map<number, string>()
    const { openSync, fsyncSync, renameSync } = fs
    vi.spyOn(fs, 'openSync').mockImplementation(((p: string, ...a: []) => {
      const fd = openSync(p, ...(a as unknown as ['r']))
      fds.set(fd, name(p))
      return fd
    }) as never)
    vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => (did.push(`sync ${fds.get(fd)}`), fsyncSync(fd)))
    vi.spyOn(fs, 'renameSync').mockImplementation((a, b) => (did.push(`rename ${name(a)}`), renameSync(a, b)))
    const { syncBuiltinESMExports } = await import('node:module')
    syncBuiltinESMExports()
    try {
      release('1.1.0', { node: '22.2.0' })
      files['https://nodejs.org/dist/v22.2.0/node-v22.2.0-linux-x64.tar.gz'] = 'tar 22.2.0'
      let atStop: string[] = []
      const watch: Exec = (cmd, args, o) => {
        if (args[0] === 'stop') atStop = readdirSync(dir)
        return exec(cmd, args, o)
      }
      expect(await run({ exec: watch })).toBe(0)
      expect(atStop).toContain('update-journal.json')
    } finally {
      vi.restoreAllMocks()
      syncBuiltinESMExports()
    }
    const renames = did.filter((d) => d.startsWith('rename'))
    expect(renames).toEqual(expect.arrayContaining(['rename update-journal.json.new', 'rename node/bin/node.new', 'rename node/.yoda-node.new', 'rename update/yoda-runner.mjs']))
    did.forEach((d, i) => {
      if (!d.startsWith('rename')) return
      expect(did[i - 1], d).toBe(d.replace('rename', 'sync'))
      expect(did[i + 1], d).toMatch(/^sync (\.|node|node\/bin)$/)
    })
  })

  it('a journal that does not read: the previous version is put back, and updates go on (S2)', async () => {
    writeFileSync(join(dir, 'yoda-runner.mjs.previous'), 'program 1.0.0')
    writeFileSync(join(dir, 'yoda-runner.mjs'), 'program 1.1.0')
    writeFileSync(join(dir, 'update-journal.json'), '')
    Object.assign(m, { active: 'failed', pid: 0 })
    expect(await run()).toBe(1)
    expect(state()).toMatchObject({ result: 'rolled_back' })
    expect(installed()).toBe('1.0.0')
    expect(m).toMatchObject({ active: 'active', version: '1.0.0' })
    expect(readdirSync(dir).sort()).toEqual(['node', 'update-state.json', 'update.json', 'yoda-runner.mjs'])
    expect(await run()).toBe(0)
    expect(installed()).toBe('1.1.0')
  })

  it('cut off after the previous version was put back: only cleaned up, its running job is not stopped (S3)', async () => {
    writeFileSync(join(dir, 'update-journal.json'), JSON.stringify({ from: '1.0.0', to: '1.1.0', node: false }))
    m.drains = false
    expect(await run()).toBe(1)
    expect(state()).toMatchObject({ result: 'rolled_back' })
    expect(restarts()).toEqual([])
    expect(existsSync(join(dir, 'update-journal.json'))).toBe(false)
    // The same when it cannot be told whether it reaches Yoda, and when the swap had not begun (kept, same file).
    writeFileSync(join(dir, 'update-journal.json'), JSON.stringify({ from: '1.0.0', to: '1.1.0', node: false }))
    linkSync(join(dir, 'yoda-runner.mjs'), join(dir, 'yoda-runner.mjs.previous'))
    m.contact = () => false
    expect(await run()).toBe(1)
    expect(state()).toMatchObject({ result: 'broken' })
    expect(restarts()).toEqual([])
    expect(existsSync(join(dir, 'yoda-runner.mjs.previous'))).toBe(false)
  })

  it('cut off between two files, with the previous version at work: its job ends first; while it does not, nothing is stopped (S3)', async () => {
    const cut = () => {
      writeFileSync(join(dir, 'node/bin/node.previous'), 'old node')
      writeFileSync(join(dir, 'node/bin/node'), 'new node')
      writeFileSync(join(dir, 'update-journal.json'), JSON.stringify({ from: '1.0.0', to: '1.1.0', node: true }))
    }
    cut()
    m.drains = false
    expect(await run()).toBe(1)
    expect(state()).toMatchObject({ result: 'busy' })
    expect(restarts().filter((c) => !c.includes('SIGUSR2'))).toEqual([])
    expect(existsSync(join(dir, 'update-journal.json'))).toBe(true)
    calls = []
    m.drains = true
    expect(await run()).toBe(1)
    expect(state()).toMatchObject({ result: 'rolled_back' })
    expect(restarts()).toEqual(['systemctl kill --kill-who=main --signal=SIGUSR2 yoda-runner-infra.service', 'systemctl stop yoda-runner-infra.service', 'systemctl start yoda-runner-infra.service'])
    expect(readFileSync(join(dir, 'node/bin/node'), 'utf8')).toBe('old node')
  })

  it('the installer\u2019s drain: ended, still busy after an hour, or not to be asked (N5)', async () => {
    const drain = () => runInfraUpdate(['drain', '1.0.0'], deps())
    expect(await drain()).toBe(0)
    Object.assign(m, { active: 'active', pid: 100, drains: false })
    const at = clock
    expect(await drain()).toBe(3)
    expect(clock - at).toBeGreaterThanOrEqual(3_600_000)
    m.contact = () => false
    calls = []
    expect(await drain()).toBe(4)
    expect(restarts()).toEqual([])
    expect(await runInfraUpdate(['drain'], deps())).toBe(1)
  })

  it('does nothing, and writes nothing, when a file it trusts could be another user\u2019s', async () => {
    chmodSync(join(dir, 'update.json'), 0o666)
    expect(await run()).toBe(1)
    chmodSync(join(dir, 'update.json'), 0o644)
    chmodSync(dir, 0o777)
    expect(await run()).toBe(1)
    chmodSync(dir, 0o755)
    writeFileSync(join(tmp.dir, 'mine.json'), readFileSync(join(dir, 'update.json')))
    rmSync(join(dir, 'update.json'))
    symlinkSync(join(tmp.dir, 'mine.json'), join(dir, 'update.json'))
    expect(await run()).toBe(1)
    expect(log.join('\n')).toMatch(/update\.json can be written by others[\s\S]*opt can be written by others[\s\S]*update\.json is a symlink/)
    expect(calls).toEqual([])
    expect(existsSync(join(dir, 'update-state.json'))).toBe(false)
    if (process.getuid!() !== 0) expect(() => assertRootOnly(join(dir, 'yoda-runner.mjs'), 0)).toThrow(/belongs to uid/)
  })

  it('refuses a config it does not know', async () => {
    config({ surprise: 1 })
    expect(await run()).toBe(1)
    expect(state().result).toBe('refused')
  })

  it('infra-update needs root and one known action; on and off are the timer', async () => {
    const d = { ...deps(), exec: undefined, uid: 1000 }
    expect(await runInfraUpdate(['run'], d)).toBe(1)
    expect(await runInfraUpdate(['now', '--version'], deps())).toBe(1)
    expect(log.join('\n')).toContain('this needs root: sudo yoda-runner-infra update')
    expect(await runInfraUpdate(['off'], deps())).toBe(0)
    expect(await runInfraUpdate(['on'], deps())).toBe(0)
    expect(calls).toEqual(['systemctl disable --now yoda-runner-infra-update.timer', 'systemctl enable --now yoda-runner-infra-update.timer'])
    rmSync(join(dir, 'update.json'))
    expect(await runInfraUpdate(['on'], deps())).toBe(1)
    expect(infraAuto(dir, '/nowhere')).toBe('none')
  })
})
