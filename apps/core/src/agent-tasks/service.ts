import {
  AGENT_PRESETS,
  STAFF_AGENT_PRESETS,
  AgentTask,
  AgentTaskCreate,
  type AgentPresetView,
  type AgentResult,
  type AgentTaskList,
  type Me,
} from '@yoda/shared'
import { and, desc, eq, gt, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { agentRuns, agentTasks, events, people, projectMembers, projectRepos, projects, runners, tasks, workItemRepos, workItems } from '../db/schema.js'
import { lockProject } from '../projects/access.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { monthMinutes, runMinutes } from './budget.js'
import { canSeeProject } from '../work/queries.js'

type Conn = Db | Tx
export type AgentTaskRow = typeof agentTasks.$inferSelect

/** Runners seen within this long count as online. */
const ONLINE_MS = 10 * 60_000

/** The presets staff start by hand (`refresh` runs on the knowledge-refresh schedule). */
export function listPresets(): AgentPresetView[] {
  return STAFF_AGENT_PRESETS.map((k) => AGENT_PRESETS[k]).map(({ key, title, description, outputs, exec, timeoutMinutes, maxCostUsd }) => ({
    key,
    title,
    description,
    outputs,
    exec,
    timeoutMinutes,
    maxCostUsd,
  }))
}

async function isPm(db: Conn, me: Me, projectId: string): Promise<boolean> {
  if (me.isAdmin) return true
  const [row] = await db
    .select({ one: sql<number>`1` })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.personId, me.id), sql`'PM' = any(${projectMembers.roles})`))
  return !!row
}

const unprocessable = (reason: string) => new HttpError(422, { error: 'bad_request', reason })

/**
 * Creates an agent task on a work item (and optionally one of its tasks): staff who see the project, an active
 * work item, a project not marked "do not send to AI". Repos must be linked to the project; by default the work
 * item's, else every repo of the project. Read-only and report-out in phase 1; it queues at once (D12 applies to
 * the secretary only). Returns the new id.
 */
export async function createAgentTask(deps: WorkDeps, me: Me, workItemId: string, input: AgentTaskCreate): Promise<string> {
  if (!me.isStaff) throw forbidden()
  const body = AgentTaskCreate.parse(input)
  const preset = AGENT_PRESETS[body.presetKey]
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const { tx } = ctx
    const [ref] = await tx.select({ projectId: workItems.projectId }).from(workItems).where(eq(workItems.id, workItemId))
    if (!ref || !(await canSeeProject(tx, me, ref.projectId))) throw notFound()
    await lockProject(tx, ref.projectId, 'share')
    const [project] = await tx.select({ noAi: projects.noAi }).from(projects).where(eq(projects.id, ref.projectId))
    if (!project) throw notFound()
    if (project.noAi) throw invalidState('no_ai')
    const [item] = await tx.select({ state: workItems.state }).from(workItems).where(eq(workItems.id, workItemId))
    if (item?.state !== 'active') throw invalidState('work_item_not_active')
    if (body.taskId) {
      const [t] = await tx.select({ workItemId: tasks.workItemId }).from(tasks).where(eq(tasks.id, body.taskId))
      if (t?.workItemId !== workItemId) throw unprocessable('task_not_on_work_item')
    }
    const linked = await tx
      .select({ id: projectRepos.id })
      .from(projectRepos)
      .where(eq(projectRepos.projectId, ref.projectId))
    const linkedIds = new Set(linked.map((r) => r.id))
    let repoIds: string[]
    if (body.repoIds) {
      repoIds = [...new Set(body.repoIds)]
      if (repoIds.some((id) => !linkedIds.has(id))) throw unprocessable('repo_not_linked')
    } else {
      const own = await tx.select({ id: workItemRepos.repoId }).from(workItemRepos).where(eq(workItemRepos.workItemId, workItemId))
      repoIds = (own.length ? own.map((r) => r.id) : [...linkedIds]).filter((id) => linkedIds.has(id)).slice(0, 10)
    }
    const [row] = await tx
      .insert(agentTasks)
      .values({
        projectId: ref.projectId,
        workItemId,
        taskId: body.taskId ?? null,
        presetKey: body.presetKey,
        goal: body.goal,
        repoIds,
        outputs: preset.outputs,
        exec: body.exec ?? preset.exec,
        web: body.web ?? true,
        timeoutMinutes: body.timeoutMinutes ?? preset.timeoutMinutes,
        maxCostUsd: preset.maxCostUsd.toFixed(2),
        createdBy: me.id,
      })
      .returning({ id: agentTasks.id })
    await recordEvent(ctx, {
      type: 'agent_task.created',
      projectId: ref.projectId,
      workItemId,
      taskId: null,
      payload: { agentTaskId: row!.id, presetKey: body.presetKey, anchorTaskId: body.taskId ?? null, repos: repoIds.length, exec: body.exec ?? preset.exec, web: body.web ?? true },
    })
    return row!.id
  })
}

