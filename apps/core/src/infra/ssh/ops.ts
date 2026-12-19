import { createHash, randomUUID } from 'node:crypto'
import {
  INFRA_SSH_OPS_RUNNER_VERSION,
  OPS_FACTS_MAX_AGE_MINUTES,
  OPS_OUTPUT_KEEP,
  OPS_PLAN_VALID_HOURS,
  OpsStepResult,
  ResolvedPlan,
  ServerPlanInput,
  canonicalJson,
  findSecret,
  olderVersion,
  planBatches,
  planProblems,
  planRisk,
  type ApprovePlanInput,
  type BundleHost,
  type Me,
  type OpsHostContext,
  type OpsHostResult,
  type OpsJob,
  type OpsProgressInput,
  type PlanProblem,
  type ReportSshJobInput,
} from '@yoda/shared'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { HttpError, forbidden, invalidState, notFound } from '../../auth/plugin.js'
import type { Db, Tx } from '../../db/client.js'
import {
  infraAssets,
  infraCredentials,
  infraHostFacts,
  infraSshHosts,
  infraSshJobs,
  people,
  serverPlanApprovals,
  serverPlans,
  serverRunHosts,
  serverRunSteps,
  serverRuns,
} from '../../db/schema.js'
import type { RunnerCtx } from '../../runners/claims.js'
import { meFromPerson } from '../../runners/records.js'
import { runWork, type WorkCtx, type WorkDeps } from '../../work/context.js'
import { canManageCredentials, cannotOperate, normalizeTags, opsAudit, rolesOn } from './access.js'
import { markHostKeyChanged, sshHostViews } from './hosts.js'

/**
 * Server operations phase 2 (docs/design/2026-12-19-infra-ssh-operations.md §7–§9, O4–O11): a plan of typed steps,
 * its dry run on the infra runner, approvals bound to the plan hash and the dry-run hash, and a run in batches (a
 * canary, then 25% at most 5, stop on first failure) with a per-host log. Core never opens a credential: jobs go
 * through the phase 1 bundles (seals for the runner's own key, pinned host keys, scope and password targets checked);
 * the runner renders every step from the catalogue and masks every byte before it leaves.
 *
 * Phase 2 runs on non-production hosts only (dev, test, preview); production and shared hosts come with phase 3
 * (two approvers and a change window, the lock-out guard).
 */

type Conn = Db | Tx
type PlanRow = typeof serverPlans.$inferSelect
type RunRow = typeof serverRuns.$inferSelect
type JobRow = typeof infraSshJobs.$inferSelect

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
export const planHashOf = (plan: ResolvedPlan) => sha256(canonicalJson(plan))

const refused = (reason: string, problems: PlanProblem[] = []) => new HttpError(422, { error: 'plan_refused', reason, problems })
const PHASE_2_ENVIRONMENTS = ['dev', 'test', 'preview']

// ---------------------------------------------------------------------------------------------------------------
// Hosts: what the rules need to know
// ---------------------------------------------------------------------------------------------------------------

type HostInfo = OpsHostContext & {
  name: string
  siteId: string | null
  tags: string[]
  state: string
  noAi: boolean
  ready: boolean
  blockers: string[]
  canRoot: boolean
  factsAt: Date | null
}

/** The targets as the risk rules and the host checks see them. */
export async function hostInfo(db: Conn, me: Me, assetIds: string[]): Promise<Map<string, HostInfo>> {
  const out = new Map<string, HostInfo>()
  if (!assetIds.length) return out
  const assets = await db.select().from(infraAssets).where(inArray(infraAssets.id, assetIds))
  const ssh = await db.select().from(infraSshHosts).where(inArray(infraSshHosts.assetId, assetIds))
  const creds = ssh.some((h) => h.credentialId)
    ? await db.select().from(infraCredentials).where(inArray(infraCredentials.id, ssh.map((h) => h.credentialId).filter((x): x is string => !!x)))
    : []
  const roles = await rolesOn(db, me, assetIds)
  const views = await sshHostViews(db, me, assetIds)
  const ran = await db
    .select({ assetId: serverRunHosts.assetId })
    .from(serverRunHosts)
    .where(and(inArray(serverRunHosts.assetId, assetIds), eq(serverRunHosts.status, 'ok')))
  const facts = await db
    .select({ assetId: infraHostFacts.assetId, at: sql<Date>`max(${infraHostFacts.observedAt})`.mapWith((v) => new Date(v)) })
    .from(infraHostFacts)
    .where(inArray(infraHostFacts.assetId, assetIds))
    .groupBy(infraHostFacts.assetId)
  for (const a of assets) {
    const h = ssh.find((x) => x.assetId === a.id)
    const c = h?.credentialId ? creds.find((x) => x.id === h.credentialId) : undefined
    const v = views.get(a.id)
    out.set(a.id, {
      assetId: a.id,
      name: a.name,
      environment: a.environment,
      shared: roles.get(a.id)?.shared ?? true,
      holdsPatientData: a.holdsPatientData,
      firstRun: !ran.some((r) => r.assetId === a.id),
      siteId: h?.siteId ?? null,
      tags: normalizeTags(h?.tags),
      state: a.state,
      noAi: a.noAi,
      ready: !!v?.ready,
      blockers: v ? v.blockers : ['no_access_settings'],
      canRoot: !!c && (c.loginUser === 'root' || c.sudoMode === 'root' || c.sudoMode === 'nopasswd' || c.sudoMode === 'password'),
      factsAt: facts.find((f) => f.assetId === a.id)?.at ?? null,
    })
  }
  return out
}

const clusterTag = (tags: string[]) => tags.find((t) => t.startsWith('cluster:')) ?? null

/** Does a plan step need root (every phase 2 step does, except a free command run as the login)? */
const needsRoot = (plan: ServerPlanInput) => plan.steps.some((s) => s.kind !== 'command' || s.params.asRoot)

/**
 * Every reason a plan cannot be proposed for `me` (empty when it can): the catalogue's own rules, then the hosts
 * (allowed to operate, ready, one site, phase 2 environments, root, fresh facts, reboot tags).
 */
