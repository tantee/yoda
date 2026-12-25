import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runCommand, type CommandIo } from '../src/commands.js'
import { formatChecks, runDoctor } from '../src/doctor.js'
import { gatherInfra, infraChecks, type InfraFactsDeps } from '../src/infra-doctor.js'
import { infraDrain, updateReporter } from '../src/infra-drain.js'
import { contactProblem, infraStatusPath, infraStatusWriter, readInfraStatus } from '../src/infra-status.js'
import { formatInfraStatus, INFRA_MENU, initialInfraTui, reduceInfraTui, renderInfraTui, rootLines } from '../src/infra-tui.js'
import { Slots } from '../src/loop.js'
import { autoLine, infraAuto } from '../src/infra-place.js'
import { formatTuiStatus, gatherTuiStatus } from '../src/tui.js'
import { RUNNER_VERSION } from '../src/version.js'
import { tempDir, TOKEN } from './helpers.js'

let tmp: ReturnType<typeof tempDir>
let env: NodeJS.ProcessEnv
let dir: string
let link: string
let posts: { path: string; body: Record<string, unknown> }[]
let turn: (() => Response) | null
const EV = String.fromCharCode(27) + ']0;evil' + String.fromCharCode(7)

const info = {
  runner: { id: '00000000-0000-4000-8000-000000000001', name: `dc-a${EV}`, kind: 'infra', capabilities: ['infra', 'infra-ssh', 'infra-apply'], mode: 'unattended', maxConcurrent: 1, accountType: 'org-plan' },
  repos: [],
  serverTime: '',
  infra: { site: { name: 'dc-a', fromAddresses: ['192.0.2.10/32'] }, runners: [{ name: 'dc-a-2', online: true, version: '1.124.0' }], jobs: { running: 1, waiting: 2 } },
}
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input)
  if (url.endsWith('/runner/info')) return Response.json({ ...info, serverTime: new Date().toISOString() })
  if (init?.method === 'POST') {
    posts.push({ path: new URL(url).pathname, body: JSON.parse(String(init.body)) as Record<string, unknown> })
    if (url.endsWith('/update-turn')) return turn!()
    return new Response(null, { status: 204 })
  }
  return new Response(null, { status: 302, headers: { location: 'https://github.com/tantee/yoda/releases/tag/v99.0.0' } })
}) as typeof fetch

const facts = (over: Partial<InfraFactsDeps> = {}): InfraFactsDeps => ({
  env,
  fetch: fakeFetch,
  home: tmp.dir,
  dir,
  timerLink: link,
  script: join(dir, 'yoda-runner.mjs'),
  uid: 990,
  version: '1.124.0',
  run: (cmd) => ({ status: 0, stdout: cmd === 'systemctl' ? 'LoadState=loaded\nActiveState=active\nSubState=running\nActiveEnterTimestamp=Thu 2026-12-24 10:00:00 +07\n' : '', stderr: '' }) as never,
  ...over,
})

beforeEach(() => {
  tmp = tempDir()
  dir = join(tmp.dir, 'opt')
  link = join(tmp.dir, 'timer')
  posts = []
  turn = () => Response.json({ go: true })
  mkdirSync(dir)
  writeFileSync(join(dir, 'yoda-runner.mjs'), '')
  writeFileSync(join(dir, 'update.json'), JSON.stringify({ user: 'yoda-infra', home: '/var/lib/yoda-infra' }))
  writeFileSync(link, '')
  const cfg = join(tmp.dir, 'config.json')
  writeFileSync(cfg, JSON.stringify({ version: 2, instances: [{ name: 'default', coreUrl: 'https://yoda.example.invalid/api', token: TOKEN }], infra: { ssh: true, sshKeyFile: join(tmp.dir, 'key.json') } }), { mode: 0o600 })
  env = { YODA_RUNNER_CONFIG: cfg, YODA_RUNNER_INFRA: '1', HOME: tmp.dir }
})
afterEach(() => tmp.remove())

