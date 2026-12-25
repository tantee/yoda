import { GenerateCredentialInput, b64uEncode, type DiskFacts, type SealTarget, ed25519PublicLine, openSeal, runnerKeyFingerprint, sealAad, sealTo, type Me, type SshJob, type WebKey } from '@yoda/shared'
import { eq, inArray, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { infraAssetProjects, infraAssets, infraCredentialSeals, infraCredentials, infraHostFacts, infraHostKeys, infraOpsAudit, infraSshHosts, infraSshJobs, notifications, people, projectMembers, projects, runners } from '../src/db/schema.js'
import { prunePreviousFacts, serverProfile } from '../src/infra/ssh/facts.js'
import { confirmHostKey, confirmScanned, findServers, importKnownHosts, removeSshHost, requestScan, setSshHost, sshHostView } from '../src/infra/ssh/hosts.js'
import { claimSshJob, getJob, reportSshJob, requestFacts, sshJobActive } from '../src/infra/ssh/jobs.js'
import { hostInfo } from '../src/infra/ssh/ops.js'
import { serverTools } from '../src/secretary/server-tools.js'
import { credentialReminders } from '../src/infra/ssh/reminders.js'
import {
  confirmRunnerKey,
  createSite,
  credentialTargets,
  generateCredential,
  importCredential,
  listCredentials,
  patchCredential,
  registerRunnerKey,
  removeRunnerKey,
  replaceCredential,
  requestReseal,
  revokeCredential,
  sealKeys,
} from '../src/infra/ssh/vault.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import type { RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { runWork } from '../src/work/context.js'
import { resetDb, testDb, testDeps } from './helpers.js'

let deps: AppDeps
let admin: Me
let operator: Me
let ops: Me
let dev: Me
let qc: Me
let outsider: Me
let projectId: string

async function person(username: string, opts: { admin?: boolean; operator?: boolean; staff?: boolean } = {}): Promise<Me> {
  const [p] = await (await testDb())
    .insert(people)
    .values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: opts.staff ?? true, isAdmin: opts.admin ?? false, isInfraOperator: opts.operator ?? false })
    .returning()
  return meFromPerson(p!)
}

type TestRunner = RunnerCtx & { keys: { privateKey: WebKey; pub: string; fp: string } }

async function infraRunner(name: string, owner: Me): Promise<TestRunner> {
  const { hash, prefix } = newRunnerToken()
  const [r] = await deps.db
    .insert(runners)
    .values({ name, kind: 'infra', ownerId: owner.id, accountType: null, capabilities: ['infra', 'infra-ssh'], mode: 'unattended', maxConcurrent: 1, tokenHash: hash, tokenPrefix: prefix, createdBy: owner.id, version: '1.101.0', lastSeenAt: new Date() })
    .returning()
  const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as unknown as { publicKey: WebKey; privateKey: WebKey }
  const pub = b64uEncode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)))
  return { runner: r!, owner, keys: { privateKey: pair.privateKey, pub, fp: await runnerKeyFingerprint(pub) } }
}

const as = <T>(me: Me, fn: Parameters<typeof runWork<T>>[2]) => runWork(deps, { id: me.id, kind: 'person' }, fn)

async function host(name: string, extra: Partial<typeof infraAssets.$inferInsert> = {}): Promise<string> {
  const [a] = await deps.db.insert(infraAssets).values({ kind: 'vm', name, environment: 'test', attributes: { tags: 'web, ubuntu' }, ...extra }).returning()
  await deps.db.insert(infraAssetProjects).values({ assetId: a!.id, projectId, relation: 'owns' })
  return a!.id
}

/** A browser seal for every confirmed key of the site (as the import dialog does). */
async function sealsFor(siteId: string, id: string, value: Parameters<typeof sealTo>[1], generation = 1) {
  const keys = await sealKeys(deps.db, siteId)
  return Promise.all(keys.map(async (k) => ({ fingerprint: k.fingerprint, blob: await sealTo(k.publicKey, value, sealAad(id, value.kind, k.fingerprint, generation)) })))
}

const FP = 'SHA256:r7bHqjWpV4G/E7RkkRTaSX6STpO8gQVa4gR0wXhHJeA'

/** A vault manager authorizes a password for hosts: the value is sealed again with the targets inside (re-review N1). */
async function authorize(siteId: string, credId: string, value: { kind: 'password' | 'sudo'; password: string }, targets: SealTarget[]) {
  const [c] = await deps.db.select().from(infraCredentials).where(eq(infraCredentials.id, credId))
  const generation = c!.generation + 1
  await as(admin, async (ctx) => replaceCredential(ctx, admin, credId, { generation, targets, seals: await sealsFor(siteId, credId, { ...value, targets }, generation) }))
}

async function pairedRunner(name: string, siteId: string): Promise<TestRunner> {
  const r = await infraRunner(name, admin)
  const reg = await registerRunnerKey(deps, r, r.keys.pub)
  expect(reg).toMatchObject({ fingerprint: r.keys.fp, status: 'pending' })
  await as(admin, (ctx) => confirmRunnerKey(ctx, r.runner.id, { siteId, fingerprint: r.keys.fp }))
  return r
}

const ED_PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMbBjUMjKOkNf4zz1FBr3vvGaOT82AMxoAFK1x/ML6gQ test@x'
// Host keys are public; built at run time so the secret scanner does not read them as tokens.
const HOST_KEY = ED_PUB.split(' ')[1]!
const OTHER_HOST_KEY = ed25519PublicLine(new Uint8Array(32).fill(7), '').split(' ')[1]!
const SITE = { name: 'DC-A', note: '', fromAddresses: ['10.20.0.15'] }

beforeEach(async () => {
  await resetDb(await testDb())
  deps = await testDeps()
  admin = await person('admin', { admin: true })
  operator = await person('operator', { operator: true })
  ops = await person('ops')
  dev = await person('dev')
  qc = await person('qc')
  outsider = await person('outsider', { staff: false })
  const [p] = await deps.db.insert(projects).values({ name: 'PACS' }).returning()
  projectId = p!.id
  await deps.db.insert(projectMembers).values([
    { projectId, personId: ops.id, roles: ['OPS'] },
    { projectId, personId: dev.id, roles: ['DEV'] },
    { projectId, personId: qc.id, roles: ['QC'] },
  ])
})

afterEach(async () => {
  await (deps.jobs as InlineJobQueue).drain()
})