export async function planRefusals(db: Conn, me: Me, plan: ServerPlanInput, now = new Date()): Promise<{ problems: PlanProblem[]; hosts: Map<string, HostInfo> }> {
  const problems: (PlanProblem & { assetId?: string })[] = [...planProblems(plan)]
  const hosts = await hostInfo(db, me, plan.targets)
  const notAllowed = new Set(await cannotOperate(db, me, plan.targets))
  const sites = new Set<string>()
  const reboots = plan.steps.filter((s) => s.kind === 'reboot')
  for (const id of plan.targets) {
    const h = hosts.get(id)
    if (!h || h.state !== 'active') {
      problems.push({ reason: 'host_not_found', detail: id })
      continue
    }
    if (notAllowed.has(id)) problems.push({ reason: 'not_allowed', detail: h.name })
    if (h.environment === 'prod' || h.environment === 'shared' || h.shared) problems.push({ reason: 'production_or_shared_phase_3', detail: h.name })
    else if (!PHASE_2_ENVIRONMENTS.includes(h.environment)) problems.push({ reason: 'environment_not_allowed', detail: h.name })
    if (!h.siteId) problems.push({ reason: 'no_access_settings', detail: h.name })
    else sites.add(h.siteId)
    if (!h.ready) problems.push({ reason: 'host_not_ready', detail: `${h.name}: ${h.blockers.join(', ')}` })
    else if (needsRoot(plan) && !h.canRoot) problems.push({ reason: 'no_root', detail: h.name })
    if (!h.factsAt || now.getTime() - h.factsAt.getTime() > OPS_FACTS_MAX_AGE_MINUTES * 60_000) problems.push({ reason: 'facts_stale', detail: h.name })
    for (const r of reboots) if ((!r.hosts || r.hosts.includes(id)) && h.tags.includes('no-auto-reboot')) problems.push({ reason: 'no_auto_reboot', stepId: r.id, detail: h.name })
  }
  if (sites.size > 1) problems.push({ reason: 'several_sites' })
  return { problems, hosts }
}

/** The plan as it is hashed, approved and sent: the input plus the batches, the risks and the approval rule. */
export function resolvePlan(planId: string, siteId: string, plan: ServerPlanInput, hosts: Map<string, HostInfo>): ResolvedPlan {
  const ctx = plan.targets.map((id) => hosts.get(id)!).filter(Boolean)
  const risk = planRisk(plan, ctx)
  return ResolvedPlan.parse({
    planId,
    goal: plan.goal,
    goalTh: plan.goalTh,
    siteId,
    targets: plan.targets,
    batches: planBatches(plan.targets, plan.canary, (id) => clusterTag(hosts.get(id)?.tags ?? [])),
    pauseBetween: plan.pauseBetween,
    steps: plan.steps,
    verify: plan.verify,
    expectedDowntime: plan.expectedDowntime,
    notes: plan.notes,
    unsure: plan.unsure,
    risk: risk.risk,
    stepRisks: risk.steps,
    rule: risk.rule,
    requesterMayApprove: risk.requesterMayApprove,
    ownerNeededFor: risk.ownerNeededFor,
    blastRadiusAck: risk.blastRadiusAck,
  })
}

// ---------------------------------------------------------------------------------------------------------------
// Propose (and the dry run it starts)
// ---------------------------------------------------------------------------------------------------------------

/**
 * A new plan (§7.1 step 3): checked, resolved and hashed, then its dry run is queued on the site's infra runner.
 * Returns the plan id. 422 `plan_refused` with the problems otherwise.
 */
export async function proposePlan(ctx: WorkCtx, me: Me, raw: unknown, opts: { conversationId?: string | null; now?: Date } = {}): Promise<string> {
  if (!me.isStaff) throw forbidden()
  const parsed = ServerPlanInput.safeParse(raw)
  if (!parsed.success) throw refused('bad_plan', parsed.error.issues.slice(0, 10).map((i) => ({ reason: 'schema', detail: `${i.path.join('.')}: ${i.message}`.slice(0, 200) })))
  const plan = parsed.data
  const { problems, hosts } = await planRefusals(ctx.tx, me, plan, opts.now)
  if (problems.length) throw refused(problems[0]!.reason, problems)
  const busy = await busyHosts(ctx.tx, plan.targets)
  if (busy.length) throw refused('host_busy', busy.map((id) => ({ reason: 'host_busy', detail: hosts.get(id)?.name ?? id })))
  const id = randomUUID()
  const siteId = hosts.get(plan.targets[0]!)!.siteId!
  const resolved = resolvePlan(id, siteId, plan, hosts)
  const planHash = planHashOf(resolved)
  await ctx.tx.insert(serverPlans).values({ id, siteId, requestedBy: me.id, conversationId: opts.conversationId ?? null, status: 'checking', plan: resolved, planHash, risk: resolved.risk, assetIds: plan.targets })
  const [job] = await ctx.tx
    .insert(infraSshJobs)
    .values({ kind: 'ops_check', siteId, requestedBy: me.id, assetIds: plan.targets, payload: { planId: id }, conversationId: opts.conversationId ?? null })
    .returning({ id: infraSshJobs.id })
  await ctx.tx.update(serverPlans).set({ dryRunJobId: job!.id }).where(eq(serverPlans.id, id))
  await opsAudit(ctx.tx, {
    actorId: me.id,
    actorKind: 'person',
    siteId,
    jobId: job!.id,
    action: 'infra.ops.plan.proposed',
    summary: `เสนอแผน "${resolved.goalTh.slice(0, 120)}" ${plan.targets.length} เครื่อง ${resolved.steps.length} ขั้นตอน ความเสี่ยง ${resolved.risk}`,
    payload: { planId: id, planHash, risk: resolved.risk, rule: resolved.rule, steps: resolved.steps.map((s) => s.kind), assetIds: plan.targets },
  })
  return id
}

/** Hosts with a plan being checked or approved, or a run under way (one plan at a time per host). */
async function busyHosts(db: Conn, ids: string[]): Promise<string[]> {
  const live = await db.select({ assetIds: serverPlans.assetIds }).from(serverPlans).where(inArray(serverPlans.status, ['checking', 'approved', 'running']))
  const taken = new Set(live.flatMap((l) => l.assetIds))
  return ids.filter((i) => taken.has(i))
}

