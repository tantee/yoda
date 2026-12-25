import { spawnSync } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { maskFeedToken, b64uEncode, bootstrapAad, ed25519PublicLine, runnerKeyFingerprint, sealAad, sealTo, type Me, type SshJob, type WebKey } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp, LOGGER_OPTIONS, type AppDeps } from '../src/app.js'
import { infraAssetProjects, infraAssets, infraAudit, infraHostKeys, infraOpsAudit, infraSetupLinks, infraSites, infraSshHosts, infraSshJobs, notifications, people, projectMembers, projects, runners } from '../src/db/schema.js'
import { addServerKey, cancelRemoveOps, requestBootstrap, startAddServer, trustHostKey } from '../src/infra/ssh/add-server.js'
import { addServerState, keyWaitTick, removeOpsView, requestRemoveOps, retargetAddServer, startKeyWait } from '../src/infra/ssh/add-server-flow.js'
import { claimSshJob, reportSshJob, sweepSshJobs } from '../src/infra/ssh/jobs.js'
import { requestScan, setSshHost } from '../src/infra/ssh/hosts.js'
import { deleteAssetForever, restoreAsset, retireAsset } from '../src/infra/service.js'
import { confirmRunnerKey, createSite, registerRunnerKey, sealKeys } from '../src/infra/ssh/vault.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import type { RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { runWork } from '../src/work/context.js'
import { resetDb, testDb, testDeps } from './helpers.js'

/** Add server on one page (1.120.0): first-contact trust, state and retry, key-only servers, restore and delete. */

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

