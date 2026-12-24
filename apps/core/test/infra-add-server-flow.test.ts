import { b64uEncode, bootstrapAad, ed25519PublicLine, runnerKeyFingerprint, sealAad, sealTo, type Me, type SshJob, type WebKey } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { infraAssets, infraAudit, infraHostKeys, infraOpsAudit, infraSshHosts, infraSshJobs, notifications, people, projectMembers, projects, runners } from '../src/db/schema.js'
import { addServerKey, requestBootstrap, startAddServer, trustHostKey } from '../src/infra/ssh/add-server.js'
import { addServerState, keyWaitTick, removeOpsView, requestRemoveOps, retargetAddServer, startKeyWait } from '../src/infra/ssh/add-server-flow.js'
import { claimSshJob, reportSshJob } from '../src/infra/ssh/jobs.js'
import { deleteAssetForever, retireAsset } from '../src/infra/service.js'
import { confirmRunnerKey, createSite, registerRunnerKey, sealKeys } from '../src/infra/ssh/vault.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import type { RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { runWork } from '../src/work/context.js'
import { resetDb, testDb, testDeps } from './helpers.js'

/** Add server on one page (1.119.0): first-contact trust, state and retry, key-only servers, restore and delete. */

let deps: AppDeps
let admin: Me
let operator: Me
let ops: Me
let projectId: string

async function person(username: string, opts: { admin?: boolean; operator?: boolean } = {}): Promise<Me> {
  const [p] = await (await testDb())
    .insert(people)
    .values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true, isAdmin: opts.admin ?? false, isInfraOperator: opts.operator ?? false })
    .returning()
  return meFromPerson(p!)
}

type TestRunner = RunnerCtx & { keys: { privateKey: WebKey; pub: string; fp: string } }

async function pairedRunner(name: string, siteId: string, version = '1.119.0'): Promise<TestRunner> {
  const { hash, prefix } = newRunnerToken()
  const [r] = await deps.db
    .insert(runners)
    .values({ name, kind: 'infra', ownerId: admin.id, accountType: null, capabilities: ['infra', 'infra-ssh'], mode: 'unattended', maxConcurrent: 1, tokenHash: hash, tokenPrefix: prefix, createdBy: admin.id, version, lastSeenAt: new Date() })
    .returning()
  const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as unknown as { publicKey: WebKey; privateKey: WebKey }
  const pub = b64uEncode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)))
  const t: TestRunner = { runner: r!, owner: admin, keys: { privateKey: pair.privateKey, pub, fp: await runnerKeyFingerprint(pub) } }
  await registerRunnerKey(deps, t, pub)
  await runWork(deps, { id: admin.id, kind: 'person' }, (ctx) => confirmRunnerKey(ctx, t.runner.id, { siteId, fingerprint: t.keys.fp }))
  return t
}

const as = <T>(me: Me, fn: Parameters<typeof runWork<T>>[2]) => runWork(deps, { id: me.id, kind: 'person' }, fn)

const ED_PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMbBjUMjKOkNf4zz1FBr3vvGaOT82AMxoAFK1x/ML6gQ test@x'
const HOST_KEY = ED_PUB.split(' ')[1]!
const FP = 'SHA256:r7bHqjWpV4G/E7RkkRTaSX6STpO8gQVa4gR0wXhHJeA'
const SITE = { name: 'DC-A', note: '', fromAddresses: ['10.20.0.15'] }
const ADDRESS = '10.20.1.9'

/** The browser: seal the one-time password for every runner of the site, bound to the host and the bootstrap id. */
async function passwordSeals(siteId: string, bootstrapId: string, user: string, opts: { hostKey?: string; expiresAt?: string } = {}) {
  const keys = await sealKeys(deps.db, siteId)
  const value = {
    kind: 'password' as const,
    password: 'Correct-Horse-9',
    targets: [{ address: ADDRESS, port: 22, user, hostKey: opts.hostKey ?? FP }],
    expiresAt: opts.expiresAt ?? new Date(Date.now() + 15 * 60_000).toISOString(),
  }
  return Promise.all(keys.map(async (k) => ({ fingerprint: k.fingerprint, blob: await sealTo(k.publicKey, value, bootstrapAad(bootstrapId, 'password', k.fingerprint)) })))
}