/** A plan whose dry run failed (or expired): the same plan checked again, as a new plan the requester asks for. */
export async function recheckPlan(ctx: WorkCtx, me: Me, planId: string): Promise<string> {
  const [p] = await ctx.tx.select().from(serverPlans).where(eq(serverPlans.id, planId)).for('update')
  if (!p) throw notFound()
  if (p.requestedBy !== me.id && !me.isAdmin) throw forbidden()
  if (!['check_failed', 'expired', 'rejected'].includes(p.status)) throw invalidState('plan_not_recheckable')
  const { plan } = p
  const input: ServerPlanInput = {
    goal: plan.goal,
    goalTh: plan.goalTh,
    targets: plan.targets,
    canary: plan.batches[0]?.[0],
    pauseBetween: plan.pauseBetween,
    steps: plan.steps,
    verify: plan.verify,
    expectedDowntime: plan.expectedDowntime,
    notes: plan.notes,
    unsure: plan.unsure,
  }
  await ctx.tx.update(serverPlans).set({ status: p.status === 'rejected' ? 'rejected' : 'cancelled', updatedAt: new Date() }).where(eq(serverPlans.id, planId))
  return proposePlan(ctx, me, input, { conversationId: p.conversationId })
}

// ---------------------------------------------------------------------------------------------------------------
// Approvals (§9, O4, O7)
// ---------------------------------------------------------------------------------------------------------------

type Approval = typeof serverPlanApprovals.$inferSelect

/** What qualifies `me` to approve this plan: roles on every target (`OWNER:<id>` per host they own), or admin. */
export async function approverRoles(db: Conn, me: Me, plan: ResolvedPlan): Promise<{ roles: string[]; medium: boolean; high: boolean }> {
  if (!me.isStaff) return { roles: [], medium: false, high: false }
  const per = await rolesOn(db, me, plan.targets)
  const roles = new Set<string>()
  if (me.isAdmin) roles.add('admin')
  let medium = true
  let high = true
  for (const id of plan.targets) {
    const r = per.get(id)?.owns ?? new Set<string>()
    for (const x of r) if (['DEV', 'OPS', 'PM'].includes(x)) roles.add(x)
    if (r.has('OWNER')) roles.add(`OWNER:${id}`)
    if (!me.isAdmin && !['DEV', 'OPS', 'PM', 'OWNER'].some((x) => r.has(x))) medium = false
    if (!me.isAdmin && !['OPS', 'PM', 'OWNER'].some((x) => r.has(x))) high = false
  }
  return { roles: [...roles].sort(), medium, high }
}

/** Who the plan still waits for (empty: approved). Only approvals of the current plan and dry-run hashes count. */
export function waitingFor(p: Pick<PlanRow, 'plan' | 'planHash' | 'dryRunHash' | 'requestedBy'>, approvals: Pick<Approval, 'personId' | 'decision' | 'planHash' | 'dryRunHash' | 'roles'>[]): string[] {
  const valid = approvals.filter((a) => a.planHash === p.planHash && a.dryRunHash === p.dryRunHash)
  if (valid.some((a) => a.decision === 'reject')) return ['rejected']
  const { plan } = p
  if (plan.rule === 'confirm') return valid.some((a) => a.decision === 'confirm' && a.personId === p.requestedBy) ? [] : ['requester_confirm']
  const approvers = valid.filter((a) => a.decision === 'approve')
  const people = [...new Set(approvers.map((a) => a.personId))]
  const out: string[] = []
  const need = plan.rule === 'two' ? 2 : 1
  if (people.length < need) out.push(`approvers:${need - people.length}`)
  if (plan.rule === 'two') {
    // An OPS or PM of the project (or an admin) among the two (§9).
    if (!approvers.some((a) => a.roles.some((r) => r === 'OPS' || r === 'PM' || r === 'admin'))) out.push('ops_or_pm')
    // Patient-data hosts: their own owner, never an admin instead (O15).
    for (const id of plan.ownerNeededFor) if (!approvers.some((a) => a.roles.includes(`OWNER:${id}`))) out.push(`owner:${id}`)
  }
  return out
}

export async function approvalsOf(db: Conn, planId: string): Promise<Approval[]> {
  return db.select().from(serverPlanApprovals).where(eq(serverPlanApprovals.planId, planId)).orderBy(serverPlanApprovals.id)
}

/** A plan past its validity is expired (approvals and the start must come within 24 hours of the dry run). */
async function expireIfDue(ctx: WorkCtx, p: PlanRow, now: Date): Promise<PlanRow> {
  if ((p.status === 'awaiting_approval' || p.status === 'approved') && p.expiresAt && p.expiresAt <= now) {
    await ctx.tx.update(serverPlans).set({ status: 'expired', updatedAt: now }).where(eq(serverPlans.id, p.id))
    await opsAudit(ctx.tx, { actorId: null, actorKind: 'system', siteId: p.siteId, action: 'infra.ops.plan.expired', summary: `แผนหมดอายุ (${OPS_PLAN_VALID_HOURS} ชม. หลังทดลองรัน)`, payload: { planId: p.id } })
    return { ...p, status: 'expired' }
  }
  return p
}

/**
 * Confirm (low: the requester's one click), approve (medium: one approver; high: two, neither the requester) or the
 * requester's own approval on dev (O7). The person must send the plan and dry-run hashes they saw (409 otherwise).
 */
export async function approvePlan(ctx: WorkCtx, me: Me, planId: string, input: ApprovePlanInput, now = new Date()): Promise<{ status: string; waitingFor: string[] }> {
  const [row] = await ctx.tx.select().from(serverPlans).where(eq(serverPlans.id, planId)).for('update')
  if (!row || !me.isStaff) throw notFound()
  const p = await expireIfDue(ctx, row, now)
  if (p.status !== 'awaiting_approval') throw invalidState(p.status === 'expired' ? 'plan_expired' : 'plan_not_awaiting_approval')
  if (input.planHash !== p.planHash || input.dryRunHash !== p.dryRunHash) throw new HttpError(409, { error: 'conflict', reason: 'plan_changed' })
  const approvals = await approvalsOf(ctx.tx, planId)
  const { plan } = p
  const requester = p.requestedBy === me.id
  let decision: 'confirm' | 'approve'
  let roles: string[]
  if (plan.rule === 'confirm') {
    if (!requester) throw new HttpError(403, { error: 'forbidden', reason: 'requester_confirms' })
    if ((await cannotOperate(ctx.tx, me, plan.targets)).length) throw forbidden()
    decision = 'confirm'
    roles = ['requester']
  } else {
    const q = await approverRoles(ctx.tx, me, plan)
    if (requester && !(plan.rule === 'one' && plan.requesterMayApprove)) throw new HttpError(403, { error: 'forbidden', reason: 'requester_may_not_approve' })
    if (plan.rule === 'one' ? !q.medium : !q.high) throw new HttpError(403, { error: 'forbidden', reason: 'not_an_approver' })
    if (approvals.some((a) => a.personId === me.id && a.decision === 'approve' && a.planHash === p.planHash && a.dryRunHash === p.dryRunHash)) throw invalidState('already_approved')
    if (plan.blastRadiusAck && !input.blastRadiusAck) throw new HttpError(422, { error: 'bad_request', reason: 'blast_radius_ack_required' })
    decision = 'approve'
    roles = requester ? [...q.roles, 'requester'] : q.roles
  }
  const [a] = await ctx.tx
    .insert(serverPlanApprovals)
    .values({ planId, personId: me.id, decision, planHash: p.planHash, dryRunHash: p.dryRunHash, roles, blastRadiusAck: input.blastRadiusAck })
    .returning()
  const waiting = waitingFor(p, [...approvals, a!])
  const status = waiting.length ? 'awaiting_approval' : 'approved'
  if (status === 'approved') await ctx.tx.update(serverPlans).set({ status, updatedAt: now }).where(eq(serverPlans.id, planId))
  await opsAudit(ctx.tx, {
    actorId: me.id,
    actorKind: 'person',
    siteId: p.siteId,
    action: decision === 'confirm' ? 'infra.ops.plan.confirmed' : 'infra.ops.plan.approved',
    summary: `${decision === 'confirm' ? 'ยืนยัน' : 'อนุมัติ'}แผน "${plan.goalTh.slice(0, 100)}" (${roles.join(', ')})${waiting.length ? ` ยังรอ ${waiting.join(', ')}` : ' ครบแล้ว'}`,
    payload: { planId, planHash: p.planHash, dryRunHash: p.dryRunHash, roles, blastRadiusAck: input.blastRadiusAck },
  })
  return { status, waitingFor: waiting }
}