async function pairedRunner(name: string, siteId: string, version = '1.120.0'): Promise<TestRunner> {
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
/** Yoda's configured public URL. */
const PUBLIC_URL = 'https://yoda.example.org'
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

/** The runner reads the host key (and, 1.120.0, the login methods the server offers the account). */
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

describe('Add server 1.120.0: first contact', () => {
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

describe('Add server 1.120.0: failure and retry', () => {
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

  it('keyboard-interactive is not given to a runner older than 1.120.0', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await ready(r, siteId)
    await deps.db.update(runners).set({ version: '1.119.0' }).where(eq(runners.id, r.runner.id))
    r.runner.version = '1.119.0'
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

describe('Add server 1.120.0: key-only servers', () => {
  it('shows one command in two forms, tries the login by itself, then checks and runs the facts', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { assetId } = await start(operator, siteId, { port: 2233 })
    await scan(r, { authMethods: ['publickey'] })
    expect(await state(assetId)).toMatchObject({ authMethods: ['publickey'] })
    // The host key is pinned before the first login here too.
    await expect(as(operator, (ctx) => startKeyWait(ctx, operator, assetId, { sudoMode: 'full', replace: false }, PUBLIC_URL))).rejects.toMatchObject({ body: { reason: 'host_key_unconfirmed' } })
    await as(operator, (ctx) => trustHostKey(ctx, operator, assetId, { fingerprint: FP, compared: false }))
    expect(await as(operator, (ctx) => startKeyWait(ctx, operator, assetId, { sudoMode: 'full', replace: false }, PUBLIC_URL))).toMatchObject({ status: 'pending' })
    const pub = await generate(r)
    const w = await as(operator, (ctx) => startKeyWait(ctx, operator, assetId, { sudoMode: 'full', replace: false, loginUser: 'ubuntu' }, PUBLIC_URL))
    expect(w.status).toBe('active')
    // The site's name in the key's comment stays out of the command.
    expect(w.onServer).toContain(`set -- 'full' '10.20.0.15' '${pub.split(' ').slice(0, 2).join(' ')} yoda-ops'\n`)
    expect(w.onServer).toMatch(/^sudo sh <<'YODA_OPS'\n/)
    expect(w.fromComputer).toContain(`ssh -p 2233 'ubuntu@${ADDRESS}'`)
    expect(w.fromComputer).toContain('ssh -p 2233 -t')
    expect(`${w.onServer}${w.fromComputer}`).not.toMatch(/PRIVATE KEY|ys1\./)
    // Security review of #280, S3: no login check before the person had a minute to run the command.
    const waiting = await state(assetId)
    expect(waiting).toMatchObject({ stage: 'key_wait', keyWait: { tries: 0, sudoMode: 'full' } })
    expect(Date.parse(waiting.keyWait!.nextAt!) - Date.now()).toBeGreaterThan(50_000)
    expect(await claimSshJob(deps, r)).toBeNull()
    await as(operator, (ctx) => keyWaitTick(ctx, operator, assetId))
    expect(await claimSshJob(deps, r)).toBeNull()

    // "I ran it, check now": one check at once. Not in yet.
    await as(operator, (ctx) => keyWaitTick(ctx, operator, assetId, true))
    let check = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'test_login' }>
    expect(check.kind).toBe('test_login')
    await reportSshJob(deps, r, { jobId: check.id, kind: 'test_login', ok: true, hosts: [{ assetId, outcome: 'auth_failed', sets: [] }] })
    expect((await audit('infra.job.failed')).length).toBe(0)
    expect(await state(assetId)).toMatchObject({ stage: 'key_wait', keyWait: { tries: 1, last: 'auth_failed' } })
    // Too soon for another regular try; two and a half minutes later it is time.
    await as(operator, (ctx) => keyWaitTick(ctx, operator, assetId))
    expect(await claimSshJob(deps, r)).toBeNull()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.now() + 151_000)
      await as(operator, (ctx) => keyWaitTick(ctx, operator, assetId))
    } finally {
      vi.useRealTimers()
    }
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

  it('checks the login at most four times in ten minutes, "check now" included (S3)', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await ready(r, siteId)
    await as(operator, (ctx) => startKeyWait(ctx, operator, assetId, { sudoMode: 'full', replace: false }, PUBLIC_URL))
    for (let i = 0; i < 4; i++) {
      await as(operator, (ctx) => keyWaitTick(ctx, operator, assetId, true))
      const check = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'test_login' }>
      expect(check.kind).toBe('test_login')
      await reportSshJob(deps, r, { jobId: check.id, kind: 'test_login', ok: true, hosts: [{ assetId, outcome: 'auth_failed', sets: [] }] })
    }
    const { nextAt } = await as(operator, (ctx) => keyWaitTick(ctx, operator, assetId, true))
    expect(await claimSshJob(deps, r)).toBeNull()
    expect(Date.parse(nextAt!) - Date.now()).toBeGreaterThan(9 * 60_000)
    expect(await state(assetId)).toMatchObject({ keyWait: { tries: 4, nextAt } })
  })

  it('says when the wait is over', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await ready(r, siteId)
    await as(operator, (ctx) => startKeyWait(ctx, operator, assetId, { sudoMode: 'full', replace: false }, PUBLIC_URL))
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

describe('Add server 1.120.0: retired servers', () => {
  it('an address of a retired server is offered back: restore it, or delete it for good and start again; the history stays', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    await pairedRunner('infra-a', siteId)
    const { assetId } = await start(operator, siteId, { name: 'pacs-db' })
    await as(operator, (ctx) => retireAsset(ctx, operator, assetId))
    await expect(start(operator, siteId)).rejects.toMatchObject({ statusCode: 409, body: { reason: 'retired', assetId, name: 'pacs-db', canOpen: true } })
    // 1.122.1: an operator outside its projects gets no link to a page they may not open.
    await deps.db.delete(infraAssetProjects).where(eq(infraAssetProjects.assetId, assetId))
    await expect(start(operator, siteId)).rejects.toMatchObject({ body: { reason: 'retired', canOpen: false } })
    await deps.db.insert(infraAssetProjects).values({ assetId, projectId, relation: 'owns' })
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
    const old = await pairedRunner('infra-old', siteId, '1.119.0')
    await claimSshJob(deps, old) // its scan of the other host
    expect(await claimSshJob(deps, old)).toBeNull()
    let job = (await claimSshJob(deps, r)) as SshJob
    while (job && job.kind !== 'remove_ops') job = (await claimSshJob(deps, r)) as SshJob
    expect(job).toMatchObject({ id: removeId, kind: 'remove_ops', host: { address: ADDRESS, hostKey: { fingerprint: FP }, sudoMode: 'nopasswd', login: { loginUser: 'yoda-ops', kind: 'ssh_key' } } })
    await reportSshJob(deps, r, { jobId: removeId!, kind: 'remove_ops', ok: false, outcome: 'unreachable', keyRemoved: false, sudoRemoved: false, accountRemoved: false, accountRemoving: false })
    expect(await removeOpsView(deps.db, operator, removeId!)).toMatchObject({ status: 'failed', outcome: 'unreachable', keyRemoved: false })
    expect((await audit('infra.remove_ops.failed'))[0]!.summary).toMatch(/ยังอยู่บนเครื่อง/)
    expect((await deps.db.select().from(notifications).where(eq(notifications.personId, operator.id))).some((n) => n.kind === 'security_alert')).toBe(true)
  })

  it('the old runner without 1.120.0 is said so instead of a removal', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await ready(r, siteId)
    await deps.db.update(infraSshHosts).set({ credentialId: (await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.kind, 'generate_key')))[0]!.payload.credentialId as string }).where(eq(infraSshHosts.assetId, assetId))
    await deps.db.update(runners).set({ version: '1.119.0' })
    expect(await as(operator, (ctx) => requestRemoveOps(ctx, operator, assetId, 'retire'))).toEqual({ jobId: null, reason: 'runner_old' })
  })
})

/** Security review of #280 (a202bdf5): each test failed on that commit. */
describe('Add server 1.120.0: security review of #280', () => {
  /** A server Yoda logs in to as yoda-ops, then retired with a removal queued (no runner took it yet). */
  async function retiredWithRemoval(r: TestRunner, siteId: string) {
    const assetId = await ready(r, siteId)
    const jobId = await bootstrap(siteId, assetId)
    await claimSshJob(deps, r)
    await reportSshJob(deps, r, { jobId, kind: 'bootstrap', ok: true, outcome: 'ok', step: 'done', created: true })
    await factsWithCheck(r, assetId)
    await as(operator, (ctx) => retireAsset(ctx, operator, assetId))
    const { jobId: removeId } = await as(operator, (ctx) => requestRemoveOps(ctx, operator, assetId, 'retire'))
    expect(removeId).toBeTruthy()
    return { assetId, removeId: removeId! }
  }
  const job = async (id: string) => (await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.id, id)))[0]!

  it('M4: restore cancels a queued removal, so it never runs against the server in use', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { assetId, removeId } = await retiredWithRemoval(r, siteId)
    await as(operator, async (ctx) => {
      await restoreAsset(ctx, operator, assetId)
      await cancelRemoveOps(ctx, { assetId }, 'restored')
    })
    expect(await job(removeId)).toMatchObject({ status: 'cancelled', error: 'restored' })
    expect(await claimSshJob(deps, r)).toBeNull()
  })

  it('M4: Add server with the restore choice, or deleting and adding again, cancels it too', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { removeId } = await retiredWithRemoval(r, siteId)
    await start(operator, siteId, { retired: 'restore' })
    expect(await job(removeId)).toMatchObject({ status: 'cancelled', error: 'restored' })


    const assetId = (await job(removeId)).assetIds[0]!
    await as(operator, (ctx) => retireAsset(ctx, operator, assetId))
    const again = await as(operator, (ctx) => requestRemoveOps(ctx, operator, assetId, 'delete'))
    expect(again.jobId).toBeTruthy()
    await as(operator, (ctx) => deleteAssetForever(ctx, operator, assetId))
    await start(operator, siteId)
    expect(await job(again.jobId!)).toMatchObject({ status: 'cancelled', error: 'added_again' })
  })

  it('M4: a removal still queued after an hour ends as expired, and admins and infra operators hear yoda-ops is still there (N5)', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { removeId } = await retiredWithRemoval(r, siteId)
    await deps.db.update(infraSshJobs).set({ createdAt: new Date(Date.now() - 61 * 60_000) }).where(eq(infraSshJobs.id, removeId))
    expect(await claimSshJob(deps, r)).toBeNull()
    expect(await job(removeId)).toMatchObject({ status: 'failed', error: 'expired' })
    expect(await removeOpsView(deps.db, operator, removeId)).toMatchObject({ status: 'failed', outcome: 'expired' })
    for (const p of [operator, admin]) {
      expect((await deps.db.select().from(notifications).where(eq(notifications.personId, p.id))).some((n) => n.kind === 'security_alert')).toBe(true)
    }
  })

  it('M4: a removal for an address that is in use again is dropped when a runner claims it', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { assetId, removeId } = await retiredWithRemoval(r, siteId)
    // Restored some other way than the two paths above (an older core, a direct fix): the claim still checks.
    await deps.db.update(infraAssets).set({ state: 'active' }).where(eq(infraAssets.id, assetId))
    expect(await claimSshJob(deps, r)).toBeNull()
    expect(await job(removeId)).toMatchObject({ status: 'cancelled', error: 'in_use' })
  })

  it('M4: removals an older runner cannot do do not keep other work from it', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { removeId } = await retiredWithRemoval(r, siteId)
    const tpl = await job(removeId)
    await deps.db.insert(infraSshJobs).values(Array.from({ length: 25 }, () => ({ kind: tpl.kind, siteId, status: 'queued' as const, requestedBy: tpl.requestedBy, assetIds: tpl.assetIds, payload: tpl.payload })))
    await deps.db.update(runners).set({ version: '1.119.0' }).where(eq(runners.id, r.runner.id))
    r.runner.version = '1.119.0'
    const other = await start(operator, siteId, { address: '10.20.1.77' })
    expect(await claimSshJob(deps, r)).toMatchObject({ kind: 'scan_host_key', hosts: [{ assetId: other.assetId }] })
  })

  it('M5: only admins and infra operators may take yoda-ops off a server; others are told whom to ask', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await ready(r, siteId)
    const jobId = await bootstrap(siteId, assetId)
    await claimSshJob(deps, r)
    await reportSshJob(deps, r, { jobId, kind: 'bootstrap', ok: true, outcome: 'ok', step: 'done', created: true })
    const dev = await person('dev')
    await deps.db.insert(projectMembers).values({ projectId, personId: dev.id, roles: ['DEV'] })
    await as(dev, (ctx) => retireAsset(ctx, dev, assetId))
    expect(await as(dev, (ctx) => requestRemoveOps(ctx, dev, assetId, 'retire'))).toEqual({ jobId: null, reason: 'not_allowed', removeBy: ['admin', 'operator'] })
    expect((await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.kind, 'remove_ops')))).toHaveLength(0)
  })

  it('M6: key-wait needs the patient-data click, as the password way does', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { assetId } = await start(operator, siteId, { holdsPatientData: true })
    await scan(r, { authMethods: ['publickey'] })
    // Pinned on the server page, with no click on this server's key.
    await deps.db.update(infraHostKeys).set({ status: 'confirmed', algorithm: 'ssh-ed25519', key: HOST_KEY, fingerprint: FP, confirmedByManager: true, confirmedAt: new Date() }).where(eq(infraHostKeys.assetId, assetId))
    await expect(as(operator, (ctx) => startKeyWait(ctx, operator, assetId, { sudoMode: 'full', replace: false }, PUBLIC_URL))).rejects.toMatchObject({ body: { reason: 'compare_required' } })
  })

  it('M6: key-wait follows the project rule for an operator outside the project', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await ready(r, siteId)
    const outside = await person('operator-2', { operator: true })
    await expect(as(outside, (ctx) => startKeyWait(ctx, outside, assetId, { sudoMode: 'full', replace: false }, PUBLIC_URL))).rejects.toMatchObject({ body: { reason: 'not_operator' } })
    // The person whose own run made the server: the check may run before the project rule is set up.
    await as(operator, (ctx) => startKeyWait(ctx, operator, assetId, { sudoMode: 'full', replace: false }, PUBLIC_URL))
    await as(operator, (ctx) => keyWaitTick(ctx, operator, assetId, true))
    const check = (await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.kind, 'test_login')))[0]!
    expect(check.payload).toMatchObject({ keyWait: true, wizard: true })
  })

  it('M7: starting again keeps patient data and no AI, and never touches a server of another site', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    await pairedRunner('infra-a', siteId)
    const { assetId } = await start(operator, siteId, { holdsPatientData: true, noAi: true })
    await as(operator, (ctx) => retireAsset(ctx, operator, assetId))

    const siteB = await as(admin, (ctx) => createSite(ctx, { ...SITE, name: 'DC-B' }))
    await pairedRunner('infra-b', siteB)
    await expect(start(operator, siteB, { retired: 'fresh' })).rejects.toMatchObject({ body: { reason: 'other_site' } })
    expect(await deps.db.select().from(infraAssets).where(eq(infraAssets.id, assetId))).toHaveLength(1)

    const fresh = await start(operator, siteId, { retired: 'fresh', holdsPatientData: false, noAi: false })
    expect((await deps.db.select().from(infraAssets).where(eq(infraAssets.id, fresh.assetId)))[0]).toMatchObject({ holdsPatientData: true, noAi: true })
  })

  it('S1: a late scan of the address before a retry is not stored for the new one', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { assetId } = await start(operator, siteId)
    await as(operator, (ctx) => retargetAddServer(ctx, operator, assetId, { address: '10.20.1.10', port: 22 }))
    const old = await scan(r)
    expect(old.hosts[0]).toMatchObject({ address: ADDRESS })
    expect((await deps.db.select().from(infraHostKeys).where(eq(infraHostKeys.assetId, assetId)))).toHaveLength(0)
    expect(await audit('infra.hostkey.scan_ignored')).toHaveLength(1)
    const fresh = await scan(r)
    expect(fresh.hosts[0]).toMatchObject({ address: '10.20.1.10' })
    expect((await deps.db.select().from(infraHostKeys).where(eq(infraHostKeys.assetId, assetId)))[0]).toMatchObject({ status: 'scanned' })
  })

  it('S2: no retry or start-again while a password job is live', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await ready(r, siteId)
    await bootstrap(siteId, assetId)
    await expect(as(operator, (ctx) => retargetAddServer(ctx, operator, assetId, { address: '10.20.1.10', port: 22 }))).rejects.toMatchObject({ statusCode: 409, body: { error: 'bootstrap_running' } })
    await claimSshJob(deps, r)
    await expect(as(operator, (ctx) => retargetAddServer(ctx, operator, assetId, { address: '10.20.1.10', port: 22 }))).rejects.toMatchObject({ statusCode: 409, body: { error: 'bootstrap_running' } })
  })

  it('S4: after 5 wrong passwords in an hour core refuses, says when to try again, and deleting does not reset it', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    let assetId = await ready(r, siteId)
    for (let i = 0; i < 5; i++) {
      const jobId = await bootstrap(siteId, assetId)
      await claimSshJob(deps, r)
      await reportSshJob(deps, r, { jobId, kind: 'bootstrap', ok: false, outcome: 'wrong_password', step: 'login' })
    }
    const refusedErr = await bootstrap(siteId, assetId).catch((e: { statusCode: number; body: { error: string; retryAt?: string } }) => e)
    expect(refusedErr).toMatchObject({ statusCode: 422, body: { reason: 'too_many_wrong_passwords' } })
    const retryAt = Date.parse((refusedErr as { body: { retryAt: string } }).body.retryAt)
    expect(retryAt - Date.now()).toBeGreaterThan(50 * 60_000)
    expect(await state(assetId)).toMatchObject({ failedAttempts: 5, retryAt: expect.any(String) })

    await as(operator, (ctx) => retireAsset(ctx, operator, assetId))
    await as(operator, (ctx) => deleteAssetForever(ctx, operator, assetId))
    assetId = (await start(operator, siteId)).assetId
    await scan(r, { authMethods: ['password'] })
    await as(operator, (ctx) => trustHostKey(ctx, operator, assetId, { fingerprint: FP, compared: false }))
    await expect(bootstrap(siteId, assetId)).rejects.toMatchObject({ statusCode: 422, body: { reason: 'too_many_wrong_passwords' } })
  })

  it('N1: loopback and link-local addresses are refused; private ones are not', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    await pairedRunner('infra-a', siteId)
    for (const address of ['127.0.0.1', 'localhost', '169.254.169.254', '::1', 'fe80::1'])
      await expect(start(operator, siteId, { address })).rejects.toMatchObject({ body: { reason: 'address_not_allowed' } })
    const { assetId } = await start(operator, siteId, { address: '192.168.1.20' })
    await expect(as(operator, (ctx) => retargetAddServer(ctx, operator, assetId, { address: '127.0.0.53', port: 22 }))).rejects.toMatchObject({ body: { reason: 'address_not_allowed' } })
  })

  it('N2: a one-time password no runner took is wiped at its expiry with no runner asking for work', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await ready(r, siteId)
    const jobId = await bootstrap(siteId, assetId)
    await deps.db.update(infraSshJobs).set({ createdAt: new Date(Date.now() - 20 * 60_000) }).where(eq(infraSshJobs.id, jobId))
    await sweepSshJobs(deps)
    const j = await job(jobId)
    expect(j.status).not.toBe('queued')
    expect(JSON.stringify(j.payload)).not.toMatch(/"blob"/)
  })
})

