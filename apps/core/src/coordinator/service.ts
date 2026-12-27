import {
  ACTIVE_TASK_STATES,
  COORDINATOR_DEFAULTS,
  COORDINATOR_THRESHOLDS,
  CoordinatorView,
  DepartmentCoordinator,
  PROJECT_COORDINATOR_DEFAULTS,
  SIGNAL_LEVEL,
  type CoordinatorLogEntry,
  type CoordinatorPhase,
  type CoordinatorPhaseSignal,
  type CoordinatorQuestion,
  type CoordinatorSignal,
  type Me,
  type PhaseShownState,
  type PhaseWait,
  type MergeRequestState,
  type PipelineStatus,
  type ProjectCoordinator,
} from '@yoda/shared'
import { and, asc, desc, eq, gt, inArray, isNull, ne, notInArray, or, sql } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import {
  agentRuns,
  agentTasks,
  aiCalls,
  coordinatorLog,
  coordinatorStates,
  departmentSettings,
  events,
  mergeRequests,
  people,
  phasePlans,
  projectMembers,
  projects,
  proposals,
  runners,
  runSessionEvents,
  tasks,
  workItemPhases,
  workItems,
  type CoordinatorSnapshot,
} from '../db/schema.js'
import { runMinutes } from '../agent-tasks/budget.js'
import { sensitiveDefectIds } from '../defects/ai-view.js'
import { notify, projectPms } from '../notifications/service.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { itemRepoLinks, pendingRepos } from '../work/repo-plan.js'
import { definitionOf, type WorkItemRow } from '../work/engine.js'
import { mayPlan, phasesOf, phaseWait, planOf, repeatStepOf } from '../work/phases.js'
import { canSeeProject, staffSeesProject } from '../work/queries.js'
import { PERSONAL_CARDS, personAsMe } from '../proposals/service.js'
import { mergeOrderOf, releasePlanOf } from './merge.js'
import { actOn, asksOf, assigneesOf, capped, itemsToTidy, phaseExtras, standDown, type ActDeps } from './act.js'
import { gateView, itemsWithLiveRounds, latestReviews, limitOf, reviewOffOf } from './review.js'
import { itemsWithHeldGates } from './gate.js'
import { periodsOf, phaseTimes } from './waiting.js'
import { bkkDate, diffObservation, observe, planNotifications, signalText, type BudgetFact, type LogDraft, type PhaseFact } from './observe.js'

/**
 * The phase coordinator, phase A ("watch"; docs/design/phase-coordinator-proposal.md, D1, D4, D6, D8, D10).
 *
 * A loop in core: every 10 minutes (`coordinator-sweep`) and after a phase changes (`coordinator-tick` from
 * phase-sync) it reads each phased item of a project that turned it on, works out which health signals hold
 * (observe.ts), logs what changed, and tells the item's planners about new problems. At 17:30 it sends a digest to
 * the planners and the people working on the phases, on days when something changed. It never acts on the work,
 * never calls the AI, and sends nothing while paused (it still logs) or while the department's kill switch is on.
 *
 * Locks: a tick holds its item's `coordinator_states` row (FOR UPDATE) and never the work item, so it cannot block or
 * deadlock the engine.
 */

type Conn = Db | Tx
const MIN = 60_000
const LOG_SHOWN = 50

// --- Settings -------------------------------------------------------------------------------------------------

export async function departmentCoordinator(db: Conn): Promise<DepartmentCoordinator> {
  const [row] = await db.select({ c: departmentSettings.coordinator }).from(departmentSettings).where(eq(departmentSettings.id, 1))
  return DepartmentCoordinator.parse({ ...COORDINATOR_DEFAULTS, ...(row?.c ?? {}) })
}

export async function projectCoordinator(db: Conn, projectId: string): Promise<ProjectCoordinator | null> {
  const [row] = await db.select({ c: projects.coordinator }).from(projects).where(eq(projects.id, projectId))
  return row ? { ...PROJECT_COORDINATOR_DEFAULTS, ...row.c } : null
}

/** A cap of 0 means no cap: as a limit it is unbounded. */
const limit = (cap: number) => (cap <= 0 ? Infinity : cap)
const tighter = (project: number | null, dept: number) => {
  const c = Math.min(limit(project ?? dept), limit(dept))
  return c === Infinity ? 0 : c
}

/** The caps that apply to a project's items: its own, never looser than the department's (0 = no cap). */
export function capsOf(dept: DepartmentCoordinator, p: ProjectCoordinator): { capUsd: number; capMinutes: number } {
  return { capUsd: tighter(p.capUsd, dept.capUsd), capMinutes: tighter(p.capRunnerMinutes, dept.capRunnerMinutes) }
}

/** A project cap looser than the department's: higher, or none (0) where the department has one. */
export function aboveDepartment(dept: DepartmentCoordinator, p: ProjectCoordinator): boolean {
  return (p.capUsd !== null && limit(p.capUsd) > limit(dept.capUsd)) || (p.capRunnerMinutes !== null && limit(p.capRunnerMinutes) > limit(dept.capRunnerMinutes))
}

/**
 * The phased items the coordinator watches: active, not a phase item, in an active project that turned it on, with
 * a phase plan that is confirmed or has started phases (a re-plan in progress keeps the watch).
 */