describe('runner keys and imported credentials (§4.2)', () => {
  it('seals in the browser to confirmed runner keys only; core keeps ciphertext and nobody can read a value', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await infraRunner('infra-a', admin)
    await registerRunnerKey(deps, r, r.keys.pub)
    // Not confirmed yet: no key to seal to.
    expect(await sealKeys(deps.db, siteId)).toEqual([])
    await expect(as(admin, (ctx) => confirmRunnerKey(ctx, r.runner.id, { siteId, fingerprint: 'SHA256:wrongwrongwrongwrong' }))).rejects.toMatchObject({ body: { reason: 'fingerprint_mismatch' } })
    await as(admin, (ctx) => confirmRunnerKey(ctx, r.runner.id, { siteId, fingerprint: r.keys.fp }))

    const id = crypto.randomUUID()
    const seals = await sealsFor(siteId, id, { kind: 'password', password: 'Tr0ub4dor&3-pw', targets: [] })
    const base = { id, siteId, kind: 'password' as const, name: 'legacy root', loginUser: 'admin', sudoMode: 'none' as const, scope: { kind: 'site' as const }, rotateDays: 180 }
    // Only admins and infra operators manage credentials (O13).
    await expect(as(ops, (ctx) => importCredential(ctx, ops, { ...base, seals }))).rejects.toMatchObject({ statusCode: 403 })
    // A seal for a key the site does not have, a missing seal, a value pasted in the name: refused.
    await expect(as(admin, (ctx) => importCredential(ctx, admin, { ...base, seals: [{ fingerprint: 'SHA256:other', blob: seals[0]!.blob }] }))).rejects.toMatchObject({ body: { reason: 'seal_unknown_key' } })
    await expect(as(admin, (ctx) => importCredential(ctx, admin, { ...base, seals: [{ fingerprint: r.keys.fp, blob: 'ys1.not-a-seal' }] }))).rejects.toMatchObject({ body: { reason: 'seal_shape' } })
    await expect(as(admin, (ctx) => importCredential(ctx, admin, { ...base, name: 'password=Tr0ub4dor', seals }))).rejects.toMatchObject({ body: { error: 'secret_value' } })
    await as(operator, (ctx) => importCredential(ctx, operator, { ...base, seals }))

    const [row] = await deps.db.select().from(infraCredentialSeals).where(eq(infraCredentialSeals.credentialId, id))
    expect(row!.blob).not.toContain('Tr0ub4dor')
    // The runner (and only it) opens the seal.
    expect(await openSeal(row!.blob, r.keys.privateKey, r.keys.pub, sealAad(id, 'password', r.keys.fp))).toEqual({ kind: 'password', password: 'Tr0ub4dor&3-pw', targets: [] })
    // No list or detail carries a seal or a value.
    const listed = await listCredentials(deps.db, admin)
    expect(JSON.stringify(listed)).not.toMatch(/ys1\.|Tr0ub4dor/)
    expect(listed[0]).toMatchObject({ name: 'legacy root', kind: 'password', origin: 'imported', status: 'active', sealedTo: [{ fingerprint: r.keys.fp, runnerName: 'infra-a' }], missingSeals: [], rotateState: 'ok', canManage: true })
    // QC and outsiders see nothing; an OPS member sees it once its scope covers a host their project owns.
    expect(await listCredentials(deps.db, qc)).toEqual([])
    expect(await listCredentials(deps.db, outsider)).toEqual([])
    expect(await listCredentials(deps.db, ops)).toEqual([])
    const h = await host('pacs-01')
    await as(admin, (ctx) => setSshHost(ctx, admin, h, { siteId, address: '10.20.1.5', port: 22, credentialId: id }))
    expect((await listCredentials(deps.db, ops)).map((c) => ({ name: c.name, canManage: c.canManage }))).toEqual([{ name: 'legacy root', canManage: false }])
  })

  it('imports an ssh key with its public half checked here, and refuses short RSA keys', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    await pairedRunner('infra-a', siteId)
    const id = crypto.randomUUID()
    const seals = await sealsFor(siteId, id, { kind: 'ssh_key', privateKey: 'not really a key' })
    const base = { id, siteId, kind: 'ssh_key' as const, name: 'ops key', loginUser: 'ops', sudoMode: 'nopasswd' as const, scope: { kind: 'tags' as const, tags: ['web'] }, rotateDays: 90, seals }
    await expect(as(admin, (ctx) => importCredential(ctx, admin, { ...base, publicKey: 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC7YszXKTZfdVFYJBWqAjk7+JNFs4IPy6lLgmM1lPSv9VL70DBrbf1iG3jj5AAc' }))).rejects.toMatchObject({ statusCode: 422 })
    await as(admin, (ctx) => importCredential(ctx, admin, { ...base, publicKey: ED_PUB }))
    const [c] = await listCredentials(deps.db, admin)
    expect(c).toMatchObject({ fingerprint: 'SHA256:r7bHqjWpV4G/E7RkkRTaSX6STpO8gQVa4gR0wXhHJeA', authorizedKeysLine: null, rotateDays: 90 })
  })
})

describe('generated keys (O3)', () => {
  it('a runner makes the key and seals it to every runner of the site; the line to install carries from=', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const a = await pairedRunner('infra-a', siteId)
    const b = await pairedRunner('infra-b', siteId)
    const id = await as(operator, (ctx) => generateCredential(ctx, operator, { siteId, name: 'yoda-ops @ DC-A', loginUser: 'yoda-ops', sudoMode: 'nopasswd', scope: { kind: 'site' }, rotateDays: 180, allowAnyAddress: false }))
    expect((await listCredentials(deps.db, admin))[0]).toMatchObject({ status: 'pending', publicKey: null })

    const job = (await claimSshJob(deps, a)) as Extract<SshJob, { kind: 'generate_key' }>
    expect(job).toMatchObject({ kind: 'generate_key', credentialId: id, generation: 1, comment: 'yoda-ops@dc-a' })
    expect(job.recipients.map((x) => x.fingerprint).sort()).toEqual([a.keys.fp, b.keys.fp].sort())
    // Nothing else to claim meanwhile.
    expect(await claimSshJob(deps, b)).toBeNull()
    const pub = crypto.getRandomValues(new Uint8Array(32))
    const seals = await Promise.all(job.recipients.map(async (k) => ({ fingerprint: k.fingerprint, blob: await sealTo(k.publicKey, { kind: 'ssh_key', privateKey: 'pem' }, sealAad(id, 'ssh_key', k.fingerprint)) })))
    // Another runner cannot report it.
    await expect(reportSshJob(deps, b, { jobId: job.id, kind: 'generate_key', ok: true, publicKey: ed25519PublicLine(pub, 'yoda-ops@dc-a'), seals })).rejects.toMatchObject({ statusCode: 404 })
    expect(await reportSshJob(deps, a, { jobId: job.id, kind: 'generate_key', ok: true, publicKey: ed25519PublicLine(pub, 'yoda-ops@dc-a'), seals })).toEqual({ status: 'done' })
    const [c] = await listCredentials(deps.db, admin)
    expect(c).toMatchObject({ status: 'active', origin: 'generated', missingSeals: [] })
    expect(c!.authorizedKeysLine).toBe(`restrict,from="10.20.0.15" ${ed25519PublicLine(pub, 'yoda-ops@dc-a')}`)
    expect(c!.sealedTo).toHaveLength(2)
    const actions = (await deps.db.select().from(infraOpsAudit)).map((x) => x.action)
    expect(actions).toEqual(expect.arrayContaining(['infra.credential.generate_requested', 'infra.credential.generated', 'infra.credential.sealed', 'infra.job.done']))
  })

  it('re-seals for a new runner key only through a runner that holds a seal', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const a = await pairedRunner('infra-a', siteId)
    const id = crypto.randomUUID()
    await as(admin, async (ctx) => importCredential(ctx, admin, { id, siteId, kind: 'password', name: 'pw', loginUser: 'root', sudoMode: 'root', scope: { kind: 'site' }, rotateDays: 180, seals: await sealsFor(siteId, id, { kind: 'password', password: 'x-Secret-1', targets: [] }) }))
    const b = await pairedRunner('infra-b', siteId)
    expect((await listCredentials(deps.db, admin))[0]!.missingSeals.map((m) => m.runnerName)).toEqual(['infra-b'])
    const jobId = await as(admin, (ctx) => requestReseal(ctx, admin, siteId))
    expect(jobId).toBeTruthy()
    // The new runner has no seal to open: it is not given the job.
    expect(await claimSshJob(deps, b)).toBeNull()
    const job = (await claimSshJob(deps, a)) as Extract<SshJob, { kind: 'reseal' }>
    expect(job.kind).toBe('reseal')
    expect(job.recipients.map((x) => x.fingerprint)).toEqual([b.keys.fp])
    const value = await openSeal(job.credentials[0]!.blob, a.keys.privateKey, a.keys.pub, sealAad(id, 'password', a.keys.fp))
    const blob = await sealTo(b.keys.pub, value, sealAad(id, 'password', b.keys.fp))
    await reportSshJob(deps, a, { jobId: job.id, kind: 'reseal', ok: true, credentials: [{ id, seals: [{ fingerprint: b.keys.fp, blob }] }] })
    expect((await listCredentials(deps.db, admin))[0]!.missingSeals).toEqual([])
  })
})