/** Re-check of #280 (450e3546): each test failed on that code. */
describe('Add server 1.120.0: re-check of #280', () => {
  const job = async (id: string) => (await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.id, id)))[0]!
  /** A server Yoda logs in to as yoda-ops. */
  async function withOps(r: TestRunner, siteId: string) {
    const assetId = await ready(r, siteId)
    const jobId = await bootstrap(siteId, assetId)
    await claimSshJob(deps, r)
    await reportSshJob(deps, r, { jobId, kind: 'bootstrap', ok: true, outcome: 'ok', step: 'done', created: true })
    await factsWithCheck(r, assetId)
    return assetId
  }
  async function retiredWithRemoval(r: TestRunner, siteId: string) {
    const assetId = await withOps(r, siteId)
    await as(operator, (ctx) => retireAsset(ctx, operator, assetId))
    const { jobId } = await as(operator, (ctx) => requestRemoveOps(ctx, operator, assetId, 'retire'))
    return { assetId, removeId: jobId! }
  }
  /** An active server of `siteId` at `address`, with `hostKey` pinned (made outside Add server). */
  async function activeAt(siteId: string, address: string, hostKey?: string) {
    const [a] = await deps.db.insert(infraAssets).values({ kind: 'host', name: `other-${address}`, environment: 'prod' }).returning()
    await deps.db.insert(infraSshHosts).values({ assetId: a!.id, siteId, address, port: 22 })
    if (hostKey) await deps.db.insert(infraHostKeys).values({ assetId: a!.id, status: 'confirmed', algorithm: 'ssh-ed25519', key: hostKey, fingerprint: FP, confirmedAt: new Date() })
    return a!.id
  }
  const alerts = async (p: Me) => (await deps.db.select().from(notifications).where(eq(notifications.personId, p.id))).filter((n) => n.kind === 'security_alert').length

  it('A1: another site\'s server at the same private address neither cancels the removal nor counts as in use', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { removeId } = await retiredWithRemoval(r, siteId)
    const siteB = await as(admin, (ctx) => createSite(ctx, { ...SITE, name: 'DC-B' }))
    await as(operator, (ctx) => cancelRemoveOps(ctx, { siteId: siteB, address: ADDRESS, port: 22 }, 'added_again'))
    expect(await job(removeId)).toMatchObject({ status: 'queued' })
    await activeAt(siteB, ADDRESS)
    expect(await claimSshJob(deps, r)).toMatchObject({ id: removeId, kind: 'remove_ops' })
  })

  it('A2: "account kept" counts only when the key and the sudo file are gone; otherwise yoda-ops is still there', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { removeId } = await retiredWithRemoval(r, siteId)
    await claimSshJob(deps, r)
    const before = await alerts(operator)
    await reportSshJob(deps, r, { jobId: removeId, kind: 'remove_ops', ok: true, outcome: 'account_kept', keyRemoved: false, sudoRemoved: true, accountRemoved: false, accountRemoving: false })
    expect(await alerts(operator)).toBeGreaterThan(before)
    expect((await audit('infra.remove_ops.done'))[0]!.summary).not.toMatch(/ไม่ได้สร้างโดย Yoda/)
  })

  it('A3: restore and adding again wait while a runner is removing yoda-ops; a removal that never reports raises the alert', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { assetId, removeId } = await retiredWithRemoval(r, siteId)
    expect(await claimSshJob(deps, r)).toMatchObject({ id: removeId })
    await expect(start(operator, siteId, { retired: 'restore' })).rejects.toMatchObject({ statusCode: 409, body: { error: 'remove_ops_running' } })
    expect((await deps.db.select().from(infraAssets).where(eq(infraAssets.id, assetId)))[0]!.state).toBe('retired')
    await deps.db.update(infraSshJobs).set({ claimedAt: new Date(Date.now() - 3 * 3600_000) }).where(eq(infraSshJobs.id, removeId))
    const before = await alerts(admin)
    await sweepSshJobs(deps)
    expect(await job(removeId)).toMatchObject({ status: 'failed', error: 'timed_out' })
    expect(await alerts(admin)).toBeGreaterThan(before)
    expect((await audit('infra.remove_ops.failed')).length).toBe(1)
  })

  it('A4: "nothing to remove" comes before "ask someone else"', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    await pairedRunner('infra-a', siteId)
    const { assetId } = await start(operator, siteId)
    const dev = await person('dev')
    await deps.db.insert(projectMembers).values({ projectId, personId: dev.id, roles: ['DEV'] })
    expect(await as(dev, (ctx) => requestRemoveOps(ctx, dev, assetId, 'retire'))).toEqual({ jobId: null, reason: 'no_ops' })
  })

  it('A6 (S3): starting the wait again does not give the key check a new budget', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await ready(r, siteId)
    for (let i = 0; i < 4; i++) {
      await as(operator, (ctx) => startKeyWait(ctx, operator, assetId, { sudoMode: 'full', replace: false }, PUBLIC_URL))
      await as(operator, (ctx) => keyWaitTick(ctx, operator, assetId, true))
      const check = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'test_login' }>
      expect(check.kind).toBe('test_login')
      await reportSshJob(deps, r, { jobId: check.id, kind: 'test_login', ok: true, hosts: [{ assetId, outcome: 'auth_failed', sets: [] }] })
    }
    await as(operator, (ctx) => startKeyWait(ctx, operator, assetId, { sudoMode: 'full', replace: false }, PUBLIC_URL))
    await as(operator, (ctx) => keyWaitTick(ctx, operator, assetId, true))
    expect(await claimSshJob(deps, r)).toBeNull()
  })

  it('A6 (S4): password requests at the same moment are taken one at a time', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await ready(r, siteId)
    const results = await Promise.allSettled([bootstrap(siteId, assetId), bootstrap(siteId, assetId), bootstrap(siteId, assetId), bootstrap(siteId, assetId)])
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1)
    for (const x of results.filter((x) => x.status === 'rejected')) expect((x as PromiseRejectedResult).reason).toMatchObject({ statusCode: 409, body: { error: 'bootstrap_running' } })
    expect((await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.kind, 'bootstrap')))).toHaveLength(1)
  })

  it('A7: an operator outside the project cannot make the key check run', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await ready(r, siteId)
    await as(operator, (ctx) => startKeyWait(ctx, operator, assetId, { sudoMode: 'full', replace: false }, PUBLIC_URL))
    const outside = await person('operator-2', { operator: true })
    await expect(as(outside, (ctx) => keyWaitTick(ctx, outside, assetId, true))).rejects.toMatchObject({ body: { reason: 'not_operator' } })
    expect((await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.kind, 'test_login')))).toHaveLength(0)
  })

  it('A8: the same machine in use under another address (its pinned key) drops the removal', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { removeId } = await retiredWithRemoval(r, siteId)
    await activeAt(siteId, 'pacs-db.hospital.test', HOST_KEY)
    expect(await claimSshJob(deps, r)).toBeNull()
    expect(await job(removeId)).toMatchObject({ status: 'cancelled', error: 'in_use' })
  })

  it('A9: every form of a loopback or link-local address is refused', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    await pairedRunner('infra-a', siteId)
    for (const address of ['127.1', '2130706433', '0x7f000001', '0177.0.0.1', '017700000001', '0', '2852039166', '::ffff:7f00:1', '0:0:0:0:0:ffff:7f00:1', '::ffff:a9fe:a9fe', 'ip6-localhost', 'localhost.localdomain'])
      await expect(start(operator, siteId, { address }), address).rejects.toMatchObject({ body: { reason: 'address_not_allowed' } })
  })
})