async function watchedItems(db: Conn, itemId?: string): Promise<{ item: WorkItemRow; coordinator: ProjectCoordinator }[]> {
  const started = sql`exists (select 1 from ${workItemPhases} wp where wp.work_item_id = ${workItems.id} and wp.child_item_id is not null)`
  const rows = await db
    .select({ item: workItems, coordinator: projects.coordinator })
    .from(workItems)
    .innerJoin(projects, eq(projects.id, workItems.projectId))
    .innerJoin(phasePlans, eq(phasePlans.workItemId, workItems.id))
    .where(
      and(
        itemId ? eq(workItems.id, itemId) : undefined,
        eq(workItems.state, 'active'),
        isNull(workItems.parentId),
        eq(projects.status, 'active'),
        sql`(${projects.coordinator}->>'enabled')::boolean is true`,
        sql`(${phasePlans.state} = 'confirmed' or ${started})`,
      ),
    )
  const sensitive = await sensitiveDefectIds(db, rows.map((r) => r.item.id))
  return rows.filter((r) => !sensitive.has(r.item.id)).map((r) => ({ item: r.item, coordinator: { ...PROJECT_COORDINATOR_DEFAULTS, ...r.coordinator } }))
}

// --- Facts ----------------------------------------------------------------------------------------------------

type PhaseRow = typeof workItemPhases.$inferSelect
type Facts = {
  rows: PhaseRow[]
  phases: PhaseFact[]
  children: Map<string, typeof workItems.$inferSelect>
  /** Per phase: the runner of its running run (or its latest run), and the newest step of a running run. */
  runner: Map<string, { name: string; online: boolean; running: boolean; lastStepAt: Date | null }>
  mrs: Map<string, NonNullable<CoordinatorPhase['mr']>>
  /** 1.67.0: every phase finished, these repositories (paths) the work needs still have no merge request. */
  uncovered: string[]
  budget: BudgetFact
}

/** Numbers phases as the panel does: live ones 1..n in order; a cancelled one keeps its position. */
function numbering(rows: PhaseRow[]): Map<string, number> {
  const live = rows.filter((p) => p.state !== 'cancelled')
  return new Map(rows.map((p) => [p.id, p.state === 'cancelled' ? p.position + 1 : live.indexOf(p) + 1]))
}

