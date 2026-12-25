import {
  ADD_SERVER_RUNNER_VERSION,
  BOOTSTRAP_TTL_MINUTES,
  DISK_MAX_HOSTS,
  FACT_SCHEMAS,
  INFRA_LOOK_RUNNER_VERSION,
  INFRA_SSH_JOB_TIMEOUT_MINUTES,
  INFRA_SSH_RUNNER_VERSION,
  OPS_JOB_STALE_MINUTES,
  REMOVE_OPS_TTL_MINUTES,
  type BundleHost,
  type FactRunInput,
  type FactSet,
  type HostFactResult,
  type HostOutcome,
  type Me,
  type ReportSshJobInput,
  type SshJob,
  type SshJobKind,
  type SshJobView,
  BOOTSTRAP_RUNNER_VERSION,
  olderVersion,
  targetAllowed,
} from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNull, lt, ne, notInArray, or, sql } from 'drizzle-orm'
import { HttpError, forbidden, invalidState, notFound } from '../../auth/plugin.js'
import type { Db, Tx } from '../../db/client.js'
import { infraAssets, infraCredentialSeals, infraCredentials, infraHostKeys, infraRunnerKeys, infraSites, infraSshHosts, infraSshJobs, people, runners } from '../../db/schema.js'
import type { RunnerCtx } from '../../runners/claims.js'
import { meFromPerson } from '../../runners/records.js'
import { runWork, type WorkCtx, type WorkDeps } from '../../work/context.js'
import { canManageCredentials, cannotOperate, inScope, normalizeTags, opsAudit } from './access.js'
import { diskFactsFor, findingsOf, storeFacts } from './facts.js'
import { completeScan, markHostKeyChanged, sendsPassword, sshHostViews } from './hosts.js'
import { completeGenerate, completeReseal, failGenerate, sealKeys } from './vault.js'
import { endSetupLink } from './setup-link.js'
import { applyBootstrapReport, buildBootstrapJob, discardBootstrapPassword, dropBootstrap, isAddServerKey } from './add-server.js'
import { applyRemoveOpsReport, buildRemoveOpsJob, expireRemoveOps, removeOpsLost, keyLoginChecked } from './add-server-flow.js'
import { applyOpsReport, buildOpsJob, isOpsKind, opsJobActive, opsJobDropped, takeDropReason, opsJobEnded } from './ops.js'

/**
 * Jobs an infra runner of a site runs (§5, §6): plain code there, no model. Core hands a runner only seals made for
 * its own confirmed key, only for hosts whose key a person confirmed and which the credential's scope covers.
 */

type Conn = Db | Tx
type JobRow = typeof infraSshJobs.$inferSelect
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null)

export async function queueJob(
  ctx: WorkCtx,
  j: { kind: SshJobKind; siteId: string; requestedBy: string | null; payload?: Record<string, unknown>; assetIds?: string[]; sets?: FactSet[]; conversationId?: string | null },
): Promise<string> {
  const [row] = await ctx.tx
    .insert(infraSshJobs)
    .values({ kind: j.kind, siteId: j.siteId, requestedBy: j.requestedBy, payload: j.payload ?? {}, assetIds: j.assetIds ?? [], sets: j.sets ?? [], conversationId: j.conversationId ?? null })
    .returning({ id: infraSshJobs.id })
  return row!.id
}

/**
 * A read-only fact run (§6, O6): no approval when the person may operate every host; logged. Hosts on several sites
 * become one job per site. Returns the job ids.
 */
export async function requestFacts(ctx: WorkCtx, me: Me, input: FactRunInput, opts: { conversationId?: string | null; kind?: 'facts' | 'test_login' } = {}): Promise<string[]> {
  const ids = [...new Set(input.assetIds)]
  const refused = await cannotOperate(ctx.tx, me, ids)
  if (refused.length) throw forbidden()
  const hosts = await ctx.tx.select().from(infraSshHosts).where(inArray(infraSshHosts.assetId, ids))
  if (hosts.length !== ids.length) throw new HttpError(422, { error: 'host_refused', reason: 'no_access_settings' })
  const bySite = new Map<string, string[]>()
  for (const h of hosts) bySite.set(h.siteId, [...(bySite.get(h.siteId) ?? []), h.assetId])
  const kind = opts.kind ?? 'facts'
  if (kind === 'facts' && input.sets.includes('disk')) {
    if (ids.length > DISK_MAX_HOSTS) throw new HttpError(422, { error: 'host_refused', reason: 'disk_too_many_hosts' })
    for (const siteId of bySite.keys()) if (await diskNeedsNewerRunner(ctx.tx, siteId)) throw new HttpError(422, { error: 'host_refused', reason: 'runner_too_old_for_disk' })
  }
  const out: string[] = []
  for (const [siteId, assetIds] of bySite) {
    const id = await queueJob(ctx, { kind, siteId, requestedBy: me.id, assetIds, sets: kind === 'facts' ? input.sets : [], conversationId: opts.conversationId ?? null })
    out.push(id)
    await opsAudit(ctx.tx, {
      actorId: me.id,
      actorKind: 'person',
      siteId,
      jobId: id,
      action: kind === 'facts' ? 'infra.facts.requested' : 'infra.login_test.requested',
      summary: kind === 'facts' ? `ขอสำรวจ ${assetIds.length} เครื่อง (${input.sets.join(', ')})` : `ขอตรวจการเข้าใช้ ${assetIds.length} เครื่อง`,
      payload: { assetIds, sets: input.sets },
    })
  }
  return out
}