describe('the infra runner\u2019s menu', () => {
  it('shows what an infra runner has, and nothing of a coding agent or a secret', async () => {
    const { loadOrCreateRunnerKey } = await import('../src/infra/ssh/keys.js')
    const { key } = await loadOrCreateRunnerKey(join(tmp.dir, 'key.json'))
    writeFileSync(join(dir, 'update-state.json'), JSON.stringify({ checkedAt: '2026-12-24T01:02:03.000Z', latest: '99.0.0', result: 'busy', detail: '99.0.0 was not installed' }))
    const w = infraStatusWriter({ version: '1.124.0', path: infraStatusPath(tmp.dir) })
    w.contact()
    const f = await gatherInfra(facts())
    const text = formatInfraStatus(f).join('\n')
    for (const part of ['INFRA runner 1.124.0', '99.0.0 is available', 'https://yoda.example.invalid/api', 'last contact', 'Site: dc-a', '192.0.2.10/32', 'running since', key.fingerprint, 'dc-a-2 (online, 1.124.0)', 'SSH operations, approved changes (allowed in Yoda, off on this machine), collectors', 'Jobs: 1 running, 2 waiting', 'Auto-update: on', '2026-12-24 01:02 UTC']) expect(text).toContain(part)
    const all = [renderInfraTui(initialInfraTui(), f, []), formatChecks(infraChecks(f, facts())), ...(['update', 'auto', 'restart'] as const).flatMap((id) => rootLines(id, f))].join('\n')
    expect(all).not.toMatch(/claude|codex|opencode|coding agent|setup scan/i)
    expect(all).not.toContain(TOKEN)
    expect(all).not.toContain(EV)
    const secret = JSON.parse(readFileSync(join(tmp.dir, 'key.json'), 'utf8')) as Record<string, unknown>
    for (const v of Object.values(secret)) if (typeof v === 'string' && v.length > 30 && v !== key.publicKey && v !== key.fingerprint) expect(all).not.toContain(v)
  })

  it('names the exact root command, and runs none', async () => {
    const f = await gatherInfra(facts())
    expect(rootLines('update', f)).toContain('  sudo yoda-runner-infra update')
    expect(rootLines('restart', f)).toContain('  sudo yoda-runner-infra restart')
    expect(rootLines('auto', f)).toContain('  sudo yoda-runner-infra auto-update off')
    expect(rootLines('auto', await gatherInfra(facts({ timerLink: '/nowhere' })))).toContain('  sudo yoda-runner-infra auto-update on')
    const { rmSync } = await import('node:fs')
    rmSync(join(dir, 'update.json'))
    const old = await gatherInfra(facts())
    for (const id of ['update', 'auto'] as const) expect(rootLines(id, old)).toContain('  curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install-runner.sh | sh')
    expect(infraChecks(old, facts()).find((c) => c.what === 'auto-update')).toMatchObject({ level: 'warn' })
  })

  it('keys: moves, chooses, goes back, and never shows a pasted invite', async () => {
    let s = initialInfraTui()
    s = reduceInfraTui(s, { name: 'up' }).state
    expect(s.index).toBe(INFRA_MENU.length - 1)
    expect(reduceInfraTui(s, { str: '1' })).toMatchObject({ state: { screen: 'result', busy: true }, effect: { type: 'run', id: 'doctor' } })
    expect(reduceInfraTui({ ...s, busy: true }, { str: '1' }).effect).toBeUndefined()
    expect(reduceInfraTui({ ...s, busy: true }, { name: 'c', ctrl: true }).effect).toEqual({ type: 'quit' })
    let j = reduceInfraTui(s, { str: String(INFRA_MENU.findIndex((m) => m.id === 'join') + 1) }).state
    for (const c of 'YODA-PEER-q1') j = reduceInfraTui(j, { str: c, name: c.toLowerCase() }).state
    const screen = renderInfraTui(j, await gatherInfra(facts()), [])
    expect(screen).toContain('(12 characters)')
    expect(screen).not.toContain('YODA-PEER')
    const done = reduceInfraTui(j, { name: 'return' })
    expect(done.effect).toEqual({ type: 'join', invite: 'YODA-PEER-q1' })
    expect(done.state.typed).toBe('')
    expect(reduceInfraTui(j, { name: 'escape' }).state).toMatchObject({ screen: 'menu', typed: '' })
  })
})