async function gather(db: Conn, item: WorkItemRow, caps: { capUsd: number; capMinutes: number }, now: Date): Promise<Facts> {
  const rows = await phasesOf(db, item.id)
  const numbers = numbering(rows)
  const def = await definitionOf(db as Tx, item)
  const step = repeatStepOf(def)
  const stepKeys = new Set(step?.tasks.map((t) => t.key) ?? [])
  const childIds = rows.map((p) => p.childItemId).filter((x): x is string => !!x)
  const children = new Map((childIds.length ? await db.select().from(workItems).where(inArray(workItems.id, childIds)) : []).map((c) => [c.id, c]))
  const childTasks = childIds.length
    ? await db
        .select({ id: tasks.id, workItemId: tasks.workItemId, key: tasks.templateTaskKey, attempt: tasks.attempt, state: tasks.state })
        .from(tasks)
        .where(and(inArray(tasks.workItemId, childIds), isNull(tasks.supersededAt)))
    : []
  const taskItem = new Map(childTasks.map((t) => [t.id, t.workItemId]))
  const taskIds = childTasks.map((t) => t.id)
  const runs = taskIds.length
    ? await db
        .select({ run: agentRuns, runnerName: runners.name, lastSeenAt: runners.lastSeenAt })
        .from(agentRuns)
        .innerJoin(runners, eq(runners.id, agentRuns.runnerId))
        .where(inArray(agentRuns.taskId, taskIds))
        .orderBy(desc(agentRuns.startedAt))
    : []
  const runningIds = runs.filter((r) => r.run.state === 'running').map((r) => r.run.id)
  const steps = runningIds.length
    ? await db
        .select({ runId: runSessionEvents.runId, at: sql<Date>`max(${runSessionEvents.at})` })
        .from(runSessionEvents)
        .where(inArray(runSessionEvents.runId, runningIds))
        .groupBy(runSessionEvents.runId)
    : []
  const lastStep = new Map(steps.map((s) => [s.runId, s.at ? new Date(s.at) : null]))
  const failed = childIds.length
    ? await db.select({ id: mergeRequests.id, workItemId: mergeRequests.workItemId, repoId: mergeRequests.repoId, iid: mergeRequests.mrIid, url: mergeRequests.url, pipeline: mergeRequests.pipeline, state: mergeRequests.state }).from(mergeRequests).where(inArray(mergeRequests.workItemId, childIds)).orderBy(asc(mergeRequests.createdAt))
    : []
  // 1.67.0: the item's repositories by id (a done phase that left its repository untouched), and those still waiting.
  const links = await itemRepoLinks(db, item.id)
  const pathOf = new Map(links.map((l) => [l.repoId, l.path]))
  const finished = rows.length > 0 && rows.some((p) => p.state === 'done') && rows.every((p) => p.state === 'done' || p.state === 'cancelled')
  // Only a repository the work still waits for counts as untouched: one a phase (or a person) said needs no change
  // does not (security review M4).
  const waiting = await pendingRepos(db, item.id)
  const waitingIds = new Set(waiting.map((r) => r.repoId))
  const uncovered = finished ? waiting.map((r) => r.path) : []
  const lastEvents = childIds.length
    ? await db
        .select({ workItemId: events.workItemId, at: sql<Date>`max(${events.createdAt})` })
        .from(events)
        .where(inArray(events.workItemId, childIds))
        .groupBy(events.workItemId)
    : []
  const lastEvent = new Map(lastEvents.map((e) => [e.workItemId!, e.at ? new Date(e.at) : null]))

  const phases: PhaseFact[] = []
  const runner: Facts['runner'] = new Map()
  const mrs: Facts['mrs'] = new Map()
  for (const p of rows) {
    const childId = p.childItemId
    const mine = runs.filter((r) => r.run.taskId && taskItem.get(r.run.taskId) === childId)
    const running = mine.filter((r) => r.run.state === 'running')
    const latest = new Map<string, { attempt: number; state: string }>()
    for (const t of childTasks.filter((x) => x.workItemId === childId && stepKeys.has(x.key))) {
      if ((latest.get(t.key)?.attempt ?? 0) < t.attempt) latest.set(t.key, t)
    }
    const done = [...latest.values()].filter((t) => t.state === 'accepted').length
    const child = childId ? children.get(childId) : undefined
    const ownMrs = failed.filter((m) => m.workItemId === childId)
    phases.push({
      id: p.id,
      number: numbers.get(p.id)!,
      state: p.state,
      runs: running.map((r) => ({
        runId: r.run.id,
        runnerName: r.runnerName,
        runnerLastSeenAt: r.lastSeenAt,
        startedAt: r.run.startedAt,
        leaseExpiresAt: r.run.leaseExpiresAt,
        holdUntil: r.run.holdUntil,
        lastStepAt: lastStep.get(r.run.id) ?? null,
      })),
      expiredRuns: mine
        .filter((r) => r.run.state === 'expired' && r.run.endedAt && now.getTime() - r.run.endedAt.getTime() < COORDINATOR_THRESHOLDS.expiredRecentMinutes * MIN)
        .map((r) => ({ runId: r.run.id, runnerName: r.runnerName, endedAt: r.run.endedAt! })),
      failedMrIids: ownMrs.filter((m) => m.state === 'opened' && m.pipeline === 'failed').map((m) => m.iid),
      untouchedRepos: p.state === 'done' ? p.repoIds.filter((r) => waitingIds.has(r) && !ownMrs.some((m) => m.repoId === r && m.state !== 'closed')).map((r) => pathOf.get(r) ?? r) : [],
      lastEventAt: childId ? (lastEvent.get(childId) ?? child?.createdAt ?? null) : null,
      progress: { done, total: stepKeys.size },
    })
    const pick = running[0] ?? mine[0]
    if (pick) {
      const online = !!pick.lastSeenAt && now.getTime() - pick.lastSeenAt.getTime() < COORDINATOR_THRESHOLDS.runnerOfflineMinutes * MIN
      runner.set(p.id, { name: pick.runnerName, online, running: pick.run.state === 'running', lastStepAt: running[0] ? (lastStep.get(running[0].run.id) ?? null) : null })
    }
    const mr = ownMrs.find((m) => m.state === 'opened') ?? ownMrs.at(-1)
    if (mr) mrs.set(p.id, { id: mr.id, state: mr.state as MergeRequestState, iid: mr.iid, url: mr.url, pipeline: mr.pipeline as PipelineStatus })
  }
  return { rows, phases, children, runner, mrs, uncovered, budget: { ...(await spend(db, [item.id, ...childIds])), capUsd: caps.capUsd, capMinutes: caps.capMinutes } }
}

/**
 * What the item and its phase items spent (D6): AI calls of their tasks or about the items themselves without a task
 * (phase planning), in USD, and runner minutes of their runs.
 */
async function spend(db: Conn, itemIds: string[]): Promise<{ usd: number; minutes: number }> {
  const itemTasks = db.select({ id: tasks.id }).from(tasks).where(inArray(tasks.workItemId, itemIds))
  const [ai] = await db
    .select({ usd: sql<string>`coalesce(sum(${aiCalls.costUsd}), 0)` })
    .from(aiCalls)
    .where(or(inArray(aiCalls.taskId, itemTasks), inArray(aiCalls.workItemId, itemIds)))
  // Agent tasks about the items too (the independent review, phase C): their runs' minutes; their cost is on ai_calls.
  const itemAgentTasks = db.select({ id: agentTasks.id }).from(agentTasks).where(inArray(agentTasks.workItemId, itemIds))
  const [mins] = await db
    .select({ minutes: sql<number>`coalesce(sum(${runMinutes}), 0)::int` })
    .from(agentRuns)
    .where(or(inArray(agentRuns.taskId, itemTasks), inArray(agentRuns.agentTaskId, itemAgentTasks)))
  return { usd: Number(ai?.usd ?? 0), minutes: Number(mins?.minutes ?? 0) }
}

// --- People ---------------------------------------------------------------------------------------------------

/** Only staff who can see the project hear from the coordinator (a member who stopped being staff, or left, does not). */
async function seeingStaff(ctx: WorkCtx, projectId: string, ids: string[]): Promise<string[]> {
  const out: string[] = []
  for (const id of new Set(ids)) {
    const me = await personAsMe(ctx.tx, id)
    if (me && (await staffSeesProject(ctx.tx, me, projectId))) out.push(id)
  }
  return out
}