/** 1.127.0: every runner of the site is older than the `disk` set, so nobody could take the job (it would wait forever). */
export async function diskNeedsNewerRunner(db: Conn, siteId: string): Promise<boolean> {
  const rows = await db
    .select({ version: runners.version })
    .from(infraRunnerKeys)
    .innerJoin(runners, eq(runners.id, infraRunnerKeys.runnerId))
    .where(and(eq(infraRunnerKeys.siteId, siteId), eq(infraRunnerKeys.status, 'confirmed'), isNull(runners.revokedAt)))
  return rows.length > 0 && rows.every((r) => !r.version || olderVersion(r.version, INFRA_LOOK_RUNNER_VERSION))
}

/** May this runner run SSH jobs: kind `infra`, `infra-ssh`, new enough, and a confirmed key in a site. */
export async function sshRunner(db: Conn, rc: RunnerCtx): Promise<{ siteId: string; fingerprint: string } | null> {
  const r = rc.runner
  if (r.kind !== 'infra' || !r.capabilities.includes('infra-ssh') || !r.version || olderVersion(r.version, INFRA_SSH_RUNNER_VERSION)) return null
  const [k] = await db.select().from(infraRunnerKeys).where(eq(infraRunnerKeys.runnerId, r.id))
  if (!k || k.status !== 'confirmed' || !k.siteId) return null
  return { siteId: k.siteId, fingerprint: k.fingerprint }
}

/** Jobs a runner took and never reported on fail after the timeout (the runner went away). */
async function expireStale(ctx: WorkCtx): Promise<void> {
  const cutoff = new Date(Date.now() - INFRA_SSH_JOB_TIMEOUT_MINUTES * 60_000)
  // Phase 2 jobs run long (an upgrade, a reboot): they report before each step, and count from their last sign of life.
  const opsCutoff = new Date(Date.now() - OPS_JOB_STALE_MINUTES * 60_000)
  const stale = await ctx.tx
    .update(infraSshJobs)
    .set({ status: 'failed', error: 'timed_out', finishedAt: new Date() })
    .where(
      and(
        eq(infraSshJobs.status, 'running'),
        or(
          and(notInArray(infraSshJobs.kind, ['ops_check', 'ops_run']), lt(infraSshJobs.claimedAt, cutoff)),
          and(inArray(infraSshJobs.kind, ['ops_check', 'ops_run']), sql`coalesce(${infraSshJobs.heartbeatAt}, ${infraSshJobs.claimedAt}) < ${opsCutoff.toISOString()}::timestamptz`),
        ),
      ),
    )
    .returning()
  // Add server: a one-time password no runner took in time is dropped (the runner refuses it after the expiry too).
  const ttl = new Date(Date.now() - BOOTSTRAP_TTL_MINUTES * 60_000)
  const late = await ctx.tx.select().from(infraSshJobs).where(and(eq(infraSshJobs.kind, 'bootstrap'), eq(infraSshJobs.status, 'queued'), lt(infraSshJobs.createdAt, ttl))).for('update', { skipLocked: true })
  for (const j of late) await dropBootstrap(ctx, j, 'expired')
  // A removal of yoda-ops no runner took within its hour ends, and says yoda-ops is still there (security review of #280, M4).
  const removeTtl = new Date(Date.now() - REMOVE_OPS_TTL_MINUTES * 60_000)
  const oldRemovals = await ctx.tx.select().from(infraSshJobs).where(and(eq(infraSshJobs.kind, 'remove_ops'), eq(infraSshJobs.status, 'queued'), lt(infraSshJobs.createdAt, removeTtl))).for('update', { skipLocked: true })
  for (const j of oldRemovals) await expireRemoveOps(ctx, j)
  for (const j of stale) {
    if (j.kind === 'bootstrap') await discardBootstrapPassword(ctx, j, 'timed_out')
    if (isOpsKind(j.kind)) await opsJobEnded(ctx, j, 'timed_out')
    if (j.kind === 'generate_key') await failGenerate(ctx, String(j.payload.credentialId))
    if (j.kind === 'remove_ops') await removeOpsLost(ctx, j)
    await opsAudit(ctx.tx, { actorId: null, actorKind: 'system', siteId: j.siteId, jobId: j.id, runnerId: j.runnerId, action: 'infra.job.timed_out', summary: `งาน ${j.kind} ไม่มีผลภายใน ${INFRA_SSH_JOB_TIMEOUT_MINUTES} นาที` })
  }
}

