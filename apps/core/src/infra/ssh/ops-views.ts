import { OPS_REJECTION_SHOWN_DAYS, REMOVE_KINDS, parseSeen, seenBytes, type Me, type RunLogEntry, type ServerPlanView, type ServerRunView } from '@yoda/shared'
import { and, arrayOverlaps, asc, desc, eq, gt, inArray, lt, ne, sql } from 'drizzle-orm'
import { notFound } from '../../auth/plugin.js'
import type { Db, Tx } from '../../db/client.js'
import { infraAssets, infraSites, people, serverPlanApprovals, serverPlans, serverRunHosts, serverRunSteps, serverRuns } from '../../db/schema.js'
import { credentialCooling, credentialSetBy } from '../../auth/credential-cooling.js'
import { approversOf, candidates, projectsOwning } from '../approvers.js'
import { canManageCredentials, cannotOperate } from './access.js'
import { oneAdminApproval } from './one-admin.js'
import { aloneVoid, approvalsOf, approverRoles, mayStartUrgent, neverAlone, waitingFor } from './ops.js'
import { windowState } from './ops-windows.js'
import { productionWhy } from './production.js'
import { proposingOn } from './propose-switch.js'

/**
 * What people (and the chat's AI, through the same checks) see of plans and runs: the plan card, the run page and
 * the per-host log. Readers (§12): the requester, admins, infra operators, whoever may operate every host of the
 * plan, and its approvers.
 */

type Conn = Db | Tx
type PlanRow = typeof serverPlans.$inferSelect
type RunRow = typeof serverRuns.$inferSelect
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null)

async function names(db: Conn, ids: string[]): Promise<Map<string, { name: string; environment: string }>> {
  const u = [...new Set(ids)]
  if (!u.length) return new Map()
  const rows = await db.select({ id: infraAssets.id, name: infraAssets.name, environment: infraAssets.environment }).from(infraAssets).where(inArray(infraAssets.id, u))
  return new Map(rows.map((r) => [r.id, { name: r.name, environment: r.environment }]))
}

async function personNames(db: Conn, ids: (string | null)[]): Promise<Map<string, string>> {
  const u = [...new Set(ids.filter((x): x is string => !!x))]
  if (!u.length) return new Map()
  const rows = await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, u))
  return new Map(rows.map((r) => [r.id, r.name]))
}

/** May `me` read this plan, its dry run, run and log? */
export async function canSeePlan(db: Conn, me: Me, p: PlanRow): Promise<boolean> {
  if (!me.isStaff) return false
  if (me.isAdmin || p.requestedBy === me.id || (await canManageCredentials(db, me))) return true
  if (!(await cannotOperate(db, me, p.plan.targets)).length) return true
  return (await approverRoles(db, me, p.plan)).medium
}

export async function planRow(db: Conn, me: Me, id: string): Promise<PlanRow> {
  const [p] = await db.select().from(serverPlans).where(eq(serverPlans.id, id))
  if (!p || !(await canSeePlan(db, me, p))) throw notFound()
  return p
}

/**
 * A plan that waits for approvers when all who could approve would not be enough (1.126.0): their names, and those who
 * cannot yet. Asked of the rules `approvePlan` applies. Null: there are enough people.
 */
async function tooFew(db: Conn, p: PlanRow, approvals: Awaited<ReturnType<typeof approvalsOf>>): Promise<ServerPlanView['tooFew']> {
  const right = p.plan.rule === 'one' ? 'medium' : 'high'
  const { names, cooling, missing } = await approversOf(
    db,
    await candidates(db, p.requestedBy, await projectsOwning(db, p.plan.targets)),
    async (who) => {
      const q = await approverRoles(db, who, p.plan)
      if (!q[right] || (p.plan.rule === 'one' && p.requestedBy && (await credentialSetBy(db, p.requestedBy, who.id)))) return null
      return q.roles
    },
    (all) => waitingFor(p, [...approvals, ...all.map((a) => ({ personId: a.me.id, decision: 'approve', planHash: p.planHash, dryRunHash: p.dryRunHash, roles: a.right }))]),
  )
  return missing.length ? { names, cooling } : null
}

/**
 * Plans on the same servers that somebody other than their requester turned down lately (security review of #294, N5):
 * whoever asks again, or checks it again, and approves alone sees it, and so does everybody who reads the plan.
 */
