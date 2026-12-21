import {
  BOOTSTRAP_RUNNER_VERSION,
  BOOTSTRAP_TTL_MINUTES,
  OPS_USER,
  authorizedKeysLine,
  bootstrapSnippet,
  olderVersion,
  type AddServerBootstrap,
  type AddServerKey,
  type AddServerProgress,
  type AddServerStart,
  type AddServerStarted,
  type AddServerTrust,
  type Me,
  type ReportSshJobInput,
  type SshJob,
  type WizardSudoMode,
} from '@yoda/shared'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { HttpError, forbidden, notFound } from '../../auth/plugin.js'
import type { Db, Tx } from '../../db/client.js'
import { infraAssets, infraCredentialSeals, infraCredentials, infraHostKeys, infraSites, infraSshHosts, infraSshJobs } from '../../db/schema.js'
import type { RunnerCtx } from '../../runners/claims.js'
import type { WorkCtx } from '../../work/context.js'
import { createAsset } from '../service.js'
import { canManageCredentials, opsAudit } from './access.js'
import { hostRefused, markHostKeyChanged, pin, requestScan, setSshHost } from './hosts.js'
import { queueJob } from './jobs.js'
import { checkSeals, generateCredential, sealKeys } from './vault.js'

/**
 * Servers → Add server (1.115.0, docs/design/2026-12-21-infra-easy-setup.md §4.4, E6–E9). Admins and infra operators
 * only. The flow: where (the asset is found or made, its host key scanned) → trust the host key (with "I compared it"
 * on production and patient-data hosts) → either an existing account's password, sealed in the browser to the site's
 * runners and used once by a runner to create `yoda-ops`, or a snippet the person runs → a fact run.
 *
 * The password lives only in the job's payload as seals core cannot open, and is wiped from there when the job ends,
 * expires or is cancelled (`infra.bootstrap.password_discarded`).
 */

type Conn = Db | Tx
type JobRow = typeof infraSshJobs.$inferSelect

const refused = (reason: string) => new HttpError(422, { error: 'add_server_refused', reason })
const actor = (ctx: WorkCtx) => ({ actorId: ctx.actorId, actorKind: (ctx.actorKind === 'person' ? 'person' : 'system') as 'person' | 'system' })

async function requireManager(db: Conn, me: Me): Promise<void> {
  if (!(await canManageCredentials(db, me))) throw forbidden()
}

/** Production or patient data: trusting the host key needs "I compared it" (E6). */
const compareRequired = (a: { environment: string; holdsPatientData: boolean }) => a.environment === 'prod' || a.holdsPatientData

async function hostOf(db: Conn, assetId: string) {
  const [r] = await db
    .select({ a: infraAssets, h: infraSshHosts, k: infraHostKeys })
    .from(infraAssets)
    .innerJoin(infraSshHosts, eq(infraSshHosts.assetId, infraAssets.id))
    .leftJoin(infraHostKeys, eq(infraHostKeys.assetId, infraAssets.id))
    .where(eq(infraAssets.id, assetId))
  if (!r) throw notFound()
  return r
}

/** Step 1: find the server by its address and port, or add it; scan its host key unless a vault manager pinned one. */
export async function startAddServer(ctx: WorkCtx, me: Me, input: AddServerStart): Promise<AddServerStarted> {
  await requireManager(ctx.tx, me)
  const [site] = await ctx.tx.select().from(infraSites).where(eq(infraSites.id, input.siteId))
  if (!site) throw notFound()
  // The new login's key is restricted by `from=`: the wizard never makes a key usable from anywhere.
  if (!site.fromAddresses.length) throw refused('no_from_addresses')
  if (!(await sealKeys(ctx.tx, site.id)).length) throw refused('no_runner_key')
  const [found] = await ctx.tx
    .select({ h: infraSshHosts, a: infraAssets })
    .from(infraSshHosts)
    .innerJoin(infraAssets, eq(infraAssets.id, infraSshHosts.assetId))
    .where(and(sql`lower(${infraSshHosts.address}) = ${input.address.toLowerCase()}`, eq(infraSshHosts.port, input.port)))
  let assetId: string
  let created = false
  let need: { environment: string; holdsPatientData: boolean }
  if (found) {
    if (found.h.siteId !== site.id) throw refused('other_site')
    if (found.a.state !== 'active') throw hostRefused('retired')
    assetId = found.a.id
    need = found.a
  } else {
    assetId = await createAsset(ctx, me, {
      kind: 'host',
      name: input.name ?? input.address,
      title: null,
      environment: input.environment,
      criticality: input.criticality,
      holdsPatientData: input.holdsPatientData,
      noAi: input.noAi,
      owners: [],
      projects: [{ projectId: input.projectId, relation: 'owns' }],
      repos: [],
      attributes: {},
      secretRefs: [],
      notes: '',
    })
    created = true
    await setSshHost(ctx, me, assetId, { siteId: site.id, address: input.address, port: input.port, credentialId: null })
    need = input
  }
  const [k] = await ctx.tx.select().from(infraHostKeys).where(eq(infraHostKeys.assetId, assetId))
  if (k?.status === 'changed') throw refused('host_key_changed')
  const scanJobId = k?.status === 'confirmed' && k.confirmedByManager ? null : await requestScan(ctx, me, [assetId])
  await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.add_server.started', siteId: site.id, assetId, summary: `เพิ่มเครื่อง ${input.address}:${input.port}${created ? ' (เครื่องใหม่)' : ''}`, payload: { created, address: input.address, port: input.port } })
  return { assetId, created, scanJobId, compareRequired: compareRequired(need) }
}