/** Who plans the item's phases (PMs, the stream lead, SAs): told about problems and sent the digest. */
async function planners(ctx: WorkCtx, item: WorkItemRow): Promise<string[]> {
  const pms = await projectPms(ctx, item.projectId, item.id)
  const sas = await ctx.tx
    .select({ id: projectMembers.personId })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, item.projectId), sql`'SA' = any(${projectMembers.roles})`))
  return seeingStaff(ctx, item.projectId, [...pms, ...sas.map((s) => s.id)])
}

/** People with a task in play on a phase item (not the requester): they get the digest too. */
async function phaseWorkers(ctx: WorkCtx, item: WorkItemRow, childIds: string[]): Promise<string[]> {
  if (!childIds.length) return []
  const rows = await ctx.tx
    .select({ id: tasks.assigneeId })
    .from(tasks)
    .where(and(inArray(tasks.workItemId, childIds), isNull(tasks.supersededAt), inArray(tasks.state, [...ACTIVE_TASK_STATES]), ne(tasks.role, 'REQUESTER')))
  return seeingStaff(ctx, item.projectId, rows.map((r) => r.id).filter((x): x is string => !!x))
}

// --- The tick -------------------------------------------------------------------------------------------------

/** The state row of an item, created on first use and locked for the rest of the transaction. */
async function lockState(tx: Tx, workItemId: string): Promise<typeof coordinatorStates.$inferSelect> {
  await tx.insert(coordinatorStates).values({ workItemId }).onConflictDoNothing()
  const [row] = await tx.select().from(coordinatorStates).where(eq(coordinatorStates.workItemId, workItemId)).for('update')
  return row!
}

async function writeLog(ctx: WorkCtx, workItemId: string, drafts: LogDraft[], kind: 'watch' | 'system' = 'watch'): Promise<void> {
  if (!drafts.length) return
  await ctx.tx.insert(coordinatorLog).values(
    drafts.map((d) => ({ workItemId, phaseId: d.phaseId, kind, code: d.code, level: d.level, signal: d.signal, params: d.params })),
  )
}

/**
 * One look at one item (job `coordinator-tick`, and the sweep): observe, log what changed, notify the planners of
 * newly raised warnings and errors unless the coordinator is paused on the item. Returns the log entries written.
 */
export async function coordinatorTick(deps: ActDeps, workItemId: string, now = new Date(), signal?: AbortSignal): Promise<number> {
  const dept = await departmentCoordinator(deps.db)
  if (dept.killSwitch) return 0
  let watched: { item: WorkItemRow; budget: Facts['budget'] } | null = null
  const seen = await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const [w] = await watchedItems(ctx.tx, workItemId)
    if (!w) return 0
    const state = await lockState(ctx.tx, workItemId)
    const facts = await gather(ctx.tx, w.item, capsOf(dept, w.coordinator), now)
    const prev = state.snapshot ?? null
    const { entries, snapshot } = diffObservation(prev, observe(facts.phases, facts.budget, now, facts.uncovered), now)
    // 1.67.0: a repository newly found untouched sends the work back (phase-sync adds a phase for it).
    if (entries.some((e) => e.code === 'signal_raised' && e.signal === 'repo_untouched')) ctx.jobs.push({ name: 'phase-sync', id: workItemId })
    // The first look, or the watch switched back on: one summary of what is open, not one message per problem.
    const plan = planNotifications(entries, snapshot, now, !prev || !!prev.summarize)
    if (!state.pausedAt) {
      snapshot.notified = plan.notified
      const title = `ผู้ประสานงาน AI · ${w.item.title}`
      const link = `/work-items/${w.item.id}`
      const numbers = new Map(facts.phases.map((p) => [p.id, p.number]))
      const who = plan.send.length || plan.summary.length ? await planners(ctx, w.item) : []
      for (const e of plan.send) {
        const phase = e.params.phase ? `เฟส ${e.params.phase}: ` : ''
        for (const personId of who) {
          await notify(ctx, { personId, kind: 'coordinator', title, body: phase + signalText(e.signal!, e.params), link, dedupeKey: `coord:${w.item.id}:${e.key}:${snapshot.signals[e.key!]?.since ?? now.toISOString()}` })
        }
        e.params = { ...e.params, notified: who.length }
      }
      if (plan.summary.length) {
        const lines = plan.summary.slice(0, 5).map((x) => {
          const num = numbers.get(x.key.split(':')[1]!)
          return `⚠ ${num ? `เฟส ${num}: ` : ''}${signalText(x.signal, x.params)}`
        })
        if (plan.summary.length > 5) lines.push(`และอีก ${plan.summary.length - 5} เรื่อง`)
        const body = `เริ่มเฝ้าดู พบ ${plan.summary.length} เรื่องที่ต้องดู\n${lines.join('\n')}`
        for (const personId of who) await notify(ctx, { personId, kind: 'coordinator', title, body, link, dedupeKey: `coord-summary:${w.item.id}:${now.toISOString()}` })
        entries.push({ code: 'notified', level: 'info', phaseId: null, signal: null, params: { signals: plan.summary.length, notified: who.length } })
      }
    } else if (prev?.summarize) snapshot.summarize = true
    await writeLog(ctx, workItemId, entries)
    await ctx.tx
      .update(coordinatorStates)
      .set({ snapshot, lastTickAt: now, ...(entries.length ? { lastChangeAt: now } : {}) })
      .where(eq(coordinatorStates.workItemId, workItemId))
    watched = { item: w.item, budget: facts.budget }
    return entries.length
  })
  // Phase B: act on what it saw (its own transactions; it re-checks pause and the kill switch under its locks).
  const w = watched as { item: WorkItemRow; budget: Facts['budget'] } | null
  if (w) await actOn(deps, w.item, w.budget, now, signal)
  return seen
}