async function earlierRejections(db: Conn, p: PlanRow): Promise<ServerPlanView['earlierRejections']> {
  const rows = await db
    .select({ planId: serverPlans.id, plan: serverPlans.plan, byName: people.displayName, reason: serverPlanApprovals.reason, at: serverPlanApprovals.createdAt })
    .from(serverPlanApprovals)
    .innerJoin(serverPlans, eq(serverPlans.id, serverPlanApprovals.planId))
    .innerJoin(people, eq(people.id, serverPlanApprovals.personId))
    .where(
      and(
        eq(serverPlanApprovals.decision, 'reject'),
        sql`${serverPlanApprovals.personId} is distinct from ${serverPlans.requestedBy}`,
        ne(serverPlans.id, p.id),
        arrayOverlaps(serverPlans.assetIds, p.assetIds),
        lt(serverPlanApprovals.createdAt, p.createdAt),
        gt(serverPlanApprovals.createdAt, new Date(p.createdAt.getTime() - OPS_REJECTION_SHOWN_DAYS * 86_400_000)),
      ),
    )
    .orderBy(desc(serverPlanApprovals.createdAt))
    .limit(3)
  return rows.map((r) => ({ planId: r.planId, goal: r.plan.goal, goalTh: r.plan.goalTh, byName: r.byName, reason: r.reason ?? '', at: r.at.toISOString() }))
}

const SECOND_CHECK_MS = 5 * 60_000

