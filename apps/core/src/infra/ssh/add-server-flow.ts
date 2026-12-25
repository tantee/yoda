import {
  ADD_SERVER_RUNNER_VERSION,
  KEY_WAIT_MINUTES,
  KEY_WAIT_TRIES_PER_10_MIN,
  LOCK_WARNING_AFTER,
  OPS_USER,
  REMOVE_OPS_TTL_MINUTES,
  olderVersion,
  opsCommands,
  opsScript,
  refusedServerAddress,
  type AddServerCheck,
  type AddServerKeyWait,
  type AddServerKeyWaitStarted,
  type AddServerRetarget,
  type AddServerState,
  type AssetEnvironment,
  type Me,
  type ReportSshJobInput,
  type SshJob,
  type WizardSudoMode,
} from '@yoda/shared'
import { and, desc, eq, gte, inArray, or, sql } from 'drizzle-orm'
import { HttpError, forbidden, notFound } from '../../auth/plugin.js'
import type { Db, Tx } from '../../db/client.js'
import { infraAssets, infraCredentialSeals, infraCredentials, infraHostKeys, infraOpsAudit, infraRunnerKeys, infraSites, infraSshHosts, infraSshJobs, people, runners } from '../../db/schema.js'
import { notify } from '../../notifications/service.js'
import type { RunnerCtx } from '../../runners/claims.js'
import type { WorkCtx } from '../../work/context.js'
import { canManageCredentials, cannotOperate, opsAudit } from './access.js'
import { actor, addServerProgress, bootstrapLive, compareRequired, comparedNow, hostOf, otherLogin, ownWizardRun, queueFirstFacts, refused, requireManager, sealedToNames, siteKey, wrongPasswords } from './add-server.js'
import { requestScan, setSshHost } from './hosts.js'
import { queueJob } from './jobs.js'
import { endSetupLink, newSetupLink, setupLinkState } from './setup-link.js'

/**
 * Add server on one page (1.120.0): the state the page shows (also when it is opened again), a retry with another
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
  if (refusedServerAddress(input.address)) throw refused('address_not_allowed')
  const { a, h } = await hostOf(ctx.tx, assetId)
  if (a.state !== 'active') throw refused('retired')
  if (await reached(ctx.tx, assetId)) throw refused('already_reached')
  // Security review of #280, S2: a password job's report would attach its login to the new address.
  if (await bootstrapLive(ctx.tx, assetId)) throw new HttpError(409, { error: 'bootstrap_running' })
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
  await endSetupLink(ctx.tx, assetId)
  const scanJobId = await requestScan(ctx, me, [assetId], loginUser)
  await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.add_server.started', siteId: h.siteId, assetId, summary: `ลองอีกครั้ง ${input.address}:${input.port}`, payload: { created: false, retry: true, address: input.address, port: input.port, loginUser: loginUser ?? null } })
  return scanJobId
}

// ---------------------------------------------------------------------------------------------------------------
// Key-only servers
// ---------------------------------------------------------------------------------------------------------------

/**
 * Login checks of the key-only wait (security review of #280, S3): the first one a minute after the command is shown
 * (the person needs the time to run it, and a check before is only a failed login in the server's log), then one every
 * `GAP_MS`, so never more than `KEY_WAIT_TRIES_PER_10_MIN` in any 10 minutes; "check now" counts in the same budget.
 */
const FIRST_MS = 60_000
const GAP_MS = 150_000
const WINDOW_MS = 10 * 60_000

/**
 * After the script was fetched (1.123.0) the login is tried this soon: time to type the sudo password and for the script
 * to run. Not within `FETCH_GAP_MS` of the last check, and never the last one of the budget, which stays for the regular
 * checks and "check now": whoever else fetches the address (a link preview) cannot use them all up.
 */
const FETCH_CHECK_MS = 20_000
const FETCH_GAP_MS = 30_000