/** Job `coordinator-sweep` (every 10 minutes): a tick for every watched item. Returns how many were looked at. */
export async function coordinatorSweep(deps: ActDeps, now = new Date()): Promise<number> {
  // Runs even while it is stopped: what it left on items it no longer watches is undone.
  await coordinatorTidy(deps)
  if ((await departmentCoordinator(deps.db)).killSwitch) return 0
  const items = await watchedItems(deps.db)
  for (const { item } of items) {
    try {
      await coordinatorTick(deps, item.id, now)
    } catch (err) {
      console.error(`coordinator-sweep: tick of ${item.id} failed`, err)
    }
  }
  return items.length
}

/**
 * When the coordinator stops for an item (the kill switch, the project's switch, the item closed or no longer watched)
 * its open questions are withdrawn and its holds and hand-overs end, so no phase stays closed to runners. Called when
 * a switch is saved and by every sweep. Returns how many items it tidied.
 */
export async function coordinatorTidy(deps: ActDeps, projectId?: string): Promise<number> {
  let ids = [...new Set([...(await itemsToTidy(deps.db)), ...(await itemsWithLiveRounds(deps.db)), ...(await itemsWithHeldGates(deps.db))])]
  if (projectId) {
    const mine = ids.length ? await deps.db.select({ id: workItems.id }).from(workItems).where(and(inArray(workItems.id, ids), eq(workItems.projectId, projectId))) : []
    ids = mine.map((r) => r.id)
  }
  let n = 0
  for (const id of ids) {
    try {
      const done = await standDown(deps, id, async (tx) => !(await departmentCoordinator(tx)).killSwitch && (await watchedItems(tx, id)).length > 0)
      if (done) n++
    } catch (err) {
      console.error(`coordinator-tidy: ${id} failed`, err)
    }
  }
  return n
}

// --- The digest (D8) ------------------------------------------------------------------------------------------

const STATE_TH: Record<string, string> = { planned: 'รอเริ่ม', running: 'กำลังทำ', held: 'พักไว้', done: 'เสร็จ', cancelled: 'ยกเลิก' }

/**
 * Job `coordinator-digest` (17:30 Asia/Bangkok): one message per watched item that changed since its last digest,
 * to its planners and the people working on its phases. Paused items get none. Returns how many items got one.
 */