/** Reject (an approver) or withdraw (the requester): the plan ends; a new plan starts over. */
export async function rejectPlan(ctx: WorkCtx, me: Me, planId: string, reason: string): Promise<void> {
  const [p] = await ctx.tx.select().from(serverPlans).where(eq(serverPlans.id, planId)).for('update')
  if (!p || !me.isStaff) throw notFound()
  if (!['checking', 'check_failed', 'awaiting_approval', 'approved'].includes(p.status)) throw invalidState('plan_not_open')
  const requester = p.requestedBy === me.id
  if (!requester) {
    const q = await approverRoles(ctx.tx, me, p.plan)
    if (!q.medium) throw new HttpError(403, { error: 'forbidden', reason: 'not_an_approver' })
  }
  await ctx.tx.insert(serverPlanApprovals).values({ planId, personId: me.id, decision: 'reject', planHash: p.planHash, dryRunHash: p.dryRunHash, roles: requester ? ['requester'] : [], reason: reason.slice(0, 1000) })
  await ctx.tx.update(serverPlans).set({ status: 'rejected', updatedAt: new Date() }).where(eq(serverPlans.id, planId))
  if (p.status === 'checking' && p.dryRunJobId) await ctx.tx.update(infraSshJobs).set({ status: 'cancelled', error: 'plan_rejected', finishedAt: new Date() }).where(and(eq(infraSshJobs.id, p.dryRunJobId), inArray(infraSshJobs.status, ['queued', 'running'])))
  await opsAudit(ctx.tx, { actorId: me.id, actorKind: 'person', siteId: p.siteId, action: 'infra.ops.plan.rejected', summary: `${requester ? 'ถอน' : 'ไม่อนุมัติ'}แผน "${p.plan.goalTh.slice(0, 100)}": ${reason.slice(0, 200)}`, payload: { planId } })
}

// ---------------------------------------------------------------------------------------------------------------
// Runs (§8.2): canary, then batches; stop on first failure; pause, continue, stop
// ---------------------------------------------------------------------------------------------------------------

/** Start an approved plan: the requester, an approver or an admin. Queues the canary batch. */
export async function startRun(ctx: WorkCtx, me: Me, planId: string, now = new Date()): Promise<string> {
  const [row] = await ctx.tx.select().from(serverPlans).where(eq(serverPlans.id, planId)).for('update')
  if (!row || !me.isStaff) throw notFound()
  const p = await expireIfDue(ctx, row, now)
  if (p.status !== 'approved') throw invalidState(p.status === 'expired' ? 'plan_expired' : 'plan_not_approved')
  const approvals = await approvalsOf(ctx.tx, planId)
  // Defence in depth: the approvals must still cover this exact plan and dry run.
  if (waitingFor(p, approvals).length || planHashOf(p.plan) !== p.planHash) throw invalidState('plan_not_approved')
  const approver = approvals.some((a) => a.personId === me.id && a.decision !== 'reject')
  if (p.requestedBy !== me.id && !approver && !me.isAdmin) throw forbidden()
  if ((await cannotOperate(ctx.tx, me, p.plan.targets)).length && !approver) throw forbidden()
  const [run] = await ctx.tx.insert(serverRuns).values({ planId, status: 'running', startedBy: me.id, batchIndex: 0, batchCount: p.plan.batches.length }).returning()
  await ctx.tx.insert(serverRunHosts).values(p.plan.batches.flatMap((b, i) => b.map((assetId) => ({ runId: run!.id, assetId, batch: i, canary: i === 0 }))))
  await ctx.tx.update(serverPlans).set({ status: 'running', updatedAt: now }).where(eq(serverPlans.id, planId))
  await queueBatch(ctx, p, run!, 0)
  await opsAudit(ctx.tx, {
    actorId: me.id,
    actorKind: 'person',
    siteId: p.siteId,
    action: 'infra.ops.run.started',
    summary: `เริ่มรันแผน "${p.plan.goalTh.slice(0, 100)}" ${p.plan.targets.length} เครื่อง ${p.plan.batches.length} ชุด`,
    payload: { planId, runId: run!.id, planHash: p.planHash },
  })
  return run!.id
}

async function queueBatch(ctx: WorkCtx, p: PlanRow, run: RunRow, batch: number): Promise<void> {
  const assetIds = p.plan.batches[batch] ?? []
  const [job] = await ctx.tx
    .insert(infraSshJobs)
    .values({ kind: 'ops_run', siteId: p.siteId, requestedBy: p.requestedBy, assetIds, payload: { planId: p.id, runId: run.id, batch }, conversationId: p.conversationId })
    .returning({ id: infraSshJobs.id })
  await ctx.tx.update(serverRuns).set({ batchIndex: batch, jobId: job!.id, status: 'running' }).where(eq(serverRuns.id, run.id))
  await opsAudit(ctx.tx, { actorId: ctx.actorId, actorKind: ctx.actorKind === 'person' ? 'person' : 'system', siteId: p.siteId, jobId: job!.id, action: 'infra.ops.run.batch', summary: `ชุดที่ ${batch + 1}/${p.plan.batches.length}${batch === 0 ? ' (นำร่อง)' : ''}: ${assetIds.length} เครื่อง`, payload: { runId: run.id, batch, assetIds } })
}