/** Follow-ups to the review of #280 (1.121.1): each test failed on b13610a7. */
describe('Add server 1.121.1: follow-ups to the review of #280', () => {
  const alerts = async (p: Me) => (await deps.db.select().from(notifications).where(eq(notifications.personId, p.id))).filter((n) => n.kind === 'security_alert').length
  async function retiredWithRemoval(r: TestRunner, siteId: string) {
    const assetId = await ready(r, siteId)
    const jobId = await bootstrap(siteId, assetId)
    await claimSshJob(deps, r)
    await reportSshJob(deps, r, { jobId, kind: 'bootstrap', ok: true, outcome: 'ok', step: 'done', created: true })
    await factsWithCheck(r, assetId)
    await as(operator, (ctx) => retireAsset(ctx, operator, assetId))
    const { jobId: removeId } = await as(operator, (ctx) => requestRemoveOps(ctx, operator, assetId, 'retire'))
    return { assetId, removeId: removeId! }
  }

  it('every scan is marked for the runner address check, with or without an account name', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { assetId } = await start(operator, siteId, { loginUser: undefined })
    const first = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'scan_host_key' }>
    expect(first.hosts[0]).toMatchObject({ assetId, checkAddress: true })
    expect(first.hosts[0]!.probeUser).toBeUndefined()
    // The server page's scan.
    await as(operator, (ctx) => requestScan(ctx, operator, [assetId]))
    const again = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'scan_host_key' }>
    expect(again.hosts[0]).toMatchObject({ assetId, checkAddress: true })
  })

  it('a removal dropped only because another server has the same host key raises the alert (a clone may share it)', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { removeId } = await retiredWithRemoval(r, siteId)
    const [a] = await deps.db.insert(infraAssets).values({ kind: 'host', name: 'pacs-db-clone', environment: 'prod' }).returning()
    await deps.db.insert(infraSshHosts).values({ assetId: a!.id, siteId, address: '10.20.1.50', port: 22 })
    await deps.db.insert(infraHostKeys).values({ assetId: a!.id, status: 'confirmed', algorithm: 'ssh-ed25519', key: HOST_KEY, fingerprint: FP, confirmedAt: new Date() })
    const before = await alerts(admin)
    expect(await claimSshJob(deps, r)).toBeNull()
    expect((await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.id, removeId)))[0]).toMatchObject({ status: 'cancelled', error: 'in_use' })
    expect(await alerts(admin)).toBeGreaterThan(before)
    const [cancel] = await audit('infra.remove_ops.cancelled')
    expect(cancel!.payload).toMatchObject({ reason: 'same_host_key', assetId: a!.id })
    expect(cancel!.summary).toMatch(/10\.20\.1\.50/)
  })

  it('a removal dropped because its own address is in use again raises no alert', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { assetId } = await retiredWithRemoval(r, siteId)
    await deps.db.update(infraAssets).set({ state: 'active' }).where(eq(infraAssets.id, assetId))
    const before = await alerts(admin)
    expect(await claimSshJob(deps, r)).toBeNull()
    expect(await alerts(admin)).toBe(before)
    expect((await audit('infra.remove_ops.cancelled'))[0]!.payload).toMatchObject({ reason: 'in_use' })
  })

  it('the NAT64 forms of loopback and link-local are refused', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    await pairedRunner('infra-a', siteId)
    for (const address of ['64:ff9b::7f00:1', '64:ff9b::a9fe:a9fe', '64:ff9b:1::7f00:1'])
      await expect(start(operator, siteId, { address }), address).rejects.toMatchObject({ body: { reason: 'address_not_allowed' } })
  })
})

