import {
  ADD_SERVER_RUNNER_VERSION,
  KEY_WAIT_MINUTES,
  LOCK_WARNING_AFTER,
  OPS_USER,
  olderVersion,
  opsCommands,
  type AddServerCheck,
  type AddServerKeyWait,
  type AddServerRetarget,
  type AddServerState,
  type AssetEnvironment,
  type Me,
  type ReportSshJobInput,
  type SshJob,
  type WizardSudoMode,
} from '@yoda/shared'
import { and, desc, eq, gte, sql } from 'drizzle-orm'
import { HttpError, forbidden, notFound } from '../../auth/plugin.js'
import type { Db, Tx } from '../../db/client.js'
import { infraAssets, infraCredentialSeals, infraCredentials, infraHostKeys, infraOpsAudit, infraRunnerKeys, infraSites, infraSshHosts, infraSshJobs, people, runners } from '../../db/schema.js'
import { notify } from '../../notifications/service.js'
import type { RunnerCtx } from '../../runners/claims.js'
import type { WorkCtx } from '../../work/context.js'
import { opsAudit } from './access.js'
import { actor, addServerProgress, compareRequired, hostOf, otherLogin, queueFirstFacts, refused, requireManager, sealedToNames, siteKey } from './add-server.js'
import { requestScan, setSshHost } from './hosts.js'
import { queueJob } from './jobs.js'

/**
 * Add server on one page (1.119.0): the state the page shows (also when it is opened again), a retry with another
 * address, the key-only way (Yoda tries the new login by itself for `KEY_WAIT_MINUTES`), and taking `yoda-ops` off a
 * retired or deleted server.
 */

type Conn = Db | Tx
type JobRow = typeof infraSshJobs.$inferSelect

const has = (assetId: string) => sql`${assetId}::uuid = any(${infraSshJobs.assetIds})`

/** The latest `infra.add_server.started` for the server: what belongs to this run is newer. */
async function lastStart(db: Conn, assetId: string): Promise<{ at: Date; loginUser: string | null } | null> {
  const [r] = await db
    .select({ at: infraOpsAudit.at, payload: infraOpsAudit.payload })
    .from(infraOpsAudit)
    .where(and(eq(infraOpsAudit.assetId, assetId), eq(infraOpsAudit.action, 'infra.add_server.started')))
    .orderBy(desc(infraOpsAudit.at), desc(infraOpsAudit.id))
    .limit(1)
  return r ? { at: r.at, loginUser: typeof r.payload.loginUser === 'string' ? r.payload.loginUser : null } : null
}

/** Whether the server was reached by Yoda since this run started (a fact run that answered). */
async function reached(db: Conn, assetId: string): Promise<boolean> {
  const [h] = await db.select({ firstRunAt: infraSshHosts.firstRunAt }).from(infraSshHosts).where(eq(infraSshHosts.assetId, assetId))
  return !!h?.firstRunAt
}

/** A retry with another address or port: only for a server Yoda has not reached yet. The pin goes with the old address. */
export async function retargetAddServer(ctx: WorkCtx, me: Me, assetId: string, input: AddServerRetarget, loginUser?: string): Promise<string> {
  await requireManager(ctx.tx, me)
  const { a, h } = await hostOf(ctx.tx, assetId)
  if (a.state !== 'active') throw refused('retired')
  if (await reached(ctx.tx, assetId)) throw refused('already_reached')
  const [other] = await ctx.tx
    .select({ assetId: infraSshHosts.assetId })
    .from(infraSshHosts)
    .where(and(sql`lower(${infraSshHosts.address}) = ${input.address.toLowerCase()}`, eq(infraSshHosts.port, input.port), sql`${infraSshHosts.assetId} <> ${assetId}::uuid`))
  if (other) throw new HttpError(409, { error: 'add_server_refused', reason: 'address_in_use', assetId: other.assetId })
  const moved = h.address !== input.address || h.port !== input.port
  if (moved) {
    await setSshHost(ctx, me, assetId, { siteId: h.siteId, address: input.address, port: input.port, credentialId: null })
    // A name that was the old address follows the new one.
    if (a.name === h.address) await ctx.tx.update(infraAssets).set({ name: input.address, updatedAt: new Date() }).where(eq(infraAssets.id, assetId))
  }
  const scanJobId = await requestScan(ctx, me, [assetId], loginUser)
  await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.add_server.started', siteId: h.siteId, assetId, summary: `ลองอีกครั้ง ${input.address}:${input.port}`, payload: { created: false, retry: true, address: input.address, port: input.port, loginUser: loginUser ?? null } })
  return scanJobId
}