/** The page asks for the site key before it seals (its fingerprint goes in the seal); a runner makes it. */
async function siteKeyFor(me: Me, assetId: string, mode: 'none' | 'full', r: TestRunner) {
  expect(await as(me, (ctx) => addServerKey(ctx, me, assetId, mode))).toMatchObject({ status: 'pending' })
  await generate(r)
  return as(me, (ctx) => addServerKey(ctx, me, assetId, mode))
}

const start = (me: Me, siteId: string, extra: Record<string, unknown> = {}) =>
  as(me, (ctx) => startAddServer(ctx, me, { siteId, address: ADDRESS, port: 22, projectId, environment: 'prod', criticality: 'normal', holdsPatientData: false, noAi: false, loginUser: 'ubuntu', ...extra }))

/** The runner reads the host key (and, 1.119.0, the login methods the server offers the account). */
async function scan(r: TestRunner, opts: { key?: string; authMethods?: string[] } = {}) {
  const job = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'scan_host_key' }>
  expect(job.kind).toBe('scan_host_key')
  await reportSshJob(deps, r, { jobId: job.id, kind: 'scan_host_key', ok: true, hosts: job.hosts.map((h) => ({ assetId: h.assetId, keys: [{ algorithm: 'ssh-ed25519', key: opts.key ?? HOST_KEY, fingerprint: 'ignored' }], ...(opts.authMethods ? { authMethods: opts.authMethods } : {}) })) })
  return job
}

async function generate(r: TestRunner) {
  const job = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'generate_key' }>
  expect(job.kind).toBe('generate_key')
  const pub = ed25519PublicLine(crypto.getRandomValues(new Uint8Array(32)), 'yoda-ops@dc-a')
  const seals = await Promise.all(job.recipients.map(async (k) => ({ fingerprint: k.fingerprint, blob: await sealTo(k.publicKey, { kind: 'ssh_key', privateKey: 'pem' }, sealAad(job.credentialId, 'ssh_key', k.fingerprint)) })))
  await reportSshJob(deps, r, { jobId: job.id, kind: 'generate_key', ok: true, publicKey: pub, seals })
  return pub
}

const audit = async (action: string) => deps.db.select().from(infraOpsAudit).where(eq(infraOpsAudit.action, action))
const state = (assetId: string, me: Me = operator) => addServerState(deps.db, me, assetId)

/** A server trusted on first contact with its site key made: ready for the password or the key-only way. */
async function ready(r: TestRunner, siteId: string, mode: 'none' | 'full' = 'full', extra: Record<string, unknown> = {}) {
  const { assetId } = await start(operator, siteId, extra)
  await scan(r, { authMethods: ['publickey', 'password'] })
  await as(operator, (ctx) => trustHostKey(ctx, operator, assetId, { fingerprint: FP, compared: false }))
  expect(await as(operator, (ctx) => addServerKey(ctx, operator, assetId, mode))).toMatchObject({ status: 'pending' })
  await generate(r)
  return assetId
}

async function bootstrap(siteId: string, assetId: string, extra: Record<string, unknown> = {}) {
  const b = crypto.randomUUID()
  return as(operator, async (ctx) => requestBootstrap(ctx, operator, assetId, { bootstrapId: b, loginUser: 'ubuntu', sudoMode: 'full', seals: await passwordSeals(siteId, b, 'ubuntu'), sudoSeals: [], replace: false, ...extra }))
}

/** The first fact run with Yoda's own check. */
async function factsWithCheck(r: TestRunner, assetId: string, self = { account: true, sudo: true, restricted: true }) {
  const facts = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'facts' }>
  expect(facts).toMatchObject({ kind: 'facts', selfCheck: true })
  await reportSshJob(deps, r, { jobId: facts.id, kind: 'facts', ok: true, hosts: [{ assetId, outcome: 'ok', sets: [], selfCheck: self }] })
}

beforeEach(async () => {
  await resetDb(await testDb())
  deps = await testDeps()
  admin = await person('admin', { admin: true })
  operator = await person('operator', { operator: true })
  ops = await person('ops')
  const [p] = await deps.db.insert(projects).values({ name: 'PACS' }).returning()
  projectId = p!.id
  await deps.db.insert(projectMembers).values([
    { projectId, personId: ops.id, roles: ['OPS'] },
    { projectId, personId: operator.id, roles: ['PM'] },
  ])
})