/** The site key, its command (one short line, and two long forms), and the key-only wait (Yoda tries the login itself). */
export async function startKeyWait(ctx: WorkCtx, me: Me, assetId: string, input: AddServerKeyWait, publicUrl: string): Promise<AddServerKeyWaitStarted> {
  await requireManager(ctx.tx, me)
  const { a, h, k } = await hostOf(ctx.tx, assetId)
  if (a.state !== 'active') throw refused('retired')
  // The host key is pinned before the first login, with the same rules as the password way.
  if (k?.status === 'changed') throw refused('host_key_changed')
  if (k?.status !== 'confirmed' || !k.confirmedByManager || !k.fingerprint) throw refused('host_key_unconfirmed')
  // Security review of #280, M6: the patient-data click, and the project rule, as for the password way.
  if (compareRequired(a) && !(await comparedNow(ctx.tx, assetId, k.fingerprint))) throw refused('compare_required')
  if (!(await ownWizardRun(ctx.tx, assetId, me.id)) && (await cannotOperate(ctx.tx, me, [assetId])).length) throw refused('not_operator')
  const [site] = await ctx.tx.select().from(infraSites).where(eq(infraSites.id, h.siteId))
  if (!site?.fromAddresses.length) throw refused('no_from_addresses')
  const c = await siteKey(ctx, me, h.siteId, input.sudoMode)
  if (c.status !== 'active' || !c.publicKey) return { status: 'pending', until: '', onServer: null, fromComputer: null, script: null, link: null }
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
  const expiresAt = new Date(Date.now() + KEY_WAIT_MINUTES * 60_000)
  const until = expiresAt.toISOString()
  await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.add_server.key_wait', siteId: h.siteId, assetId, credentialId: c.id, summary: `${a.name}: รอให้เข้าเครื่องด้วยกุญแจได้ (สูงสุด ${KEY_WAIT_MINUTES} นาที)`, payload: { until, sudoMode: input.sudoMode } })
  const values = { mode: input.sudoMode, fromAddresses: site.fromAddresses, publicKey: c.publicKey }
  const script = opsScript(values)
  const link = await newSetupLink(ctx.tx, publicUrl, { assetId, siteId: h.siteId, credentialId: c.id, script, mode: input.sudoMode, expiresAt })
  return { status: 'active', until, ...opsCommands({ ...values, address: h.address, port: h.port, user: input.loginUser ?? null }), script, link }
}

/**
 * One login check. `wizard` (the check may run outside the project rule) only for the person whose own Add server run
 * created the server (security review of #280, M6); anyone else's check follows the project rule when it is built.
 */