export async function coordinatorDigest(deps: WorkDeps, now = new Date()): Promise<number> {
  const dept = await departmentCoordinator(deps.db)
  if (dept.killSwitch) return 0
  let sent = 0
  for (const { item } of await watchedItems(deps.db)) {
    try {
      const ok = await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
        const [w] = await watchedItems(ctx.tx, item.id)
        if (!w) return false
        const state = await lockState(ctx.tx, item.id)
        // Changed since the last digest: the last look saw a change, or an action, question or answer was logged after
        // the last digest's own entry (both log times come from the database's clock).
        const [marks] = await ctx.tx
          .select({
            logged: sql<Date | null>`max(${coordinatorLog.createdAt}) filter (where ${coordinatorLog.code} <> 'digest_sent')`,
            digested: sql<Date | null>`max(${coordinatorLog.createdAt}) filter (where ${coordinatorLog.code} = 'digest_sent')`,
          })
          .from(coordinatorLog)
          .where(eq(coordinatorLog.workItemId, item.id))
        const logged = marks?.logged ? new Date(marks.logged) : null
        const digested = marks?.digested ? new Date(marks.digested) : null
        const looked = !!state.lastChangeAt && (!state.lastDigestAt || state.lastChangeAt > state.lastDigestAt)
        const acted = !!logged && (!digested || logged > digested)
        if (state.pausedAt || !(looked || acted)) return false
        const since = state.lastDigestAt ?? new Date(now.getTime() - 24 * 60 * MIN)
        const today = await ctx.tx
          .select({ code: coordinatorLog.code })
          .from(coordinatorLog)
          .where(and(eq(coordinatorLog.workItemId, item.id), eq(coordinatorLog.kind, 'watch'), gt(coordinatorLog.createdAt, since)))
        const facts = await gather(ctx.tx, w.item, capsOf(dept, w.coordinator), now)
        const snapshot = state.snapshot ?? { signals: {}, phases: {} }
        const lines: string[] = []
        const live = facts.rows.filter((p) => p.state !== 'cancelled')
        const count = (s: string) => live.filter((p) => p.state === s).length
        lines.push(`เฟส ${live.length}: ` + ['done', 'running', 'held', 'planned'].filter((s) => count(s)).map((s) => `${STATE_TH[s]} ${count(s)}`).join(' · '))
        const n = (c: string) => today.filter((e) => e.code === c).length
        lines.push(`ตั้งแต่สรุปครั้งก่อน: เฟสเปลี่ยนสถานะ ${n('phase_state')} · งานคืบหน้า ${n('phase_progress')} · ปัญหาใหม่ ${n('signal_raised')} · คลี่คลาย ${n('signal_cleared')}`)
        const numbers = numbering(facts.rows)
        const open = Object.entries(snapshot.signals)
        for (const [key, s] of open.slice(0, 5)) {
          const [signal, phaseId] = key.split(':') as [CoordinatorSignal, string]
          const num = phaseId === 'item' ? null : numbers.get(phaseId)
          lines.push(`⚠ ${num ? `เฟส ${num}: ` : ''}${signalText(signal, s.params)}`)
        }
        if (open.length > 5) lines.push(`และอีก ${open.length - 5} เรื่อง`)
        const b = facts.budget
        const usd = b.capUsd > 0 ? `${b.usd.toFixed(2)} / ${b.capUsd} USD` : `${b.usd.toFixed(2)} USD (ไม่จำกัด)`
        const mins = b.capMinutes > 0 ? `${b.minutes} / ${b.capMinutes} นาที` : `${b.minutes} นาที (ไม่จำกัด)`
        lines.push(`ค่าใช้จ่าย: AI ${usd} · runner ${mins}`)
        const questions = await pendingQuestions(ctx.tx, item.id, facts)
        if (questions.length) lines.push(`รอการตัดสินใจ ${questions.length} เรื่อง`)
        const who = [...new Set([...(await planners(ctx, w.item)), ...(await phaseWorkers(ctx, w.item, [...facts.children.keys()]))])]
        for (const personId of who) {
          await notify(ctx, {
            personId,
            kind: 'coordinator',
            title: `สรุปประจำวัน · ${w.item.title}`,
            body: lines.join('\n'),
            link: `/work-items/${item.id}`,
            dedupeKey: `coord-digest:${item.id}:${bkkDate(now)}`,
          })
        }
        await writeLog(ctx, item.id, [{ code: 'digest_sent', level: 'info', phaseId: null, signal: null, params: { recipients: who.length } }], 'system')
        await ctx.tx.update(coordinatorStates).set({ lastDigestAt: now }).where(eq(coordinatorStates.workItemId, item.id))
        return true
      })
      if (ok) sent++
    } catch (err) {
      console.error(`coordinator-digest: ${item.id} failed`, err)
    }
  }
  return sent
}

// --- The view -------------------------------------------------------------------------------------------------

async function pendingQuestions(db: Conn, itemId: string, facts: Pick<Facts, 'rows' | 'children'>): Promise<CoordinatorQuestion[]> {
  const out: CoordinatorQuestion[] = []
  const plan = await planOf(db, itemId)
  if (plan?.state === 'proposed') out.push({ id: `plan:${itemId}`, kind: 'plan', proposalKind: null, summary: '', workItemId: itemId, phaseNumber: null, createdAt: plan.updatedAt.toISOString() })
  const childIds = [...facts.children.keys()]
  const numbers = numbering(facts.rows)
  const phaseOfChild = new Map(facts.rows.filter((p) => p.childItemId).map((p) => [p.childItemId!, numbers.get(p.id)!]))
  const rows = await db
    .select({ id: proposals.id, kind: proposals.kind, summary: proposals.summary, workItemId: proposals.workItemId, createdAt: proposals.createdAt })
    .from(proposals)
    // A chat's send card to another project is its drafter's own (re-review R1): not a question for the item.
    .where(and(eq(proposals.state, 'pending'), inArray(proposals.workItemId, [itemId, ...childIds]), notInArray(proposals.kind, [...PERSONAL_CARDS])))
    .orderBy(asc(proposals.createdAt))
  for (const r of rows) {
    out.push({ id: r.id, kind: 'proposal', proposalKind: r.kind, summary: r.summary, workItemId: r.workItemId!, phaseNumber: phaseOfChild.get(r.workItemId!) ?? null, createdAt: r.createdAt.toISOString() })
  }
  return out
}

const phaseShown = (p: PhaseRow): PhaseShownState => p.state as PhaseShownState