// ---------------------------------------------------------------------------------------------------------------
// Key-only servers
// ---------------------------------------------------------------------------------------------------------------

/** The first try of each run waits this long between login checks (then `SLOW_MS`). */
const FAST_MS = 10_000
const SLOW_MS = 30_000
const FAST_FOR_MS = 2 * 60_000

/** The site key, its command in two forms, and the key-only wait (Yoda tries the login itself). */
export async function startKeyWait(ctx: WorkCtx, me: Me, assetId: string, input: AddServerKeyWait): Promise<{ until: string; onServer: string | null; fromComputer: string | null; status: 'pending' | 'active' }> {
  await requireManager(ctx.tx, me)
  const { a, h, k } = await hostOf(ctx.tx, assetId)
  if (a.state !== 'active') throw refused('retired')
  // The host key is pinned before the first login, with the same rules as the password way.
  if (k?.status === 'changed') throw refused('host_key_changed')
  if (k?.status !== 'confirmed' || !k.confirmedByManager || !k.fingerprint) throw refused('host_key_unconfirmed')
  const [site] = await ctx.tx.select().from(infraSites).where(eq(infraSites.id, h.siteId))
  if (!site?.fromAddresses.length) throw refused('no_from_addresses')
  const c = await siteKey(ctx, me, h.siteId, input.sudoMode)
  if (c.status !== 'active' || !c.publicKey) return { until: '', onServer: null, fromComputer: null, status: 'pending' }
  const other = await otherLogin(ctx.tx, assetId, c.id)
  if (other && !input.replace) throw refused('credential_in_use')
  if (h.credentialId !== c.id) {
    await ctx.tx.update(infraSshHosts).set({ credentialId: c.id, updatedBy: me.id, updatedAt: new Date() }).where(eq(infraSshHosts.assetId, assetId))
    await opsAudit(ctx.tx, {
      ...actor(ctx),
      action: 'infra.host.access_set',
      siteId: h.siteId,
      assetId,
      credentialId: c.id,
      summary: `ใช้บัญชี ${OPS_USER} เข้าเครื่อง (รอผู้ดูแลรันคำสั่ง)${other ? ` แทน ${other.name}` : ''}`,
      payload: { credential: c.id, via: 'add_server_key', replaced: other?.id ?? null },
    })
  }
  const until = new Date(Date.now() + KEY_WAIT_MINUTES * 60_000).toISOString()
  await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.add_server.key_wait', siteId: h.siteId, assetId, credentialId: c.id, summary: `${a.name}: รอให้เข้าเครื่องด้วยกุญแจได้ (สูงสุด ${KEY_WAIT_MINUTES} นาที)`, payload: { until, sudoMode: input.sudoMode } })
  await queueLoginCheck(ctx, assetId, h.siteId, me.id)
  const cmds = opsCommands({ mode: input.sudoMode, fromAddresses: site.fromAddresses, publicKey: c.publicKey, address: h.address, port: h.port, user: input.loginUser ?? null })
  return { until, ...cmds, status: 'active' }
}

async function queueLoginCheck(ctx: WorkCtx, assetId: string, siteId: string, requestedBy: string | null): Promise<string> {
  return queueJob(ctx, { kind: 'test_login', siteId, requestedBy, assetIds: [assetId], payload: { keyWait: true, wizard: true } })
}

type KeyWait = { at: Date; until: Date; sudoMode: WizardSudoMode }

async function lastKeyWait(db: Conn, assetId: string, since: Date | null): Promise<KeyWait | null> {
  const [r] = await db
    .select({ at: infraOpsAudit.at, payload: infraOpsAudit.payload })
    .from(infraOpsAudit)
    .where(and(eq(infraOpsAudit.assetId, assetId), eq(infraOpsAudit.action, 'infra.add_server.key_wait'), since ? gte(infraOpsAudit.at, since) : sql`true`))
    .orderBy(desc(infraOpsAudit.at), desc(infraOpsAudit.id))
    .limit(1)
  if (!r) return null
  return { at: r.at, until: new Date(String(r.payload.until)), sudoMode: r.payload.sudoMode === 'none' ? 'none' : 'full' }
}