describe('host keys and fact runs (§4.6, §6)', () => {
  const TARGET: SealTarget = { address: '10.20.1.7', port: 22, user: 'yoda', hostKey: FP }
  async function readyHost() {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const credId = crypto.randomUUID()
    await as(admin, async (ctx) =>
      importCredential(ctx, admin, { id: credId, siteId, kind: 'password', name: 'pw', loginUser: 'yoda', sudoMode: 'nopasswd', scope: { kind: 'tags', tags: ['web'] }, rotateDays: 180, seals: await sealsFor(siteId, credId, { kind: 'password', password: 'Sup3r-Secret-pw', targets: [] }) }),
    )
    const h = await host('web-01', { owners: [{ personId: ops.id, team: null }] })
    // Attaching a credential and its scope tags are a vault manager's (B1).
    await as(operator, (ctx) => setSshHost(ctx, operator, h, { siteId, address: '10.20.1.7', port: 22, credentialId: credId, tags: ['web'] }))
    return { siteId, r, credId, h }
  }

  it('takes no job until a person confirms the host key; a fact run then gets only its own seal and the pin', async () => {
    const { r, h, siteId, credId } = await readyHost()
    expect((await sshHostView(deps.db, ops, h))!.blockers).toEqual(['host_key_unconfirmed'])
    // QC may not operate the host; DEV may (no approval for read-only facts, O6).
    await expect(as(qc, (ctx) => requestFacts(ctx, qc, { assetIds: [h], sets: ['system'] }))).rejects.toMatchObject({ statusCode: 403 })
    const [early] = await as(dev, (ctx) => requestFacts(ctx, dev, { assetIds: [h], sets: ['system'] }))
    expect(await claimSshJob(deps, r)).toBeNull()
    expect((await getJob(deps.db, dev, early!)).hosts).toEqual([{ assetId: h, name: 'web-01', outcome: 'host_key_unconfirmed', error: null }])

    await as(ops, (ctx) => requestScan(ctx, ops, [h]))
    const scan = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'scan_host_key' }>
    expect(scan.hosts).toEqual([{ assetId: h, address: '10.20.1.7', port: 22, checkAddress: true }])
    await reportSshJob(deps, r, { jobId: scan.id, kind: 'scan_host_key', ok: true, hosts: [{ assetId: h, keys: [{ algorithm: 'ssh-ed25519', key: HOST_KEY, fingerprint: 'made-up' }] }] })
    const view = (await sshHostView(deps.db, ops, h))!
    // The fingerprint is computed by core, not taken from the runner.
    expect(view.hostKey).toMatchObject({ status: 'scanned', scanned: [{ algorithm: 'ssh-ed25519', fingerprint: 'SHA256:r7bHqjWpV4G/E7RkkRTaSX6STpO8gQVa4gR0wXhHJeA' }] })
    await expect(as(dev, (ctx) => confirmHostKey(ctx, dev, h, { fingerprint: 'SHA256:r7bHqjWpV4G/E7RkkRTaSX6STpO8gQVa4gR0wXhHJeA' }))).rejects.toMatchObject({ statusCode: 403 })
    await as(ops, (ctx) => confirmHostKey(ctx, ops, h, { fingerprint: 'SHA256:r7bHqjWpV4G/E7RkkRTaSX6STpO8gQVa4gR0wXhHJeA' }))
    // The login is a password: it goes only to a host a vault manager pinned (B1), not one its OPS member pinned.
    expect((await sshHostView(deps.db, dev, h))!.blockers).toEqual(['host_key_needs_manager'])
    const [opsPinned] = await as(dev, (ctx) => requestFacts(ctx, dev, { assetIds: [h], sets: ['system'] }))
    expect(await claimSshJob(deps, r)).toBeNull()
    expect((await getJob(deps.db, dev, opsPinned!)).hosts[0]!.outcome).toBe('host_key_unconfirmed')
    await as(operator, (ctx) => confirmHostKey(ctx, operator, h, { fingerprint: 'SHA256:r7bHqjWpV4G/E7RkkRTaSX6STpO8gQVa4gR0wXhHJeA' }))
    // An imported password is sealed for no host: a vault manager authorizes it for this one first (re-review N1).
    expect((await sshHostView(deps.db, dev, h))!.blockers).toEqual(['password_not_authorized'])
    const [notAuthorized] = await as(dev, (ctx) => requestFacts(ctx, dev, { assetIds: [h], sets: ['system'] }))
    expect(await claimSshJob(deps, r)).toBeNull()
    expect((await getJob(deps.db, dev, notAuthorized!)).hosts[0]!.outcome).toBe('host_not_authorized')
    await authorize(siteId, credId, { kind: 'password', password: 'Sup3r-Secret-pw' }, [TARGET])
    expect((await sshHostView(deps.db, dev, h))!.ready).toBe(true)

    const [jobId] = await as(dev, (ctx) => requestFacts(ctx, dev, { assetIds: [h], sets: ['system', 'packages'] }))
    const job = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'facts' }>
    expect(job.id).toBe(jobId)
    expect(job.hosts[0]).toMatchObject({ assetId: h, address: '10.20.1.7', hostKey: { algorithm: 'ssh-ed25519', key: HOST_KEY }, login: { kind: 'password', loginUser: 'yoda' }, sudoMode: 'nopasswd' })
    expect(job.hosts[0]!.login.generation).toBe(2)
    expect(await openSeal(job.hosts[0]!.login.blob, r.keys.privateKey, r.keys.pub, sealAad(job.hosts[0]!.login.id, 'password', r.keys.fp, 2))).toMatchObject({ password: 'Sup3r-Secret-pw', targets: [TARGET] })

    const system = { hostname: 'web-01', os: { id: 'ubuntu', versionId: '22.04', prettyName: 'Ubuntu 22.04.4 LTS' }, kernel: '5.15.0-105-generic', arch: 'x86_64', uptimeSeconds: 1000, cpus: 4, memoryMb: 8000, timeSynced: true, virtualization: 'kvm' }
    // A field that still looks like a secret is hidden by core too.
    const packages = { upgradable: 3, security: 1, list: [{ name: 'openssl', from: '3.0.2-0ubuntu1.14', to: '3.0.2-0ubuntu1.15', security: true }], held: ['password=hunter2hunter2'], rebootRequired: true, rebootPackages: ['linux-image'], lastAptAt: null, freeMb: { var: 4000, boot: 300 } }
    expect(
      await reportSshJob(deps, r, {
        jobId: job.id,
        kind: 'facts',
        ok: true,
        hosts: [{ assetId: h, outcome: 'ok', sets: [{ set: 'system', ok: true, facts: system }, { set: 'packages', ok: true, facts: packages }] }],
      }),
    ).toEqual({ status: 'done' })
    const profile = await serverProfile(deps.db, dev, h)
    expect(profile.summary).toMatchObject({ os: 'Ubuntu 22.04.4 LTS', updates: 3, securityUpdates: 1, rebootRequired: true })
    expect(JSON.stringify(profile)).not.toContain('hunter2')
    const done = await getJob(deps.db, dev, jobId!)
    expect(done).toMatchObject({ status: 'done', hosts: [{ outcome: 'ok' }] })
    expect(done.findings.map((f) => f.level)).toEqual(['warn', 'warn'])
    const audit = (await deps.db.select().from(infraOpsAudit)).map((a) => a.action)
    expect(audit).toEqual(expect.arrayContaining(['infra.hostkey.pinned', 'infra.credential.used', 'infra.facts.run', 'infra.secret_rejected']))
    const [cred] = await deps.db.select().from(infraCredentials)
    expect(cred!.lastUsedAsset).toBe(h)
  })

  describe('what fills a disk (1.127.0)', () => {
    const disk = (names: 'list' | 'system' = 'list'): DiskFacts => ({
      asRoot: true, seconds: 4, networkMounts: 0,
      filesystems: [
        { target: '/', fstype: 'ext4', sizeMb: 50000, usedMb: 30000, usePercent: 60, state: 'ok', measuredMb: 30000 },
        { target: '/srv/pacs-hosp', fstype: 'xfs', sizeMb: 9000, usedMb: 8000, usePercent: 89, state: 'ok', measuredMb: 8000 },
      ],
      folders: [{ path: '/', mb: 30000 }, { path: '/srv', mb: 9000 }, { path: '/srv/somchai', mb: 8000 }, { path: '/srv/pacs-hosp', mb: 8000 }],
      docker: { state: 'ok', root: '/var/lib/docker', images: null, containers: null, volumes: { count: 1, mb: 7, unusedMb: 0 }, buildCache: null, imageList: [{ id: 'sha256:1', name: 'hosp/app:1', mb: 1, containers: 0 }] },
      logs: { state: 'ok', journalMb: 1, files: { count: 1, mb: 20 }, containers: { count: 0, mb: 0 } },
      apt: { state: 'ok', cacheMb: 5 },
      kernels: { state: 'none', running: 'x', list: [] },
    })
    async function pinned() {
      const x = await readyHost()
      await as(operator, (ctx) => confirmHostKey(ctx, operator, x.h, { knownHostsLine: `10.20.1.7 ssh-ed25519 ${HOST_KEY}` }))
      await authorize(x.siteId, x.credId, { kind: 'password', password: 'Sup3r-Secret-pw' }, [TARGET])
      const setVersion = async (version: string) => {
        await deps.db.update(runners).set({ version }).where(eq(runners.id, x.r.runner.id))
        x.r.runner.version = version
      }
      const read = async () => {
        const [jobId] = await as(dev, (ctx) => requestFacts(ctx, dev, { assetIds: [x.h], sets: ['disk'] }))
        const job = (await claimSshJob(deps, x.r)) as Extract<SshJob, { kind: 'facts' }>
        expect(job.id).toBe(jobId)
        // A runner that sent every name: core still keeps only what the server may show.
        await reportSshJob(deps, x.r, { jobId: job.id, kind: 'facts', ok: true, hosts: [{ assetId: x.h, outcome: 'ok', sets: [{ set: 'disk', ok: true, facts: disk() }] }] })
        return job
      }
      return { ...x, setVersion, read }
    }
    const shown = async (h: string) => JSON.stringify((await serverProfile(deps.db, dev, h)).facts)
    const aiSees = async (h: string) => {
      const tools = serverTools(deps.db, dev, [], { projectId: null }, (fn) => fn, (m) => new Error(m))
      return JSON.stringify(await tools.server_profile!.execute!({ assetId: h }, { toolCallId: 't', messages: [], context: {} } as never))
    }

    it('an older runner: refused with a reason to update, and never handed a job it cannot read', async () => {
      const { h, r, setVersion, read } = await pinned()
      await setVersion('1.126.0')
      await expect(as(dev, (ctx) => requestFacts(ctx, dev, { assetIds: [h], sets: ['storage', 'disk'] }))).rejects.toMatchObject({ statusCode: 422, body: { reason: 'runner_too_old_for_disk' } })
      await setVersion('1.127.0')
      const [jobId] = await as(dev, (ctx) => requestFacts(ctx, dev, { assetIds: [h], sets: ['disk'] }))
      await setVersion('1.126.0')
      expect(await claimSshJob(deps, r)).toBeNull()
      expect((await getJob(deps.db, dev, jobId!)).status).toBe('queued')
      await setVersion('1.127.0')
      expect((await claimSshJob(deps, r))!.id).toBe(jobId)
      await expect(as(qc, (ctx) => requestFacts(ctx, qc, { assetIds: [h], sets: ['disk'] }))).rejects.toMatchObject({ statusCode: 403 })
      void read
    })

    it('names only the system folders, whatever a runner sends, and gives the AI lines that never overlap', async () => {
      const { h, setVersion, read } = await pinned()
      await setVersion('1.127.0')
      await read()
      expect(await shown(h)).not.toMatch(/somchai/)
      const [row] = await deps.db.select().from(infraHostFacts).where(eq(infraHostFacts.set, 'disk'))
      expect(JSON.stringify(row!.facts)).not.toContain('somchai')
      const ai = await aiSees(h)
      expect(ai).toContain('takesTheSpace')
      expect(ai).not.toContain('"folders"')
      await deps.db.update(infraAssets).set({ holdsPatientData: true }).where(eq(infraAssets.id, h))
      expect(await aiSees(h)).not.toMatch(/somchai|hosp/)
    })

    it('does not make older facts fresh enough for a plan', async () => {
      const { h, setVersion, read } = await pinned()
      await setVersion('1.127.0')
      await read()
      expect((await hostInfo(deps.db, dev, [h])).get(h)!.factsAt).toBeNull()
    })
  })

  it('stops a host whose key changed, alerts its owners and admins, and never re-pins on its own', async () => {
    const { r, h, siteId, credId } = await readyHost()
    await as(operator, (ctx) => confirmHostKey(ctx, operator, h, { knownHostsLine: `10.20.1.7 ssh-ed25519 ${HOST_KEY}` }))
    await authorize(siteId, credId, { kind: 'password', password: 'Sup3r-Secret-pw' }, [TARGET])
    // A known_hosts line for another address is refused.
    await expect(as(operator, (ctx) => confirmHostKey(ctx, operator, h, { knownHostsLine: `10.9.9.9 ssh-ed25519 ${HOST_KEY}` }))).rejects.toMatchObject({ body: { reason: 'known_hosts_host' } })
    await as(dev, (ctx) => requestFacts(ctx, dev, { assetIds: [h], sets: ['system'] }))
    const job = (await claimSshJob(deps, r))!
    await reportSshJob(deps, r, { jobId: job.id, kind: 'facts', ok: true, hosts: [{ assetId: h, outcome: 'host_key_changed', sets: [], seenFingerprint: 'SHA256:somethingelse' }] })
    expect((await sshHostView(deps.db, ops, h))!.hostKey).toMatchObject({ status: 'changed', changedFingerprint: 'SHA256:somethingelse' })
    const alerts = await deps.db.select().from(notifications).where(eq(notifications.kind, 'security_alert'))
    expect(new Set(alerts.map((n) => n.personId))).toEqual(new Set([ops.id, admin.id]))
    // A scan that sees another key does not re-pin; the next fact run skips the host.
    await as(ops, (ctx) => requestScan(ctx, ops, [h]))
    const scan = (await claimSshJob(deps, r))!
    await reportSshJob(deps, r, { jobId: scan.id, kind: 'scan_host_key', ok: true, hosts: [{ assetId: h, keys: [{ algorithm: 'ssh-ed25519', key: OTHER_HOST_KEY, fingerprint: '' }] }] })
    expect((await sshHostView(deps.db, ops, h))!.hostKey.status).toBe('changed')
    const [again] = await as(dev, (ctx) => requestFacts(ctx, dev, { assetIds: [h], sets: ['system'] }))
    expect(await claimSshJob(deps, r)).toBeNull()
    expect((await getJob(deps.db, dev, again!)).hosts[0]!.outcome).toBe('host_key_changed')
    // A changed key is re-pinned by a vault manager only (M2): not by the host's OPS member.
    const [k] = await deps.db.select().from(infraHostKeys)
    expect((await sshHostView(deps.db, ops, h))!.canConfirmKey).toBe(false)
    await expect(as(ops, (ctx) => confirmHostKey(ctx, ops, h, { fingerprint: k!.scanned[0]!.fingerprint }))).rejects.toMatchObject({ statusCode: 403 })
    await as(operator, (ctx) => confirmHostKey(ctx, operator, h, { fingerprint: k!.scanned[0]!.fingerprint }))
    // The password was sealed for the old key: it is not sent to the new one until a manager authorizes it again (N1).
    expect((await sshHostView(deps.db, ops, h))!.blockers).toEqual(['password_not_authorized'])
  })

  it('a revoked credential is gone from every runner bundle at once, and a run under way stops (L7)', async () => {
    const { r, h, credId, siteId } = await readyHost()
    await as(operator, (ctx) => confirmHostKey(ctx, operator, h, { knownHostsLine: `10.20.1.7 ssh-ed25519 ${HOST_KEY}` }))
    await authorize(siteId, credId, { kind: 'password', password: 'Sup3r-Secret-pw' }, [TARGET])
    await as(dev, (ctx) => requestFacts(ctx, dev, { assetIds: [h], sets: ['system'] }))
    const running = (await claimSshJob(deps, r))!
    expect(await sshJobActive(deps.db, r, running.id)).toBe(true)
    await expect(as(ops, (ctx) => revokeCredential(ctx, ops, credId))).rejects.toMatchObject({ statusCode: 403 })
    await as(operator, (ctx) => revokeCredential(ctx, operator, credId))
    expect(await deps.db.select().from(infraCredentialSeals)).toEqual([])
    expect(await sshJobActive(deps.db, r, running.id)).toBe(false)
    const [cancelled] = await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.id, running.id))
    expect(cancelled).toMatchObject({ status: 'cancelled', error: 'credential_revoked' })
    // A late report keeps the job cancelled (only a host key change it saw is applied, N5).
    expect(await reportSshJob(deps, r, { jobId: running.id, kind: 'facts', ok: true, hosts: [] })).toEqual({ status: 'cancelled' })
    expect((await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.id, running.id)))[0]!.status).toBe('cancelled')
    const [jobId] = await as(dev, (ctx) => requestFacts(ctx, dev, { assetIds: [h], sets: ['system'] }))
    expect(await claimSshJob(deps, r)).toBeNull()
    expect((await getJob(deps.db, dev, jobId!)).hosts[0]!.outcome).toBe('no_login')
    // A host outside the credential's scope is not handed out either.
    expect((await findServers(deps.db, dev, {}))[0]).toMatchObject({ name: 'web-01', ready: false, blockers: ['no_login'] })
  })

  it('bulk-pins from a known_hosts file (admins and operators only)', async () => {
    const { h } = await readyHost()
    await expect(as(dev, (ctx) => importKnownHosts(ctx, dev, ''))).rejects.toMatchObject({ statusCode: 403 })
    const out = await as(operator, (ctx) => importKnownHosts(ctx, operator, [`10.20.1.7 ssh-rsa ${HOST_KEY}`, `10.20.1.7 ssh-ed25519 ${HOST_KEY}`, `other-host ssh-ed25519 ${HOST_KEY}`, '|1|aaa=|bbb= ssh-ed25519 AAAA'].join('\n')))
    expect(out).toEqual({ pinned: ['web-01'], unmatched: ['other-host'], skipped: ['1 hashed'] })
    expect((await sshHostView(deps.db, ops, h))!.hostKey).toMatchObject({ status: 'confirmed', algorithm: 'ssh-ed25519' })
  })

  it('scope changes are audited and a credential out of scope blocks the host', async () => {
    const { h, credId } = await readyHost()
    await as(admin, (ctx) => patchCredential(ctx, admin, credId, { scope: { kind: 'tags', tags: ['db'] } }))
    expect((await sshHostView(deps.db, ops, h))!.blockers).toEqual(['out_of_scope', 'host_key_unconfirmed'])
    expect((await deps.db.select().from(infraOpsAudit)).some((a) => a.action === 'infra.credential.scope_changed')).toBe(true)
  })
})