afterEach(async () => {
  await (deps.jobs as InlineJobQueue).drain()
})

describe('Add server 1.119.0: first contact', () => {
  it('reads the key and the login methods, pins on first contact before any password, and records it', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { assetId, compareRequired } = await start(operator, siteId)
    expect(compareRequired).toBe(false)
    expect((await state(assetId)).stage).toBe('scanning')
    const job = await scan(r, { authMethods: ['publickey', 'password'] })
    expect(job.hosts[0]).toMatchObject({ probeUser: 'ubuntu' })
    const s = await state(assetId)
    expect(s).toMatchObject({ stage: 'trust', authMethods: ['publickey', 'password'], probeUser: 'ubuntu', hostKey: { status: 'scanned' }, runnerOld: false })
    // No password before the pin.
    const b = crypto.randomUUID()
    await expect(as(operator, async (ctx) => requestBootstrap(ctx, operator, assetId, { bootstrapId: b, loginUser: 'ubuntu', sudoMode: 'full', seals: await passwordSeals(siteId, b, 'ubuntu'), sudoSeals: [], replace: false }))).rejects.toMatchObject({ body: { reason: 'host_key_unconfirmed' } })
    await as(operator, (ctx) => trustHostKey(ctx, operator, assetId, { fingerprint: FP, compared: false }))
    expect((await audit('infra.hostkey.pinned'))[0]!.payload).toMatchObject({ fingerprint: FP, firstContact: true, byManager: true, via: 'wizard' })
    expect(await state(assetId)).toMatchObject({ stage: 'login', hostKey: { status: 'pinned', fingerprint: FP, firstContact: true, pinnedByName: 'operator' } })
  })

  it('a patient-data server needs one click (an acknowledgement, recorded as such)', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { assetId, compareRequired } = await start(operator, siteId, { holdsPatientData: true })
    expect(compareRequired).toBe(true)
    await scan(r)
    await expect(as(operator, (ctx) => trustHostKey(ctx, operator, assetId, { fingerprint: FP, compared: false }))).rejects.toMatchObject({ body: { reason: 'compare_required' } })
    await as(operator, (ctx) => trustHostKey(ctx, operator, assetId, { fingerprint: FP, compared: false, acknowledged: true }))
    expect((await audit('infra.hostkey.pinned'))[0]!.payload).toMatchObject({ acknowledged: true, compared: false, firstContact: true, compareRequired: true })
  })

  it('a key that differs from the pinned one stops: no password, a person decides', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await ready(r, siteId)
    // Started again: the runner reads another key.
    await start(operator, siteId)
    await scan(r, { key: ed25519PublicLine(new Uint8Array(32).fill(7), 'other').split(' ')[1]! })
    expect(await state(assetId)).toMatchObject({ stage: 'host_key_changed', hostKey: { status: 'changed' } })
    await expect(bootstrap(siteId, assetId)).rejects.toMatchObject({ body: { reason: 'host_key_unconfirmed' } })
    await expect(start(operator, siteId)).rejects.toMatchObject({ body: { reason: 'host_key_changed' } })
    await expect(as(operator, (ctx) => trustHostKey(ctx, operator, assetId, { fingerprint: FP, compared: false }))).rejects.toMatchObject({ body: { reason: 'host_key_changed' } })
  })
})