/** The bundle for one host: its pin and the seals for this runner's key, or why it is skipped (§4.6, §4.3). */
export async function bundleHosts(tx: Conn, job: Pick<JobRow, 'siteId' | 'assetIds' | 'payload'>, fingerprint: string, requester: Me | null): Promise<{ hosts: BundleHost[]; skipped: { assetId: string; outcome: HostOutcome }[] }> {
  const rows = await tx
    .select({ h: infraSshHosts, name: infraAssets.name, state: infraAssets.state, k: infraHostKeys })
    .from(infraSshHosts)
    .innerJoin(infraAssets, eq(infraAssets.id, infraSshHosts.assetId))
    .leftJoin(infraHostKeys, eq(infraHostKeys.assetId, infraSshHosts.assetId))
    .where(inArray(infraSshHosts.assetId, job.assetIds))
  // Add server (1.115.0): the first fact run of a host a vault manager just added runs for that manager.
  const wizard = job.payload.wizard === true && !!requester && (await canManageCredentials(tx, requester))
  const refused = new Set(wizard ? [] : requester ? await cannotOperate(tx, requester, job.assetIds) : job.assetIds)
  const hosts: BundleHost[] = []
  const skipped: { assetId: string; outcome: HostOutcome }[] = []
  for (const id of job.assetIds) {
    const r = rows.find((x) => x.h.assetId === id)
    if (!r || r.state !== 'active' || r.h.siteId !== job.siteId || refused.has(id)) {
      skipped.push({ assetId: id, outcome: 'skipped' })
      continue
    }
    if (r.k?.status === 'changed') {
      skipped.push({ assetId: id, outcome: 'host_key_changed' })
      continue
    }
    if (r.k?.status !== 'confirmed' || !r.k.algorithm || !r.k.key || !r.k.fingerprint) {
      skipped.push({ assetId: id, outcome: 'host_key_unconfirmed' })
      continue
    }
    const [c] = r.h.credentialId ? await tx.select().from(infraCredentials).where(eq(infraCredentials.id, r.h.credentialId)) : []
    if (!c || c.status !== 'active') {
      skipped.push({ assetId: id, outcome: 'no_login' })
      continue
    }
    if (!inScope({ siteId: c.siteId, scope: c.scope }, { assetId: id, siteId: r.h.siteId, tags: normalizeTags(r.h.tags) })) {
      skipped.push({ assetId: id, outcome: 'out_of_scope' })
      continue
    }
    // A password (login or sudo) goes only to a host whose key a vault manager pinned: whoever owns the host could
    // otherwise pin their own machine and read the password off the wire.
    if (sendsPassword(c) && !r.k.confirmedByManager) {
      skipped.push({ assetId: id, outcome: 'host_key_unconfirmed' })
      continue
    }
    // N1: a password only for the hosts its manager sealed it for (the runner checks the sealed list itself too).
    const target = { address: r.h.address, port: r.h.port, user: c.loginUser ?? '', hostKey: r.k.fingerprint }
    if (c.kind === 'password' && !targetAllowed(c.targets, target)) {
      skipped.push({ assetId: id, outcome: 'host_not_authorized' })
      continue
    }
    const [seal] = await tx.select().from(infraCredentialSeals).where(and(eq(infraCredentialSeals.credentialId, c.id), eq(infraCredentialSeals.fingerprint, fingerprint)))
    if (!seal) {
      skipped.push({ assetId: id, outcome: 'no_login' })
      continue
    }
    let sudo: BundleHost['sudo'] = null
    if (c.sudoMode === 'password') {
      const [s] = await tx.select().from(infraCredentials).where(and(eq(infraCredentials.boundTo, c.id), eq(infraCredentials.status, 'active')))
      const [sSeal] = s ? await tx.select().from(infraCredentialSeals).where(and(eq(infraCredentialSeals.credentialId, s.id), eq(infraCredentialSeals.fingerprint, fingerprint))) : []
      // Re-review 2, P4: a sudo password not authorized for this host stops the host with a reason (instead of a
      // silent run without root); the runner drops it too if core sends it anyway.
      if (s && !targetAllowed(s.targets, target)) {
        skipped.push({ assetId: id, outcome: 'sudo_not_authorized' })
        continue
      }
      if (s && sSeal) sudo = { id: s.id, kind: 'sudo', loginUser: null, publicKey: null, generation: s.generation, blob: sSeal.blob }
    }
    hosts.push({
      assetId: id,
      name: r.name,
      address: r.h.address,
      port: r.h.port,
      hostKey: { algorithm: r.k.algorithm, key: r.k.key, fingerprint: r.k.fingerprint },
      login: { id: c.id, kind: c.kind as 'ssh_key' | 'password', loginUser: c.loginUser, publicKey: c.publicKey, generation: c.generation, blob: seal.blob },
      sudoMode: c.sudoMode as BundleHost['sudoMode'],
      sudo,
    })
  }
  return { hosts, skipped }
}