/** Step 2: trust a fingerprint the scan saw (pinned as a vault manager's); "I compared it" is required and recorded on prod and patient-data hosts. */
export async function trustHostKey(ctx: WorkCtx, me: Me, assetId: string, input: AddServerTrust): Promise<void> {
  await requireManager(ctx.tx, me)
  const { a, k } = await hostOf(ctx.tx, assetId)
  if (a.state !== 'active') throw hostRefused('retired')
  const required = compareRequired(a)
  if (required && !input.compared) throw refused('compare_required')
  if (k?.status === 'changed') throw refused('host_key_changed')
  const scanned = k?.scanned.find((s) => s.fingerprint === input.fingerprint.trim())
  if (!scanned) throw hostRefused('fingerprint_not_scanned')
  // The wizard pins a host once; replacing a confirmed key goes through the server page.
  if (k?.status === 'confirmed' && k.fingerprint !== scanned.fingerprint) throw refused('already_pinned')
  await pin(ctx, me, assetId, scanned, 'wizard', true, { compared: input.compared, compareRequired: required })
}

const keyName = (mode: WizardSudoMode) => (mode === 'full' ? OPS_USER : `${OPS_USER} (no sudo)`)
const keySudo = (mode: WizardSudoMode) => (mode === 'full' ? 'nopasswd' : 'none')

/** The site's `yoda-ops` key for a sudo mode (one per site and mode, scope: the whole site); made on first use. */
async function siteKey(ctx: WorkCtx, me: Me, siteId: string, mode: WizardSudoMode) {
  const rows = await ctx.tx
    .select()
    .from(infraCredentials)
    .where(
      and(
        eq(infraCredentials.siteId, siteId),
        eq(infraCredentials.kind, 'ssh_key'),
        eq(infraCredentials.origin, 'generated'),
        eq(infraCredentials.loginUser, OPS_USER),
        eq(infraCredentials.sudoMode, keySudo(mode)),
        inArray(infraCredentials.status, ['pending', 'active']),
        sql`${infraCredentials.scope}->>'kind' = 'site'`,
      ),
    )
    .orderBy(desc(infraCredentials.createdAt))
  if (rows[0]) return rows[0]
  const id = await generateCredential(ctx, me, { siteId, name: keyName(mode), scope: { kind: 'site' }, rotateDays: 365, loginUser: OPS_USER, sudoMode: keySudo(mode), allowAnyAddress: false })
  const [c] = await ctx.tx.select().from(infraCredentials).where(eq(infraCredentials.id, id))
  return c!
}

/** Step 3b ("I'll add it myself"): the key, its `authorized_keys` line and the snippet to run as root. */
export async function addServerKey(ctx: WorkCtx, me: Me, assetId: string, mode: WizardSudoMode): Promise<AddServerKey> {
  await requireManager(ctx.tx, me)
  const { h } = await hostOf(ctx.tx, assetId)
  const [site] = await ctx.tx.select().from(infraSites).where(eq(infraSites.id, h.siteId))
  if (!site?.fromAddresses.length) throw refused('no_from_addresses')
  const c = await siteKey(ctx, me, h.siteId, mode)
  if (c.status !== 'active' || !c.publicKey) return { credentialId: c.id, status: 'pending', authorizedKeysLine: null, snippet: null }
  return {
    credentialId: c.id,
    status: 'active',
    authorizedKeysLine: authorizedKeysLine(c.publicKey, site.fromAddresses),
    snippet: bootstrapSnippet({ mode, fromAddresses: site.fromAddresses, publicKey: c.publicKey }),
  }
}