export async function planView(db: Conn, me: Me, id: string, now = new Date()): Promise<ServerPlanView> {
  const p = await planRow(db, me, id)
  const approvals = await approvalsOf(db, p.id)
  const hostNames = await names(db, p.plan.targets)
  const persons = await personNames(db, [p.requestedBy, ...approvals.map((a) => a.personId)])
  const [site] = await db.select({ name: infraSites.name }).from(infraSites).where(eq(infraSites.id, p.siteId))
  const [run] = await db.select({ id: serverRuns.id }).from(serverRuns).where(eq(serverRuns.planId, p.id))
  const checks = p.dryRunJobId
    ? await db
        .select({ assetId: serverRunSteps.assetId, stepId: serverRunSteps.stepId, status: serverRunSteps.status, note: serverRunSteps.note, changed: serverRunSteps.changed })
        .from(serverRunSteps)
        .where(and(eq(serverRunSteps.jobId, p.dryRunJobId), eq(serverRunSteps.phase, 'check')))
        .orderBy(asc(serverRunSteps.id))
    : []
  const expired = (p.status === 'awaiting_approval' || p.status === 'approved') && !!p.expiresAt && p.expiresAt <= now
  const status = expired ? 'expired' : p.status
  const waiting = status === 'awaiting_approval' ? waitingFor(p, approvals) : []
  const requester = p.requestedBy === me.id
  const q = await approverRoles(db, me, p.plan)
  const mine = approvals.some((a) => a.personId === me.id && a.decision === 'approve' && a.planHash === p.planHash && a.dryRunHash === p.dryRunHash)
  const approver = approvals.some((a) => a.personId === me.id && a.decision !== 'reject')
  // 1.105.0 re-review R4: someone whose sign-in an administrator set within 7 days approves nothing yet.
  const waits = status === 'awaiting_approval' && p.plan.rule !== 'confirm'
  const own = p.plan.rule === 'one' && p.plan.requesterMayApprove
  // 1.126.0: an admin who asked for it may approve it alone while the setting is on; the 7 days hold for them too.
  const oneAdmin = me.isAdmin ? { on: await oneAdminApproval(db), never: await neverAlone(db, me, p.plan) } : null
  const mayAlone = waits && requester && !own && !!oneAdmin?.on && !oneAdmin.never
  const deciding = waits && (!requester || mayAlone)
  const blocked = !deciding
    ? null
    : (await credentialCooling(db, me.id))
      ? ('credential_cooling' as const)
      : p.plan.rule === 'one' && !requester && p.requestedBy && (await credentialSetBy(db, p.requestedBy, me.id))
        ? ('credential_set_by_you' as const)
        : null
  const cooling = !!blocked
  const eligible = (p.plan.rule === 'one' ? q.medium : q.high) && !cooling
  const open = ['checking', 'check_failed', 'awaiting_approval', 'approved'].includes(status)
  const ws = await windowState(db, p.plan.targets, now)
  const voided = status === 'approved' && !run && approvals.some((a) => a.alone) && ((await aloneVoid(db, approvals)) || !!(await neverAlone(db, me, p.plan)))
  const proposingOff = p.plan.origin?.kind === 'look' && !run && open && !(await proposingOn(db))
  const mayStart = status === 'approved' && !run && !voided && !proposingOff && (requester || approver || me.isAdmin)
  return {
    id: p.id,
    status: status as ServerPlanView['status'],
    requestedByName: p.requestedBy ? (persons.get(p.requestedBy) ?? null) : null,
    requestedById: p.requestedBy,
    siteName: site?.name ?? null,
    plan: p.plan,
    planHash: p.planHash,
    dryRunHash: p.dryRunHash,
    hosts: p.plan.batches.flatMap((b, i) => b.map((assetId) => ({ assetId, name: hostNames.get(assetId)?.name ?? assetId, environment: hostNames.get(assetId)?.environment ?? '', batch: i, canary: i === 0 }))),
    dryRun: p.plan.targets.map((assetId) => {
      const d = p.dryRun?.find((x) => x.assetId === assetId)
      return {
        assetId,
        outcome: (d?.outcome as ServerPlanView['dryRun'][number]['outcome']) ?? null,
        error: d?.error ?? null,
        steps: checks.filter((c) => c.assetId === assetId).map((c) => ({ stepId: c.stepId, status: c.status as never, note: c.note, changed: c.changed })),
      }
    }),
    approvals: approvals.map((a) => ({ personName: persons.get(a.personId) ?? null, decision: a.decision as 'confirm' | 'approve' | 'reject', reason: a.reason, at: a.createdAt.toISOString(), alone: a.alone })),
    waitingFor: waiting.map((w) => {
      const m = /^(owner|owner_or_admin):(.+)$/.exec(w)
      return m ? `${m[1]}:${hostNames.get(m[2]!)?.name ?? m[2]}` : w
    }),
    can: {
      confirm: status === 'awaiting_approval' && p.plan.rule === 'confirm' && requester && waiting.length > 0,
      approve: status === 'awaiting_approval' && p.plan.rule !== 'confirm' && eligible && !mine && !proposingOff && (!requester || own),
      approveAlone: mayAlone && !cooling && !proposingOff,
      reject: open && (requester || q.medium),
      start: mayStart,
      recheck: (requester || me.isAdmin) && !proposingOff && ['check_failed', 'expired'].includes(status),
      startUrgent: mayStart && ws.needed && !ws.open && (await mayStartUrgent(db, me, p.plan.targets)),
    },
    window: { needed: ws.needed, open: ws.open, nextOpen: iso(ws.nextOpen), closes: iso(ws.closes), missing: ws.missing },
    tooFew: waits ? await tooFew(db, p, approvals) : null,
    oneAdmin,
    aloneVoid: voided,
    earlierRejections: ['checking', 'awaiting_approval', 'approved'].includes(status) ? await earlierRejections(db, p) : [],
    serialsNeeded: p.plan.steps.filter((s) => s.kind === 'storage.format').length,
    approveBlocked: cooling && (p.plan.rule === 'one' ? q.medium : q.high) ? blocked : null,
    runId: run?.id ?? null,
    expiresAt: iso(p.expiresAt),
    createdAt: p.createdAt.toISOString(),
    error: p.error,
    production: [...(await productionWhy(db, p.plan.targets, now)).values()],
    // The check runs beside the dry run; one that never came back counts as not run.
    secondCheck: p.secondCheck?.state === 'running' && now.getTime() - p.createdAt.getTime() > SECOND_CHECK_MS ? { state: 'not_run', steps: [] } : p.secondCheck,
    proposingOff,
  }
}

export async function runRow(db: Conn, me: Me, id: string): Promise<{ run: RunRow; plan: PlanRow }> {
  const [run] = await db.select().from(serverRuns).where(eq(serverRuns.id, id))
  if (!run) throw notFound()
  const plan = await planRow(db, me, run.planId)
  return { run, plan }
}

