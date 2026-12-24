import { b64uEncode, bootstrapAad, ed25519PublicLine, openSeal, runnerKeyFingerprint, sealAad, sealTo, type Me, type SshJob, type WebKey } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { infraAssets, infraCredentials, infraHostKeys, infraOpsAudit, infraSshHosts, infraSshJobs, people, projectMembers, projects, runners } from '../src/db/schema.js'
import { addServerKey, addServerProgress, checkAddedServer, requestBootstrap, startAddServer, trustHostKey } from '../src/infra/ssh/add-server.js'
import { claimSshJob, reportSshJob } from '../src/infra/ssh/jobs.js'
import { createAsset } from '../src/infra/service.js'
import { setSshHost } from '../src/infra/ssh/hosts.js'
import { confirmRunnerKey, createSite, generateCredential, registerRunnerKey, revokeCredential, sealKeys } from '../src/infra/ssh/vault.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import type { RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { runWork } from '../src/work/context.js'
import { resetDb, testDb, testDeps } from './helpers.js'

/** Servers → Add server (1.115.0, design 2026-12-21 §4.4, E6–E9). */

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

async function pairedRunner(name: string, siteId: string, version = '1.115.0'): Promise<TestRunner> {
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
  as(me, (ctx) => startAddServer(ctx, me, { siteId, address: ADDRESS, port: 22, projectId, environment: 'prod', criticality: 'normal', holdsPatientData: false, noAi: false, ...extra }))

/** The runner scans the host key. */
async function scan(r: TestRunner) {
  const job = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'scan_host_key' }>
  expect(job.kind).toBe('scan_host_key')
  await reportSshJob(deps, r, { jobId: job.id, kind: 'scan_host_key', ok: true, hosts: job.hosts.map((h) => ({ assetId: h.assetId, keys: [{ algorithm: 'ssh-ed25519', key: HOST_KEY, fingerprint: 'ignored' }] })) })
}

/** The runner makes the site's yoda-ops key. */
async function generate(r: TestRunner) {
  const job = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'generate_key' }>
  expect(job.kind).toBe('generate_key')
  const pub = ed25519PublicLine(crypto.getRandomValues(new Uint8Array(32)), 'yoda-ops@dc-a')
  const seals = await Promise.all(job.recipients.map(async (k) => ({ fingerprint: k.fingerprint, blob: await sealTo(k.publicKey, { kind: 'ssh_key', privateKey: 'pem' }, sealAad(job.credentialId, 'ssh_key', k.fingerprint)) })))
  await reportSshJob(deps, r, { jobId: job.id, kind: 'generate_key', ok: true, publicKey: pub, seals })
  return pub
}

const audit = async (action: string) => deps.db.select().from(infraOpsAudit).where(eq(infraOpsAudit.action, action))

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

describe('Add server: who and where', () => {
  it('is for admins and infra operators only, and needs the runner addresses of the site and a runner', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    await expect(start(ops, siteId)).rejects.toMatchObject({ statusCode: 403 })
    await expect(start(operator, siteId)).rejects.toMatchObject({ body: { reason: 'no_runner_key' } })
    const bare = await as(admin, (ctx) => createSite(ctx, { name: 'DC-B', note: '', fromAddresses: [] }))
    await pairedRunner('infra-b', bare)
    await expect(start(admin, bare)).rejects.toMatchObject({ body: { reason: 'no_from_addresses' } })
  })

  it('makes the asset and its access once, scans the key, and finds the same server again by address', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    await pairedRunner('infra-a', siteId)
    const first = await start(operator, siteId, { name: 'pacs-db' })
    // 1.119.0: production alone no longer needs the click; patient data does.
    expect(first).toMatchObject({ created: true, compareRequired: false })
    expect(first.scanJobId).toBeTruthy()
    const [a] = await deps.db.select().from(infraAssets).where(eq(infraAssets.id, first.assetId))
    expect(a).toMatchObject({ kind: 'host', name: 'pacs-db', environment: 'prod' })
    expect((await deps.db.select().from(infraSshHosts).where(eq(infraSshHosts.assetId, first.assetId)))[0]).toMatchObject({ address: ADDRESS, port: 22, credentialId: null })
    const again = await start(admin, siteId, { environment: 'test' })
    // The stored values, not the typed ones (review of #233, N3).
    expect(again).toMatchObject({ assetId: first.assetId, created: false, compareRequired: false, stored: { name: 'pacs-db', environment: 'prod', holdsPatientData: false }, credential: null })
    // Another site does not take over a server of this one.
    const other = await as(admin, (ctx) => createSite(ctx, { ...SITE, name: 'DC-C' }))
    await pairedRunner('infra-c', other)
    await expect(start(admin, other)).rejects.toMatchObject({ body: { reason: 'other_site' } })
  })
})