/** Agent task rows → the API view, with their latest run, progress, minutes and cost. */
export async function toViews(db: Conn, rows: AgentTaskRow[]): Promise<AgentTask[]> {
  if (!rows.length) return []
  const ids = rows.map((r) => r.id)
  const personIds = [...new Set(rows.flatMap((r) => [r.createdBy, r.decidedBy]).filter((x): x is string => !!x))]
  const repoIds = [...new Set(rows.flatMap((r) => r.repoIds))]
  const [names, repos, latest, totals, progress] = await Promise.all([
    db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, personIds)),
    repoIds.length
      ? db.select({ id: projectRepos.id, path: projectRepos.pathWithNamespace }).from(projectRepos).where(inArray(projectRepos.id, repoIds))
      : Promise.resolve([]),
    db
      .selectDistinctOn([agentRuns.agentTaskId], {
        agentTaskId: agentRuns.agentTaskId,
        runId: agentRuns.id,
        state: agentRuns.state,
        runnerName: runners.name,
        startedAt: agentRuns.startedAt,
        heartbeatAt: agentRuns.heartbeatAt,
        endedAt: agentRuns.endedAt,
        error: agentRuns.error,
      })
      .from(agentRuns)
      .innerJoin(runners, eq(runners.id, agentRuns.runnerId))
      .where(inArray(agentRuns.agentTaskId, ids))
      .orderBy(agentRuns.agentTaskId, desc(agentRuns.startedAt), desc(agentRuns.id)),
    db
      .select({
        agentTaskId: agentRuns.agentTaskId,
        minutes: sql<number>`coalesce(sum(${runMinutes}), 0)::int`,
        cost: sql<string | null>`sum((${agentRuns.usage}->>'costUsd')::numeric)`,
      })
      .from(agentRuns)
      .where(inArray(agentRuns.agentTaskId, ids))
      .groupBy(agentRuns.agentTaskId),
    db
      .selectDistinctOn([sql`${events.payload}->>'agentTaskId'`], {
        agentTaskId: sql<string>`${events.payload}->>'agentTaskId'`,
        runId: sql<string>`${events.payload}->>'runId'`,
        note: sql<string>`${events.payload}->>'note'`,
      })
      .from(events)
      .where(and(eq(events.type, 'run.progress'), inArray(sql`${events.payload}->>'agentTaskId'`, ids)))
      .orderBy(sql`${events.payload}->>'agentTaskId'`, desc(events.seq)),
  ])
  const nameOf = new Map(names.map((n) => [n.id, n.name]))
  const pathOf = new Map(repos.map((r) => [r.id, r.path]))
  const runOf = new Map(latest.map((r) => [r.agentTaskId!, r]))
  const totalOf = new Map(totals.map((r) => [r.agentTaskId!, r]))
  const progressOf = new Map(progress.map((p) => [p.agentTaskId, p]))
  return rows.map((r) => {
    const run = runOf.get(r.id)
    const total = totalOf.get(r.id)
    const note = progressOf.get(r.id)
    return AgentTask.parse({
      id: r.id,
      projectId: r.projectId,
      workItemId: r.workItemId,
      taskId: r.taskId,
      presetKey: r.presetKey,
      goal: r.goal,
      repos: r.repoIds.flatMap((id) => (pathOf.has(id) ? [{ id, path: pathOf.get(id)! }] : [])),
      outputs: r.outputs,
      exec: r.exec,
      web: r.web,
      timeoutMinutes: r.timeoutMinutes,
      maxCostUsd: Number(r.maxCostUsd),
      state: r.state,
      createdById: r.createdBy,
      createdByName: r.createdBy ? (nameOf.get(r.createdBy) ?? '') : '',
      knowledgeIds: r.knowledgeIds,
      decidedByName: r.decidedBy ? (nameOf.get(r.decidedBy) ?? null) : null,
      decidedAt: r.decidedAt?.toISOString() ?? null,
      reason: r.reason,
      result: (r.result as AgentResult | null) ?? null,
      run: run
        ? {
            state: run.state,
            runnerName: run.runnerName,
            startedAt: run.startedAt.toISOString(),
            heartbeatAt: run.heartbeatAt.toISOString(),
            endedAt: run.endedAt?.toISOString() ?? null,
            progress: note && note.runId === run.runId ? note.note : null,
            error: run.error,
          }
        : null,
      minutes: Number(total?.minutes ?? 0),
      costUsd: total?.cost == null ? null : Number(total.cost),
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    })
  })
}