/** Step 3a: the one-time password, sealed in the browser. Needs a host key a vault manager pinned. */
export async function requestBootstrap(ctx: WorkCtx, me: Me, assetId: string, input: AddServerBootstrap): Promise<string> {
  await requireManager(ctx.tx, me)
  const { a, h, k } = await hostOf(ctx.tx, assetId)
  if (a.state !== 'active') throw hostRefused('retired')
  if (k?.status !== 'confirmed' || !k.confirmedByManager) throw refused('host_key_unconfirmed')
  await checkSeals(ctx.tx, h.siteId, input.seals)
  if (input.sudoSeals.length) await checkSeals(ctx.tx, h.siteId, input.sudoSeals)
  const [live] = await ctx.tx
    .select({ id: infraSshJobs.id })
    .from(infraSshJobs)
    .where(and(eq(infraSshJobs.kind, 'bootstrap'), inArray(infraSshJobs.status, ['queued', 'running']), sql`${assetId}::uuid = any(${infraSshJobs.assetIds})`))
  if (live) throw new HttpError(409, { error: 'bootstrap_running' })
  const [used] = await ctx.tx.select({ id: infraSshJobs.id }).from(infraSshJobs).where(and(eq(infraSshJobs.kind, 'bootstrap'), sql`${infraSshJobs.payload}->>'bootstrapId' = ${input.bootstrapId}`))
  if (used) throw refused('already_used')
  const c = await siteKey(ctx, me, h.siteId, input.sudoMode)
  const expiresAt = new Date(Date.now() + BOOTSTRAP_TTL_MINUTES * 60_000).toISOString()
  const jobId = await queueJob(ctx, {
    kind: 'bootstrap',
    siteId: h.siteId,
    requestedBy: me.id,
    assetIds: [assetId],
    payload: { bootstrapId: input.bootstrapId, loginUser: input.loginUser, sudoMode: input.sudoMode, credentialId: c.id, seals: input.seals, sudoSeals: input.sudoSeals, expiresAt },
  })
  await opsAudit(ctx.tx, {
    ...actor(ctx),
    action: 'infra.bootstrap.requested',
    siteId: h.siteId,
    assetId,
    jobId,
    credentialId: c.id,
    summary: `${a.name}: ใช้รหัสผ่านของ ${input.loginUser} ครั้งเดียวเพื่อสร้าง ${OPS_USER} (sudo ${input.sudoMode})`,
    payload: { loginUser: input.loginUser, sudoMode: input.sudoMode, sealedTo: input.seals.map((s) => s.fingerprint), sudoPassword: input.sudoSeals.length > 0, expiresAt },
  })
  return jobId
}

/** Attach the site key to the host and queue the first fact run (wizard: a vault manager's request may run it). */
async function attachAndCheck(ctx: WorkCtx, assetId: string, credentialId: string, requestedBy: string | null, siteId: string): Promise<string> {
  await ctx.tx.update(infraSshHosts).set({ credentialId, updatedBy: requestedBy, updatedAt: new Date() }).where(eq(infraSshHosts.assetId, assetId))
  await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.host.access_set', siteId, assetId, credentialId, summary: `ใช้บัญชี ${OPS_USER} เข้าเครื่อง`, payload: { credential: credentialId, via: 'add_server' } })
  return queueJob(ctx, { kind: 'facts', siteId, requestedBy, assetIds: [assetId], sets: ['system', 'packages', 'services', 'containers', 'storage'], payload: { wizard: true } })
}

/** Step 4 after the snippet: use the key for this host and run the facts (they show whether the login works). */
export async function checkAddedServer(ctx: WorkCtx, me: Me, assetId: string, mode: WizardSudoMode): Promise<string> {
  await requireManager(ctx.tx, me)
  const { a, h, k } = await hostOf(ctx.tx, assetId)
  if (a.state !== 'active') throw hostRefused('retired')
  if (k?.status !== 'confirmed') throw refused('host_key_unconfirmed')
  const c = await siteKey(ctx, me, h.siteId, mode)
  if (c.status !== 'active') throw refused('key_pending')
  const jobId = await attachAndCheck(ctx, assetId, c.id, me.id, h.siteId)
  await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.facts.requested', siteId: h.siteId, assetId, jobId, summary: `${a.name}: ตรวจหลังเพิ่มเครื่อง`, payload: { assetIds: [assetId], via: 'add_server' } })
  return jobId
}