describe('Add server: the one-time password', () => {
  it('trust with one click on a patient-data server, then a runner makes yoda-ops with the password once; the password is wiped and the facts run', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const old = await pairedRunner('infra-old', siteId, '1.114.0')
    const r = await pairedRunner('infra-a', siteId)
    const { assetId, compareRequired } = await start(operator, siteId, { holdsPatientData: true })
    expect(compareRequired).toBe(true)
    await scan(old)

    // Patient data needs the click (or a comparison); it is recorded.
    await expect(as(operator, (ctx) => trustHostKey(ctx, operator, assetId, { fingerprint: FP, compared: false }))).rejects.toMatchObject({ body: { reason: 'compare_required' } })
    await expect(as(operator, (ctx) => trustHostKey(ctx, operator, assetId, { fingerprint: 'SHA256:not-what-was-scanned', compared: true }))).rejects.toMatchObject({ body: { reason: 'fingerprint_not_scanned' } })
    await expect(as(ops, (ctx) => trustHostKey(ctx, ops, assetId, { fingerprint: FP, compared: true }))).rejects.toMatchObject({ statusCode: 403 })
    await as(operator, (ctx) => trustHostKey(ctx, operator, assetId, { fingerprint: FP, compared: true }))
    expect((await deps.db.select().from(infraHostKeys).where(eq(infraHostKeys.assetId, assetId)))[0]).toMatchObject({ status: 'confirmed', confirmedByManager: true, fingerprint: FP })
    const [pinned] = await audit('infra.hostkey.pinned')
    expect(pinned!.payload).toMatchObject({ via: 'wizard', compared: true, compareRequired: true, byManager: true })

    const bootstrapId = crypto.randomUUID()
    const seals = await passwordSeals(siteId, bootstrapId, 'ubuntu')
    // The site key comes first (made by any runner): the page seals its fingerprint with the password.
    await expect(as(operator, (ctx) => requestBootstrap(ctx, operator, assetId, { bootstrapId, loginUser: 'ubuntu', sudoMode: 'full', seals, sudoSeals: [], replace: false }))).rejects.toMatchObject({ body: { reason: 'key_pending' } })
    // An old runner never makes the site key (it would not remember it: re-review R2); the new one does.
    expect(await as(operator, (ctx) => addServerKey(ctx, operator, assetId, 'full'))).toMatchObject({ status: 'pending' })
    expect(await claimSshJob(deps, old)).toBeNull()
    await generate(r)
    const key = await as(operator, (ctx) => addServerKey(ctx, operator, assetId, 'full'))
    expect(key).toMatchObject({ status: 'active', fromAddresses: ['10.20.0.15'] })
    expect(key.fingerprint).toMatch(/^SHA256:/)
    await expect(as(ops, (ctx) => requestBootstrap(ctx, ops, assetId, { bootstrapId, loginUser: 'ubuntu', sudoMode: 'full', seals, sudoSeals: [], replace: false }))).rejects.toMatchObject({ statusCode: 403 })
    // Every runner of the site gets a seal.
    await expect(as(operator, (ctx) => requestBootstrap(ctx, operator, assetId, { bootstrapId, loginUser: 'ubuntu', sudoMode: 'full', seals: seals.slice(0, 1), sudoSeals: [], replace: false }))).rejects.toMatchObject({ body: { reason: 'seal_missing_key' } })
    const jobId = await as(operator, (ctx) => requestBootstrap(ctx, operator, assetId, { bootstrapId, loginUser: 'ubuntu', sudoMode: 'full', seals, sudoSeals: [], replace: false }))
    await expect(as(operator, (ctx) => requestBootstrap(ctx, operator, assetId, { bootstrapId: crypto.randomUUID(), loginUser: 'ubuntu', sudoMode: 'full', seals, sudoSeals: [], replace: false }))).rejects.toMatchObject({ statusCode: 409 })

    // An old runner never takes a bootstrap.
    expect(await claimSshJob(deps, old)).toBeNull()
    const job = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'bootstrap' }>
    expect(job).toMatchObject({ id: jobId, kind: 'bootstrap', bootstrapId, loginUser: 'ubuntu', sudoMode: 'full', fromAddresses: ['10.20.0.15'], sudoPassword: null })
    expect(job.host).toMatchObject({ assetId, address: ADDRESS, port: 22, hostKey: { fingerprint: FP } })
    expect(job.key).toMatchObject({ kind: 'ssh_key', loginUser: 'yoda-ops' })
    // Only this runner can open its seal, and only for this bootstrap.
    expect(await openSeal(job.password, r.keys.privateKey, r.keys.pub, bootstrapAad(bootstrapId, 'password', r.keys.fp))).toMatchObject({ password: 'Correct-Horse-9' })
    await expect(openSeal(job.password, r.keys.privateKey, r.keys.pub, bootstrapAad(crypto.randomUUID(), 'password', r.keys.fp))).rejects.toThrow()
    expect(job.key.publicKey).toBe(key.publicKey)

    expect(await reportSshJob(deps, r, { jobId, kind: 'bootstrap', ok: true, outcome: 'ok', step: 'done', created: true })).toEqual({ status: 'done' })
    const [row] = await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.id, jobId))
    expect(JSON.stringify(row!.payload)).not.toMatch(/ys1\./)
    expect(row!.payload).toMatchObject({ discarded: 'used' })
    expect(await audit('infra.bootstrap.password_discarded')).toHaveLength(1)
    const [h] = await deps.db.select().from(infraSshHosts).where(eq(infraSshHosts.assetId, assetId))
    expect(h!.credentialId).toBe(job.key.id)
    const [cred] = await deps.db.select().from(infraCredentials).where(eq(infraCredentials.id, job.key.id))
    expect(cred).toMatchObject({ name: 'yoda-ops', sudoMode: 'nopasswd', loginUser: 'yoda-ops' })

    // The first fact run, for the infra operator who added it (a PM of the project: not someone who may operate it otherwise).
    const progress = await addServerProgress(deps.db, operator, assetId)
    expect(progress).toMatchObject({ bootstrap: { jobId, status: 'done', outcome: 'ok' } })
    expect(progress.factsJobId).toBeTruthy()
    const facts = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'facts' }>
    // Add server made this asset: its first fact run is the wizard's.
    expect(facts).toMatchObject({ id: progress.factsJobId, kind: 'facts', skipped: [] })
    expect((await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.id, facts.id)))[0]!.payload).toMatchObject({ wizard: true })
    expect(facts.hosts.map((x) => x.assetId)).toEqual([assetId])
  })

  it('a password no runner took within 15 minutes is dropped and wiped; the same bootstrap id is never used twice', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { assetId } = await start(admin, siteId, { environment: 'test' })
    await scan(r)
    // Not prod, no patient data: no tick needed.
    await as(admin, (ctx) => trustHostKey(ctx, admin, assetId, { fingerprint: FP, compared: false }))
    await siteKeyFor(admin, assetId, 'none', r)
    const bootstrapId = crypto.randomUUID()
    const jobId = await as(admin, async (ctx) => requestBootstrap(ctx, admin, assetId, { bootstrapId, loginUser: 'root', sudoMode: 'none', seals: await passwordSeals(siteId, bootstrapId, 'root'), sudoSeals: [], replace: false }))
    await deps.db.update(infraSshJobs).set({ createdAt: new Date(Date.now() - 16 * 60_000) }).where(eq(infraSshJobs.id, jobId))
    expect(await claimSshJob(deps, r)).toBeNull()
    const [row] = await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.id, jobId))
    expect(row).toMatchObject({ status: 'failed', error: 'expired' })
    expect(row!.payload.seals).toBeUndefined()
    expect(await audit('infra.bootstrap.password_discarded')).toHaveLength(1)
    await expect(as(admin, async (ctx) => requestBootstrap(ctx, admin, assetId, { bootstrapId, loginUser: 'root', sudoMode: 'none', seals: await passwordSeals(siteId, bootstrapId, 'root'), sudoSeals: [], replace: false }))).rejects.toMatchObject({ body: { reason: 'already_used' } })
    // The expiry inside the payload counts too (the clock of the job, not only its age).
    const second = crypto.randomUUID()
    const j2 = await as(admin, async (ctx) => requestBootstrap(ctx, admin, assetId, { bootstrapId: second, loginUser: 'root', sudoMode: 'none', seals: await passwordSeals(siteId, second, 'root'), sudoSeals: [], replace: false }))
    const [p2] = await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.id, j2))
    await deps.db.update(infraSshJobs).set({ payload: { ...p2!.payload, expiresAt: new Date(Date.now() - 1000).toISOString() } }).where(eq(infraSshJobs.id, j2))
    expect(await claimSshJob(deps, r)).toBeNull()
    expect((await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.id, j2)))[0]).toMatchObject({ status: 'failed', error: 'expired' })
  })

  it('a failure is reported as a code, the password wiped and nothing attached; a revoke cancels a waiting bootstrap', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { assetId } = await start(admin, siteId, { environment: 'dev' })
    // Before the key is trusted there is nothing to send a password to.
    const early = crypto.randomUUID()
    await expect(as(admin, async (ctx) => requestBootstrap(ctx, admin, assetId, { bootstrapId: early, loginUser: 'ubuntu', sudoMode: 'none', seals: await passwordSeals(siteId, early, 'ubuntu'), sudoSeals: [], replace: false }))).rejects.toMatchObject({ body: { reason: 'host_key_unconfirmed' } })
    await scan(r)
    await as(admin, (ctx) => trustHostKey(ctx, admin, assetId, { fingerprint: FP, compared: false }))
    await siteKeyFor(admin, assetId, 'none', r)
    const id1 = crypto.randomUUID()
    const jobId = await as(admin, async (ctx) => requestBootstrap(ctx, admin, assetId, { bootstrapId: id1, loginUser: 'ubuntu', sudoMode: 'none', seals: await passwordSeals(siteId, id1, 'ubuntu'), sudoSeals: [], replace: false }))
    const job = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'bootstrap' }>
    expect(job.id).toBe(jobId)
    expect(await reportSshJob(deps, r, { jobId, kind: 'bootstrap', ok: false, outcome: 'auth_failed', step: 'login' })).toEqual({ status: 'failed' })
    const [row] = await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.id, jobId))
    expect(row).toMatchObject({ status: 'failed', error: 'auth_failed' })
    expect(row!.payload.seals).toBeUndefined()
    expect((await deps.db.select().from(infraSshHosts).where(eq(infraSshHosts.assetId, assetId)))[0]!.credentialId).toBeNull()
    expect(await addServerProgress(deps.db, admin, assetId)).toMatchObject({ bootstrap: { status: 'failed', outcome: 'auth_failed', step: 'login' }, factsJobId: null })

    const id2 = crypto.randomUUID()
    const j2 = await as(admin, async (ctx) => requestBootstrap(ctx, admin, assetId, { bootstrapId: id2, loginUser: 'ubuntu', sudoMode: 'none', seals: await passwordSeals(siteId, id2, 'ubuntu'), sudoSeals: [], replace: false }))
    await as(admin, (ctx) => revokeCredential(ctx, admin, job.key.id))
    const [cancelled] = await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.id, j2))
    expect(cancelled!.status).toBe('cancelled')
    expect(cancelled!.payload.seals).toBeUndefined()
  })
})