/** Who may pause, continue or stop a run: whoever may operate its hosts, its requester, approvers and admins. */
async function mayControl(db: Conn, me: Me, p: PlanRow): Promise<boolean> {
  if (!me.isStaff) return false
  if (me.isAdmin || p.requestedBy === me.id || (await canManageCredentials(db, me))) return true
  if ((await approvalsOf(db, p.id)).some((a) => a.personId === me.id)) return true
  return (await cannotOperate(db, me, p.plan.targets)).length < p.plan.targets.length
}

async function runAndPlan(ctx: WorkCtx, runId: string): Promise<{ run: RunRow; plan: PlanRow }> {
  const [run] = await ctx.tx.select().from(serverRuns).where(eq(serverRuns.id, runId)).for('update')
  if (!run) throw notFound()
  const [plan] = await ctx.tx.select().from(serverPlans).where(eq(serverPlans.id, run.planId))
  return { run, plan: plan! }
}

/** "หยุดชั่วคราว": finish the current batch, start no new one until someone continues. */
export async function pauseRun(ctx: WorkCtx, me: Me, runId: string): Promise<void> {
  const { run, plan } = await runAndPlan(ctx, runId)
  if (!(await mayControl(ctx.tx, me, plan))) throw notFound()
  if (run.status !== 'running') throw invalidState('run_not_running')
  await ctx.tx.update(serverRuns).set({ status: 'pausing' }).where(eq(serverRuns.id, runId))
  await opsAudit(ctx.tx, { actorId: me.id, actorKind: 'person', siteId: plan.siteId, action: 'infra.ops.run.paused', summary: 'หยุดชั่วคราวหลังจบชุดนี้', payload: { runId } })
}

/** "ไปต่อ": the next batch (after the canary, or a pause). */
export async function resumeRun(ctx: WorkCtx, me: Me, runId: string): Promise<void> {
  const { run, plan } = await runAndPlan(ctx, runId)
  if (!(await mayControl(ctx.tx, me, plan))) throw notFound()
  if (run.status === 'pausing') {
    await ctx.tx.update(serverRuns).set({ status: 'running' }).where(eq(serverRuns.id, runId))
    return
  }
  if (run.status !== 'paused') throw invalidState('run_not_paused')
  await queueBatch(ctx, plan, run, run.batchIndex + 1)
  await opsAudit(ctx.tx, { actorId: me.id, actorKind: 'person', siteId: plan.siteId, action: 'infra.ops.run.resumed', summary: `ไปต่อชุดที่ ${run.batchIndex + 2}`, payload: { runId } })
}

/** "หยุด": each host finishes its current step, nothing new starts; a queued batch is cancelled at once. */
export async function stopRun(ctx: WorkCtx, me: Me, runId: string): Promise<void> {
  const { run, plan } = await runAndPlan(ctx, runId)
  if (!(await mayControl(ctx.tx, me, plan))) throw notFound()
  if (!['queued', 'running', 'pausing', 'paused'].includes(run.status)) throw invalidState('run_not_running')
  await opsAudit(ctx.tx, { actorId: me.id, actorKind: 'person', siteId: plan.siteId, action: 'infra.ops.run.stopped', summary: 'สั่งหยุดการรัน', payload: { runId } })
  const [job] = run.jobId ? await ctx.tx.select().from(infraSshJobs).where(eq(infraSshJobs.id, run.jobId)).for('update') : []
  if (job?.status === 'running') {
    await ctx.tx.update(serverRuns).set({ status: 'stopping' }).where(eq(serverRuns.id, runId))
    return
  }
  if (job?.status === 'queued') await ctx.tx.update(infraSshJobs).set({ status: 'cancelled', error: 'stopped', finishedAt: new Date() }).where(eq(infraSshJobs.id, job.id))
  await finishRun(ctx, run, plan, 'stopped', 'stopped_by_person')
}

/** The run ends: hosts not reached are skipped, the plan is finished, the summary and a fact refresh are queued. */
async function finishRun(ctx: WorkCtx, run: RunRow, plan: PlanRow, status: 'done' | 'failed' | 'stopped', error: string | null): Promise<void> {
  const now = new Date()
  await ctx.tx.update(serverRunHosts).set({ status: status === 'stopped' ? 'stopped' : 'skipped', finishedAt: now, currentStep: null }).where(and(eq(serverRunHosts.runId, run.id), eq(serverRunHosts.status, 'waiting')))
  await ctx.tx.update(serverRunHosts).set({ status: 'stopped', finishedAt: now, currentStep: null }).where(and(eq(serverRunHosts.runId, run.id), eq(serverRunHosts.status, 'running')))
  await ctx.tx.update(serverRuns).set({ status, error, finishedAt: now }).where(eq(serverRuns.id, run.id))
  await ctx.tx.update(serverPlans).set({ status: 'finished', updatedAt: now }).where(eq(serverPlans.id, plan.id))
  const hosts = await ctx.tx.select().from(serverRunHosts).where(eq(serverRunHosts.runId, run.id))
  const n = (s: string) => hosts.filter((h) => h.status === s).length
  await opsAudit(ctx.tx, {
    actorId: null,
    actorKind: 'system',
    siteId: plan.siteId,
    action: 'infra.ops.run.finished',
    summary: `จบการรัน (${status}): สำเร็จ ${n('ok')} ล้มเหลว ${n('failed')} หยุด ${n('stopped')} ข้าม ${n('skipped')}${error ? ` (${error})` : ''}`,
    payload: { runId: run.id, status, error },
  })
  ctx.jobs.push({ name: 'infra-ops-summary', id: run.id })
  // §7.1 step 8: the profiles of the hosts that ran are read again (read only, as the person who asked).
  const touched = hosts.filter((h) => h.status === 'ok' || h.status === 'failed').map((h) => h.assetId)
  const [who] = plan.requestedBy ? await ctx.tx.select().from(people).where(eq(people.id, plan.requestedBy)) : []
  if (touched.length && who) {
    const me = meFromPerson(who)
    const refusedIds = new Set(await cannotOperate(ctx.tx, me, touched))
    const ids = touched.filter((id) => !refusedIds.has(id))
    if (ids.length) {
      await ctx.tx.insert(infraSshJobs).values({ kind: 'facts', siteId: plan.siteId, requestedBy: who.id, assetIds: ids, sets: ['system', 'packages', 'services'], conversationId: plan.conversationId })
      await opsAudit(ctx.tx, { actorId: null, actorKind: 'system', siteId: plan.siteId, action: 'infra.facts.requested', summary: `สำรวจใหม่หลังการรัน ${ids.length} เครื่อง`, payload: { runId: run.id, assetIds: ids } })
    }
  }
}