/** The key-only wait goes on while the page is open: one more login check when it is time. Safe to call often. */
export async function keyWaitTick(ctx: WorkCtx, me: Me, assetId: string): Promise<void> {
  await requireManager(ctx.tx, me)
  const { a, h } = await hostOf(ctx.tx, assetId)
  if (a.state !== 'active') return
  const start = await lastStart(ctx.tx, assetId)
  const w = await lastKeyWait(ctx.tx, assetId, start?.at ?? null)
  if (!w || w.until.getTime() <= Date.now()) return
  const checks = await ctx.tx.select().from(infraSshJobs).where(and(eq(infraSshJobs.kind, 'test_login'), has(assetId), gte(infraSshJobs.createdAt, w.at))).orderBy(desc(infraSshJobs.createdAt))
  if (checks.some((j) => j.status === 'queued' || j.status === 'running')) return
  if (checks.some((j) => j.status === 'done')) return
  const last = checks[0]
  const gap = Date.now() - w.at.getTime() < FAST_FOR_MS ? FAST_MS : SLOW_MS
  if (last && Date.now() - (last.finishedAt ?? last.createdAt).getTime() < gap) return
  await queueLoginCheck(ctx, assetId, h.siteId, me.id)
}

/** A key-only login check came back (from jobs.ts): when it got in, the checks and the first fact run follow. */
export async function keyLoginChecked(ctx: WorkCtx, job: JobRow, outcome: string | null): Promise<void> {
  const assetId = job.assetIds[0]
  if (!assetId || outcome !== 'ok') return
  const [f] = await ctx.tx.select({ id: infraSshJobs.id }).from(infraSshJobs).where(and(eq(infraSshJobs.kind, 'facts'), has(assetId), gte(infraSshJobs.createdAt, job.createdAt), sql`${infraSshJobs.payload}->>'selfCheck' = 'true'`)).limit(1)
  if (f) return
  await opsAudit(ctx.tx, { actorId: null, actorKind: 'system', siteId: job.siteId, assetId, jobId: job.id, action: 'infra.add_server.key_login_ok', summary: `เข้าเครื่องด้วย ${OPS_USER} ได้แล้ว: ตรวจและอ่านข้อมูลเครื่อง` })
  await queueFirstFacts(ctx, assetId, job.requestedBy, job.siteId, true)
}

// ---------------------------------------------------------------------------------------------------------------
// The page's state
// ---------------------------------------------------------------------------------------------------------------

type ScanResult = { hosts?: { assetId: string; keys?: number; error?: string | null; authMethods?: string[] | null }[] }
type FactsHost = { assetId: string; outcome: string; selfCheck?: { account: boolean; sudo: boolean | null; restricted: boolean } }
type BootstrapResult = { outcome?: string; step?: string | null; prompt?: string | null; checks?: { newLogin: boolean; sudo: boolean | null; restricted: boolean } | null }

const isWrongPassword = (o: unknown) => o === 'wrong_password' || o === 'auth_failed'