export async function runView(db: Conn, me: Me, id: string): Promise<ServerRunView> {
  const { run, plan } = await runRow(db, me, id)
  const hosts = await db.select().from(serverRunHosts).where(eq(serverRunHosts.runId, run.id)).orderBy(asc(serverRunHosts.batch))
  const hostNames = await names(db, hosts.map((h) => h.assetId))
  const approvals = await approvalsOf(db, plan.id)
  const alone = approvals.find((a) => a.alone)
  const persons = await personNames(db, [run.startedBy, run.urgentBy, alone?.personId ?? null])
  const count = (s: string) => hosts.filter((h) => h.status === s).length
  const live = ['queued', 'running', 'pausing', 'paused', 'stopping'].includes(run.status)
  // Hosts in the plan's batch order.
  const order = plan.plan.batches.flat()
  hosts.sort((a, b) => order.indexOf(a.assetId) - order.indexOf(b.assetId))
  // Going on past the canary or a pause: the requester, the people who approved, admins (L3).
  const mayResume = me.isAdmin || plan.requestedBy === me.id || approvals.some((a) => a.personId === me.id && a.decision !== 'reject')
  return {
    id: run.id,
    planId: plan.id,
    status: run.status as ServerRunView['status'],
    goalTh: plan.plan.goalTh,
    goal: plan.plan.goal,
    risk: plan.plan.risk,
    batchIndex: run.batchIndex,
    batchCount: run.batchCount,
    hosts: hosts.map((h) => ({
      assetId: h.assetId,
      name: hostNames.get(h.assetId)?.name ?? h.assetId,
      batch: h.batch,
      canary: h.canary,
      status: h.status as never,
      outcome: (h.outcome as never) ?? null,
      error: h.error,
      currentStep: h.currentStep,
      startedAt: iso(h.startedAt),
      finishedAt: iso(h.finishedAt),
    })),
    counts: { ok: count('ok'), running: count('running'), waiting: count('waiting'), failed: count('failed') + count('skipped'), stopped: count('stopped') },
    startedByName: run.startedBy ? (persons.get(run.startedBy) ?? null) : null,
    summary: run.summary,
    summaryAt: iso(run.summaryAt),
    error: run.error,
    createdAt: run.createdAt.toISOString(),
    finishedAt: iso(run.finishedAt),
    can: {
      pause: run.status === 'running' || (run.status === 'queued' && !run.jobId),
      stop: live && run.status !== 'stopping',
      resume: mayResume && (run.status === 'paused' || run.status === 'pausing'),
      summarise: !live,
    },
    notBefore: run.status === 'queued' ? iso(run.notBefore) : null,
    urgent: run.urgentReason ? { byName: run.urgentBy ? (persons.get(run.urgentBy) ?? null) : null, reason: run.urgentReason } : null,
    approvedAlone: alone ? { byName: persons.get(alone.personId) ?? null, reason: alone.reason ?? '' } : null,
    space: await runSpace(db, plan, run.id),
  }
}

/** Promised by the dry run, taken by what really went, and by how much the free space grew (1.128.0). */
async function runSpace(db: Conn, plan: PlanRow, runId: string): Promise<ServerRunView['space']> {
  const steps = plan.plan.steps.filter((s) => REMOVE_KINDS.includes(s.kind) && !(s.kind === 'aside.finish' && s.params.action === 'restore'))
  if (!steps.length || !plan.dryRunJobId) return null
  const ids = steps.map((s) => s.id)
  const checks = await db.select({ stepId: serverRunSteps.stepId, expect: serverRunSteps.expect }).from(serverRunSteps).where(and(eq(serverRunSteps.jobId, plan.dryRunJobId), eq(serverRunSteps.phase, 'check'), inArray(serverRunSteps.stepId, ids)))
  const ran = (await db.select({ space: serverRunSteps.space }).from(serverRunSteps).where(and(eq(serverRunSteps.runId, runId), eq(serverRunSteps.phase, 'run'), inArray(serverRunSteps.stepId, ids)))).flatMap((r) => (r.space ? [r.space] : []))
  const only = new Set(steps.filter((s) => s.kind === 'remove.folder' && !s.params.now).map((s) => s.id))
  const seen = checks.flatMap((c) => (only.has(c.stepId) ? [] : (parseSeen(c.expect) ?? [])))
  const measured = ran.flatMap((s) => (s.before !== null && s.after !== null && !s.aside ? [s.after - s.before] : []))
  return {
    promised: seen.reduce((n, s) => n + seenBytes(s), 0),
    promisedAtMost: seen.some((s) => s.what === 'images' && s.items.some((i) => i.shared)),
    freed: ran.reduce((n, s) => n + s.freed, 0),
    measured: measured.length ? measured.reduce((a, b) => a + b, 0) : null,
    aside: ran.filter((s) => s.aside).length,
    skipped: ran.reduce((n, s) => n + s.skipped.length, 0),
  }
}