describe('security review of #205', () => {
  async function siteWithPassword() {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const credId = crypto.randomUUID()
    await as(admin, async (ctx) =>
      importCredential(ctx, admin, { id: credId, siteId, kind: 'password', name: 'pw', loginUser: 'yoda', sudoMode: 'none', scope: { kind: 'tags', tags: ['web'] }, rotateDays: 180, seals: await sealsFor(siteId, credId, { kind: 'password', password: 'Sup3r-Secret-pw', targets: [] }) }),
    )
    return { siteId, r, credId }
  }

  it('B1: an OPS member cannot attach a credential, set scope tags, or keep a credential on a host they repoint', async () => {
    const { siteId, credId } = await siteWithPassword()
    const h = await host('web-02')
    // Attaching a site credential to a host they own: refused.
    await expect(as(ops, (ctx) => setSshHost(ctx, ops, h, { siteId, address: '10.20.1.8', port: 22, credentialId: credId }))).rejects.toMatchObject({ statusCode: 403 })
    // Scope tags too (the asset's own `tags` attribute, which OPS can edit, no longer counts).
    await as(ops, (ctx) => setSshHost(ctx, ops, h, { siteId, address: '10.20.1.8', port: 22, credentialId: null }))
    await expect(as(ops, (ctx) => setSshHost(ctx, ops, h, { siteId, address: '10.20.1.8', port: 22, credentialId: null, tags: ['web'] }))).rejects.toMatchObject({ statusCode: 403 })
    await as(operator, (ctx) => setSshHost(ctx, operator, h, { siteId, address: '10.20.1.8', port: 22, credentialId: credId }))
    // The asset says `web`, but the host has no manager-set scope tag: out of scope.
    expect((await sshHostView(deps.db, ops, h))!.blockers).toContain('out_of_scope')
    await as(operator, (ctx) => setSshHost(ctx, operator, h, { siteId, address: '10.20.1.8', port: 22, credentialId: credId, tags: ['WEB'] }))
    expect((await sshHostView(deps.db, ops, h))!).toMatchObject({ inScope: true, tags: ['web'], canManage: false })
    // Re-saving the same settings keeps the credential.
    await as(ops, (ctx) => setSshHost(ctx, ops, h, { siteId, address: '10.20.1.8', port: 22, credentialId: credId }))
    expect((await sshHostView(deps.db, ops, h))!.credentialId).toBe(credId)
    // Repointing the address drops the credential (and the pin).
    await as(ops, (ctx) => setSshHost(ctx, ops, h, { siteId, address: '192.0.2.66', port: 22, credentialId: credId }))
    const [row] = await deps.db.select().from(infraSshHosts).where(eq(infraSshHosts.assetId, h))
    expect(row).toMatchObject({ address: '192.0.2.66', credentialId: null, tags: ['web'] })
    const audit = (await deps.db.select().from(infraOpsAudit).where(eq(infraOpsAudit.action, 'infra.host.access_set'))).at(-1)!
    expect(audit.payload).toMatchObject({ credentialDropped: true, unpinned: true })
    // A manager may move a host and keep its credential (they are the ones who may attach it anyway).
    await as(operator, (ctx) => setSshHost(ctx, operator, h, { siteId, address: '10.20.1.9', port: 22, credentialId: credId }))
    expect((await sshHostView(deps.db, ops, h))!.credentialId).toBe(credId)
  })

  it('M2: bulk confirm pins only the fingerprint the person saw, while the scan still shows it', async () => {
    const { siteId, r, credId } = await siteWithPassword()
    const h = await host('web-03')
    await as(operator, (ctx) => setSshHost(ctx, operator, h, { siteId, address: '10.20.1.10', port: 22, credentialId: credId, tags: ['web'] }))
    await as(operator, (ctx) => requestScan(ctx, operator, [h]))
    const scan = (await claimSshJob(deps, r))!
    await reportSshJob(deps, r, { jobId: scan.id, kind: 'scan_host_key', ok: true, hosts: [{ assetId: h, keys: [{ algorithm: 'ssh-ed25519', key: HOST_KEY, fingerprint: '' }] }] })
    await expect(as(ops, (ctx) => confirmScanned(ctx, ops, [{ assetId: h, fingerprint: 'SHA256:r7bHqjWpV4G/E7RkkRTaSX6STpO8gQVa4gR0wXhHJeA' }]))).rejects.toMatchObject({ statusCode: 403 })
    // A fingerprint the latest scan does not show: nothing pinned.
    expect(await as(operator, (ctx) => confirmScanned(ctx, operator, [{ assetId: h, fingerprint: 'SHA256:notwhatthescansaw000000' }]))).toEqual([])
    expect(await as(operator, (ctx) => confirmScanned(ctx, operator, [{ assetId: h, fingerprint: 'SHA256:r7bHqjWpV4G/E7RkkRTaSX6STpO8gQVa4gR0wXhHJeA' }]))).toEqual([h])
    expect((await sshHostView(deps.db, ops, h))!.hostKey).toMatchObject({ status: 'confirmed', confirmedByManager: true })
  })

  it('M3: a generated key reads without root by default, and a site without runner addresses needs an acknowledgement', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, { ...SITE, fromAddresses: [] }))
    await pairedRunner('infra-a', siteId)
    const input = GenerateCredentialInput.parse({ siteId, name: 'k', scope: { kind: 'site' } })
    expect(input.sudoMode).toBe('none')
    await expect(as(admin, (ctx) => generateCredential(ctx, admin, input))).rejects.toMatchObject({ body: { reason: 'no_from_addresses' } })
    await as(admin, (ctx) => generateCredential(ctx, admin, { ...input, allowAnyAddress: true }))
    const [a] = await deps.db.select().from(infraOpsAudit).where(eq(infraOpsAudit.action, 'infra.credential.generate_requested'))
    expect(a!.payload).toMatchObject({ anyAddressAcknowledged: true, sudoMode: 'none' })
  })

  it('M5: removing or re-keying a runner deletes its seals, leaves the site and lists what to rotate', async () => {
    const { siteId, r, credId } = await siteWithPassword()
    const other = await as(admin, (ctx) => createSite(ctx, { ...SITE, name: 'DC-B' }))
    // A key confirmed in one site does not join another without being removed first.
    await expect(as(admin, (ctx) => confirmRunnerKey(ctx, r.runner.id, { siteId: other, fingerprint: r.keys.fp }))).rejects.toMatchObject({ body: { reason: 'key_in_other_site' } })
    const out = await as(admin, (ctx) => removeRunnerKey(ctx, r.runner.id))
    expect(out).toEqual({ rotate: [{ id: credId, name: 'pw' }] })
    expect(await deps.db.select().from(infraCredentialSeals)).toEqual([])
    const [removed] = await deps.db.select().from(infraOpsAudit).where(eq(infraOpsAudit.action, 'infra.runner_key.removed'))
    expect(removed!.payload).toMatchObject({ rotate: [{ id: credId, name: 'pw' }] })
    await as(admin, (ctx) => confirmRunnerKey(ctx, r.runner.id, { siteId: other, fingerprint: r.keys.fp }))
    expect((await sealKeys(deps.db, siteId)).length).toBe(0)

    // A runner that comes back with a new key: its old seals go and it leaves the site.
    const b = await pairedRunner('infra-b', siteId)
    const id2 = crypto.randomUUID()
    await as(admin, async (ctx) => importCredential(ctx, admin, { id: id2, siteId, kind: 'password', name: 'pw2', loginUser: 'yoda', sudoMode: 'none', scope: { kind: 'site' }, rotateDays: 180, seals: await sealsFor(siteId, id2, { kind: 'password', password: 'Other-Secret-2', targets: [] }) }))
    const fresh = await infraRunner('ignored', admin)
    expect(await registerRunnerKey(deps, b, fresh.keys.pub)).toMatchObject({ status: 'pending', siteId: null })
    expect(await deps.db.select().from(infraCredentialSeals).where(eq(infraCredentialSeals.credentialId, id2))).toEqual([])
    expect(await sealKeys(deps.db, siteId)).toEqual([])
  })

  it('L1: a replaced value is sealed for the next generation; seals of another generation are refused or do not open', async () => {
    const { siteId, r, credId } = await siteWithPassword()
    const [old] = await deps.db.select().from(infraCredentialSeals)
    await expect(as(admin, async (ctx) => replaceCredential(ctx, admin, credId, { generation: 3, seals: await sealsFor(siteId, credId, { kind: 'password', password: 'New-Secret-3', targets: [] }, 3) }))).rejects.toMatchObject({ body: { reason: 'generation' } })
    await as(admin, async (ctx) => replaceCredential(ctx, admin, credId, { generation: 2, seals: await sealsFor(siteId, credId, { kind: 'password', password: 'New-Secret-2', targets: [] }, 2) }))
    expect((await listCredentials(deps.db, admin))[0]!.generation).toBe(2)
    // The old seal, put back by someone with database access, no longer opens for the current generation.
    await expect(openSeal(old!.blob, r.keys.privateKey, r.keys.pub, sealAad(credId, 'password', r.keys.fp, 2))).rejects.toThrow()
  })

  it('L4: run history and a host audit are for people who may operate the host', async () => {
    const { siteId, credId } = await siteWithPassword()
    const h = await host('web-04')
    await as(operator, (ctx) => setSshHost(ctx, operator, h, { siteId, address: '10.20.1.11', port: 22, credentialId: credId, tags: ['web'] }))
    await as(dev, (ctx) => requestFacts(ctx, dev, { assetIds: [h], sets: ['system'] }))
    expect((await serverProfile(deps.db, dev, h)).runs).toHaveLength(1)
    // QC sees the host (their project's inventory) but not who ran what.
    expect((await serverProfile(deps.db, qc, h)).runs).toEqual([])
  })

  it('L8: copies of previous facts older than 90 days are dropped', async () => {
    const h = await host('web-05')
    const old = new Date(Date.now() - 91 * 86_400_000)
    await deps.db.insert(infraHostFacts).values({ assetId: h, set: 'system', facts: {}, observedAt: new Date(), previous: { a: 1 }, previousAt: old })
    expect(await prunePreviousFacts(deps.db)).toBe(1)
    const [row] = await deps.db.select().from(infraHostFacts)
    expect(row).toMatchObject({ previous: null, previousAt: null })
  })
})