export async function addServerState(db: Conn, me: Me, assetId: string): Promise<AddServerState> {
  await requireManager(db, me)
  const { a, h, k } = await hostOf(db, assetId)
  const [site] = await db.select({ name: infraSites.name }).from(infraSites).where(eq(infraSites.id, h.siteId))
  const start = await lastStart(db, assetId)
  const since = start?.at ?? new Date(0)
  const progress = await addServerProgress(db, me, assetId)
  const jobs = await db.select().from(infraSshJobs).where(and(has(assetId), gte(infraSshJobs.createdAt, since))).orderBy(desc(infraSshJobs.createdAt))
  const scan = jobs.find((j) => j.kind === 'scan_host_key')
  const boot = jobs.find((j) => j.kind === 'bootstrap')
  const facts = jobs.find((j) => j.kind === 'facts' && j.payload.selfCheck === true) ?? jobs.find((j) => j.kind === 'facts' && (j.payload.wizard === true || j.payload.addServer === true))
  const loginChecks = jobs.filter((j) => j.kind === 'test_login' && j.payload.keyWait === true)

  // The scan: what it read, and the login methods the server offers the account.
  const scanHost = ((scan?.result ?? {}) as ScanResult).hosts?.find((x) => x.assetId === assetId)
  const probeUser = ((scan?.payload.hosts as { assetId: string; probeUser?: string }[] | undefined) ?? []).find((x) => x.assetId === assetId)?.probeUser ?? start?.loginUser ?? null
  const scanError = scan?.status === 'failed' || (scan?.status === 'done' && scanHost && !scanHost.keys) ? (/timed out/i.test(String(scanHost?.error ?? scan?.error ?? '')) ? 'timeout' : 'unreachable') : null

  // The pin: who, and whether it was trusted on first contact.
  const [pinRow] = k?.status === 'confirmed' || k?.status === 'changed'
    ? await db
        .select({ payload: infraOpsAudit.payload, name: people.displayName, at: infraOpsAudit.at })
        .from(infraOpsAudit)
        .leftJoin(people, eq(people.id, infraOpsAudit.actorId))
        .where(and(eq(infraOpsAudit.assetId, assetId), eq(infraOpsAudit.action, 'infra.hostkey.pinned')))
        .orderBy(desc(infraOpsAudit.at), desc(infraOpsAudit.id))
        .limit(1)
    : []
  const hostKey: AddServerState['hostKey'] = {
    status: !k ? 'none' : k.status === 'confirmed' ? 'pinned' : k.status === 'changed' ? 'changed' : 'scanned',
    algorithm: k?.algorithm ?? null,
    fingerprint: k?.fingerprint ?? null,
    firstContact: pinRow?.payload.firstContact === true,
    pinnedByName: pinRow?.name ?? null,
    pinnedAt: k?.confirmedAt?.toISOString() ?? null,
    seen: k?.changedFingerprint ?? null,
    scanned: (k?.scanned ?? []).map((x) => ({ algorithm: x.algorithm, fingerprint: x.fingerprint })),
  }
  const pinned = k?.status === 'confirmed' && k.confirmedByManager

  // The key-only wait.
  const w = await lastKeyWait(db, assetId, since)
  const waitChecks = w ? loginChecks.filter((j) => j.createdAt >= w.at) : []
  const lastCheck = waitChecks[0]
  const lastOutcome = lastCheck ? ((lastCheck.result?.hosts as { outcome: string }[] | undefined)?.[0]?.outcome ?? (lastCheck.status === 'queued' || lastCheck.status === 'running' ? null : (lastCheck.error ?? 'failed'))) : null
  const keyIn = waitChecks.some((j) => j.status === 'done' && (j.result?.hosts as { outcome: string }[] | undefined)?.[0]?.outcome === 'ok')
  const keyWait = w ? { until: w.until.toISOString(), tries: waitChecks.length, last: lastOutcome, sudoMode: w.sudoMode } : null

  // What Yoda checked.
  const br = (boot?.result ?? {}) as BootstrapResult
  const fh = ((facts?.result?.hosts as FactsHost[] | undefined) ?? []).find((x) => x.assetId === assetId)
  const self = fh?.selfCheck
  const bootDone = boot?.status === 'done'
  const factsEnded = facts && (facts.status === 'done' || facts.status === 'failed' || facts.status === 'cancelled')
  const factsOk = facts?.status === 'done' && (fh?.outcome === 'ok' || fh?.outcome === 'partial')
  const state = (v: boolean | null | undefined, pending: boolean): AddServerCheck['state'] => (v === true ? 'ok' : v === false ? 'failed' : pending ? 'pending' : 'skipped')
  const usedPassword = !!boot && (!w || boot.createdAt > w.at)
  const sudoMode: WizardSudoMode = usedPassword ? ((boot!.payload.sudoMode as WizardSudoMode | undefined) ?? 'full') : (w?.sudoMode ?? 'full')
  const [discarded] = usedPassword
    ? await db.select({ id: infraOpsAudit.id }).from(infraOpsAudit).where(and(eq(infraOpsAudit.jobId, boot!.id), eq(infraOpsAudit.action, 'infra.bootstrap.password_discarded'))).limit(1)
    : []
  const checks: AddServerCheck[] = [
    { key: 'hostKey', state: pinned ? 'ok' : k?.status === 'changed' ? 'failed' : 'pending' },
    { key: 'account', state: state(self ? self.account : bootDone ? true : null, !factsEnded) },
    { key: 'sudo', state: sudoMode === 'none' ? 'skipped' : state(self ? self.sudo : (br.checks?.sudo ?? null), !factsEnded) },
    { key: 'restricted', state: state(self ? self.restricted : (br.checks?.restricted ?? null), !factsEnded) },
    { key: 'newLogin', state: state(usedPassword ? (bootDone ? true : boot?.status === 'failed' && br.outcome === 'new_login_failed' ? false : null) : keyIn ? true : null, true) },
    { key: 'facts', state: factsEnded ? (factsOk ? 'ok' : 'failed') : 'pending' },
    { key: 'passwordDiscarded', state: usedPassword ? (discarded ? 'ok' : 'pending') : 'skipped' },
  ]

  // Where the page is.
  let stage: AddServerState['stage']
  let failure: AddServerState['failure'] = null
  const bootLive = boot && (boot.status === 'queued' || boot.status === 'running')
  if (k?.status === 'changed') stage = 'host_key_changed'
  else if (facts && !factsEnded) stage = 'working'
  else if (factsEnded) {
    if (factsOk && checks.every((c) => c.state !== 'failed')) stage = 'done'
    else {
      stage = factsOk ? 'done' : 'failed'
      if (!factsOk) failure = { reason: fh?.outcome ?? 'facts_failed', step: 'facts', prompt: null }
    }
  } else if (bootLive) stage = 'working'
  else if (usedPassword && bootDone) stage = 'working'
  else if (usedPassword && boot) {
    stage = 'failed'
    failure = { reason: br.outcome ?? boot.error ?? 'failed', step: br.step ?? null, prompt: br.prompt ?? null }
  } else if (w && keyIn) stage = 'working'
  else if (w && w.until.getTime() > Date.now()) stage = 'key_wait'
  else if (w) {
    stage = 'failed'
    failure = { reason: 'key_wait_expired', step: lastOutcome, prompt: null }
  } else if (pinned) stage = 'login'
  else if (scanError) {
    stage = 'failed'
    failure = { reason: scanError, step: 'scan', prompt: null }
  } else if (k?.status === 'scanned' && k.scanned.length) stage = 'trust'
  else stage = 'scanning'

  // Wrong passwords for this account in the last hour (each is one try on the server).
  const loginUser = usedPassword ? String(boot!.payload.loginUser ?? '') : probeUser
  const hour = new Date(Date.now() - 3600_000)
  const recent = await db.select({ result: infraSshJobs.result, payload: infraSshJobs.payload }).from(infraSshJobs).where(and(eq(infraSshJobs.kind, 'bootstrap'), has(assetId), gte(infraSshJobs.createdAt, hour)))
  const failedAttempts = recent.filter((j) => j.payload.loginUser === loginUser && isWrongPassword((j.result as { outcome?: unknown } | null)?.outcome)).length

  // Whether a runner of the site can do the 1.119.0 parts.
  const live = await db
    .select({ version: runners.version })
    .from(infraRunnerKeys)
    .innerJoin(runners, eq(runners.id, infraRunnerKeys.runnerId))
    .where(and(eq(infraRunnerKeys.siteId, h.siteId), eq(infraRunnerKeys.status, 'confirmed'), sql`${runners.revokedAt} is null`))
  const runnerOld = !live.some((r) => !!r.version && !olderVersion(r.version, ADD_SERVER_RUNNER_VERSION))

  const [requested] = usedPassword
    ? await db.select({ payload: infraOpsAudit.payload }).from(infraOpsAudit).where(and(eq(infraOpsAudit.jobId, boot!.id), eq(infraOpsAudit.action, 'infra.bootstrap.requested'))).limit(1)
    : []
  const sealedTo = (requested?.payload.sealedToRunners as AddServerState['sealedTo'] | undefined) ?? (await sealedToNames(db, (requested?.payload.sealedTo as string[] | undefined) ?? []))

  const cred = h.credentialId ? (await db.select({ id: infraCredentials.id, name: infraCredentials.name, loginUser: infraCredentials.loginUser, status: infraCredentials.status }).from(infraCredentials).where(eq(infraCredentials.id, h.credentialId)))[0] : undefined
  return {
    assetId,
    name: a.name,
    siteId: h.siteId,
    siteName: site?.name ?? '',
    address: h.address,
    port: h.port,
    environment: a.environment as AssetEnvironment,
    holdsPatientData: a.holdsPatientData,
    retired: a.state !== 'active',
    stage,
    hostKey,
    scanError,
    authMethods: scanHost?.authMethods ?? null,
    probeUser,
    credential: cred && cred.status !== 'revoked' && cred.loginUser !== OPS_USER ? { id: cred.id, name: cred.name } : null,
    bootstrap: usedPassword ? progress.bootstrap : null,
    sealedTo,
    keyWait,
    checks,
    failure,
    failedAttempts,
    lockWarning: failedAttempts >= LOCK_WARNING_AFTER,
    runnerOld,
    factsJobId: facts?.id ?? null,
  }
}