/** After a batch: stop on first failure, pause after the canary (unless all low) or when the plan asks, or go on. */
async function advance(ctx: WorkCtx, run: RunRow, plan: PlanRow): Promise<void> {
  const batch = await ctx.tx.select().from(serverRunHosts).where(and(eq(serverRunHosts.runId, run.id), eq(serverRunHosts.batch, run.batchIndex)))
  if (run.status === 'stopping') return finishRun(ctx, run, plan, 'stopped', 'stopped_by_person')
  if (batch.some((h) => h.status !== 'ok')) return finishRun(ctx, run, plan, 'failed', 'stopped_on_failure')
  if (run.batchIndex + 1 >= run.batchCount) return finishRun(ctx, run, plan, 'done', null)
  const pauseAfterCanary = run.batchIndex === 0 && plan.plan.risk !== 'low'
  if (run.status === 'pausing' || pauseAfterCanary || plan.plan.pauseBetween === 'ask') {
    await ctx.tx.update(serverRuns).set({ status: 'paused', jobId: null }).where(eq(serverRuns.id, run.id))
    await opsAudit(ctx.tx, { actorId: null, actorKind: 'system', siteId: plan.siteId, action: 'infra.ops.run.paused', summary: `รอคนกด "ไปต่อ" หลังชุดที่ ${run.batchIndex + 1}${pauseAfterCanary ? ' (นำร่อง)' : ''}`, payload: { runId: run.id } })
    return
  }
  await queueBatch(ctx, plan, run, run.batchIndex + 1)
}

// ---------------------------------------------------------------------------------------------------------------
// The runner side: building ops jobs, progress, reports
// ---------------------------------------------------------------------------------------------------------------

export const isOpsKind = (kind: string): kind is 'ops_check' | 'ops_run' => kind === 'ops_check' || kind === 'ops_run'

/** The plan of an ops job, when it may still run (`null`: nothing to do). */
async function jobPlan(tx: Conn, job: JobRow): Promise<{ plan: PlanRow; run: RunRow | null } | null> {
  const [plan] = await tx.select().from(serverPlans).where(eq(serverPlans.id, String(job.payload.planId)))
  if (!plan || planHashOf(ResolvedPlan.parse(plan.plan)) !== plan.planHash) return null
  if (job.kind === 'ops_check') return plan.status === 'checking' && plan.dryRunJobId === job.id ? { plan, run: null } : null
  const [run] = await tx.select().from(serverRuns).where(eq(serverRuns.id, String(job.payload.runId)))
  if (!run || run.jobId !== job.id || !['running', 'pausing'].includes(run.status) || plan.status !== 'running') return null
  if (waitingFor(plan, await approvalsOf(tx, plan.id)).length) return null
  return { plan, run }
}

/**
 * Builds an ops job for this runner from the phase 1 bundle (the same host, pin, scope and password checks), or says
 * `later` (an older runner of the site leaves it to a newer one) or `nothing`.
 */
export async function buildOpsJob(
  tx: Conn,
  rc: RunnerCtx,
  job: JobRow,
  bundle: (job: JobRow, requester: Me | null) => Promise<{ hosts: BundleHost[]; skipped: { assetId: string; outcome: string }[] }>,
): Promise<OpsJob | 'later' | 'nothing'> {
  if (!rc.runner.version || olderVersion(rc.runner.version, INFRA_SSH_OPS_RUNNER_VERSION)) return 'later'
  const found = await jobPlan(tx, job)
  if (!found) return 'nothing'
  const [who] = found.plan.requestedBy ? await tx.select().from(people).where(eq(people.id, found.plan.requestedBy)) : []
  const built = await bundle(job, who ? meFromPerson(who) : null)
  const hosts: BundleHost[] = []
  const skipped = built.skipped.map((s) => ({ assetId: s.assetId, outcome: s.outcome as OpsHostResult['outcome'] }))
  for (const h of built.hosts) {
    // Every phase 2 step but a free command as the login needs root; the runner refuses too.
    if (h.sudoMode === 'none' && h.login.loginUser !== 'root') skipped.push({ assetId: h.assetId, outcome: 'no_root' })
    else if (h.sudoMode === 'password' && !h.sudo) skipped.push({ assetId: h.assetId, outcome: 'no_root' })
    else hosts.push(h)
  }
  if (!hosts.length) return 'nothing'
  const plan = ResolvedPlan.parse(found.plan.plan)
  return job.kind === 'ops_check'
    ? { id: job.id, kind: 'ops_check', plan, planHash: found.plan.planHash, hosts, skipped }
    : { id: job.id, kind: 'ops_run', runId: found.run!.id, batch: Number(job.payload.batch ?? 0), plan, planHash: found.plan.planHash, hosts, skipped }
}

/** An ops job that never reached the runner (no host could be sent, or the plan moved on): its plan or run ends. */
export async function opsJobDropped(ctx: WorkCtx, job: JobRow, outcome: string): Promise<void> {
  const skipped = job.assetIds.map((assetId) => ({ assetId, outcome: 'skipped' as const, error: outcome }))
  await applyOpsReport(ctx, null, job, { jobId: job.id, kind: job.kind as 'ops_check', ok: false, error: outcome, hosts: skipped, steps: [] })
}

/** Lines of a log that still look like a secret after the runner's masking are hidden here too (§4.4). */
export function scrubLog(text: string): { text: string; hidden: number } {
  let hidden = 0
  const out = text
    .split('\n')
    .map((line) => {
      if (line.length > 2 && findSecret(line)) {
        hidden++
        return '[hidden: looks like a secret]'
      }
      return line
    })
    .join('\n')
  return { text: out.length > OPS_OUTPUT_KEEP ? `${out.slice(0, OPS_OUTPUT_KEEP)}\n[… cut at 1 MB]` : out, hidden }
}