describe('security re-review of #205', () => {
  const TARGET: SealTarget = { address: '10.30.1.7', port: 22, user: 'yoda', hostKey: FP }

  /** A password login with `sudo: password`, its sudo password, and one host pinned by a vault manager. */
  async function pinnedHost() {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    const r = await pairedRunner('infra-a', siteId)
    const credId = crypto.randomUUID()
    const sudoId = crypto.randomUUID()
    await as(admin, async (ctx) =>
      importCredential(ctx, admin, { id: credId, siteId, kind: 'password', name: 'pw', loginUser: 'yoda', sudoMode: 'password', scope: { kind: 'site' }, rotateDays: 180, seals: await sealsFor(siteId, credId, { kind: 'password', password: 'Sup3r-Secret-pw', targets: [] }) }),
    )
    await as(admin, async (ctx) =>
      importCredential(ctx, admin, { id: sudoId, siteId, kind: 'sudo', boundTo: credId, name: 'sudo', scope: { kind: 'site' }, rotateDays: 180, seals: await sealsFor(siteId, sudoId, { kind: 'sudo', password: 'Sud0-Secret-pw', targets: [] }) }),
    )
    const h = await host('web-11', { owners: [{ personId: ops.id, team: null }] })
    await as(operator, (ctx) => setSshHost(ctx, operator, h, { siteId, address: TARGET.address, port: 22, credentialId: credId }))
    await as(operator, (ctx) => confirmHostKey(ctx, operator, h, { knownHostsLine: `${TARGET.address} ssh-ed25519 ${HOST_KEY}` }))
    return { siteId, r, credId, sudoId, h }
  }

  it('N1: a password and its sudo password go only to the hosts they were sealed for', async () => {
    const { siteId, r, credId, sudoId, h } = await pinnedHost()
    // Only a vault manager sees the hosts a password may be authorized for.
    await expect(credentialTargets(deps.db, ops, credId)).rejects.toMatchObject({ statusCode: 403 })
    expect(await credentialTargets(deps.db, admin, credId)).toEqual([
      { assetId: h, name: 'web-11', address: TARGET.address, port: 22, user: 'yoda', hostKey: FP, hostKeyAlgorithm: 'ssh-ed25519', pinnedByManager: true, authorized: false },
    ])
    await authorize(siteId, credId, { kind: 'password', password: 'Sup3r-Secret-pw' }, [TARGET])
    expect((await credentialTargets(deps.db, admin, credId))[0]!.authorized).toBe(true)

    // Its sudo password is not authorized yet: the host says so and is not run (re-review 2, P4).
    expect((await sshHostView(deps.db, ops, h))!.blockers).toEqual(['sudo_not_authorized'])
    const [noSudo] = await as(dev, (ctx) => requestFacts(ctx, dev, { assetIds: [h], sets: ['system'] }))
    expect(await claimSshJob(deps, r)).toBeNull()
    expect((await getJob(deps.db, dev, noSudo!)).hosts[0]!.outcome).toBe('sudo_not_authorized')
    await authorize(siteId, sudoId, { kind: 'sudo', password: 'Sud0-Secret-pw' }, [TARGET])
    expect((await sshHostView(deps.db, ops, h))!.ready).toBe(true)
    let job: Extract<SshJob, { kind: 'facts' }>
    await as(dev, (ctx) => requestFacts(ctx, dev, { assetIds: [h], sets: ['system'] }))
    job = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'facts' }>
    expect(job.hosts[0]!.sudo).toMatchObject({ id: sudoId, generation: 2 })
    expect(await openSeal(job.hosts[0]!.login.blob, r.keys.privateKey, r.keys.pub, sealAad(credId, 'password', r.keys.fp, 2))).toMatchObject({ targets: [TARGET] })
    await reportSshJob(deps, r, { jobId: job.id, kind: 'facts', ok: true, hosts: [{ assetId: h, outcome: 'ok', sets: [] }] })

    // Core (or anyone with database access) repoints the host and marks its new key manager-pinned: core refuses to
    // bundle the password, and the sealed list the runner checks still names the old target only.
    await deps.db.update(infraSshHosts).set({ address: '192.0.2.66' }).where(eq(infraSshHosts.assetId, h))
    await deps.db.update(infraHostKeys).set({ status: 'confirmed', confirmedByManager: true }).where(eq(infraHostKeys.assetId, h))
    expect((await sshHostView(deps.db, ops, h))!.blockers).toEqual(['password_not_authorized', 'sudo_not_authorized'])
    const [moved] = await as(dev, (ctx) => requestFacts(ctx, dev, { assetIds: [h], sets: ['system'] }))
    expect(await claimSshJob(deps, r)).toBeNull()
    expect((await getJob(deps.db, dev, moved!)).hosts[0]!.outcome).toBe('host_not_authorized')
    // The public copy of the targets is only a copy: rewriting it does not change what the seal says.
    await deps.db.update(infraCredentials).set({ targets: [{ ...TARGET, address: '192.0.2.66' }] }).where(inArray(infraCredentials.id, [credId, sudoId]))
    await as(dev, (ctx) => requestFacts(ctx, dev, { assetIds: [h], sets: ['system'] }))
    job = (await claimSshJob(deps, r)) as Extract<SshJob, { kind: 'facts' }>
    const sealed = await openSeal(job.hosts[0]!.login.blob, r.keys.privateKey, r.keys.pub, sealAad(credId, 'password', r.keys.fp, 2))
    expect(sealed).toMatchObject({ targets: [TARGET] })
    // Authorizing is audited with the hosts it was for.
    const audit = (await deps.db.select().from(infraOpsAudit).where(eq(infraOpsAudit.action, 'infra.credential.rotated'))).at(-1)!
    expect(JSON.stringify(audit.payload)).toContain(TARGET.address)
  })

  it('N2: the host team pins a host once; a confirmed key is replaced by a vault manager only', async () => {
    const { h } = await pinnedHost()
    expect((await sshHostView(deps.db, ops, h))!.canConfirmKey).toBe(false)
    await expect(as(ops, (ctx) => confirmHostKey(ctx, ops, h, { knownHostsLine: `${TARGET.address} ssh-ed25519 ${OTHER_HOST_KEY}` }))).rejects.toMatchObject({ statusCode: 403 })
    await as(operator, (ctx) => confirmHostKey(ctx, operator, h, { knownHostsLine: `${TARGET.address} ssh-ed25519 ${OTHER_HOST_KEY}` }))
  })

  it('P5: the host team cannot reset a vault manager\'s pin by removing and re-adding access', async () => {
    const { siteId, h } = await pinnedHost()
    await expect(as(ops, (ctx) => removeSshHost(ctx, ops, h))).rejects.toMatchObject({ statusCode: 403 })
    expect((await sshHostView(deps.db, ops, h))!.hostKey).toMatchObject({ status: 'confirmed', confirmedByManager: true })
    // A pin the team set themselves they may still remove; a manager may remove any.
    const other = await host('web-12', { owners: [{ personId: ops.id, team: null }] })
    await as(ops, (ctx) => setSshHost(ctx, ops, other, { siteId, address: '10.30.1.8', port: 22, credentialId: null }))
    await as(ops, (ctx) => confirmHostKey(ctx, ops, other, { knownHostsLine: `10.30.1.8 ssh-ed25519 ${HOST_KEY}` }))
    await as(ops, (ctx) => removeSshHost(ctx, ops, other))
    await as(operator, (ctx) => removeSshHost(ctx, operator, h))
    expect(await deps.db.select().from(infraHostKeys).where(eq(infraHostKeys.assetId, h))).toEqual([])
  })

  it('Q2: the host team cannot drop a vault manager\'s pin by moving the host and back either', async () => {
    const { siteId, h } = await pinnedHost()
    await expect(as(ops, (ctx) => setSshHost(ctx, ops, h, { siteId, address: TARGET.address, port: 2222, credentialId: null }))).rejects.toMatchObject({ statusCode: 403, body: { reason: 'move_needs_manager' } })
    await expect(as(ops, (ctx) => setSshHost(ctx, ops, h, { siteId, address: '10.30.1.99', port: 22, credentialId: null }))).rejects.toMatchObject({ statusCode: 403 })
    expect((await sshHostView(deps.db, ops, h))!.hostKey).toMatchObject({ status: 'confirmed', confirmedByManager: true })
    // Saving the same address and port is not a move; a pin the team set themselves they may still move away from.
    await as(ops, (ctx) => setSshHost(ctx, ops, h, { siteId, address: TARGET.address, port: 22, credentialId: null }))
    const other = await host('web-13', { owners: [{ personId: ops.id, team: null }] })
    await as(ops, (ctx) => setSshHost(ctx, ops, other, { siteId, address: '10.30.1.9', port: 22, credentialId: null }))
    await as(ops, (ctx) => confirmHostKey(ctx, ops, other, { knownHostsLine: `10.30.1.9 ssh-ed25519 ${HOST_KEY}` }))
    await as(ops, (ctx) => setSshHost(ctx, ops, other, { siteId, address: '10.30.1.9', port: 2222, credentialId: null }))
    // A vault manager may move the manager-pinned host (the pin goes with the old address).
    await as(operator, (ctx) => setSshHost(ctx, operator, h, { siteId, address: TARGET.address, port: 2222, credentialId: null }))
    expect(await deps.db.select().from(infraHostKeys).where(eq(infraHostKeys.assetId, h))).toEqual([])
  })

  it('N4: revoking a sudo password stops a run under way on its login hosts', async () => {
    const { siteId, r, credId, sudoId, h } = await pinnedHost()
    await authorize(siteId, credId, { kind: 'password', password: 'Sup3r-Secret-pw' }, [TARGET])
    await authorize(siteId, sudoId, { kind: 'sudo', password: 'Sud0-Secret-pw' }, [TARGET])
    await as(dev, (ctx) => requestFacts(ctx, dev, { assetIds: [h], sets: ['system'] }))
    const running = (await claimSshJob(deps, r))!
    await as(operator, (ctx) => revokeCredential(ctx, operator, sudoId))
    expect(await sshJobActive(deps.db, r, running.id)).toBe(false)
    expect((await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.id, running.id)))[0]).toMatchObject({ status: 'cancelled', error: 'credential_revoked' })
  })

  it('N5: a host key change reported for a run cancelled meanwhile still stops the host', async () => {
    const { siteId, r, credId, sudoId, h } = await pinnedHost()
    await authorize(siteId, credId, { kind: 'password', password: 'Sup3r-Secret-pw' }, [TARGET])
    await authorize(siteId, sudoId, { kind: 'sudo', password: 'Sud0-Secret-pw' }, [TARGET])
    await as(dev, (ctx) => requestFacts(ctx, dev, { assetIds: [h], sets: ['system'] }))
    const running = (await claimSshJob(deps, r))!
    await as(operator, (ctx) => revokeCredential(ctx, operator, credId))
    expect(await reportSshJob(deps, r, { jobId: running.id, kind: 'facts', ok: false, hosts: [{ assetId: h, outcome: 'host_key_changed', sets: [], seenFingerprint: 'SHA256:somethingelse' }] })).toEqual({ status: 'cancelled' })
    expect((await sshHostView(deps.db, ops, h))!.hostKey).toMatchObject({ status: 'changed', changedFingerprint: 'SHA256:somethingelse' })
    expect((await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.id, running.id)))[0]!.status).toBe('cancelled')
  })
})