describe('Add server: the snippet way', () => {
  it('gives the key line and a root snippet once the key is made, then Check attaches it and runs the facts', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { assetId } = await start(admin, siteId, { environment: 'test' })
    await scan(r)
    await as(admin, (ctx) => trustHostKey(ctx, admin, assetId, { fingerprint: FP, compared: false }))
    const pending = await as(admin, (ctx) => addServerKey(ctx, admin, assetId, 'none'))
    expect(pending).toMatchObject({ status: 'pending', snippet: null })
    await expect(as(admin, (ctx) => checkAddedServer(ctx, admin, assetId, 'none'))).rejects.toMatchObject({ body: { reason: 'key_pending' } })
    const pub = await generate(r)
    const key = await as(admin, (ctx) => addServerKey(ctx, admin, assetId, 'none'))
    expect(key).toMatchObject({ credentialId: pending.credentialId, status: 'active', authorizedKeysLine: `restrict,from="10.20.0.15" ${pub}` })
    expect(key.snippet).toContain(`sh -s -- 'none' '10.20.0.15' '${pub}' <<'YODA_OPS'`)
    // The same key for the same mode; another mode, another key.
    expect((await as(admin, (ctx) => addServerKey(ctx, admin, assetId, 'none'))).credentialId).toBe(key.credentialId)
    expect((await as(admin, (ctx) => addServerKey(ctx, admin, assetId, 'full'))).credentialId).not.toBe(key.credentialId)
    const factsJobId = await as(admin, (ctx) => checkAddedServer(ctx, admin, assetId, 'none'))
    expect((await deps.db.select().from(infraSshHosts).where(eq(infraSshHosts.assetId, assetId)))[0]!.credentialId).toBe(key.credentialId)
    expect((await addServerProgress(deps.db, admin, assetId)).factsJobId).toBe(factsJobId)
    const [c] = await deps.db.select().from(infraCredentials).where(and(eq(infraCredentials.id, key.credentialId)))
    expect(c).toMatchObject({ name: 'yoda-ops (no sudo)', sudoMode: 'none' })
  })
})