void infraHostKeys
void bootstrapAad

/** The short address of the key-only script (1.123.0): public, and what it answers runs as root. */
describe('Add server 1.123.0: the short address of the key-only command', () => {
  const wait = (assetId: string, publicUrl = PUBLIC_URL, mode: 'none' | 'full' = 'full') => as(operator, (ctx) => startKeyWait(ctx, operator, assetId, { sudoMode: mode, replace: false }, publicUrl))
  const tokenOf = (url: string) => url.split('/').pop()!
  async function serverWithLink(extra: Record<string, unknown> = {}) {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await ready(r, siteId, 'full', extra)
    const w = await wait(assetId)
    return { siteId, r, assetId, w, token: tokenOf(w.link!.url) }
  }
  let app: Awaited<ReturnType<typeof buildApp>> | null = null
  const http = async () => (app ??= await buildApp(deps))
  const get = async (token: string, headers: Record<string, string> = {}) => (await http()).inject({ method: 'GET', url: `/s/${token}`, headers })
  afterEach(async () => {
    await app?.close()
    app = null
  })
  /** The one answer every token that does not work gets. */
  const GONE = { status: 404, body: `# Yoda\necho 'Yoda: this command does not work any more. Make a new one on the Add server page.' >&2\nexit 1\n` }
  const answer = async (token: string) => {
    const x = await get(token)
    const { date: _d, ...headers } = x.headers
    return { status: x.statusCode, body: x.body, headers }
  }

  it('serves the very script the page shows, with no sign-in, as plain text nobody keeps', async () => {
    const { w, token, assetId } = await serverWithLink({ name: 'secret-server-name', holdsPatientData: false })
    expect(w.link!.url).toMatch(/^https:\/\/yoda\.example\.org\/api\/s\/[A-Za-z0-9_-]{32}$/)
    const x = await get(token)
    expect(x.statusCode).toBe(200)
    expect(x.body).toBe(w.script)
    // One source for every way to run it.
    expect(w.onServer).toContain(x.body.trimEnd())
    expect(w.fromComputer).toContain(x.body.trimEnd())
    expect(x.headers).toMatchObject({ 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-robots-tag': 'noindex, nofollow, noarchive', 'referrer-policy': 'no-referrer' })
    // Nothing about the server, its project, the site or the person.
    for (const secret of ['secret-server-name', ADDRESS, 'PACS', 'DC-A', 'dc-a', 'operator', assetId, w.link!.id, token]) expect(x.body, secret).not.toContain(secret)
    // Only the hash is kept.
    const rows = await deps.db.select().from(infraSetupLinks)
    expect(rows).toHaveLength(1)
    expect(JSON.stringify(rows)).not.toContain(token)
    expect(JSON.stringify(await deps.db.select().from(infraOpsAudit))).not.toContain(token)
  })

  it('may be fetched again while it works; each fetch is written down with its address, and the page sees it', async () => {
    const { token, assetId, w } = await serverWithLink()
    expect((await state(assetId)).keyWait!.link).toEqual({ id: w.link!.id, fetches: 0, lastFetchedAt: null, lastFetchedFrom: null })
    for (let i = 0; i < 3; i++) expect((await get(token, { 'x-forwarded-for': `10.20.1.${i}` })).statusCode).toBe(200)
    const rows = await audit('infra.add_server.script_fetched')
    expect(rows.map((x) => x.payload)).toEqual([0, 1, 2].map((i) => ({ link: w.link!.id, from: `10.20.1.${i}`, count: i + 1 })))
    expect(rows[0]).toMatchObject({ assetId, actorKind: 'system', actorId: null })
    expect((await state(assetId)).keyWait!.link).toMatchObject({ fetches: 3, lastFetchedFrom: '10.20.1.2' })
  })

  it('checks the login soon after a fetch, once, and keeps the last check of the budget', async () => {
    const { r, token, assetId } = await serverWithLink()
    const tick = () => as(operator, (ctx) => keyWaitTick(ctx, operator, assetId))
    await get(token)
    const { nextAt } = await tick()
    expect(Date.parse(nextAt!) - Date.now()).toBeLessThanOrEqual(21_000) // the fetch time is the database's clock
    expect(await claimSshJob(deps, r)).toBeNull()
    const t0 = Date.now()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(t0 + 21_000)
      await tick()
      const check = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'test_login' }>
      expect(check.kind).toBe('test_login')
      await reportSshJob(deps, r, { jobId: check.id, kind: 'test_login', ok: true, hosts: [{ assetId, outcome: 'auth_failed', sets: [] }] })
      // No new fetch: the regular gap again.
      vi.setSystemTime(t0 + 60_000)
      await tick()
      expect(await claimSshJob(deps, r)).toBeNull()
    } finally {
      vi.useRealTimers()
    }
    // Two more checks: a scanner that keeps fetching does not take the fourth.
    for (let i = 0; i < 2; i++) {
      await as(operator, (ctx) => keyWaitTick(ctx, operator, assetId, true))
      const check = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'test_login' }>
      await reportSshJob(deps, r, { jobId: check.id, kind: 'test_login', ok: true, hosts: [{ assetId, outcome: 'auth_failed', sets: [] }] })
    }
    await get(token)
    expect(Date.parse((await tick()).nextAt!) - Date.now()).toBeGreaterThan(100_000)
  })

  it('unknown, malformed, expired, replaced and ended tokens all get the same answer, safe to pipe into sh', async () => {
    const { assetId, token, r } = await serverWithLink()
    const unknown = await answer('A'.repeat(32))
    expect(unknown).toMatchObject(GONE)
    const same = async (tk: string, why: string) => expect(await answer(tk), why).toEqual(unknown)
    await same('short', 'malformed')
    await same('%27%3Bid%3B', 'malformed, quoted')
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.now() + 15 * 60_000 + 1000)
      await same(token, 'expired')
    } finally {
      vi.useRealTimers()
    }
    expect((await get(token)).statusCode).toBe(200)
    const next = tokenOf((await wait(assetId)).link!.url)
    await same(token, 'a new command')
    expect((await get(next)).statusCode).toBe(200)
    // The login works.
    await as(operator, (ctx) => keyWaitTick(ctx, operator, assetId, true))
    const check = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'test_login' }>
    await reportSshJob(deps, r, { jobId: check.id, kind: 'test_login', ok: true, hosts: [{ assetId, outcome: 'ok', sets: [] }] })
    await same(next, 'the login worked')
    expect(await audit('infra.add_server.script_fetched')).toHaveLength(2)
  })

  it('ends when the server is retired (and stays ended when restored), started again, moved, deleted or given a password', async () => {
    const { assetId, siteId } = await serverWithLink()
    const fresh = async () => tokenOf((await wait(assetId)).link!.url)
    const ended = async (tk: string, why: string) => expect((await get(tk)).statusCode, why).toBe(404)
    let tk = await fresh()
    expect((await get(tk)).statusCode).toBe(200)
    await as(operator, (ctx) => retireAsset(ctx, operator, assetId))
    await ended(tk, 'retired')
    await as(operator, (ctx) => restoreAsset(ctx, operator, assetId))
    await ended(tk, 'restored')

    tk = await fresh()
    await start(operator, siteId)
    await ended(tk, 'started again')
    tk = await fresh()
    await as(operator, (ctx) => retargetAddServer(ctx, operator, assetId, { address: ADDRESS, port: 22 }))
    await ended(tk, 'tried again')
    tk = await fresh()
    await bootstrap(siteId, assetId)
    await ended(tk, 'the password way')
    await deps.db.update(infraSshJobs).set({ status: 'failed' }).where(eq(infraSshJobs.kind, 'bootstrap'))
    tk = await fresh()
    await as(operator, (ctx) => setSshHost(ctx, operator, assetId, { siteId, address: ADDRESS, port: 22, credentialId: null }))
    await ended(tk, 'its access changed')
    tk = await fresh()
    await as(operator, (ctx) => retireAsset(ctx, operator, assetId))
    await as(operator, (ctx) => deleteAssetForever(ctx, operator, assetId))
    await ended(tk, 'deleted')
    expect(await deps.db.select().from(infraSetupLinks)).toHaveLength(0)
  })

  it('never serves another text than the page showed: a changed key, runner address or host key ends it', async () => {
    const { assetId, siteId, token } = await serverWithLink()
    await deps.db.update(infraSites).set({ fromAddresses: ['10.20.0.15', '10.20.0.16'] }).where(eq(infraSites.id, siteId))
    expect((await get(token)).statusCode).toBe(404)
    await deps.db.update(infraSites).set({ fromAddresses: SITE.fromAddresses }).where(eq(infraSites.id, siteId))
    expect((await get(token)).statusCode).toBe(200)
    await deps.db.update(infraHostKeys).set({ status: 'changed' }).where(eq(infraHostKeys.assetId, assetId))
    expect((await get(token)).statusCode).toBe(404)
  })

  it('uses the configured public URL, never the Host header; no short address unless it is https', async () => {
    const { assetId, token } = await serverWithLink()
    for (const url of ['http://yoda.example.org', 'http://localhost:3000', 'https://a:b@yoda.example.org', 'https://yoda.example.org/$(id)', 'not a url']) {
      const w = await wait(assetId, url)
      expect(w.link, url).toBeNull()
      expect(w.onServer, url).toContain(w.script!.trimEnd())
    }
    expect((await get(token)).statusCode).toBe(404)
    deps.config.portalUrl = 'https://yoda.example.org:8443/portal'
    const { authed } = await signedIn()
    const x = await authed(`/infra/add-server/${assetId}/key-wait`)
    expect(x.headers['cache-control']).toBe('no-store')
    expect(x.json().link.url).toMatch(/^https:\/\/yoda\.example\.org:8443\/portal\/api\/s\/[A-Za-z0-9_-]{32}$/)
  })

  async function signedIn() {
    const { signToken } = await import('./jwt.js')
    await deps.db.update(people).set({ keycloakSub: 'sub-operator' }).where(eq(people.id, operator.id))
    const bearer = await signToken({ sub: 'sub-operator', preferred_username: 'operator', name: 'operator', groups: [deps.config.staffGroup] })
    const a = await http()
    return { authed: (url: string) => a.inject({ method: 'POST', url, headers: { authorization: `Bearer ${bearer}`, host: 'evil.example', 'x-forwarded-host': 'evil.example' }, payload: { sudoMode: 'full' } }) }
  }

  it('answers GET only, limits the rate, and gives no other path without sign-in', async () => {
    const { token } = await serverWithLink()
    const a = await http()
    for (const method of ['HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS'] as const) {
      const x = await a.inject({ method, url: `/s/${token}` })
      expect(x.statusCode, method).toBe(405)
      expect(x.headers['content-type'], method).toContain('text/plain')
    }
    expect(await audit('infra.add_server.script_fetched')).toHaveLength(0)
    for (const url of ['/s', '/s/', `/s/${token}/x`, `/s/${token}/../../infra/sites`]) expect([401, 404], url).toContain((await a.inject({ method: 'GET', url })).statusCode)
    for (let i = 0; i < 10; i++) expect((await get(token)).statusCode).toBe(200)
    const slow = await get(token)
    expect(slow.statusCode).toBe(429)
    expect(Number(slow.headers['retry-after'])).toBeGreaterThan(0)
    expect(slow.body).toMatch(/^# Yoda\necho '[^']+' >&2\nexit 1\n$/)
    // Another address is not held back by it.
    expect((await get(token, { 'x-forwarded-for': '10.20.1.77' })).statusCode).toBe(200)
  })

  it('wrong tokens never hold back a right one from the same address, and cost one small read at a time', async () => {
    const { token } = await serverWithLink()
    const a = await http()
    const reads = vi.spyOn(deps.db, 'select')
    const wrong = (n: number) => Promise.all([...Array(n).keys()].map((i) => a.inject({ method: 'GET', url: `/s/${String(i).padStart(32, 'A')}` })))
    const flood = wrong(1000)
    const right = await get(token)
    expect(right.statusCode).toBe(200)
    const codes = (await flood).map((x) => x.statusCode)
    expect(codes.filter((c) => c === 404)).toHaveLength(60)
    expect(codes.filter((c) => c === 429)).toHaveLength(940)
    // 1,001 requests: a few reads of the live links, not one each.
    expect(reads.mock.calls.length).toBeLessThan(20)
    reads.mockRestore()
    // The address is over its limit of failures now: the right token still works, and a malformed one costs no read.
    expect((await get('A'.repeat(32))).statusCode).toBe(429)
    expect((await get(token)).statusCode).toBe(200)
  })

  it('a token made while others ask is found', async () => {
    const { assetId } = await serverWithLink()
    await http()
    for (let i = 0; i < 3; i++) {
      const noise = Promise.all([...Array(20).keys()].map(() => get('B'.repeat(32))))
      expect((await get(tokenOf((await wait(assetId)).link!.url))).statusCode).toBe(200)
      await noise
    }
  })

  it('no answer without a sign-in quotes the address: piped into sh without -f, none runs what is in it (S1)', async () => {
    const a = await http()
    const base = await a.listen({ port: 0, host: '127.0.0.1' })
    const evil = '$(echo$IFS$9RAN>&2)`echo$IFS$9RAN`'
    const raw = (method: string, path: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const rq = httpRequest({ host: '127.0.0.1', port: Number(new URL(base).port), method, path }, (rs) => {
          let body = ''
          rs.on('data', (d) => (body += d)).on('end', () => resolve({ status: rs.statusCode!, body }))
        })
        rq.on('error', reject).end()
      })
    const seen = new Set<number>()
    for (const prefix of ['/s/', '/cal/', '/%73/', '/outside/handback/', '/nowhere/'])
      for (const rest of [evil, evil + 'A'.repeat(120), `${evil}%zz`, `x/${evil}`, `?q=${evil}`, `${evil}?q=${evil}`])
        for (const method of ['GET', 'POST', 'OPTIONS']) {
          const x = await raw(method, prefix + rest)
          seen.add(x.status)
          const what = `${method} ${prefix}${rest}: ${x.status} ${x.body}`
          expect(x.status, what).toBeGreaterThanOrEqual(400)
          expect(x.body, what).not.toMatch(/IFS|RAN/)
          const sh = spawnSync('sh', { input: x.body, encoding: 'utf8' })
          expect(sh.stdout, what).toBe('')
          expect(sh.stderr, what).not.toContain('RAN')
        }
    // Fastify's own two are among them.
    for (const s of [400, 404, 405, 414]) expect([...seen]).toContain(s)
    const long = await raw('GET', `/s/${evil}${'A'.repeat(120)}`)
    expect(long).toEqual({ status: 414, body: "# Yoda\necho 'Yoda: this address is not valid.' >&2\nexit 1\n" })
  }, 60_000)

  it('the token is masked in the request log', () => {
    const token = 'Ab-_'.repeat(8)
    for (const url of [`/s/${token}`, `/api/s/${token}?x=1`, `/%73/${token}`, `/api/s%2F${token}`, `/api/s//${token}`, `/api/s/x/${token}`, `/api/c%61l/${token}.ics`, `/api/cal/${token}.ics?x=1`, `/api/outside//handback/${token}`]) {
      expect(maskFeedToken(url)).not.toContain(token)
      expect(LOGGER_OPTIONS.serializers.req({ method: 'GET', url }).url).not.toContain(token)
    }
    for (const url of ['/projects/s1/tasks', '/projects/x/tasks?q=s', '/calendar/2026', '/me/calendar-feeds/1']) expect(maskFeedToken(url)).toBe(url)
  })
})