/** Stores step results (once each), scrubbed again; returns how many lines were hidden. */
async function storeSteps(ctx: WorkCtx, rc: RunnerCtx | null, job: JobRow, planId: string, runId: string | null, steps: OpsStepResult[]): Promise<number> {
  let hiddenTotal = 0
  const plan = (await ctx.tx.select({ plan: serverPlans.plan }).from(serverPlans).where(eq(serverPlans.id, planId)))[0]?.plan
  const known = new Set(plan?.steps.map((s) => s.id) ?? [])
  for (const raw of steps) {
    const s = OpsStepResult.safeParse(raw)
    if (!s.success || !job.assetIds.includes(s.data.assetId)) continue
    const r = s.data
    if (!known.has(r.stepId) && !/^(verify-\d{1,2}|rollback|connect)$/.test(r.stepId)) continue
    if (job.kind === 'ops_check' && r.phase !== 'check') continue
    if (job.kind === 'ops_run' && r.phase === 'check') continue
    const out = scrubLog(r.output)
    const cmd = scrubLog(r.command)
    const diff = r.diff === null ? null : scrubLog(r.diff)
    const hidden = out.hidden + cmd.hidden + (diff?.hidden ?? 0)
    hiddenTotal += hidden
    const inserted = await ctx.tx
      .insert(serverRunSteps)
      .values({
        planId,
        runId,
        jobId: job.id,
        assetId: r.assetId,
        stepId: r.stepId,
        kind: r.kind,
        phase: r.phase,
        status: r.status,
        exitCode: r.exitCode,
        changed: r.changed,
        command: cmd.text.slice(0, 8000),
        output: out.text,
        diff: diff?.text ?? null,
        note: r.note,
        startedAt: new Date(r.startedAt),
        endedAt: new Date(r.endedAt),
      })
      .onConflictDoNothing()
      .returning({ id: serverRunSteps.id })
    if (!inserted.length) continue
    if (hidden) await opsAudit(ctx.tx, { actorId: null, actorKind: 'runner', runnerId: rc?.runner.id ?? null, siteId: job.siteId, jobId: job.id, assetId: r.assetId, action: 'infra.secret_rejected', summary: `ซ่อนบรรทัดที่ดูเหมือนความลับ ${hidden} บรรทัด (${r.stepId})`, payload: { stepId: r.stepId, lines: hidden } })
    if (runId && r.phase !== 'check') {
      await opsAudit(ctx.tx, {
        actorId: null,
        actorKind: 'runner',
        runnerId: rc?.runner.id ?? null,
        siteId: job.siteId,
        jobId: job.id,
        assetId: r.assetId,
        action: r.phase === 'rollback' ? 'infra.ops.rollback' : 'infra.ops.step',
        summary: `${r.kind} ${r.phase}: ${r.status}${r.exitCode !== null ? ` (exit ${r.exitCode})` : ''}`,
        payload: { runId, stepId: r.stepId, kind: r.kind, phase: r.phase, status: r.status, exitCode: r.exitCode, changed: r.changed },
      })
    }
  }
  return hiddenTotal
}

/** `infra_ssh_ops_progress`: step results as they finish, the hosts' current steps, and a sign of life. */
export async function opsProgress(deps: WorkDeps, rc: RunnerCtx, input: OpsProgressInput): Promise<{ active: boolean }> {
  return runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const [job] = await ctx.tx.select().from(infraSshJobs).where(eq(infraSshJobs.id, input.jobId)).for('update')
    if (!job || job.runnerId !== rc.runner.id || !isOpsKind(job.kind)) throw notFound()
    const planId = String(job.payload.planId)
    const runId = job.kind === 'ops_run' ? String(job.payload.runId) : null
    // Steps that ran are kept even when the job was cancelled meanwhile: the log says what happened on the host.
    await storeSteps(ctx, rc, job, planId, runId, input.steps)
    if (job.status !== 'running') return { active: false }
    await ctx.tx.update(infraSshJobs).set({ heartbeatAt: new Date() }).where(eq(infraSshJobs.id, job.id))
    if (runId) {
      for (const c of input.current) {
        if (!job.assetIds.includes(c.assetId)) continue
        await ctx.tx
          .update(serverRunHosts)
          .set({ status: 'running', currentStep: c.stepId.slice(0, 60), startedAt: sql`coalesce(${serverRunHosts.startedAt}, now())` })
          .where(and(eq(serverRunHosts.runId, runId), eq(serverRunHosts.assetId, c.assetId), inArray(serverRunHosts.status, ['waiting', 'running'])))
      }
      const [run] = await ctx.tx.select({ status: serverRuns.status }).from(serverRuns).where(eq(serverRuns.id, runId))
      return { active: run?.status !== 'stopping' }
    }
    return { active: true }
  })
}

/** Does an ops job still stand (the runner asks before each step)? A stopping run says no. Also a sign of life. */
export async function opsJobActive(tx: Conn, job: JobRow): Promise<boolean> {
  await tx.update(infraSshJobs).set({ heartbeatAt: new Date() }).where(eq(infraSshJobs.id, job.id))
  if (job.kind !== 'ops_run') return true
  const [run] = await tx.select({ status: serverRuns.status }).from(serverRuns).where(eq(serverRuns.id, String(job.payload.runId)))
  return !!run && run.status !== 'stopping'
}

/** The hash of a dry run: every host's outcome and every check step's status, changed flag and output digest. */
async function dryRunHashOf(tx: Conn, plan: PlanRow, jobId: string, hosts: { assetId: string; outcome: string }[]): Promise<string> {
  const steps = await tx.select().from(serverRunSteps).where(eq(serverRunSteps.jobId, jobId))
  return sha256(
    canonicalJson({
      planHash: plan.planHash,
      hosts: [...hosts].sort((a, b) => a.assetId.localeCompare(b.assetId)).map((h) => ({ assetId: h.assetId, outcome: h.outcome })),
      steps: steps
        .map((s) => ({ assetId: s.assetId, stepId: s.stepId, status: s.status, changed: s.changed, exitCode: s.exitCode, output: sha256(s.output), diff: s.diff === null ? null : sha256(s.diff) }))
        .sort((a, b) => `${a.assetId}/${a.stepId}`.localeCompare(`${b.assetId}/${b.stepId}`)),
    }),
  )
}

/**
 * A finished ops job (from `report_infra_ssh_job`, or a job that never reached a runner): steps stored, hosts
 * marked, the credential use logged, then the dry run's verdict or the run's next batch.
 */