describe('rotation and audit (§4.5, §12)', () => {
  it('reminds admins and operators once before the due date and once when overdue', async () => {
    const siteId = await as(admin, (ctx) => createSite(ctx, SITE))
    await pairedRunner('infra-a', siteId)
    const id = crypto.randomUUID()
    await as(admin, async (ctx) => importCredential(ctx, admin, { id, siteId, kind: 'password', name: 'old pw', loginUser: 'root', sudoMode: 'root', scope: { kind: 'site' }, rotateDays: 30, seals: await sealsFor(siteId, id, { kind: 'password', password: 'Old-Secret-1', targets: [] }) }))
    expect(await credentialReminders(deps, new Date())).toBe(0)
    const soon = new Date(Date.now() + 20 * 86_400_000)
    expect(await credentialReminders(deps, soon)).toBe(1)
    expect(await credentialReminders(deps, soon)).toBe(0)
    expect(await credentialReminders(deps, new Date(Date.now() + 31 * 86_400_000))).toBe(1)
    const sent = await deps.db.select().from(notifications).where(eq(notifications.kind, 'infra_alert'))
    expect(new Set(sent.map((n) => n.personId))).toEqual(new Set([admin.id, operator.id]))
    expect(sent.map((n) => n.title)).toEqual(expect.arrayContaining(['กุญแจหรือรหัสผ่านใกล้ถึงกำหนดเปลี่ยน', 'กุญแจหรือรหัสผ่านเลยกำหนดเปลี่ยนแล้ว']))
  })

  it('the audit is append-only', async () => {
    await as(admin, (ctx) => createSite(ctx, SITE))
    await expect(deps.db.execute(sql`update infra_ops_audit set summary = 'x'`)).rejects.toThrow()
    await expect(deps.db.execute(sql`delete from infra_ops_audit`)).rejects.toThrow()
    await expect(deps.db.execute(sql`truncate infra_ops_audit`)).rejects.toThrow()
    expect((await deps.db.select().from(infraOpsAudit)).length).toBe(1)
  })
})