describe('Add server: review of #233', () => {
  /** A server someone added the usual way (not Add server), in a project the operator is not in. */
  async function existingServer(siteId: string) {
    const [p] = await deps.db.insert(projects).values({ name: 'Billing' }).returning()
    const assetId = await as(admin, (ctx) =>
      createAsset(ctx, admin, { kind: 'host', name: 'billing-db', title: null, environment: 'prod', criticality: 'normal', holdsPatientData: true, noAi: false, owners: [], projects: [{ projectId: p!.id, relation: 'owns' }], repos: [], attributes: {}, secretRefs: [], notes: '' }),
    )
    await as(admin, (ctx) => setSshHost(ctx, admin, assetId, { siteId, address: ADDRESS, port: 22, credentialId: null }))
    return assetId
  }

  it('M4: an existing server keeps its login unless the person replaces it, and its fact run follows the project rule', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await existingServer(siteId)
    // The team's login: the site's full key (any other live credential would do).
    const full = await siteKeyFor(admin, assetId, 'full', r)
    await deps.db.update(infraSshHosts).set({ credentialId: full.credentialId }).where(eq(infraSshHosts.assetId, assetId))

    const started = await start(operator, siteId, { environment: 'test', holdsPatientData: false })
    expect(started).toMatchObject({ assetId, created: false, compareRequired: true, stored: { name: 'billing-db', environment: 'prod', holdsPatientData: true }, credential: { id: full.credentialId, name: 'yoda-ops' } })
    await scan(r)
    await as(operator, (ctx) => trustHostKey(ctx, operator, assetId, { fingerprint: FP, compared: true }))
    await siteKeyFor(operator, assetId, 'none', r)

    // Check and the password both refuse to replace the login silently.
    await expect(as(operator, (ctx) => checkAddedServer(ctx, operator, assetId, 'none'))).rejects.toMatchObject({ body: { reason: 'credential_in_use' } })
    const b = crypto.randomUUID()
    await expect(as(operator, async (ctx) => requestBootstrap(ctx, operator, assetId, { bootstrapId: b, loginUser: 'ubuntu', sudoMode: 'none', seals: await passwordSeals(siteId, b, 'ubuntu'), sudoSeals: [], replace: false }))).rejects.toMatchObject({ body: { reason: 'credential_in_use' } })
    expect((await deps.db.select().from(infraSshHosts).where(eq(infraSshHosts.assetId, assetId)))[0]!.credentialId).toBe(full.credentialId)

    // Replacing on purpose is recorded; the fact run is not the wizard's (the operator is not in Billing: skipped).
    const factsJobId = await as(operator, (ctx) => checkAddedServer(ctx, operator, assetId, 'none', true))
    const [set] = (await audit('infra.host.access_set')).filter((x) => x.assetId === assetId && (x.payload as { via?: string }).via === 'add_server')
    expect(set!.payload).toMatchObject({ via: 'add_server', replaced: full.credentialId })
    const [fj] = await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.id, factsJobId))
    expect(fj!.payload).not.toHaveProperty('wizard')
    expect((await addServerProgress(deps.db, operator, assetId)).factsJobId).toBe(factsJobId)
    const facts = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'facts' }> | null
    expect(facts?.hosts ?? []).toEqual([])
  })

  it('M4: a bootstrap does not replace a login set while it waited, unless it asked to', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { assetId } = await start(admin, siteId, { environment: 'test' })
    await scan(r)
    await as(admin, (ctx) => trustHostKey(ctx, admin, assetId, { fingerprint: FP, compared: false }))
    await siteKeyFor(admin, assetId, 'none', r)
    const full = await siteKeyFor(admin, assetId, 'full', r)
    const b = crypto.randomUUID()
    const jobId = await as(admin, async (ctx) => requestBootstrap(ctx, admin, assetId, { bootstrapId: b, loginUser: 'ubuntu', sudoMode: 'none', seals: await passwordSeals(siteId, b, 'ubuntu'), sudoSeals: [], replace: false }))
    await deps.db.update(infraSshHosts).set({ credentialId: full.credentialId }).where(eq(infraSshHosts.assetId, assetId))
    const job = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'bootstrap' }>
    expect(job.id).toBe(jobId)
    await reportSshJob(deps, r, { jobId, kind: 'bootstrap', ok: true, outcome: 'ok', step: 'done', created: false })
    expect((await deps.db.select().from(infraSshHosts).where(eq(infraSshHosts.assetId, assetId)))[0]!.credentialId).toBe(full.credentialId)
    expect((await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.id, jobId)))[0]!.result).toMatchObject({ outcome: 'ok', attached: false, factsJobId: null })
    expect((await audit('infra.bootstrap.done'))[0]!.payload).toMatchObject({ created: false })
  })

  it('L1: a key pinned earlier without the click is acknowledged in the wizard before a password goes to a patient-data host', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const { assetId } = await start(admin, siteId, { environment: 'test' })
    await scan(r)
    // Pinned with no click (no patient data then), now patient data.
    await as(admin, (ctx) => trustHostKey(ctx, admin, assetId, { fingerprint: FP, compared: false }))
    await deps.db.update(infraAssets).set({ holdsPatientData: true }).where(eq(infraAssets.id, assetId))
    await siteKeyFor(admin, assetId, 'none', r)
    const ask = async () => {
      const b = crypto.randomUUID()
      return as(operator, async (ctx) => requestBootstrap(ctx, operator, assetId, { bootstrapId: b, loginUser: 'ubuntu', sudoMode: 'none', seals: await passwordSeals(siteId, b, 'ubuntu'), sudoSeals: [], replace: false }))
    }
    await expect(ask()).rejects.toMatchObject({ body: { reason: 'compare_required' } })
    // Step 2 again for the pinned key: the tick is required, and recorded without pinning again.
    await expect(as(operator, (ctx) => trustHostKey(ctx, operator, assetId, { fingerprint: FP, compared: false }))).rejects.toMatchObject({ body: { reason: 'compare_required' } })
    await as(operator, (ctx) => trustHostKey(ctx, operator, assetId, { fingerprint: FP, compared: true }))
    expect(await audit('infra.hostkey.pinned')).toHaveLength(1)
    expect((await audit('infra.hostkey.compared'))[0]!.payload).toMatchObject({ fingerprint: FP, compared: true, via: 'wizard' })
    expect(await ask()).toBeTruthy()
  })
})