export async function applyOpsReport(ctx: WorkCtx, rc: RunnerCtx | null, job: JobRow, input: Extract<ReportSshJobInput, { kind: 'ops_check' | 'ops_run' }>): Promise<{ status: 'done' | 'failed' | 'cancelled' }> {
  const planId = String(job.payload.planId)
  const runId = job.kind === 'ops_run' ? String(job.payload.runId) : null
  await storeSteps(ctx, rc, job, planId, runId, input.steps)
  const results = new Map<string, OpsHostResult>()
  for (const h of input.hosts) if (job.assetIds.includes(h.assetId)) results.set(h.assetId, h)
  for (const id of job.assetIds) if (!results.has(id)) results.set(id, { assetId: id, outcome: 'skipped', error: 'not_reported' })
  for (const h of results.values()) {
    if (h.outcome === 'host_key_changed') await markHostKeyChanged(ctx, h.assetId, h.seenFingerprint ?? null, job.id, rc?.runner.id ?? null)
    const connected = ['ok', 'failed', 'stopped', 'base_changed', 'not_back'].includes(h.outcome)
    if (connected && rc) {
      const [sh] = await ctx.tx.select().from(infraSshHosts).where(eq(infraSshHosts.assetId, h.assetId))
      if (sh?.credentialId) {
        await ctx.tx.update(infraCredentials).set({ lastUsedAt: new Date(), lastUsedAsset: h.assetId }).where(eq(infraCredentials.id, sh.credentialId))
        await opsAudit(ctx.tx, {
          actorId: null,
          actorKind: 'runner',
          runnerId: rc.runner.id,
          siteId: job.siteId,
          jobId: job.id,
          assetId: h.assetId,
          credentialId: sh.credentialId,
          action: 'infra.credential.used',
          summary: job.kind === 'ops_check' ? 'ใช้เข้าเครื่องเพื่อทดลองรันแผน (check mode)' : 'ใช้เข้าเครื่องเพื่อรันแผนที่อนุมัติแล้ว',
          payload: { planId, runId },
        })
      }
    }
  }
  const cancelled = job.status === 'cancelled'
  const ok = input.ok && [...results.values()].every((h) => h.outcome === 'ok')
  const [plan] = await ctx.tx.select().from(serverPlans).where(eq(serverPlans.id, planId)).for('update')
  if (!plan) return { status: 'failed' }
  if (job.kind === 'ops_check') {
    const hosts = [...results.values()].map((h) => ({ assetId: h.assetId, outcome: h.outcome, error: h.error?.slice(0, 300) ?? null }))
    if (plan.status === 'checking' && plan.dryRunJobId === job.id) {
      const now = new Date()
      const dryRunHash = await dryRunHashOf(ctx.tx, plan, job.id, hosts)
      const status = cancelled ? 'cancelled' : ok ? 'awaiting_approval' : 'check_failed'
      await ctx.tx
        .update(serverPlans)
        .set({ status, dryRun: hosts, dryRunHash, dryRunAt: now, expiresAt: ok ? new Date(now.getTime() + OPS_PLAN_VALID_HOURS * 3_600_000) : null, error: ok ? null : (input.error ?? 'dry_run_failed').slice(0, 300), updatedAt: now })
        .where(eq(serverPlans.id, plan.id))
      await opsAudit(ctx.tx, {
        actorId: null,
        actorKind: rc ? 'runner' : 'system',
        runnerId: rc?.runner.id ?? null,
        siteId: job.siteId,
        jobId: job.id,
        action: 'infra.ops.plan.dry_run',
        summary: `ทดลองรัน: ${ok ? 'ผ่านทุกเครื่อง รออนุมัติ' : `ไม่ผ่าน ${hosts.filter((h) => h.outcome !== 'ok').length} เครื่อง`}`,
        payload: { planId, dryRunHash, hosts: hosts.map((h) => `${h.assetId}:${h.outcome}`) },
      })
    }
    return { status: cancelled ? 'cancelled' : ok ? 'done' : 'failed' }
  }
  // ops_run: each host of the batch, then the run's next move.
  const now = new Date()
  for (const h of results.values()) {
    const status = h.outcome === 'ok' ? 'ok' : h.outcome === 'stopped' ? 'stopped' : h.outcome === 'skipped' ? 'skipped' : 'failed'
    await ctx.tx
      .update(serverRunHosts)
      .set({ status, outcome: h.outcome, error: h.error?.slice(0, 300) ?? null, currentStep: null, finishedAt: now, startedAt: sql`coalesce(${serverRunHosts.startedAt}, now())` })
      .where(and(eq(serverRunHosts.runId, runId!), eq(serverRunHosts.assetId, h.assetId)))
    if (status === 'ok') await ctx.tx.update(infraSshHosts).set({ firstRunAt: sql`coalesce(${infraSshHosts.firstRunAt}, now())` }).where(eq(infraSshHosts.assetId, h.assetId))
  }
  const [run] = await ctx.tx.select().from(serverRuns).where(eq(serverRuns.id, runId!)).for('update')
  if (run && run.jobId === job.id && ['running', 'pausing', 'stopping'].includes(run.status)) {
    if (cancelled) await finishRun(ctx, run, plan, 'stopped', job.error ?? 'cancelled')
    else if (!input.ok && input.error && ![...results.values()].some((h) => h.outcome !== 'ok')) await finishRun(ctx, run, plan, 'failed', input.error.slice(0, 300))
    else await advance(ctx, run, plan)
  }
  return { status: cancelled ? 'cancelled' : ok ? 'done' : 'failed' }
}

/** A job that timed out or was cancelled (a revoke): its plan or run ends with that reason. */
export async function opsJobEnded(ctx: WorkCtx, job: JobRow, reason: string): Promise<void> {
  const planId = String(job.payload.planId)
  const [plan] = await ctx.tx.select().from(serverPlans).where(eq(serverPlans.id, planId)).for('update')
  if (!plan) return
  if (job.kind === 'ops_check') {
    if (plan.status === 'checking' && plan.dryRunJobId === job.id) await ctx.tx.update(serverPlans).set({ status: 'check_failed', error: reason.slice(0, 300), updatedAt: new Date() }).where(eq(serverPlans.id, plan.id))
    return
  }
  const [run] = await ctx.tx.select().from(serverRuns).where(eq(serverRuns.id, String(job.payload.runId))).for('update')
  if (run && run.jobId === job.id && ['running', 'pausing', 'stopping'].includes(run.status)) await finishRun(ctx, run, plan, reason === 'timed_out' ? 'failed' : 'stopped', reason.slice(0, 300))
}