describe('commands of the infra runner', () => {
  let out: string
  const io = (over: Partial<CommandIo> = {}): CommandIo => ({ env, stdout: (s) => void (out += s), stderr: (s) => void (out += s), fetch: fakeFetch, tty: false, infra: facts(), ...over })
  beforeEach(() => void (out = ''))

  it('help is its own; a coding agent\u2019s commands, and what only root may do, are refused with the way to go', async () => {
    expect(await runCommand(['help'], io())).toBe(0)
    expect(out).toContain('sudo yoda-runner-infra [command]')
    expect(out).not.toMatch(/claude|codex|opencode|baseline|setup scan/i)
    for (const cmd of [['agent'], ['tools', 'detect'], ['baseline'], ['setup'], ['work'], ['instance', 'add']]) expect(await runCommand(cmd, io()), cmd.join(' ')).toBe(1)
    out = ''
    expect(await runCommand(['upgrade'], io())).toBe(1)
    expect(await runCommand(['auto-update', 'on'], io())).toBe(1)
    expect(out).toContain('sudo yoda-runner-infra update')
    expect(out).toContain('sudo yoda-runner-infra auto-update on')
    out = ''
    expect(await runCommand(['auto-update'], io())).toBe(0)
    expect(out).toContain('auto-update: on')
  })

  it('doctor checks the infra runner only', async () => {
    const checks = await runDoctor({ env, fetch: fakeFetch, run: facts().run, infra: facts() } as never)
    expect(checks.map((c) => c.what)).toEqual(expect.arrayContaining(['user', 'ssh', 'sealing key', 'site', 'service', 'contact', 'auto-update']))
    expect(checks.map((c) => c.what).join()).not.toMatch(/git|agent|claude|repo/)
  })

  it('the task runner\u2019s menu names the infra runner only when there is one', async () => {
    const task = { ...env, YODA_RUNNER_INFRA: undefined }
    const stub = { env: task, input: process.stdin, output: process.stdout, fetch: fakeFetch, run: facts().run, doctor: async () => [], home: tmp.dir } as never as Parameters<typeof gatherTuiStatus>[0]
    const base = await gatherTuiStatus({ ...stub, infraDir: join(tmp.dir, 'none') })
    const both = await gatherTuiStatus({ ...stub, infraDir: dir })
    const [a, b] = [formatTuiStatus(base).toString(), formatTuiStatus(both).toString()]
    expect(a).not.toContain('infra runner')
    expect(b).toContain('sudo yoda-runner-infra')
    expect({ ...both, infraHere: undefined }).toEqual({ ...base, infraHere: undefined })
  })
})