/** Patient-data servers need the click; others are trusted as they first answer (the page calls trust at once). */
export const needsClick = compareRequired

// ---------------------------------------------------------------------------------------------------------------
// Taking yoda-ops off a server (retire, delete)
// ---------------------------------------------------------------------------------------------------------------

type RemovePayload = { name: string; address: string; port: number; hostKey: { algorithm: string; key: string; fingerprint: string }; credentialId: string; sudoMode: string; why: 'retire' | 'delete' }

/**
 * Queues the removal while the server's details are still there (the job keeps them, so it runs after a delete too).
 * Returns the job, or why there is nothing to do: `no_ops` (Yoda does not log in as yoda-ops), `host_key` (no pinned
 * key), `runner_old` (no runner of the site is 1.119.0 or newer).
 */
export async function requestRemoveOps(ctx: WorkCtx, me: Me, assetId: string, why: 'retire' | 'delete'): Promise<{ jobId: string | null; reason: string | null }> {
  const [r] = await ctx.tx
    .select({ a: infraAssets, h: infraSshHosts, k: infraHostKeys, c: infraCredentials })
    .from(infraAssets)
    .innerJoin(infraSshHosts, eq(infraSshHosts.assetId, infraAssets.id))
    .leftJoin(infraHostKeys, eq(infraHostKeys.assetId, infraAssets.id))
    .leftJoin(infraCredentials, eq(infraCredentials.id, infraSshHosts.credentialId))
    .where(eq(infraAssets.id, assetId))
  if (!r) return { jobId: null, reason: 'no_ops' }
  if (!r.c || r.c.loginUser !== OPS_USER || r.c.kind !== 'ssh_key' || r.c.status !== 'active') return { jobId: null, reason: 'no_ops' }
  if (r.k?.status !== 'confirmed' || !r.k.algorithm || !r.k.key || !r.k.fingerprint) return { jobId: null, reason: 'host_key' }
  const live = await ctx.tx
    .select({ version: runners.version })
    .from(infraRunnerKeys)
    .innerJoin(runners, eq(runners.id, infraRunnerKeys.runnerId))
    .where(and(eq(infraRunnerKeys.siteId, r.h.siteId), eq(infraRunnerKeys.status, 'confirmed'), sql`${runners.revokedAt} is null`))
  if (!live.some((x) => !!x.version && !olderVersion(x.version, ADD_SERVER_RUNNER_VERSION))) return { jobId: null, reason: 'runner_old' }
  const payload: RemovePayload = { name: r.a.name, address: r.h.address, port: r.h.port, hostKey: { algorithm: r.k.algorithm, key: r.k.key, fingerprint: r.k.fingerprint }, credentialId: r.c.id, sudoMode: r.c.sudoMode, why }
  const jobId = await queueJob(ctx, { kind: 'remove_ops', siteId: r.h.siteId, requestedBy: me.id, assetIds: [assetId], payload })
  await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.remove_ops.requested', siteId: r.h.siteId, assetId, jobId, credentialId: r.c.id, summary: `${r.a.name}: เอา ${OPS_USER} และกุญแจออกจากเครื่อง`, payload: { why } })
  return { jobId, reason: null }
}