describe('Add server 1.119.0: failure and retry', () => {
  it('a wrong password says so, counts, warns before a lock, and a retry on the same page works', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await ready(r, siteId)
    for (let i = 0; i < 2; i++) {
      const jobId = await bootstrap(siteId, assetId)
      const job = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'bootstrap' }>
      expect(job.id).toBe(jobId)
      await reportSshJob(deps, r, { jobId, kind: 'bootstrap', ok: false, outcome: 'wrong_password', step: 'login', authMethods: ['publickey', 'password'] })
      const s = await state(assetId)
      expect(s).toMatchObject({ stage: 'failed', failure: { reason: 'wrong_password', step: 'login' }, failedAttempts: i + 1, lockWarning: i === 1 })
      expect(s.checks.find((c) => c.key === 'passwordDiscarded')).toMatchObject({ state: 'ok' })
    }
    // A server that takes keys only says so (not "wrong password"), and it does not count as a wrong password.
    let jobId = await bootstrap(siteId, assetId)
    await claimSshJob(deps, r)
    await reportSshJob(deps, r, { jobId, kind: 'bootstrap', ok: false, outcome: 'passwords_off', step: 'login', authMethods: ['publickey'] })
    expect(await state(assetId)).toMatchObject({ failure: { reason: 'passwords_off' }, failedAttempts: 2 })
    // keyboard-interactive asked for a code: what it asked is shown.
    jobId = await bootstrap(siteId, assetId, { authMethod: 'keyboard-interactive' })
    const kbd = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'bootstrap' }>
    expect(kbd.authMethod).toBe('keyboard-interactive')
    await reportSshJob(deps, r, { jobId, kind: 'bootstrap', ok: false, outcome: 'prompt_refused', step: 'login', prompt: 'Verification code:' })
    expect(await state(assetId)).toMatchObject({ failure: { reason: 'prompt_refused', prompt: 'Verification code:' } })

    jobId = await bootstrap(siteId, assetId)
    await claimSshJob(deps, r)
    expect((await state(assetId)).stage).toBe('working')
    await reportSshJob(deps, r, { jobId, kind: 'bootstrap', ok: true, outcome: 'ok', step: 'done', created: true, checks: { newLogin: true, sudo: true, restricted: true } })
    expect((await state(assetId)).stage).toBe('working')
    await factsWithCheck(r, assetId)
    const done = await state(assetId)
    expect(done.stage).toBe('done')
    expect(Object.fromEntries(done.checks.map((c) => [c.key, c.state]))).toEqual({ hostKey: 'ok', account: 'ok', sudo: 'ok', restricted: 'ok', newLogin: 'ok', facts: 'ok', passwordDiscarded: 'ok' })
    expect(done.sealedTo).toEqual([{ runnerName: 'infra-a', fingerprint: r.keys.fp }])
  })

  it('keyboard-interactive is not given to a runner older than 1.119.0', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await ready(r, siteId)
    await deps.db.update(runners).set({ version: '1.118.0' }).where(eq(runners.id, r.runner.id))
    r.runner.version = '1.118.0'
    const jobId = await bootstrap(siteId, assetId, { authMethod: 'keyboard-interactive' })
    expect(await claimSshJob(deps, r)).toBeNull()
    expect((await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.id, jobId)))[0]).toMatchObject({ status: 'failed', error: 'runner_old' })
    expect(await state(assetId)).toMatchObject({ stage: 'failed', failure: { reason: 'runner_old' }, runnerOld: true })
  })

  it('an unreachable address is a plain reason; a retry with another address and port unpins and reads again', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { assetId } = await start(operator, siteId)
    const job = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'scan_host_key' }>
    await reportSshJob(deps, r, { jobId: job.id, kind: 'scan_host_key', ok: true, hosts: [{ assetId, keys: [], error: 'timed out' }] })
    expect(await state(assetId)).toMatchObject({ stage: 'failed', failure: { reason: 'timeout', step: 'scan' } })
    await as(operator, (ctx) => retargetAddServer(ctx, operator, assetId, { address: '10.20.1.10', port: 2233 }, 'ubuntu'))
    const s = await state(assetId)
    expect(s).toMatchObject({ stage: 'scanning', address: '10.20.1.10', port: 2233, name: '10.20.1.10' })
    const again = await scan(r)
    expect(again.hosts[0]).toMatchObject({ address: '10.20.1.10', port: 2233, probeUser: 'ubuntu' })
    // Opening the page again: the same state (resume).
    expect((await state(assetId)).stage).toBe('trust')
  })
})