export async function personMe(tx: Conn, id: string | null): Promise<Me | null> {
  if (!id) return null
  const [p] = await tx.select().from(people).where(eq(people.id, id))
  return p ? meFromPerson(p) : null
}

/**
 * The same expiry, every minute from the job queue (security review of #280, N2): a one-time password no runner took
 * is wiped from the database at its expiry even when no runner of the site asks for work.
 */
export async function sweepSshJobs(deps: WorkDeps): Promise<void> {
  await runWork(deps, { id: null, kind: 'system' }, (ctx) => expireStale(ctx))
}

/** `infra_ssh_claim` (infra runners with `infra-ssh`): the oldest queued job of its site this runner can do. */
export async function claimSshJob(deps: WorkDeps, rc: RunnerCtx): Promise<SshJob | null> {
  const me = await sshRunner(deps.db, rc)
  if (!me) return null
  return runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    await expireStale(ctx)
    // A runner older than 1.120.0 cannot remove yoda-ops: those jobs would fill its window of 20 and keep other work from
    // it (security review of #280, M4).
    const old = !rc.runner.version || olderVersion(rc.runner.version, ADD_SERVER_RUNNER_VERSION)
    // The same for the `disk` set (1.127.0), which an older runner cannot read.
    const oldDisk = !rc.runner.version || olderVersion(rc.runner.version, INFRA_LOOK_RUNNER_VERSION)
    const queued = await ctx.tx
      .select()
      .from(infraSshJobs)
      .where(and(eq(infraSshJobs.siteId, me.siteId), eq(infraSshJobs.status, 'queued'), old ? ne(infraSshJobs.kind, 'remove_ops') : sql`true`, oldDisk ? sql`not ('disk' = any(${infraSshJobs.sets}))` : sql`true`))
      .orderBy(asc(infraSshJobs.createdAt))
      .limit(20)
      .for('update', { skipLocked: true })
    for (const job of queued) {
      const built = await buildJob(ctx, rc, job, me.fingerprint)
      if (built === 'later' || built === 'dropped') continue
      if (built === 'nothing') {
        await ctx.tx.update(infraSshJobs).set({ status: 'failed', error: 'nothing_to_do', finishedAt: new Date() }).where(eq(infraSshJobs.id, job.id))
        // A dry run or batch with no host left to send: its plan or run hears why.
        // (`plan_context_changed`: a host no longer fits the approved plan — M2.)
        if (isOpsKind(job.kind)) await opsJobDropped(ctx, { ...job, status: 'failed' }, takeDropReason(job.id) ?? 'no_host_ready')
        continue
      }
      await ctx.tx.update(infraSshJobs).set({ status: 'running', runnerId: rc.runner.id, claimedAt: new Date() }).where(eq(infraSshJobs.id, job.id))
      return built
    }
    return null
  })
}