/** Runner minutes spent on the project's agent tasks this Asia/Bangkok month. */
export const projectMonthMinutes = (db: Conn, projectId: string): Promise<number> => monthMinutes(db, projectId)

/** Runners that can take agent tasks of the project now: `agent` capability, live, seen lately, owner sees it. */
async function runnersOnline(db: Conn, projectId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(runners)
    .innerJoin(people, eq(people.id, runners.ownerId))
    .where(
      and(
        sql`'agent' = any(${runners.capabilities})`,
        isNull(runners.revokedAt),
        eq(runners.paused, false),
        isNotNull(runners.lastSeenAt),
        gt(runners.lastSeenAt, new Date(Date.now() - ONLINE_MS)),
        sql`(${people.isAdmin} or exists (select 1 from ${projectMembers} pm where pm.project_id = ${projectId} and pm.person_id = ${runners.ownerId}))`,
      ),
    )
  return Number(row?.n ?? 0)
}

/** `GET /work-items/:id/agent-tasks`: staff who see the project. */
export async function listAgentTasks(db: Conn, me: Me, workItemId: string): Promise<AgentTaskList> {
  if (!me.isStaff) throw forbidden()
  const [item] = await db.select({ projectId: workItems.projectId }).from(workItems).where(eq(workItems.id, workItemId))
  if (!item || !(await canSeeProject(db, me, item.projectId))) throw notFound()
  const rows = await db
    .select()
    .from(agentTasks)
    .where(eq(agentTasks.workItemId, workItemId))
    .orderBy(desc(agentTasks.createdAt), desc(agentTasks.id))
    .limit(50)
  return listView(db, item.projectId, rows)
}

async function listView(db: Conn, projectId: string, rows: AgentTaskRow[]): Promise<AgentTaskList> {
  const [tasksView, minutes, online, [p]] = await Promise.all([
    toViews(db, rows),
    projectMonthMinutes(db, projectId),
    runnersOnline(db, projectId),
    db.select({ budget: projects.runnerMinutesBudget }).from(projects).where(eq(projects.id, projectId)),
  ])
  return { tasks: tasksView, monthMinutes: minutes, monthBudget: p?.budget ?? null, runnersOnline: online }
}

/** `GET /projects/:id/agent-tasks?preset=refresh`: a project's agent tasks (all, or one preset's), newest first. */
export async function listProjectAgentTasks(db: Conn, me: Me, projectId: string, presetKey?: string): Promise<AgentTaskList> {
  if (!me.isStaff) throw forbidden()
  if (!(await canSeeProject(db, me, projectId))) throw notFound()
  const rows = await db
    .select()
    .from(agentTasks)
    .where(and(eq(agentTasks.projectId, projectId), presetKey ? eq(agentTasks.presetKey, presetKey) : undefined))
    .orderBy(desc(agentTasks.createdAt), desc(agentTasks.id))
    .limit(50)
  return listView(db, projectId, rows)
}