describe('Add server: re-review of #233', () => {
  async function wizardHost(me: Me, siteId: string, r: TestRunner) {
    const { assetId } = await start(me, siteId, { environment: 'test' })
    await scan(r)
    await as(me, (ctx) => trustHostKey(ctx, me, assetId, { fingerprint: FP, compared: false }))
    await siteKeyFor(me, assetId, 'none', r)
    return assetId
  }
  const factsPayload = async (jobId: string) => (await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.id, jobId)))[0]!.payload

  it('R3: only the first fact run of the run that created the server, by its starter, skips the project rule', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await wizardHost(admin, siteId, r)
    // Another manager's Check in that run: the project rule.
    expect(await factsPayload(await as(operator, (ctx) => checkAddedServer(ctx, operator, assetId, 'none')))).not.toHaveProperty('wizard')
    // The starter's first: the wizard's; a second one: the project rule.
    expect(await factsPayload(await as(admin, (ctx) => checkAddedServer(ctx, admin, assetId, 'none')))).toMatchObject({ wizard: true })
    expect(await factsPayload(await as(admin, (ctx) => checkAddedServer(ctx, admin, assetId, 'none')))).not.toHaveProperty('wizard')
    // Add server started again on the same server (by anyone) is not the run that created it.
    await start(operator, siteId, { environment: 'test' })
    // (Even with the earlier fact runs gone.)
    await deps.db.delete(infraSshJobs).where(eq(infraSshJobs.kind, 'facts'))
    expect(await factsPayload(await as(operator, (ctx) => checkAddedServer(ctx, operator, assetId, 'none')))).not.toHaveProperty('wizard')
  })

  it('R3: a wizard run that is over (hours later) no longer skips the project rule', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await wizardHost(admin, siteId, r)
    const later = Date.now() + 3 * 3600_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => later)
    try {
      expect(await factsPayload(await as(admin, (ctx) => checkAddedServer(ctx, admin, assetId, 'none')))).not.toHaveProperty('wizard')
    } finally {
      clock.mockRestore()
    }
  })

  it('R3: a server with no login that the wizard did not create follows the project rule', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const [p] = await deps.db.insert(projects).values({ name: 'Billing' }).returning()
    const assetId = await as(admin, (ctx) =>
      createAsset(ctx, admin, { kind: 'host', name: 'billing-db', title: null, environment: 'test', criticality: 'normal', holdsPatientData: false, noAi: false, owners: [], projects: [{ projectId: p!.id, relation: 'owns' }], repos: [], attributes: {}, secretRefs: [], notes: '' }),
    )
    await as(admin, (ctx) => setSshHost(ctx, admin, assetId, { siteId, address: ADDRESS, port: 22, credentialId: null }))
    await start(operator, siteId, { environment: 'test' })
    await scan(r)
    await as(operator, (ctx) => trustHostKey(ctx, operator, assetId, { fingerprint: FP, compared: false }))
    await siteKeyFor(operator, assetId, 'none', r)
    const jobId = await as(operator, (ctx) => checkAddedServer(ctx, operator, assetId, 'none'))
    expect(await factsPayload(jobId)).not.toHaveProperty('wizard')
    const facts = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'facts' }> | null
    expect(facts?.hosts ?? []).toEqual([])
  })

  it('R2: Add server never reuses a yoda-ops key made outside it (an older runner may have made that one)', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const manual = await as(admin, (ctx) => generateCredential(ctx, admin, { siteId, name: 'yoda-ops by hand', loginUser: 'yoda-ops', sudoMode: 'nopasswd', scope: { kind: 'site' }, rotateDays: 180, allowAnyAddress: false }))
    await generate(r)
    const { assetId } = await start(admin, siteId, { environment: 'test' })
    const key = await as(admin, (ctx) => addServerKey(ctx, admin, assetId, 'full'))
    expect(key.credentialId).not.toBe(manual)
  })

  it('R2: only the runner that made the site key takes the bootstrap', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const maker = await pairedRunner('infra-a', siteId)
    const other = await pairedRunner('infra-b', siteId)
    const assetId = await wizardHost(admin, siteId, maker)
    const b = crypto.randomUUID()
    const jobId = await as(admin, async (ctx) => requestBootstrap(ctx, admin, assetId, { bootstrapId: b, loginUser: 'ubuntu', sudoMode: 'none', seals: await passwordSeals(siteId, b, 'ubuntu'), sudoSeals: [], replace: false }))
    expect(await claimSshJob(deps, other)).toBeNull()
    expect(await claimSshJob(deps, maker)).toMatchObject({ id: jobId, kind: 'bootstrap' })
  })

  it('R4/R9: a bootstrap not attached says so; consent to replace one login does not replace another', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await wizardHost(admin, siteId, r)
    const full = await siteKeyFor(admin, assetId, 'full', r)
    // Login X (the full key) is set; the person agrees to replace it.
    await deps.db.update(infraSshHosts).set({ credentialId: full.credentialId }).where(eq(infraSshHosts.assetId, assetId))
    const b = crypto.randomUUID()
    const jobId = await as(admin, async (ctx) => requestBootstrap(ctx, admin, assetId, { bootstrapId: b, loginUser: 'ubuntu', sudoMode: 'none', seals: await passwordSeals(siteId, b, 'ubuntu'), sudoSeals: [], replace: true }))
    // Meanwhile someone sets login Y.
    const [y] = await deps.db.insert(infraCredentials).values({ ...(await deps.db.select().from(infraCredentials).where(eq(infraCredentials.id, full.credentialId)))[0]!, id: crypto.randomUUID(), name: 'team key' }).returning()
    await deps.db.update(infraSshHosts).set({ credentialId: y!.id }).where(eq(infraSshHosts.assetId, assetId))
    const job = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'bootstrap' }>
    expect(job.id).toBe(jobId)
    await reportSshJob(deps, r, { jobId, kind: 'bootstrap', ok: true, outcome: 'ok', step: 'done', created: false })
    expect((await deps.db.select().from(infraSshHosts).where(eq(infraSshHosts.assetId, assetId)))[0]!.credentialId).toBe(y!.id)
    expect(await audit('infra.bootstrap.not_attached')).toHaveLength(1)
    // The page hears it, and gets no older fact run instead.
    expect(await addServerProgress(deps.db, admin, assetId)).toMatchObject({ bootstrap: { status: 'done', attached: false, reused: true, maker: null }, factsJobId: null })
  })

  it('N-B: yoda-ops itself is never the login; N-C: a waiting bootstrap names its key maker when that runner is offline or gone', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const assetId = await wizardHost(admin, siteId, r)
    const b = crypto.randomUUID()
    await expect(as(admin, async (ctx) => requestBootstrap(ctx, admin, assetId, { bootstrapId: b, loginUser: 'yoda-ops', sudoMode: 'none', seals: await passwordSeals(siteId, b, 'yoda-ops'), sudoSeals: [], replace: false }))).rejects.toMatchObject({ body: { reason: 'login_is_ops' } })
    await as(admin, async (ctx) => requestBootstrap(ctx, admin, assetId, { bootstrapId: b, loginUser: 'ubuntu', sudoMode: 'none', seals: await passwordSeals(siteId, b, 'ubuntu'), sudoSeals: [], replace: false }))
    expect((await addServerProgress(deps.db, admin, assetId)).bootstrap).toMatchObject({ status: 'queued', maker: { name: 'infra-a', online: true, removed: false } })
    await deps.db.update(runners).set({ lastSeenAt: new Date(Date.now() - 60 * 60_000) }).where(eq(runners.id, r.runner.id))
    expect((await addServerProgress(deps.db, admin, assetId)).bootstrap).toMatchObject({ maker: { name: 'infra-a', online: false, removed: false } })
    await deps.db.update(runners).set({ revokedAt: new Date() }).where(eq(runners.id, r.runner.id))
    expect((await addServerProgress(deps.db, admin, assetId)).bootstrap).toMatchObject({ maker: { online: false, removed: true } })
  })
})