/** What the runner gets for a job; `later` when another runner of the site must do it, `nothing` when no host is left. */
async function buildJob(ctx: WorkCtx, rc: RunnerCtx, job: JobRow, fingerprint: string): Promise<SshJob | 'later' | 'nothing' | 'dropped'> {
  switch (job.kind) {
    case 'bootstrap':
      return buildBootstrapJob(ctx, rc, job, fingerprint)
    case 'generate_key': {
      const [c] = await ctx.tx.select().from(infraCredentials).where(eq(infraCredentials.id, String(job.payload.credentialId)))
      if (!c || c.status !== 'pending') return 'nothing'
      // Add server installs a site key only on the runner that made it, which must remember it (re-review of #233, R2).
      if ((!rc.runner.version || olderVersion(rc.runner.version, BOOTSTRAP_RUNNER_VERSION)) && (await isAddServerKey(ctx.tx, c.id))) return 'later'
      const recipients = (await sealKeys(ctx.tx, job.siteId)).map((k) => ({ fingerprint: k.fingerprint, publicKey: k.publicKey }))
      if (!recipients.length) return 'nothing'
      await ctx.tx.update(infraSshJobs).set({ payload: { ...job.payload, recipients: recipients.map((r) => r.fingerprint) } }).where(eq(infraSshJobs.id, job.id))
      return { id: job.id, kind: 'generate_key', credentialId: c.id, generation: c.generation, comment: String(job.payload.comment ?? 'yoda-ops'), recipients }
    }
    case 'scan_host_key': {
      // 1.121.1: every scan is marked for the runner's address check (older jobs without the mark: checked when they name an account).
      const hosts = ((job.payload.hosts as { assetId: string; address: string; port: number; probeUser?: string }[] | undefined) ?? []).map((h) => ({ ...h, checkAddress: true }))
      return hosts.length ? { id: job.id, kind: 'scan_host_key', hosts } : 'nothing'
    }
    case 'remove_ops':
      return buildRemoveOpsJob(ctx, rc, job, fingerprint)
    case 'facts':
    case 'test_login': {
      // An older runner cannot read a job that names the `disk` set: it waits for a newer one of the site.
      if (job.sets.includes('disk') && (!rc.runner.version || olderVersion(rc.runner.version, INFRA_LOOK_RUNNER_VERSION))) return 'later'
      const requester = await personMe(ctx.tx, job.requestedBy)
      const { hosts, skipped } = await bundleHosts(ctx.tx, job, fingerprint, requester)
      if (!hosts.length) {
        await ctx.tx.update(infraSshJobs).set({ result: { hosts: skipped.map((s) => ({ assetId: s.assetId, outcome: s.outcome, sets: [] })) } }).where(eq(infraSshJobs.id, job.id))
        return 'nothing'
      }
      return job.kind === 'facts' ? { id: job.id, kind: 'facts', sets: job.sets as FactSet[], hosts, skipped, ...(job.payload.selfCheck === true ? { selfCheck: true } : {}) } : { id: job.id, kind: 'test_login', hosts, skipped }
    }
    case 'ops_check':
    case 'ops_run':
      return buildOpsJob(ctx, rc, job, async (j, requester) => {
        const b = await bundleHosts(ctx.tx, j, fingerprint, requester)
        return { hosts: b.hosts, skipped: b.skipped }
      })
    case 'reseal': {
      const wanted = (job.payload.credentialIds as string[] | undefined) ?? []
      const creds = wanted.length ? await ctx.tx.select().from(infraCredentials).where(and(inArray(infraCredentials.id, wanted), eq(infraCredentials.status, 'active'))) : []
      const seals = creds.length ? await ctx.tx.select().from(infraCredentialSeals).where(and(inArray(infraCredentialSeals.credentialId, creds.map((c) => c.id)), eq(infraCredentialSeals.fingerprint, fingerprint))) : []
      // Only a runner that holds a seal of each credential can open it.
      if (!seals.length) return 'later'
      const keys = await sealKeys(ctx.tx, job.siteId)
      const all = await ctx.tx.select().from(infraCredentialSeals).where(inArray(infraCredentialSeals.credentialId, creds.map((c) => c.id)))
      const recipients = keys.filter((k) => creds.some((c) => !all.some((s) => s.credentialId === c.id && s.fingerprint === k.fingerprint))).map((k) => ({ fingerprint: k.fingerprint, publicKey: k.publicKey }))
      if (!recipients.length) return 'nothing'
      return {
        id: job.id,
        kind: 'reseal',
        credentials: seals.map((s) => {
          const c = creds.find((x) => x.id === s.credentialId)!
          return { id: c.id, kind: c.kind as 'ssh_key', loginUser: c.loginUser, publicKey: c.publicKey, generation: c.generation, blob: s.blob }
        }),
        recipients,
      }
    }
  }
  return 'nothing'
}

/**
 * `infra_ssh_job_active`: the runner asks before each host whether its job still stands (a revoke, a cancel or the
 * timeout stops the rest of a run).
 */
export async function sshJobActive(db: Conn, rc: RunnerCtx, jobId: string): Promise<boolean> {
  const [job] = await db.select().from(infraSshJobs).where(eq(infraSshJobs.id, jobId))
  if (!job || job.runnerId !== rc.runner.id || job.status !== 'running') return false
  // Phase 2: a run someone stopped says no before the next step (and the question is a sign of life).
  return isOpsKind(job.kind) ? opsJobActive(db, job) : true
}

/**
 * Stop the queued and running jobs that would use a credential (it was revoked or its value replaced). Returns the
 * ids cancelled.
 */
export async function cancelJobsUsing(ctx: WorkCtx, credentialId: string, reason: string): Promise<string[]> {
  // A sudo password is used on the hosts of the login it is bound to (re-review N4).
  const [cred] = await ctx.tx.select({ kind: infraCredentials.kind, boundTo: infraCredentials.boundTo }).from(infraCredentials).where(eq(infraCredentials.id, credentialId))
  const loginId = cred?.kind === 'sudo' && cred.boundTo ? cred.boundTo : credentialId
  const hostIds = (await ctx.tx.select({ id: infraSshHosts.assetId }).from(infraSshHosts).where(eq(infraSshHosts.credentialId, loginId))).map((h) => h.id)
  const live = await ctx.tx.select().from(infraSshJobs).where(inArray(infraSshJobs.status, ['queued', 'running'])).for('update')
  const hit = live.filter((j) => {
    if (j.kind === 'generate_key') return j.payload.credentialId === credentialId
    if (j.kind === 'reseal') return ((j.payload.credentialIds as string[] | undefined) ?? []).includes(credentialId)
    if (j.kind === 'facts' || j.kind === 'test_login' || isOpsKind(j.kind)) return j.assetIds.some((id) => hostIds.includes(id))
    if (j.kind === 'bootstrap') return j.payload.credentialId === credentialId
    return false
  })
  for (const j of hit) {
    await ctx.tx.update(infraSshJobs).set({ status: 'cancelled', error: reason, finishedAt: new Date() }).where(eq(infraSshJobs.id, j.id))
    if (j.kind === 'bootstrap') await discardBootstrapPassword(ctx, j, 'cancelled')
    if (isOpsKind(j.kind)) await opsJobEnded(ctx, { ...j, status: 'cancelled' }, reason)
    await opsAudit(ctx.tx, { actorId: ctx.actorId, actorKind: ctx.actorKind === 'person' ? 'person' : 'system', siteId: j.siteId, jobId: j.id, credentialId, action: 'infra.job.cancelled', summary: `ยกเลิกงาน ${j.kind} (${reason})` })
  }
  return hit.map((j) => j.id)
}