export async function buildRemoveOpsJob(ctx: WorkCtx, rc: RunnerCtx, job: JobRow, fingerprint: string): Promise<SshJob | 'later' | 'nothing'> {
  if (!rc.runner.version || olderVersion(rc.runner.version, ADD_SERVER_RUNNER_VERSION)) return 'later'
  const p = job.payload as RemovePayload
  const [c] = await ctx.tx.select().from(infraCredentials).where(eq(infraCredentials.id, p.credentialId))
  if (!c || c.status !== 'active' || c.siteId !== job.siteId || c.loginUser !== OPS_USER || !c.publicKey) return 'nothing'
  const [seal] = await ctx.tx.select().from(infraCredentialSeals).where(and(eq(infraCredentialSeals.credentialId, c.id), eq(infraCredentialSeals.fingerprint, fingerprint)))
  if (!seal) return 'later'
  return {
    id: job.id,
    kind: 'remove_ops',
    host: {
      assetId: job.assetIds[0]!,
      name: p.name,
      address: p.address,
      port: p.port,
      hostKey: p.hostKey,
      login: { id: c.id, kind: 'ssh_key', loginUser: c.loginUser, publicKey: c.publicKey, generation: c.generation, blob: seal.blob },
      sudoMode: p.sudoMode === 'nopasswd' ? 'nopasswd' : 'none',
      sudo: null,
    },
  }
}