/** `GET /work-items/:id/coordinator`: staff who see the project. */
export async function getCoordinatorView(db: Db, me: Me, itemId: string, now = new Date()): Promise<CoordinatorView> {
  if (!me.isStaff) throw forbidden()
  const [item] = await db.select().from(workItems).where(eq(workItems.id, itemId))
  if (!item || !(await canSeeProject(db, me, item.projectId))) throw notFound()
  const none = CoordinatorView.parse({ applies: false, state: 'watching', paused: null, canControl: false, lastTickAt: null, budget: null, signals: [], phases: [], questions: [], log: [] })
  const project = await projectCoordinator(db, item.projectId)
  if (item.parentId || !project?.enabled) return none
  const plan = await planOf(db, item.id)
  const rowsNow = plan ? await phasesOf(db, item.id) : []
  if (!plan || !(plan.state === 'confirmed' || rowsNow.some((p) => p.childItemId))) return none
  if ((await sensitiveDefectIds(db, [item.id])).size) return none

  const dept = await departmentCoordinator(db)
  const facts = await gather(db, item, capsOf(dept, project), now)
  const [state] = await db.select().from(coordinatorStates).where(eq(coordinatorStates.workItemId, item.id))
  // A done or cancelled item (or a closed project) is no longer watched: its log stays, its last signals do not.
  const [proj] = await db.select({ status: projects.status }).from(projects).where(eq(projects.id, item.projectId))
  const [autonomy] = await db.select({ autonomy: projects.autonomy, noAi: projects.noAi }).from(projects).where(eq(projects.id, item.projectId))
  const watched = item.state === 'active' && proj?.status === 'active'
  const shownState = dept.killSwitch ? 'stopped' : !watched ? 'not_watched' : state?.pausedAt ? 'paused' : 'watching'
  // Signals are what the last look saw: shown only while the watch runs and that look is recent.
  const fresh = !!state?.lastTickAt && now.getTime() - state.lastTickAt.getTime() < COORDINATOR_THRESHOLDS.staleMinutes * MIN
  const live = (shownState === 'watching' || shownState === 'paused') && fresh
  const snapshot: CoordinatorSnapshot = live && state?.snapshot ? state.snapshot : { signals: {}, phases: {} }
  const numbers = numbering(facts.rows)
  const signalsOf = (phaseId: string | null): CoordinatorPhaseSignal[] =>
    Object.entries(snapshot.signals)
      .filter(([key]) => (key.split(':')[1] === 'item' ? null : key.split(':')[1]) === phaseId)
      .map(([key, s]) => {
        const signal = key.split(':')[0] as CoordinatorSignal
        return { signal, level: SIGNAL_LEVEL[signal], since: s.since, params: s.params }
      })
  const extras = await phaseExtras(db, item.id, now)
  const reviews = await latestReviews(db, item.id)
  const planner = await mayPlan(db, me, item)
  const gates = new Map<string, Awaited<ReturnType<typeof gateView>>>()
  for (const p of facts.rows) if (p.childItemId && p.state !== 'cancelled') gates.set(p.id, await gateView(db, p, planner && watched))
  const asks = await asksOf(db, me, item, numbers)
  const questions = await pendingQuestions(db, item.id, facts)
  const times = await phaseTimes(
    db,
    facts.rows.flatMap((p) => {
      const child = p.childItemId ? facts.children.get(p.childItemId) : undefined
      return child ? [{ child, phaseId: p.id, running: p.state === 'running', held: !!p.holdAt, gateHeld: gates.get(p.id)?.state === 'held' }] : []
    }),
    asks,
    questions,
    now,
  )
  const def = await definitionOf(db as unknown as Tx, item)
  const step = repeatStepOf(def)
  const byId = new Map(facts.rows.map((p) => [p.id, p]))
  const waits = new Map<string, PhaseWait | null>()
  if (step && watched) for (const p of facts.rows) waits.set(p.id, await phaseWait(db, item, def, step, plan, p, byId))
  const phases: CoordinatorPhase[] = facts.rows.map((p) => {
    const fact = facts.phases.find((f) => f.id === p.id)!
    const child = p.childItemId ? facts.children.get(p.childItemId) : undefined
    const r = facts.runner.get(p.id)
    const last = [fact.lastEventAt, r?.lastStepAt ?? null].filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0] ?? null
    const time = child ? times.get(child.id) : undefined
    const endedAt = p.state === 'done' || p.state === 'cancelled' ? p.updatedAt : null
    return {
      id: p.id,
      number: numbers.get(p.id)!,
      title: p.title,
      state: phaseShown(p),
      childId: p.childItemId,
      runner: r ? { name: r.name, online: r.online, running: r.running } : null,
      progress: fact.progress,
      lastActivityAt: last?.toISOString() ?? null,
      startedAt: child?.createdAt.toISOString() ?? null,
      endedAt: endedAt?.toISOString() ?? null,
      mr: facts.mrs.get(p.id) ?? null,
      signals: signalsOf(p.id),
      hold: p.holdAt ? { at: p.holdAt.toISOString(), byName: extras.holders.get(p.id) ?? null, reason: p.holdReason } : null,
      manual: !!p.manualAt,
      counters: extras.counters.get(p.id) ?? { retriesToday: 0, moves: 0 },
      review: reviews.latest.get(p.id) ?? null,
      reviewOff:
        p.childItemId && p.state !== 'cancelled'
          ? reviewOffOf({ noAi: !!autonomy?.noAi, capped: capped(facts.budget), used: reviews.used.get(p.id) ?? 0, latest: reviews.latest.get(p.id) ?? null, max: limitOf(p) })
          : null,
      reviewGate: gates.get(p.id) ?? null,
      waiting: watched ? (time?.waiting ?? []) : [],
      waitsForPeople: watched && !!time?.waitsForPeople,
      wait: waits.get(p.id) ?? null,
      dependsOn: p.dependsOn.filter((id) => byId.has(id) && byId.get(id)!.state !== 'cancelled').map((id) => numbers.get(id)!),
      periods: child && time ? periodsOf(child.createdAt, endedAt ?? now, time.intervals) : [],
    }
  })
  const log = await db
    .select({ l: coordinatorLog, actorName: people.displayName })
    .from(coordinatorLog)
    .leftJoin(people, eq(people.id, coordinatorLog.actorId))
    .where(eq(coordinatorLog.workItemId, item.id))
    .orderBy(desc(coordinatorLog.createdAt), desc(coordinatorLog.id))
    .limit(LOG_SHOWN)
  // Phase D: the merge order and the release plan, as they are now.
  const mergeOrder = await mergeOrderOf(db, item)
  let pausedBy: string | null = null
  if (state?.pausedBy) {
    const [p] = await db.select({ name: people.displayName }).from(people).where(eq(people.id, state.pausedBy))
    pausedBy = p?.name ?? null
  }
  return CoordinatorView.parse({
    applies: true,
    state: shownState,
    paused: shownState === 'paused' && state?.pausedAt ? { byName: pausedBy, at: state.pausedAt.toISOString(), reason: state.pauseReason } : null,
    canControl: watched && (await mayPlan(db, me, item)),
    lastTickAt: state?.lastTickAt?.toISOString() ?? null,
    budget: { usd: Math.round(facts.budget.usd * 100) / 100, capUsd: facts.budget.capUsd, minutes: facts.budget.minutes, capMinutes: facts.budget.capMinutes },
    signals: signalsOf(null),
    phases,
    questions,
    mode: autonomy?.autonomy === 'auto-assign' ? 'auto-assign' : 'propose',
    acting: shownState === 'watching' ? (capped(facts.budget) ? 'budget' : 'yes') : shownState,
    rulesOnly: !!autonomy?.noAi,
    replans: extras.replans,
    asks,
    assignees: watched && (await mayPlan(db, me, item)) ? await assigneesOf(db, item.projectId) : [],
    mergeOrder,
    releasePlan: await releasePlanOf(db, item, mergeOrder),
    log: log.map(({ l, actorName }): CoordinatorLogEntry => ({
      id: l.id,
      at: l.createdAt.toISOString(),
      kind: l.kind as CoordinatorLogEntry['kind'],
      code: l.code as CoordinatorLogEntry['code'],
      level: l.level as CoordinatorLogEntry['level'],
      phaseId: l.phaseId,
      phaseNumber: l.phaseId ? (numbers.get(l.phaseId) ?? null) : typeof l.params.phase === 'number' ? l.params.phase : null,
      signal: (l.signal as CoordinatorSignal | null) ?? null,
      params: l.params,
      actorName: l.kind === 'person' ? actorName : null,
      reason: l.reason,
    })),
  })
}