/** `report_infra_ssh_job`: only the runner that claimed the job, only once. */
export async function reportSshJob(deps: WorkDeps, rc: RunnerCtx, input: ReportSshJobInput): Promise<{ status: string }> {
  return runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const [job] = await ctx.tx.select().from(infraSshJobs).where(eq(infraSshJobs.id, input.jobId)).for('update')
    if (!job || job.runnerId !== rc.runner.id) throw notFound()
    if (job.kind !== input.kind) throw new HttpError(400, { error: 'bad_request', reason: 'kind' })
    // Phase 2: a dry run or a batch. Its steps are kept even when the job was cancelled meanwhile (they happened).
    if (input.kind === 'ops_check' || input.kind === 'ops_run') {
      if (job.status !== 'running' && job.status !== 'cancelled') throw invalidState('job_not_running')
      const { status } = await applyOpsReport(ctx, rc, job, input)
      if (job.status === 'running') {
        await ctx.tx.update(infraSshJobs).set({ status, result: { hosts: input.hosts }, error: input.ok ? null : (input.error ?? 'failed').slice(0, 300), finishedAt: new Date() }).where(eq(infraSshJobs.id, job.id))
        await opsAudit(ctx.tx, { actorId: null, actorKind: 'runner', runnerId: rc.runner.id, siteId: job.siteId, jobId: job.id, action: `infra.job.${status}`, summary: `${job.kind}: ${status}` })
      }
      return { status: job.status === 'cancelled' ? 'cancelled' : status }
    }
    // Re-review N5: a job cancelled while it ran (a revoke) stays cancelled, but a host key change seen before the
    // cancel still stops the host and alerts its owners. Nothing else from the report is kept.
    if (job.status === 'cancelled' && (input.kind === 'facts' || input.kind === 'test_login')) {
      for (const h of input.hosts) {
        if (job.assetIds.includes(h.assetId) && h.outcome === 'host_key_changed') await markHostKeyChanged(ctx, h.assetId, h.seenFingerprint ?? null, job.id, rc.runner.id)
      }
      return { status: 'cancelled' }
    }
    if (job.status !== 'running') throw invalidState('job_not_running')
    const base = { actorId: null, actorKind: 'runner' as const, runnerId: rc.runner.id, siteId: job.siteId, jobId: job.id }
    let status: 'done' | 'failed' = input.ok ? 'done' : 'failed'
    let result: Record<string, unknown> = {}
    let error = input.ok ? null : (input.error ?? 'failed').slice(0, 300)
    try {
      switch (input.kind) {
        case 'generate_key':
          if (input.ok) await completeGenerate(ctx, rc, job.id, String(job.payload.credentialId), (job.payload.recipients as string[] | undefined) ?? [], input)
          else await failGenerate(ctx, String(job.payload.credentialId))
          break
        case 'scan_host_key':
          await completeScan(ctx, rc, job.id, input.hosts, job.assetIds, (job.payload.hosts as { assetId: string; address: string; port: number }[] | undefined) ?? [])
          result = { hosts: input.hosts.map((h) => ({ assetId: h.assetId, keys: h.keys.length, error: h.error ?? null, authMethods: h.authMethods ?? null })) }
          if (input.hosts.length && input.hosts.every((h) => !h.keys.length)) status = 'failed'
          break
        case 'facts':
        case 'test_login': {
          const hosts = await applyHostResults(ctx, rc, job, input.hosts)
          result = { hosts }
          if (input.ok && hosts.length && hosts.every((h) => h.outcome !== 'ok' && h.outcome !== 'partial')) {
            status = 'failed'
            error = 'no_host_answered'
          }
          // 1.120.0, Add server: keep its own check of yoda-ops with the result; a key-only login that got in goes on.
          if (input.kind === 'facts' && job.payload.selfCheck === true) {
            result = { hosts: hosts.map((x) => ({ ...x, selfCheck: input.hosts.find((r) => r.assetId === x.assetId)?.selfCheck })) }
          }
          if (input.kind === 'test_login' && job.payload.keyWait === true) await keyLoginChecked(ctx, job, hosts[0]?.outcome ?? null)
          break
        }
        case 'remove_ops': {
          const r = await applyRemoveOpsReport(ctx, rc, job, input)
          status = r.status
          result = r.result
          error = r.error
          break
        }
        case 'bootstrap': {
          const b = await applyBootstrapReport(ctx, rc, job, input)
          status = b.status
          result = b.result
          error = b.error
          break
        }
        case 'reseal': {
          const added = await completeReseal(ctx, rc, job.id, job.siteId, (job.payload.credentialIds as string[] | undefined) ?? [], input.credentials)
          result = { added }
          break
        }
      }
    } catch (err) {
      if (!(err instanceof HttpError)) throw err
      status = 'failed'
      error = String(err.body.reason ?? err.body.error).slice(0, 300)
      if (job.kind === 'generate_key') await failGenerate(ctx, String(job.payload.credentialId))
    }
    await ctx.tx.update(infraSshJobs).set({ status, result, error, finishedAt: new Date() }).where(eq(infraSshJobs.id, job.id))
    // A key-only wait's login checks that did not get in yet are not each written down (the wait is, once).
    if (!(job.payload.keyWait === true && status === 'failed')) await opsAudit(ctx.tx, { ...base, action: `infra.job.${status}`, summary: `${job.kind}: ${status === 'done' ? 'สำเร็จ' : `ไม่สำเร็จ${error ? ` (${error})` : ''}`}` })
    return { status }
  })
}