describe('Add server 1.119.0: key-only servers', () => {
  it('shows one command in two forms, tries the login by itself, then checks and runs the facts', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { assetId } = await start(operator, siteId, { port: 2233 })
    await scan(r, { authMethods: ['publickey'] })
    expect(await state(assetId)).toMatchObject({ authMethods: ['publickey'] })
    // The host key is pinned before the first login here too.
    await expect(as(operator, (ctx) => startKeyWait(ctx, operator, assetId, { sudoMode: 'full', replace: false }))).rejects.toMatchObject({ body: { reason: 'host_key_unconfirmed' } })
    await as(operator, (ctx) => trustHostKey(ctx, operator, assetId, { fingerprint: FP, compared: false }))
    expect(await as(operator, (ctx) => startKeyWait(ctx, operator, assetId, { sudoMode: 'full', replace: false }))).toMatchObject({ status: 'pending' })
    const pub = await generate(r)
    const w = await as(operator, (ctx) => startKeyWait(ctx, operator, assetId, { sudoMode: 'full', replace: false, loginUser: 'ubuntu' }))
    expect(w.status).toBe('active')
    expect(w.onServer).toContain(`sudo sh -s -- 'full' '10.20.0.15' '${pub}' <<'YODA_OPS'`)
    expect(w.fromComputer).toContain(`ssh -p 2233 'ubuntu@${ADDRESS}'`)
    expect(w.fromComputer).toContain('ssh -p 2233 -t')
    expect(`${w.onServer}${w.fromComputer}`).not.toMatch(/PRIVATE KEY|ys1\./)
    expect(await state(assetId)).toMatchObject({ stage: 'key_wait', keyWait: { tries: 1, sudoMode: 'full' } })

    // Not yet: the person has not run the command.
    let check = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'test_login' }>
    expect(check.kind).toBe('test_login')
    await reportSshJob(deps, r, { jobId: check.id, kind: 'test_login', ok: true, hosts: [{ assetId, outcome: 'auth_failed', sets: [] }] })
    expect((await audit('infra.job.failed')).length).toBe(0)
    expect(await state(assetId)).toMatchObject({ stage: 'key_wait', keyWait: { last: 'auth_failed' } })
    // Too soon for another try; then it is time.
    await as(operator, (ctx) => keyWaitTick(ctx, operator, assetId))
    expect(await claimSshJob(deps, r)).toBeNull()
    await deps.db.update(infraSshJobs).set({ finishedAt: new Date(Date.now() - 60_000) }).where(eq(infraSshJobs.id, check.id))
    await as(operator, (ctx) => keyWaitTick(ctx, operator, assetId))
    check = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'test_login' }>
    expect(check.kind).toBe('test_login')
    await reportSshJob(deps, r, { jobId: check.id, kind: 'test_login', ok: true, hosts: [{ assetId, outcome: 'ok', sets: [] }] })
    expect(await audit('infra.add_server.key_login_ok')).toHaveLength(1)
    expect((await state(assetId)).stage).toBe('working')
    await factsWithCheck(r, assetId, { account: true, sudo: true, restricted: false })
    const s = await state(assetId)
    expect(s.stage).toBe('done')
    expect(Object.fromEntries(s.checks.map((c) => [c.key, c.state]))).toMatchObject({ newLogin: 'ok', restricted: 'failed', passwordDiscarded: 'skipped' })
  })

  it('says when the wait is over', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await ready(r, siteId)
    await as(operator, (ctx) => startKeyWait(ctx, operator, assetId, { sudoMode: 'full', replace: false }))
    // The audit is append-only: the clock moves instead.
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.now() + 16 * 60_000)
      expect(await state(assetId)).toMatchObject({ stage: 'failed', failure: { reason: 'key_wait_expired' } })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Add server 1.119.0: retired servers', () => {
  it('an address of a retired server is offered back: restore it, or delete it for good and start again; the history stays', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    await pairedRunner('infra-a', siteId)
    const { assetId } = await start(operator, siteId, { name: 'pacs-db' })
    await as(operator, (ctx) => retireAsset(ctx, operator, assetId))
    await expect(start(operator, siteId)).rejects.toMatchObject({ statusCode: 409, body: { reason: 'retired', assetId, name: 'pacs-db' } })
    const restored = await start(operator, siteId, { retired: 'restore' })
    expect(restored).toMatchObject({ assetId, created: false })
    expect((await deps.db.select().from(infraAssets).where(eq(infraAssets.id, assetId)))[0]!.state).toBe('active')

    await as(operator, (ctx) => retireAsset(ctx, operator, assetId))
    const fresh = await start(operator, siteId, { retired: 'fresh', name: 'pacs-db-2' })
    expect(fresh.created).toBe(true)
    expect(fresh.assetId).not.toBe(assetId)
    expect(await deps.db.select().from(infraAssets).where(eq(infraAssets.id, assetId))).toHaveLength(0)
    const history = await deps.db.select().from(infraAudit).where(eq(infraAudit.assetId, assetId))
    expect(history.map((h) => h.action)).toEqual(expect.arrayContaining(['created', 'retired', 'restored', 'deleted']))
  })

  it('delete needs a retired asset and the rights retiring needs', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    await pairedRunner('infra-a', siteId)
    const { assetId } = await start(operator, siteId)
    await expect(as(operator, (ctx) => deleteAssetForever(ctx, operator, assetId))).rejects.toMatchObject({ body: { reason: 'not_retired' } })
    await as(operator, (ctx) => retireAsset(ctx, operator, assetId))
    const outsider = await person('outsider')
    await expect(as(outsider, (ctx) => deleteAssetForever(ctx, outsider, assetId))).rejects.toMatchObject({ statusCode: expect.any(Number) })
    await as(operator, (ctx) => deleteAssetForever(ctx, operator, assetId))
  })

  it('on retire or delete, yoda-ops and its key come off the server; when it cannot be reached the person hears so', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await ready(r, siteId)
    const jobId = await bootstrap(siteId, assetId)
    await claimSshJob(deps, r)
    await reportSshJob(deps, r, { jobId, kind: 'bootstrap', ok: true, outcome: 'ok', step: 'done', created: true })
    await factsWithCheck(r, assetId)

    // Nothing to remove where Yoda does not log in as yoda-ops.
    const other = await start(operator, siteId, { address: '10.20.1.77' })
    expect(await as(operator, (ctx) => requestRemoveOps(ctx, operator, other.assetId, 'retire'))).toEqual({ jobId: null, reason: 'no_ops' })

    await as(operator, (ctx) => retireAsset(ctx, operator, assetId))
    const { jobId: removeId } = await as(operator, (ctx) => requestRemoveOps(ctx, operator, assetId, 'delete'))
    expect(removeId).toBeTruthy()
    await as(operator, (ctx) => deleteAssetForever(ctx, operator, assetId))
    // An older runner does not get it.
    const old = await pairedRunner('infra-old', siteId, '1.118.0')
    await claimSshJob(deps, old) // its scan of the other host
    expect(await claimSshJob(deps, old)).toBeNull()
    let job = (await claimSshJob(deps, r)) as SshJob
    while (job && job.kind !== 'remove_ops') job = (await claimSshJob(deps, r)) as SshJob
    expect(job).toMatchObject({ id: removeId, kind: 'remove_ops', host: { address: ADDRESS, hostKey: { fingerprint: FP }, sudoMode: 'nopasswd', login: { loginUser: 'yoda-ops', kind: 'ssh_key' } } })
    await reportSshJob(deps, r, { jobId: removeId!, kind: 'remove_ops', ok: false, outcome: 'unreachable', keyRemoved: false, sudoRemoved: false, accountRemoved: false })
    expect(await removeOpsView(deps.db, operator, removeId!)).toMatchObject({ status: 'failed', outcome: 'unreachable', keyRemoved: false })
    expect((await audit('infra.remove_ops.failed'))[0]!.summary).toMatch(/ยังอยู่บนเครื่อง/)
    expect((await deps.db.select().from(notifications).where(eq(notifications.personId, operator.id))).some((n) => n.kind === 'security_alert')).toBe(true)
  })

  it('the old runner without 1.119.0 is said so instead of a removal', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await ready(r, siteId)
    await deps.db.update(infraSshHosts).set({ credentialId: (await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.kind, 'generate_key')))[0]!.payload.credentialId as string }).where(eq(infraSshHosts.assetId, assetId))
    await deps.db.update(runners).set({ version: '1.118.0' })
    expect(await as(operator, (ctx) => requestRemoveOps(ctx, operator, assetId, 'retire'))).toEqual({ jobId: null, reason: 'runner_old' })
  })
})

void infraHostKeys
void bootstrapAad