// --- Pause and resume -----------------------------------------------------------------------------------------

/**
 * A planner (PM, SA, stream lead, admin) pauses or resumes the coordinator on one item. Paused, it keeps logging what
 * it sees but notifies no one and sends no digest. Recorded on the item's timeline and in the coordinator's log.
 */
export async function setPaused(ctx: WorkCtx, me: Me, itemId: string, paused: boolean, reason: string): Promise<void> {
  const [item] = await ctx.tx.select().from(workItems).where(eq(workItems.id, itemId))
  if (!item || !(await canSeeProject(ctx.tx, me, item.projectId))) throw notFound()
  if (!(await mayPlan(ctx.tx, me, item))) throw forbidden()
  const [w] = await watchedItems(ctx.tx, itemId)
  if (!w) throw new HttpError(422, { error: 'bad_request', reason: 'coordinator_not_on' })
  const state = await lockState(ctx.tx, itemId)
  if (!!state.pausedAt === paused) throw invalidState(paused ? 'already_paused' : 'not_paused')
  const now = new Date()
  await ctx.tx
    .update(coordinatorStates)
    .set(paused ? { pausedAt: now, pausedBy: me.id, pauseReason: reason || null } : { pausedAt: null, pausedBy: null, pauseReason: null })
    .where(eq(coordinatorStates.workItemId, itemId))
  await ctx.tx.insert(coordinatorLog).values({ workItemId: itemId, kind: 'person', code: paused ? 'paused' : 'resumed', level: 'info', actorId: me.id, reason: paused ? reason || null : null })
  await recordEvent(ctx, { type: paused ? 'work_item.coordinator_paused' : 'work_item.coordinator_resumed', projectId: item.projectId, workItemId: itemId, taskId: null, reason: paused ? reason || null : null })
  if (!paused) ctx.jobs.push({ name: 'coordinator-tick', id: itemId })
}

/**
 * The watch is switched back on (a project's switch, or the kill switch turned off): the next look at each item sends
 * one summary of what is open instead of a message per problem that came up while it was off. Items never watched
 * have no snapshot and summarize on their first look anyway.
 */
export async function markRestart(tx: Conn, projectId: string | null): Promise<void> {
  await tx
    .update(coordinatorStates)
    .set({ snapshot: sql`${coordinatorStates.snapshot} || '{"summarize":true}'::jsonb` })
    .where(
      and(
        sql`${coordinatorStates.snapshot} is not null`,
        projectId ? inArray(coordinatorStates.workItemId, tx.select({ id: workItems.id }).from(workItems).where(eq(workItems.projectId, projectId))) : undefined,
      ),
    )
}

/** Ticks for every watched item of a project (it was just turned on). */
export async function queueProjectTicks(ctx: WorkCtx, projectId: string): Promise<void> {
  for (const { item } of await watchedItems(ctx.tx)) if (item.projectId === projectId) ctx.jobs.push({ name: 'coordinator-tick', id: item.id })
}