/** Facts and login checks per host: scrubbed again here, stored, the credential marked used, mismatches stopped. */
async function applyHostResults(ctx: WorkCtx, rc: RunnerCtx, job: JobRow, results: HostFactResult[]): Promise<{ assetId: string; outcome: HostOutcome; error: string | null; sets: { set: string; ok: boolean; error: string | null }[] }[]> {
  const prior = ((job.result?.hosts as { assetId: string; outcome: HostOutcome }[] | undefined) ?? []).filter((h) => !results.some((r) => r.assetId === h.assetId))
  const out = prior.map((h) => ({ assetId: h.assetId, outcome: h.outcome, error: null as string | null, sets: [] as { set: string; ok: boolean; error: string | null }[] }))
  const [requester] = job.requestedBy ? await ctx.tx.select({ id: people.id }).from(people).where(eq(people.id, job.requestedBy)) : []
  for (const r of results) {
    if (!job.assetIds.includes(r.assetId)) continue
    const [h] = await ctx.tx.select().from(infraSshHosts).where(eq(infraSshHosts.assetId, r.assetId))
    const base = { actorId: null, actorKind: 'runner' as const, runnerId: rc.runner.id, siteId: job.siteId, jobId: job.id, assetId: r.assetId }
    if (r.outcome === 'host_key_changed') {
      await markHostKeyChanged(ctx, r.assetId, r.seenFingerprint ?? null, job.id, rc.runner.id)
    }
    const connected = r.outcome === 'ok' || r.outcome === 'partial'
    // 1.123.0: the login works, so the short address of the setup script has done its work. A run asked for before the
    // command was made says nothing about it (it used the login the server had then).
    if (connected) await endSetupLink(ctx.tx, r.assetId, job.createdAt)
    if (connected && h?.credentialId) {
      await ctx.tx.update(infraCredentials).set({ lastUsedAt: new Date(), lastUsedAsset: r.assetId }).where(eq(infraCredentials.id, h.credentialId))
      if (!h.firstRunAt) await ctx.tx.update(infraSshHosts).set({ firstRunAt: new Date() }).where(eq(infraSshHosts.assetId, r.assetId))
      await opsAudit(ctx.tx, { ...base, credentialId: h.credentialId, action: 'infra.credential.used', summary: job.kind === 'facts' ? 'ใช้เข้าเครื่องเพื่อสำรวจ (อ่านอย่างเดียว)' : 'ใช้ตรวจการเข้าใช้', payload: { requestedBy: requester?.id ?? null } })
    }
    const sets: { set: string; ok: boolean; error: string | null }[] = []
    if (job.kind === 'facts' && connected) {
      for (const s of r.sets) {
        if (!(job.sets as string[]).includes(s.set)) continue
        const schema = FACT_SCHEMAS[s.set]
        const parsed = s.ok ? schema.safeParse(s.facts) : null
        if (parsed?.success) {
          const facts = s.set === 'disk' ? diskFactsFor(parsed.data) : parsed.data
          const hidden = await storeFacts(ctx, r.assetId, s.set, facts, job.id)
          if (hidden.length) await opsAudit(ctx.tx, { ...base, action: 'infra.secret_rejected', summary: `ซ่อนค่าที่ดูเหมือนความลับ ${hidden.length} ช่อง (${s.set})`, payload: { fields: hidden.slice(0, 20) } })
          sets.push({ set: s.set, ok: true, error: null })
        } else sets.push({ set: s.set, ok: false, error: s.ok ? 'bad_shape' : (s.error ?? 'failed').slice(0, 200) })
      }
    }
    await opsAudit(ctx.tx, { ...base, action: job.kind === 'facts' ? 'infra.facts.run' : 'infra.login_test.run', summary: `ผล: ${r.outcome}${r.error ? ` (${r.error.slice(0, 120)})` : ''}`, payload: { outcome: r.outcome, sets: sets.map((x) => `${x.set}:${x.ok ? 'ok' : x.error}`) } })
    out.push({ assetId: r.assetId, outcome: r.outcome, error: r.error?.slice(0, 300) ?? null, sets })
  }
  return out
}