async function queueLoginCheck(ctx: WorkCtx, assetId: string, siteId: string, requestedBy: string | null): Promise<string> {
  const wizard = await ownWizardRun(ctx.tx, assetId, requestedBy)
  return queueJob(ctx, { kind: 'test_login', siteId, requestedBy, assetIds: [assetId], payload: wizard ? { keyWait: true, wizard: true } : { keyWait: true } })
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

type CheckRow = { status: string; createdAt: Date; finishedAt: Date | null; result: Record<string, unknown> | null }

/** The login check got in (a check that ran but was refused is `done` too). */
const gotIn = (j: CheckRow) => j.status === 'done' && (j.result?.hosts as { outcome: string }[] | undefined)?.[0]?.outcome === 'ok'

/**
 * When the next login check may run: a minute after the wait began, `GAP_MS` after the last, sooner after the script was
 * fetched (`FETCH_CHECK_MS`), within the 10-minute budget.
 */
function nextCheckAt(w: KeyWait, budget: CheckRow[], fetchedAt: string | null, now = Date.now()): number {
  let at = w.at.getTime() + FIRST_MS
  const last = budget[0]
  if (last) at = Math.max(at, last.createdAt.getTime() + GAP_MS)
  const recent = budget.filter((j) => now - j.createdAt.getTime() < WINDOW_MS)
  const fetched = fetchedAt ? Date.parse(fetchedAt) : 0
  if (fetched >= w.at.getTime() && (!last || last.createdAt.getTime() < fetched) && recent.length < KEY_WAIT_TRIES_PER_10_MIN - 1) {
    at = Math.min(at, Math.max(fetched + FETCH_CHECK_MS, last ? last.createdAt.getTime() + FETCH_GAP_MS : 0))
  }
  // The oldest of the last `KEY_WAIT_TRIES_PER_10_MIN` checks must leave the window first.
  if (recent.length >= KEY_WAIT_TRIES_PER_10_MIN) at = Math.max(at, recent[KEY_WAIT_TRIES_PER_10_MIN - 1]!.createdAt.getTime() + WINDOW_MS)
  return at
}

async function waitChecks(db: Conn, assetId: string, w: KeyWait): Promise<CheckRow[]> {
  return db
    .select({ status: infraSshJobs.status, createdAt: infraSshJobs.createdAt, finishedAt: infraSshJobs.finishedAt, result: infraSshJobs.result })
    .from(infraSshJobs)
    .where(and(eq(infraSshJobs.kind, 'test_login'), has(assetId), gte(infraSshJobs.createdAt, w.at)))
    .orderBy(desc(infraSshJobs.createdAt))
}

/**
 * Every key-only login check of the server in the last 10 minutes, whichever wait it belongs to (security re-check of
 * #280, A6: starting the wait again does not reset the budget a ban tool on the server counts).
 */
async function budgetChecks(db: Conn, assetId: string): Promise<CheckRow[]> {
  return db
    .select({ status: infraSshJobs.status, createdAt: infraSshJobs.createdAt, finishedAt: infraSshJobs.finishedAt, result: infraSshJobs.result })
    .from(infraSshJobs)
    .where(and(eq(infraSshJobs.kind, 'test_login'), has(assetId), sql`${infraSshJobs.payload}->>'keyWait' = 'true'`, gte(infraSshJobs.createdAt, new Date(Date.now() - WINDOW_MS))))
    .orderBy(desc(infraSshJobs.createdAt))
}

/**
 * The key-only wait goes on while the page is open: one more login check when it is time (`now`: the person pressed
 * "I ran it, check now", which skips the regular gap but not the 10-minute budget). Safe to call often. Returns when the
 * next check may run, or null when the wait is over.
 */
export async function keyWaitTick(ctx: WorkCtx, me: Me, assetId: string, now = false): Promise<{ nextAt: string | null }> {
  await requireManager(ctx.tx, me)
  const { a, h } = await hostOf(ctx.tx, assetId)
  if (a.state !== 'active') return { nextAt: null }
  // Re-check A7: the same rule as starting the wait (an outsider cannot use up another person's checks).
  if (!(await ownWizardRun(ctx.tx, assetId, me.id)) && (await cannotOperate(ctx.tx, me, [assetId])).length) throw refused('not_operator')
  // One tick at a time for a server, so two open pages cannot both queue a check.
  await ctx.tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`yoda-key-wait:${assetId}`}))`)
  const start = await lastStart(ctx.tx, assetId)
  const w = await lastKeyWait(ctx.tx, assetId, start?.at ?? null)
  if (!w || w.until.getTime() <= Date.now()) return { nextAt: null }
  const checks = await waitChecks(ctx.tx, assetId, w)
  if (checks.some(gotIn)) return { nextAt: null }
  const budget = await budgetChecks(ctx.tx, assetId)
  const fetchedAt = (await setupLinkState(ctx.tx, assetId))?.lastFetchedAt ?? null
  if (checks.some((j) => j.status === 'queued' || j.status === 'running')) return { nextAt: new Date(nextCheckAt(w, budget, fetchedAt)).toISOString() }
  const due = now ? budget.length < KEY_WAIT_TRIES_PER_10_MIN : nextCheckAt(w, budget, fetchedAt) <= Date.now()
  if (!due) return { nextAt: new Date(nextCheckAt(w, budget, fetchedAt)).toISOString() }
  await queueLoginCheck(ctx, assetId, h.siteId, me.id)
  return { nextAt: new Date(nextCheckAt(w, await budgetChecks(ctx.tx, assetId), fetchedAt)).toISOString() }
}

/** A key-only login check came back (from jobs.ts): when it got in, the checks and the first fact run follow. */
export async function keyLoginChecked(ctx: WorkCtx, job: JobRow, outcome: string | null): Promise<void> {
  const assetId = job.assetIds[0]
  if (!assetId || outcome !== 'ok') return
  const [f] = await ctx.tx.select({ id: infraSshJobs.id }).from(infraSshJobs).where(and(eq(infraSshJobs.kind, 'facts'), has(assetId), gte(infraSshJobs.createdAt, job.createdAt), sql`${infraSshJobs.payload}->>'selfCheck' = 'true'`)).limit(1)
  if (f) return
  await opsAudit(ctx.tx, { actorId: null, actorKind: 'system', siteId: job.siteId, assetId, jobId: job.id, action: 'infra.add_server.key_login_ok', summary: `เข้าเครื่องด้วย ${OPS_USER} ได้แล้ว: ตรวจและอ่านข้อมูลเครื่อง` })
  // M6: outside the project rule only for the person whose own run created the server.
  await queueFirstFacts(ctx, assetId, job.requestedBy, job.siteId, await ownWizardRun(ctx.tx, assetId, job.requestedBy))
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
  // Re-check of #280, A9: the runner refused what the name resolves to.
  const scanError = scan?.status === 'done' && scanHost?.error === 'address_refused' ? 'address_refused' : scan?.status === 'failed' || (scan?.status === 'done' && scanHost && !scanHost.keys) ? (/timed out/i.test(String(scanHost?.error ?? scan?.error ?? '')) ? 'timeout' : 'unreachable') : null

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
  const myChecks: (CheckRow & { error: string | null })[] = w ? loginChecks.filter((j) => j.createdAt >= w.at) : []
  const lastCheck = myChecks[0]
  const lastOutcome = lastCheck ? ((lastCheck.result?.hosts as { outcome: string }[] | undefined)?.[0]?.outcome ?? (lastCheck.status === 'queued' || lastCheck.status === 'running' ? null : (lastCheck.error ?? 'failed'))) : null
  const keyIn = myChecks.some(gotIn)
  const link = w ? await setupLinkState(db, assetId) : null
  const nextAt = w && !keyIn && w.until.getTime() > Date.now() ? Math.min(nextCheckAt(w, await budgetChecks(db, assetId), link?.lastFetchedAt ?? null), w.until.getTime()) : null
  const keyWait = w ? { until: w.until.toISOString(), tries: myChecks.length, last: lastOutcome, sudoMode: w.sudoMode, nextAt: nextAt ? new Date(nextAt).toISOString() : null, link } : null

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
  const onThis = recent.filter((j) => j.payload.loginUser === loginUser && isWrongPassword((j.result as { outcome?: unknown } | null)?.outcome)).length
  // The count core enforces (S4): this account at this address and port, through any server record.
  const wrong = loginUser ? await wrongPasswords(db, { siteId: h.siteId, address: h.address, port: h.port, loginUser, assetId }) : { count: 0, retryAt: null }
  const failedAttempts = Math.max(onThis, wrong.count)

  // Whether a runner of the site can do the 1.120.0 parts.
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
    retryAt: wrong.retryAt,
    runnerOld,
    factsJobId: facts?.id ?? null,
  }
}

/** Patient-data servers need the click; others are trusted as they first answer (the page calls trust at once). */
export const needsClick = compareRequired

// ---------------------------------------------------------------------------------------------------------------
// Taking yoda-ops off a server (retire, delete)
// ---------------------------------------------------------------------------------------------------------------

type RemovePayload = { name: string; address: string; port: number; hostKey: { algorithm: string; key: string; fingerprint: string }; credentialId: string; sudoMode: string; why: 'retire' | 'delete' | 'retry' }

/** Who may take `yoda-ops` off a server (admins and infra operators), by name: the page tells others whom to ask. */
export async function credentialManagerNames(db: Conn): Promise<string[]> {
  const rows = await db
    .select({ name: people.displayName })
    .from(people)
    .where(and(sql`coalesce(${people.staffOverride}, ${people.lastSeenStaff})`, or(eq(people.isAdmin, true), eq(people.isInfraOperator, true)), sql`${people.accountDisabledAt} is null`))
    .orderBy(people.displayName)
  return rows.map((r) => r.name)
}

async function credentialManagerIds(db: Conn): Promise<string[]> {
  const rows = await db
    .select({ id: people.id })
    .from(people)
    .where(and(sql`coalesce(${people.staffOverride}, ${people.lastSeenStaff})`, or(eq(people.isAdmin, true), eq(people.isInfraOperator, true)), sql`${people.accountDisabledAt} is null`))
  return rows.map((r) => r.id)
}

/**
 * Queues the removal while the server's details are still there (the job keeps them, so it runs after a delete too).
 * Returns the job, or why there is nothing to do: `not_allowed` (only admins and infra operators run this root step:
 * security review of #280, M5; the asset is still retired or deleted, and `removeBy` names whom to ask), `no_ops` (Yoda
 * does not log in as yoda-ops), `host_key` (no pinned key), `runner_old` (no runner of the site is 1.120.0 or newer).
 */
export async function requestRemoveOps(ctx: WorkCtx, me: Me, assetId: string, why: 'retire' | 'delete' | 'retry'): Promise<{ jobId: string | null; reason: string | null; removeBy?: string[] }> {
  const [r] = await ctx.tx
    .select({ a: infraAssets, h: infraSshHosts, k: infraHostKeys, c: infraCredentials })
    .from(infraAssets)
    .innerJoin(infraSshHosts, eq(infraSshHosts.assetId, infraAssets.id))
    .leftJoin(infraHostKeys, eq(infraHostKeys.assetId, infraAssets.id))
    .leftJoin(infraCredentials, eq(infraCredentials.id, infraSshHosts.credentialId))
    .where(eq(infraAssets.id, assetId))
  if (!r) return { jobId: null, reason: 'no_ops' }
  if (!r.c || r.c.loginUser !== OPS_USER || r.c.kind !== 'ssh_key' || r.c.status !== 'active') return { jobId: null, reason: 'no_ops' }
  // Re-check A4: only when there is something to remove is the person told who may remove it.
  if (!(await canManageCredentials(ctx.tx, me))) return { jobId: null, reason: 'not_allowed', removeBy: await credentialManagerNames(ctx.tx) }
  if (r.k?.status !== 'confirmed' || !r.k.algorithm || !r.k.key || !r.k.fingerprint) return { jobId: null, reason: 'host_key' }
  const live = await ctx.tx
    .select({ version: runners.version })
    .from(infraRunnerKeys)
    .innerJoin(runners, eq(runners.id, infraRunnerKeys.runnerId))
    .where(and(eq(infraRunnerKeys.siteId, r.h.siteId), eq(infraRunnerKeys.status, 'confirmed'), sql`${runners.revokedAt} is null`))
  if (!live.some((x) => !!x.version && !olderVersion(x.version, ADD_SERVER_RUNNER_VERSION))) return { jobId: null, reason: 'runner_old' }
  // One removal at a time for a server: a second asks for the same thing.
  const [queued] = await ctx.tx.select({ id: infraSshJobs.id }).from(infraSshJobs).where(and(eq(infraSshJobs.kind, 'remove_ops'), inArray(infraSshJobs.status, ['queued', 'running']), has(assetId))).limit(1)
  if (queued) return { jobId: queued.id, reason: null }
  const payload: RemovePayload = { name: r.a.name, address: r.h.address, port: r.h.port, hostKey: { algorithm: r.k.algorithm, key: r.k.key, fingerprint: r.k.fingerprint }, credentialId: r.c.id, sudoMode: r.c.sudoMode, why }
  const jobId = await queueJob(ctx, { kind: 'remove_ops', siteId: r.h.siteId, requestedBy: me.id, assetIds: [assetId], payload })
  await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.remove_ops.requested', siteId: r.h.siteId, assetId, jobId, credentialId: r.c.id, summary: `${r.a.name}: เอา ${OPS_USER} และกุญแจออกจากเครื่อง`, payload: { why } })
  return { jobId, reason: null }
}

export async function buildRemoveOpsJob(ctx: WorkCtx, rc: RunnerCtx, job: JobRow, fingerprint: string): Promise<SshJob | 'later' | 'nothing' | 'dropped'> {
  const p = job.payload as RemovePayload
  // Security review of #280, M4: a removal waits an hour at most, and never runs against a server in use again.
  if (Date.now() - job.createdAt.getTime() > REMOVE_OPS_TTL_MINUTES * 60_000) return (await expireRemoveOps(ctx, job), 'dropped')
  // In use again: an active server of the same site at that address and port, or with that pinned host key (re-check A1:
  // another site's same private address is another machine; A8: the same machine added again under a DNS name).
  const inUseRows = await ctx.tx
    .select({ assetId: infraSshHosts.assetId, name: infraAssets.name, address: infraSshHosts.address, port: infraSshHosts.port })
    .from(infraSshHosts)
    .innerJoin(infraAssets, eq(infraAssets.id, infraSshHosts.assetId))
    .leftJoin(infraHostKeys, eq(infraHostKeys.assetId, infraSshHosts.assetId))
    .where(
      and(
        eq(infraAssets.state, 'active'),
        eq(infraSshHosts.siteId, job.siteId),
        or(
          and(sql`lower(${infraSshHosts.address}) = ${p.address.toLowerCase()}`, eq(infraSshHosts.port, p.port)),
          and(eq(infraHostKeys.status, 'confirmed'), eq(infraHostKeys.key, p.hostKey.key)),
        ),
      ),
    )
    .limit(5)
  const sameAddress = inUseRows.find((x) => x.address.toLowerCase() === p.address.toLowerCase() && x.port === p.port)
  const inUse = sameAddress ?? inUseRows[0]
  if (inUse) {
    await ctx.tx.update(infraSshJobs).set({ status: 'cancelled', error: 'in_use', finishedAt: new Date() }).where(eq(infraSshJobs.id, job.id))
    const summary = sameAddress
      ? `${p.name}: ไม่เอา ${OPS_USER} ออก เพราะเครื่องที่ ${p.address}:${p.port} กลับมาใช้งานแล้ว`
      : `${p.name}: ไม่เอา ${OPS_USER} ออก เพราะ ${inUse.name} (${inUse.address}:${inUse.port}) ใช้กุญแจเครื่องเดียวกันและยังใช้งานอยู่ ถ้าเป็นเครื่องที่โคลนมา ${OPS_USER} ยังอยู่บน ${p.address} ให้เอาออกเอง`
    await opsAudit(ctx.tx, { actorId: null, actorKind: 'system', siteId: job.siteId, assetId: job.assetIds[0] ?? null, jobId: job.id, action: 'infra.remove_ops.cancelled', summary, payload: { reason: sameAddress ? 'in_use' : 'same_host_key', assetId: inUse.assetId } })
    // 1.121.1: matched by the host key only, it may be another machine cloned with the same key (the removal would be
    // real): the people who hear of a removal left undone hear of this one.
    if (!sameAddress) await alertStillThere(ctx, job, `${OPS_USER} อาจยังอยู่บน ${p.name}`, summary)
    return 'dropped'
  }
  if (!rc.runner.version || olderVersion(rc.runner.version, ADD_SERVER_RUNNER_VERSION)) return 'later'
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

/**
 * A removal a runner took but never reported (the runner was lost): it ends timed out, and the people who hear of a
 * failed removal hear of this one too (re-check A3), since nobody knows what was removed.
 */
export async function removeOpsLost(ctx: WorkCtx, job: JobRow): Promise<void> {
  const p = job.payload as RemovePayload
  const summary = `${p.name}: งานเอา ${OPS_USER} ออกไม่มีผลกลับมา ไม่รู้ว่าเอาอะไรออกไปแล้วบ้าง ${OPS_USER} อาจยังอยู่บนเครื่อง`
  await opsAudit(ctx.tx, { actorId: null, actorKind: 'system', siteId: job.siteId, assetId: job.assetIds[0] ?? null, jobId: job.id, credentialId: p.credentialId, action: 'infra.remove_ops.failed', summary, payload: { outcome: 'timed_out' } })
  await alertStillThere(ctx, job, `${OPS_USER} อาจยังอยู่บน ${p.name}`, summary)
}

/** Tell the person who asked, and every admin and infra operator, that `yoda-ops` is still on a server (N5). */
async function alertStillThere(ctx: WorkCtx, job: JobRow, title: string, body: string): Promise<void> {
  const assetId = job.assetIds[0] ?? null
  const to = new Set([...(job.requestedBy ? [job.requestedBy] : []), ...(await credentialManagerIds(ctx.tx))])
  for (const personId of to) {
    await notify(ctx, { personId, kind: 'security_alert', title, body, link: assetId ? `/infra/assets/${assetId}` : '/infra', dedupeKey: `infra-remove-ops:${job.id}` })
  }
}

/** A removal no runner took within `REMOVE_OPS_TTL_MINUTES` ends as `expired` (M4): the account is still on the server. */
export async function expireRemoveOps(ctx: WorkCtx, job: JobRow): Promise<void> {
  const p = job.payload as RemovePayload
  await ctx.tx.update(infraSshJobs).set({ status: 'failed', error: 'expired', result: { outcome: 'expired', keyRemoved: false, sudoRemoved: false, accountRemoved: false, accountRemoving: false }, finishedAt: new Date() }).where(eq(infraSshJobs.id, job.id))
  const summary = `${p.name}: ไม่มีรันเนอร์รับงานเอา ${OPS_USER} ออกภายใน ${REMOVE_OPS_TTL_MINUTES} นาที ${OPS_USER} และกุญแจยังอยู่บนเครื่อง`
  await opsAudit(ctx.tx, { actorId: null, actorKind: 'system', siteId: job.siteId, assetId: job.assetIds[0] ?? null, jobId: job.id, credentialId: p.credentialId, action: 'infra.remove_ops.failed', summary, payload: { outcome: 'expired' } })
  await alertStillThere(ctx, job, `${OPS_USER} ยังอยู่บน ${p.name}`, summary)
}

/** The runner's report: recorded; the person who asked and the vault managers hear plainly when yoda-ops is still there. */
export async function applyRemoveOpsReport(ctx: WorkCtx, rc: RunnerCtx, job: JobRow, input: Extract<ReportSshJobInput, { kind: 'remove_ops' }>): Promise<{ status: 'done' | 'failed'; result: Record<string, unknown>; error: string | null }> {
  const p = job.payload as RemovePayload
  const assetId = job.assetIds[0] ?? null
  // Re-check A2: only what the runner says it removed counts; a key or sudo file left behind is still there.
  const all = input.ok && input.outcome === 'removed' && input.keyRemoved && input.sudoRemoved
  // A yoda-ops made by hand keeps its account on purpose (S5): Yoda's sudo file and key are gone, nothing of Yoda's is left.
  const kept = input.ok && input.outcome === 'account_kept' && input.keyRemoved && input.sudoRemoved
  const summary = all
    ? `${p.name}: เอาสิทธิ์ sudo และกุญแจของ ${OPS_USER} ออกแล้ว บัญชีกำลังถูกลบ`
    : kept
      ? `${p.name}: ${OPS_USER} ไม่ได้สร้างโดย Yoda จึงเอาออกเฉพาะไฟล์ sudo และกุญแจของ Yoda บัญชีและโฟลเดอร์บ้านยังอยู่`
      : input.ok
        ? `${p.name}: เอากุญแจของ ${OPS_USER} ออกแล้ว แต่บัญชียังอยู่ (ไม่มีสิทธิ์ลบ)`
        : `${p.name}: เข้าเครื่องไม่ได้ (${input.outcome}) ${OPS_USER} และกุญแจยังอยู่บนเครื่อง`
  const result = { outcome: input.outcome, keyRemoved: input.keyRemoved, sudoRemoved: input.sudoRemoved, accountRemoved: input.accountRemoved, accountRemoving: input.accountRemoving }
  await opsAudit(ctx.tx, { actorId: null, actorKind: 'runner', runnerId: rc.runner.id, siteId: job.siteId, assetId, jobId: job.id, credentialId: p.credentialId, action: input.ok ? 'infra.remove_ops.done' : 'infra.remove_ops.failed', summary, payload: result })
  if (!all && !kept) await alertStillThere(ctx, job, input.ok ? `${OPS_USER} ยังอยู่บน ${p.name}` : `เอา ${OPS_USER} ออกจาก ${p.name} ไม่ได้`, summary)
  return { status: input.ok ? 'done' : 'failed', result, error: input.ok ? null : input.outcome }
}

/** What the retire or delete dialog shows while it waits. */
export async function removeOpsView(db: Conn, me: Me, jobId: string): Promise<{ status: string; outcome: string | null; keyRemoved: boolean; sudoRemoved: boolean; accountRemoved: boolean; accountRemoving: boolean; sudoMode: string }> {
  const [j] = await db.select().from(infraSshJobs).where(and(eq(infraSshJobs.id, jobId), eq(infraSshJobs.kind, 'remove_ops')))
  if (!j) throw notFound()
  if (j.requestedBy !== me.id && !me.isAdmin) {
    try {
      await requireManager(db, me)
    } catch {
      throw forbidden()
    }
  }
  const r = (j.result ?? {}) as { outcome?: string; keyRemoved?: boolean; sudoRemoved?: boolean; accountRemoved?: boolean; accountRemoving?: boolean }
  return { status: j.status, outcome: r.outcome ?? (j.status === 'failed' || j.status === 'cancelled' ? (j.error ?? 'failed') : null), keyRemoved: !!r.keyRemoved, sudoRemoved: !!r.sudoRemoved, accountRemoved: !!r.accountRemoved, accountRemoving: !!r.accountRemoving, sudoMode: String(j.payload.sudoMode ?? '') }
}