export async function addServerProgress(db: Conn, me: Me, assetId: string): Promise<AddServerProgress> {
  await requireManager(db, me)
  await hostOf(db, assetId)
  const has = sql`${assetId}::uuid = any(${infraSshJobs.assetIds})`
  const [b] = await db.select().from(infraSshJobs).where(and(eq(infraSshJobs.kind, 'bootstrap'), has)).orderBy(desc(infraSshJobs.createdAt)).limit(1)
  const [f] = await db.select({ id: infraSshJobs.id }).from(infraSshJobs).where(and(eq(infraSshJobs.kind, 'facts'), has, sql`${infraSshJobs.payload}->>'wizard' = 'true'`)).orderBy(desc(infraSshJobs.createdAt)).limit(1)
  const r = (b?.result ?? {}) as { outcome?: string; step?: string; factsJobId?: string }
  return {
    assetId,
    bootstrap: b ? { jobId: b.id, status: b.status as NonNullable<AddServerProgress['bootstrap']>['status'], outcome: r.outcome ?? (b.status === 'failed' || b.status === 'cancelled' ? (b.error ?? 'failed') : null), step: r.step ?? null } : null,
    factsJobId: r.factsJobId ?? f?.id ?? null,
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The job (called from jobs.ts)
// ---------------------------------------------------------------------------------------------------------------

/** The seals are wiped from the job whatever happened (done, failed, expired, cancelled). */
export async function discardBootstrapPassword(ctx: WorkCtx, job: JobRow, reason: string): Promise<void> {
  if (!Array.isArray(job.payload.seals) && !Array.isArray(job.payload.sudoSeals)) return
  const { seals: _s, sudoSeals: _ss, ...rest } = job.payload
  await ctx.tx.update(infraSshJobs).set({ payload: { ...rest, discarded: reason } }).where(eq(infraSshJobs.id, job.id))
  job.payload = { ...rest, discarded: reason }
  await opsAudit(ctx.tx, { actorId: null, actorKind: 'system', siteId: job.siteId, assetId: job.assetIds[0] ?? null, jobId: job.id, action: 'infra.bootstrap.password_discarded', summary: `ทิ้งรหัสผ่านที่ใช้ครั้งเดียวแล้ว (${reason})`, payload: { reason } })
}

/** End a bootstrap job that never reached a runner. */
export async function dropBootstrap(ctx: WorkCtx, job: JobRow, reason: string): Promise<void> {
  await ctx.tx.update(infraSshJobs).set({ status: 'failed', error: reason, result: { outcome: reason }, finishedAt: new Date() }).where(eq(infraSshJobs.id, job.id))
  await discardBootstrapPassword(ctx, job, reason)
}

type Seal = { fingerprint: string; blob: string }

/** What a runner gets; `later` when another runner (or a newer one, or the key) must come first; `dropped` when it ended here. */
export async function buildBootstrapJob(ctx: WorkCtx, rc: RunnerCtx, job: JobRow, fingerprint: string): Promise<SshJob | 'later' | 'dropped'> {
  const p = job.payload as { bootstrapId?: string; loginUser?: string; sudoMode?: WizardSudoMode; credentialId?: string; seals?: Seal[]; sudoSeals?: Seal[]; expiresAt?: string }
  const drop = async (reason: string) => (await dropBootstrap(ctx, job, reason), 'dropped' as const)
  if (!p.expiresAt || new Date(p.expiresAt).getTime() <= Date.now()) return drop('expired')
  if (!p.bootstrapId || !p.loginUser || !p.sudoMode || !p.credentialId || !p.seals) return drop('failed')
  if (!rc.runner.version || olderVersion(rc.runner.version, BOOTSTRAP_RUNNER_VERSION)) return 'later'
  const assetId = job.assetIds[0]!
  const [r] = await ctx.tx
    .select({ a: infraAssets, h: infraSshHosts, k: infraHostKeys })
    .from(infraAssets)
    .innerJoin(infraSshHosts, eq(infraSshHosts.assetId, infraAssets.id))
    .leftJoin(infraHostKeys, eq(infraHostKeys.assetId, infraAssets.id))
    .where(eq(infraAssets.id, assetId))
  if (!r || r.a.state !== 'active' || r.h.siteId !== job.siteId) return drop('failed')
  if (r.k?.status === 'changed') return drop('host_key_changed')
  if (r.k?.status !== 'confirmed' || !r.k.confirmedByManager || !r.k.algorithm || !r.k.key || !r.k.fingerprint) return drop('host_key_unconfirmed')
  const [c] = await ctx.tx.select().from(infraCredentials).where(eq(infraCredentials.id, p.credentialId))
  if (!c || c.status === 'revoked' || c.siteId !== job.siteId) return drop('no_login')
  if (c.status !== 'active' || !c.publicKey) return 'later'
  const [keySeal] = await ctx.tx.select().from(infraCredentialSeals).where(and(eq(infraCredentialSeals.credentialId, c.id), eq(infraCredentialSeals.fingerprint, fingerprint)))
  const pw = p.seals.find((s) => s.fingerprint === fingerprint)
  if (!keySeal || !pw) return 'later'
  const [site] = await ctx.tx.select().from(infraSites).where(eq(infraSites.id, job.siteId))
  if (!site?.fromAddresses.length) return drop('failed')
  return {
    id: job.id,
    kind: 'bootstrap',
    bootstrapId: p.bootstrapId,
    host: { assetId, name: r.a.name, address: r.h.address, port: r.h.port, hostKey: { algorithm: r.k.algorithm, key: r.k.key, fingerprint: r.k.fingerprint } },
    loginUser: p.loginUser,
    password: pw.blob,
    sudoPassword: p.sudoSeals?.find((s) => s.fingerprint === fingerprint)?.blob ?? null,
    sudoMode: p.sudoMode,
    key: { id: c.id, kind: 'ssh_key', loginUser: c.loginUser, publicKey: c.publicKey, generation: c.generation, blob: keySeal.blob },
    fromAddresses: site.fromAddresses,
  }
}

/** The runner's report: codes only. The password is discarded; on success the key is attached and the facts run. */
export async function applyBootstrapReport(ctx: WorkCtx, rc: RunnerCtx, job: JobRow, input: Extract<ReportSshJobInput, { kind: 'bootstrap' }>): Promise<{ status: 'done' | 'failed'; result: Record<string, unknown>; error: string | null }> {
  await discardBootstrapPassword(ctx, job, input.ok ? 'used' : input.outcome)
  const assetId = job.assetIds[0]!
  const base = { actorId: null, actorKind: 'runner' as const, runnerId: rc.runner.id, siteId: job.siteId, jobId: job.id, assetId }
  const ok = input.ok && input.outcome === 'ok'
  if (!ok) {
    await opsAudit(ctx.tx, { ...base, action: 'infra.bootstrap.failed', summary: `สร้าง ${OPS_USER} ไม่สำเร็จ (${input.outcome}${input.step ? `, ${input.step}` : ''})`, payload: { outcome: input.outcome, step: input.step ?? null } })
    if (input.outcome === 'host_key_changed') await markHostKeyChanged(ctx, assetId, null, job.id, rc.runner.id)
    return { status: 'failed', result: { outcome: input.outcome === 'ok' ? 'failed' : input.outcome, step: input.step ?? null }, error: input.outcome === 'ok' ? 'failed' : input.outcome }
  }
  const credentialId = String(job.payload.credentialId)
  await opsAudit(ctx.tx, { ...base, credentialId, action: 'infra.bootstrap.done', summary: `สร้าง ${OPS_USER} แล้ว (sudo ${String(job.payload.sudoMode)})${input.created ? '' : ' (มีบัญชีอยู่แล้ว)'}`, payload: { created: input.created ?? null, sudoMode: job.payload.sudoMode, loginUser: job.payload.loginUser } })
  const [c] = await ctx.tx.select().from(infraCredentials).where(eq(infraCredentials.id, credentialId))
  let factsJobId: string | null = null
  if (c?.status === 'active') factsJobId = await attachAndCheck(ctx, assetId, credentialId, job.requestedBy, job.siteId)
  return { status: 'done', result: { outcome: 'ok', step: input.step ?? null, created: input.created ?? null, factsJobId }, error: null }
}