// ---------------------------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------------------------

export async function jobViews(db: Conn, rows: JobRow[]): Promise<SshJobView[]> {
  if (!rows.length) return []
  const assetIds = [...new Set(rows.flatMap((r) => r.assetIds))]
  const names = new Map((assetIds.length ? await db.select({ id: infraAssets.id, name: infraAssets.name }).from(infraAssets).where(inArray(infraAssets.id, assetIds)) : []).map((a) => [a.id, a.name]))
  const siteNames = new Map((await db.select({ id: infraSites.id, name: infraSites.name }).from(infraSites)).map((s) => [s.id, s.name]))
  const personIds = [...new Set(rows.map((r) => r.requestedBy).filter((x): x is string => !!x))]
  const persons = new Map((personIds.length ? await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, personIds)) : []).map((p) => [p.id, p.name]))
  const runnerIds = [...new Set(rows.map((r) => r.runnerId).filter((x): x is string => !!x))]
  const runnerNames = new Map((runnerIds.length ? await db.select({ id: runners.id, name: runners.name }).from(runners).where(inArray(runners.id, runnerIds)) : []).map((r) => [r.id, r.name]))
  const out: SshJobView[] = []
  for (const r of rows) {
    const res = (r.result?.hosts as { assetId: string; outcome?: HostOutcome; error?: string | null; sets?: { set: string; ok: boolean; error: string | null }[] }[] | undefined) ?? []
    const hosts = (r.assetIds.length ? r.assetIds : res.map((h) => h.assetId)).map((id) => {
      const h = res.find((x) => x.assetId === id)
      const failed = (h?.sets ?? []).filter((x) => !x.ok).map((x) => ({ set: x.set, error: x.error }))
      return { assetId: id, name: names.get(id) ?? id, outcome: (h?.outcome as HostOutcome | undefined) ?? null, error: h?.error ?? null, ...(failed.length ? { failedSets: failed } : {}) }
    })
    out.push({
      id: r.id,
      kind: r.kind as SshJobKind,
      status: r.status as SshJobView['status'],
      siteName: siteNames.get(r.siteId) ?? null,
      runnerName: r.runnerId ? (runnerNames.get(r.runnerId) ?? null) : null,
      requestedByName: r.requestedBy ? (persons.get(r.requestedBy) ?? null) : null,
      sets: r.sets as FactSet[],
      hosts,
      findings: r.kind === 'facts' && r.status === 'done' ? await findingsOf(db, r.assetIds) : [],
      error: r.error,
      createdAt: r.createdAt.toISOString(),
      finishedAt: iso(r.finishedAt),
    })
  }
  return out
}

/** One job, for a person who may see it: the requester, admins, or someone who may operate every host in it. */
export async function getJob(db: Conn, me: Me, id: string): Promise<SshJobView> {
  const [row] = await db.select().from(infraSshJobs).where(eq(infraSshJobs.id, id))
  if (!row || !me.isStaff) throw notFound()
  if (!me.isAdmin && row.requestedBy !== me.id) {
    const manage = await canManageCredentials(db, me)
    if (!manage && (!row.assetIds.length || (await cannotOperate(db, me, row.assetIds)).length)) throw notFound()
  }
  return (await jobViews(db, [row]))[0]!
}

/** The jobs that touched a host, newest first (the server page's run history). */
export async function hostJobs(db: Conn, assetId: string, limit = 20): Promise<SshJobView[]> {
  const rows = await db.select().from(infraSshJobs).where(sql`${assetId}::uuid = any(${infraSshJobs.assetIds})`).orderBy(desc(infraSshJobs.createdAt)).limit(limit)
  return jobViews(db, rows)
}

/** Live jobs of a site (the vault page shows "รอเครื่องรัน"). */
export async function liveJobs(db: Conn): Promise<SshJobView[]> {
  const rows = await db.select().from(infraSshJobs).where(inArray(infraSshJobs.status, ['queued', 'running'])).orderBy(desc(infraSshJobs.createdAt)).limit(100)
  return jobViews(db, rows)
}

export { sshHostViews }