/** One agent task for staff who see its project. */
export async function getAgentTask(db: Conn, me: Me, id: string): Promise<AgentTask> {
  if (!me.isStaff) throw forbidden()
  const [row] = await db.select().from(agentTasks).where(eq(agentTasks.id, id))
  if (!row || !(await canSeeProject(db, me, row.projectId))) throw notFound()
  return (await toViews(db, [row]))[0]!
}

/** Locks the agent task's project (share), then the task row; 404 when gone or not visible to `me`. */
async function lockForPerson(tx: Tx, me: Me, id: string): Promise<AgentTaskRow> {
  const [ref] = await tx.select({ projectId: agentTasks.projectId }).from(agentTasks).where(eq(agentTasks.id, id))
  if (!ref || !(await canSeeProject(tx, me, ref.projectId))) throw notFound()
  await lockProject(tx, ref.projectId, 'share')
  const [row] = await tx.select().from(agentTasks).where(eq(agentTasks.id, id)).for('update')
  if (!row) throw notFound()
  return row
}

/** Who may cancel, keep or discard: the person who asked, the project's PMs, admins. */
async function requireDecider(tx: Tx, me: Me, row: AgentTaskRow): Promise<void> {
  if (!me.isStaff) throw forbidden()
  if (row.createdBy && row.createdBy === me.id) return
  if (!(await isPm(tx, me, row.projectId))) throw forbidden()
}

export async function recordAgentEvent(
  ctx: WorkCtx,
  row: Pick<AgentTaskRow, 'id' | 'projectId' | 'workItemId'>,
  type: 'agent_task.cancelled' | 'agent_task.submitted' | 'agent_task.accepted' | 'agent_task.discarded' | 'agent_task.failed' | 'agent_task.expired',
  extra: { reason?: string | null; payload?: Record<string, unknown> } = {},
): Promise<void> {
  await recordEvent(ctx, {
    type,
    projectId: row.projectId,
    workItemId: row.workItemId,
    taskId: null,
    reason: extra.reason ?? null,
    payload: { agentTaskId: row.id, ...extra.payload },
  })
}

/**
 * Cancels a queued or running agent task (the person who asked, a PM, an admin). A live run is ended `released`
 * (reason `cancelled`): its next heartbeat is refused, so the runner stops.
 */
export async function cancelAgentTask(deps: WorkDeps, me: Me, id: string): Promise<void> {
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const row = await lockForPerson(ctx.tx, me, id)
    await requireDecider(ctx.tx, me, row)
    if (row.state !== 'queued' && row.state !== 'running') throw invalidState('not_cancellable')
    const ended = await ctx.tx
      .update(agentRuns)
      .set({ state: 'released', endedAt: sql`now()`, error: null })
      .where(and(eq(agentRuns.agentTaskId, id), eq(agentRuns.state, 'running')))
      .returning({ id: agentRuns.id, runnerId: agentRuns.runnerId })
    for (const r of ended) {
      await recordEvent(ctx, {
        type: 'run.released',
        projectId: row.projectId,
        workItemId: row.workItemId,
        taskId: null,
        reason: 'cancelled',
        payload: { runId: r.id, runnerId: r.runnerId, agentTaskId: id },
      })
    }
    await ctx.tx.update(agentTasks).set({ state: 'cancelled', reason: 'cancelled', updatedAt: sql`now()` }).where(eq(agentTasks.id, id))
    await recordAgentEvent(ctx, row, 'agent_task.cancelled')
  })
}

/** Keeps (`accept`) or discards a submitted result (the person who asked, a PM, an admin). */
export async function decideAgentTask(deps: WorkDeps, me: Me, id: string, decision: 'accept' | 'discard'): Promise<void> {
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const row = await lockForPerson(ctx.tx, me, id)
    await requireDecider(ctx.tx, me, row)
    if (row.state !== 'submitted') throw invalidState('not_submitted')
    const state = decision === 'accept' ? 'accepted' : 'discarded'
    await ctx.tx
      .update(agentTasks)
      .set({ state, decidedBy: me.id, decidedAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(agentTasks.id, id))
    await recordAgentEvent(ctx, row, decision === 'accept' ? 'agent_task.accepted' : 'agent_task.discarded')
  })
}