describe('the runner\u2019s half of the update', () => {
  const cfg = () => ({ name: 'default', coreUrl: 'https://yoda.example.invalid/api', token: TOKEN }) as never
  const setup = () => {
    const listeners: (() => void)[] = []
    const proc = { on: (_: string, f: () => void) => void listeners.push(f), off: () => undefined }
    const log: string[] = []
    const slots = new Slots(1)
    const end = new AbortController()
    const drain = infraDrain(proc as never)
    return { signal: () => listeners.forEach((f) => f()), log, slots, end, wait: () => drain({ cfg: cfg(), slots, signal: end.signal, log: (l) => void log.push(l), fetch: fakeFetch, sleep: () => new Promise((r) => setTimeout(r, 1)) }) }
  }
  const settle = () => new Promise((r) => setTimeout(r, 30))

  it('ends only after the signal, its turn, and the running job; no new job starts then', async () => {
    const t = setup()
    let go = false
    turn = () => Response.json({ go })
    let done: boolean | null = null
    expect(t.slots.enter()).toBe(true)
    void t.wait().then((v) => void (done = v))
    await settle()
    expect(posts).toEqual([])
    t.signal()
    await settle()
    expect(t.log.join('\n')).toContain('another runner of the site is updating: waiting')
    expect(t.slots.isWanted).toBe(false)
    go = true
    await settle()
    // Its turn, but a job runs: a batch of jobs stops after the one it is at.
    expect([done, t.slots.isWanted]).toEqual([null, true])
    t.slots.leave()
    await settle()
    expect(done).toBe(true)
    expect(t.slots.enter()).toBe(false)
  })

  it('waits while Yoda does not answer; an older Yoda without turns does not hold it up; a stop ends the wait', async () => {
    const t = setup()
    turn = () => new Response('{}', { status: 500 })
    const p = t.wait()
    t.signal()
    await settle()
    expect(t.log.join('\n')).toContain('cannot ask Yoda')
    turn = () => new Response('{}', { status: 404 })
    expect(await p).toBe(true)
    const u = setup()
    const q = u.wait()
    u.end.abort()
    expect(await q).toBe(false)
  })

  it('reports the state to Yoda when it starts, when it changes and every hour', async () => {
    let now = 0
    let timer = 0
    const report = updateReporter({ cfg: cfg(), fetch: fakeFetch, dir, timerLink: link, now: () => now, run: () => ({ status: timer }) })
    await report()
    await report()
    expect(posts).toEqual([{ path: '/api/runner/update-state', body: { auto: 'on', checkedAt: null, latest: null, result: null, started: true } }])
    writeFileSync(join(dir, 'update-state.json'), JSON.stringify({ checkedAt: '2026-12-24T01:02:03.000Z', latest: '99.0.0', result: 'refused', detail: 'never sent' }))
    await report()
    expect(posts[1]!.body).toEqual({ auto: 'on', checkedAt: '2026-12-24T01:02:03.000Z', latest: '99.0.0', result: 'refused' })
    now += 3_600_001
    await report()
    expect(posts).toHaveLength(3)
    // The timer was stopped (review of #289, S4): said at the next look.
    timer = 3
    now += 60_000
    await report()
    expect(posts[3]!.body.auto).toBe('stopped')
  })

  it('"on" is only said of a timer that runs, and a last check over a day ago is a warning (review of #289, S4)', async () => {
    const run = (status: number | null) => () => ({ status })
    expect([0, 3, 4, 1, null].map((s) => infraAuto(dir, link, run(s)))).toEqual(['on', 'stopped', 'stopped', 'on', 'on'])
    expect(infraAuto(dir, '/nowhere', run(3))).toBe('off')
    expect(autoLine('stopped', null)).toContain('its timer does not run')
    const level = async (o: Partial<InfraFactsDeps> = {}) => infraChecks(await gatherInfra(facts(o)), facts()).find((c) => c.what === 'auto-update')!.level
    const checked = (ms: number) => writeFileSync(join(dir, 'update-state.json'), JSON.stringify({ checkedAt: new Date(Date.now() - ms).toISOString(), latest: '1.124.0', result: 'current', detail: 'x' }))
    checked(3_600_000)
    expect(await level()).toBe('ok')
    expect(await level({ run: (cmd, args) => (args[0] === 'is-active' ? ({ status: 3, stdout: '', stderr: '' } as never) : facts().run(cmd, args)) })).toBe('warn')
    checked(25 * 3_600_000)
    expect(await level()).toBe('warn')
  })

  it('a release source that names an older release than Yoda\u2019s own is a warning (review of #289, S1)', async () => {
    const f = await gatherInfra(facts())
    f.core!.infra!.coreVersion = '99.1.0'
    expect(infraChecks(f, facts()).find((c) => c.what === 'releases')).toMatchObject({ level: 'warn', detail: expect.stringContaining('names 99.0.0 as the latest release, but Yoda itself is 99.1.0') })
    f.core!.infra!.coreVersion = '99.0.0'
    expect(infraChecks(f, facts()).some((c) => c.what === 'releases')).toBe(false)
  })

  it('contact counts only from this process, this version, after Yoda answered it', () => {
    const path = infraStatusPath(tmp.dir)
    const w = infraStatusWriter({ version: '1.2.3', path, pid: 42 })
    w.line(`token ${TOKEN}`)
    expect(contactProblem(42, '1.2.3', readInfraStatus(path))).toContain('has not reached Yoda')
    w.contact()
    expect(contactProblem(42, '1.2.3', readInfraStatus(path))).toBeNull()
    expect(contactProblem(43, '1.2.3', readInfraStatus(path))).toContain('process 42')
    expect(contactProblem(42, '1.2.4', readInfraStatus(path))).toContain('runs 1.2.3')
    expect(readFileSync(path, 'utf8')).not.toContain(TOKEN)
    writeFileSync(path, '{')
    expect(contactProblem(42, '1.2.3', readInfraStatus(path))).toContain('no status')
    expect(RUNNER_VERSION).toBeTruthy()
  })
})