/** The per-host log of a run (or of a plan's dry run): every step, in order. */
export async function runLog(db: Conn, me: Me, opts: { runId?: string; planId?: string; assetId?: string }): Promise<RunLogEntry[]> {
  let where
  if (opts.runId) {
    const { run } = await runRow(db, me, opts.runId)
    where = eq(serverRunSteps.runId, run.id)
  } else if (opts.planId) {
    const p = await planRow(db, me, opts.planId)
    if (!p.dryRunJobId) return []
    where = eq(serverRunSteps.jobId, p.dryRunJobId)
  } else return []
  const rows = await db
    .select()
    .from(serverRunSteps)
    .where(opts.assetId ? and(where, eq(serverRunSteps.assetId, opts.assetId)) : where)
    .orderBy(asc(serverRunSteps.id))
    .limit(2000)
  const hostNames = await names(db, rows.map((r) => r.assetId))
  return rows.map((r) => ({
    seq: r.id,
    assetId: r.assetId,
    hostName: hostNames.get(r.assetId)?.name ?? r.assetId,
    stepId: r.stepId,
    kind: r.kind,
    phase: r.phase as RunLogEntry['phase'],
    status: r.status as RunLogEntry['status'],
    exitCode: r.exitCode,
    changed: r.changed,
    command: r.command,
    output: r.output,
    diff: r.diff,
    note: r.note,
    expect: r.expect,
    space: r.space,
    redacted: r.redactedAt !== null,
    startedAt: r.startedAt.toISOString(),
    endedAt: r.endedAt.toISOString(),
  }))
}

/** Plans that touched a host, newest first (the server page's history), for people who may see them. */
export async function hostPlans(db: Conn, me: Me, assetId: string, limit = 20): Promise<{ id: string; goalTh: string; status: string; risk: string; runId: string | null; runStatus: string | null; createdAt: string }[]> {
  const rows = await db
    .select({ p: serverPlans, runId: serverRuns.id, runStatus: serverRuns.status })
    .from(serverPlans)
    .leftJoin(serverRuns, eq(serverRuns.planId, serverPlans.id))
    .where(sql`${assetId}::uuid = any(${serverPlans.assetIds})`)
    .orderBy(desc(serverPlans.createdAt))
    .limit(limit)
  const out = []
  for (const r of rows) {
    if (!(await canSeePlan(db, me, r.p))) continue
    out.push({ id: r.p.id, goalTh: r.p.plan.goalTh, status: r.p.status, risk: r.p.risk, runId: r.runId, runStatus: r.runStatus, createdAt: r.p.createdAt.toISOString() })
  }
  return out
}

/** Recent plans `me` may see (the server operations list). */
export async function recentPlans(db: Conn, me: Me, limit = 50): Promise<{ id: string; goalTh: string; status: string; risk: string; hosts: number; requestedByName: string | null; runId: string | null; runStatus: string | null; createdAt: string }[]> {
  const rows = await db
    .select({ p: serverPlans, runId: serverRuns.id, runStatus: serverRuns.status, name: people.displayName })
    .from(serverPlans)
    .leftJoin(serverRuns, eq(serverRuns.planId, serverPlans.id))
    .leftJoin(people, eq(people.id, serverPlans.requestedBy))
    .orderBy(desc(serverPlans.createdAt))
    .limit(200)
  const out = []
  for (const r of rows) {
    if (out.length >= limit) break
    if (!(await canSeePlan(db, me, r.p))) continue
    out.push({ id: r.p.id, goalTh: r.p.plan.goalTh, status: r.p.status, risk: r.p.risk, hosts: r.p.assetIds.length, requestedByName: r.name, runId: r.runId, runStatus: r.runStatus, createdAt: r.p.createdAt.toISOString() })
  }
  return out
}

/** Approvals of a plan as rows (tests and the audit export). */
export async function planApprovalRows(db: Conn, planId: string) {
  return db.select().from(serverPlanApprovals).where(eq(serverPlanApprovals.planId, planId)).orderBy(asc(serverPlanApprovals.id))
}