/** The runner's report: recorded, and the person who asked hears plainly when yoda-ops is still on the server. */
export async function applyRemoveOpsReport(ctx: WorkCtx, rc: RunnerCtx, job: JobRow, input: Extract<ReportSshJobInput, { kind: 'remove_ops' }>): Promise<{ status: 'done' | 'failed'; result: Record<string, unknown>; error: string | null }> {
  const p = job.payload as RemovePayload
  const assetId = job.assetIds[0] ?? null
  const all = input.ok && input.outcome === 'removed'
  const summary = all
    ? `${p.name}: เอา ${OPS_USER} สิทธิ์ sudo และกุญแจออกจากเครื่องแล้ว`
    : input.ok
      ? `${p.name}: เอากุญแจของ ${OPS_USER} ออกแล้ว แต่บัญชียังอยู่ (ไม่มีสิทธิ์ลบ)`
      : `${p.name}: เข้าเครื่องไม่ได้ (${input.outcome}) ${OPS_USER} และกุญแจยังอยู่บนเครื่อง`
  await opsAudit(ctx.tx, { actorId: null, actorKind: 'runner', runnerId: rc.runner.id, siteId: job.siteId, assetId, jobId: job.id, credentialId: p.credentialId, action: input.ok ? 'infra.remove_ops.done' : 'infra.remove_ops.failed', summary, payload: { outcome: input.outcome, keyRemoved: input.keyRemoved, sudoRemoved: input.sudoRemoved, accountRemoved: input.accountRemoved } })
  if (!all && job.requestedBy) {
    await notify(ctx, {
      personId: job.requestedBy,
      kind: 'security_alert',
      title: input.ok ? `${OPS_USER} ยังอยู่บน ${p.name}` : `เอา ${OPS_USER} ออกจาก ${p.name} ไม่ได้`,
      body: summary,
      link: assetId ? `/infra/assets/${assetId}` : '/infra',
      dedupeKey: `infra-remove-ops:${job.id}`,
    })
  }
  return { status: input.ok ? 'done' : 'failed', result: { outcome: input.outcome, keyRemoved: input.keyRemoved, sudoRemoved: input.sudoRemoved, accountRemoved: input.accountRemoved }, error: input.ok ? null : input.outcome }
}

/** What the retire or delete dialog shows while it waits. */
export async function removeOpsView(db: Conn, me: Me, jobId: string): Promise<{ status: string; outcome: string | null; keyRemoved: boolean; sudoRemoved: boolean; accountRemoved: boolean; sudoMode: string }> {
  const [j] = await db.select().from(infraSshJobs).where(and(eq(infraSshJobs.id, jobId), eq(infraSshJobs.kind, 'remove_ops')))
  if (!j) throw notFound()
  if (j.requestedBy !== me.id && !me.isAdmin) {
    try {
      await requireManager(db, me)
    } catch {
      throw forbidden()
    }
  }
  const r = (j.result ?? {}) as { outcome?: string; keyRemoved?: boolean; sudoRemoved?: boolean; accountRemoved?: boolean }
  return { status: j.status, outcome: r.outcome ?? (j.status === 'failed' || j.status === 'cancelled' ? (j.error ?? 'failed') : null), keyRemoved: !!r.keyRemoved, sudoRemoved: !!r.sudoRemoved, accountRemoved: !!r.accountRemoved, sudoMode: String(j.payload.sudoMode ?? '') }
}
