import { clearGiveBackNotices } from './give-back.js'
import {
  cleanSessionText,
  clip,
  RunSessionEvent,
  type Me,
  type RunProgressNote,
  type RunSession,
  type RunSessionPost,
  type RunSessionPostResult,
  type RunSessionRun,
} from '@yoda/shared'
import { and, asc, count, desc, eq, gt, inArray, isNotNull, lt, sql } from 'drizzle-orm'
import { forbidden, invalidState, notFound } from '../auth/plugin.js'
import type { Db } from '../db/client.js'
import { agentRuns, agentTasks, events, runners, runSessionEvents, tasks } from '../db/schema.js'
import type { LiveBus } from '../live/bus.js'
import { canSeeProject } from '../work/queries.js'
import type { RunnerCtx } from './claims.js'

/**
 * A run's session (the task page's "การทำงานของ agent"): steps the runner sends while its agent works, stored per
 * run and streamed live to the people who may see the task. Runs are staff-only, like the task's runs today.
 */

/** Steps kept per run; later ones are dropped (one `note` says so). */
export const SESSION_STEPS_MAX = 2000
/** Sessions are removed this long after their run ended (the nightly sweep). */
export const SESSION_RETENTION_DAYS = 90
/** A runner may still send the last steps of a run this long after it ended (it flushes after submit / release). */
const LATE_MS = 10 * 60_000
/** Steps per page of `GET /runs/:id/session`. */
const PAGE = 500

type RunRow = typeof agentRuns.$inferSelect
type Where = { projectId: string; workItemId: string | null; taskId: string | null }

/** The project (and item / task) a run belongs to, through its workflow task or agent task. */
async function runPlace(db: Db, run: Pick<RunRow, 'taskId' | 'agentTaskId'>): Promise<Where | null> {
  if (run.taskId) {
    const [t] = await db.select({ projectId: tasks.projectId, workItemId: tasks.workItemId }).from(tasks).where(eq(tasks.id, run.taskId))
    return t ? { ...t, taskId: run.taskId } : null
  }
  if (run.agentTaskId) {
    const [a] = await db.select({ projectId: agentTasks.projectId, workItemId: agentTasks.workItemId }).from(agentTasks).where(eq(agentTasks.id, run.agentTaskId))
    return a ? { ...a, taskId: null } : null
  }
  return null
}

const toStep = (r: typeof runSessionEvents.$inferSelect): RunSessionEvent => ({
  seq: r.seq,
  at: r.at.toISOString(),
  kind: r.kind as RunSessionEvent['kind'],
  text: r.text,
  tool: r.tool,
  ok: r.ok,
})

/** Clamps a runner's clock to [run start − 1 min, now + 1 min] (a skewed clock must not reorder the view). */
function clampAt(at: string, startedAt: Date, now: Date): Date {
  const t = Date.parse(at)
  const lo = startedAt.getTime() - 60_000
  const hi = now.getTime() + 60_000
  return new Date(Number.isFinite(t) ? Math.min(hi, Math.max(lo, t)) : now.getTime())
}

/**
 * `POST /runner/runs/:id/session` (runner token): stores a batch of steps for the runner's own run, redacted and
 * cut again here, then streams them live. 404 for a run that is not this runner's; 409 `run_not_active` once
 * the run ended more than `LATE_MS` ago. At `SESSION_STEPS_MAX` the rest is dropped and `full` tells the runner
 * to stop sending.
 */
export async function storeSessionSteps(
  deps: { db: Db; bus: LiveBus; now?: () => Date },
  rc: RunnerCtx,
  runId: string,
  input: RunSessionPost,
): Promise<RunSessionPostResult> {
  const now = deps.now?.() ?? new Date()
  const stored = await deps.db.transaction(async (tx) => {
    // The run row's lock orders concurrent batches of one run (seq stays dense and unique).
    const [run] = await tx.select().from(agentRuns).where(eq(agentRuns.id, runId)).for('update')
    if (!run || run.runnerId !== rc.runner.id) throw notFound()
    if (run.state !== 'running' && (!run.endedAt || now.getTime() - run.endedAt.getTime() > LATE_MS)) throw invalidState('run_not_active')
    const [{ last }] = await tx
      .select({ last: sql<number>`coalesce(max(${runSessionEvents.seq}), 0)::int` })
      .from(runSessionEvents)
      .where(eq(runSessionEvents.runId, runId))
    if (last >= SESSION_STEPS_MAX) return { run, rows: [], full: true }
    const room = SESSION_STEPS_MAX - 1 - last
    const take = input.events.slice(0, room)
    const values = take.map((e, i) => ({
      runId,
      seq: last + 1 + i,
      at: clampAt(e.at, run.startedAt, now),
      kind: e.kind,
      text: cleanSessionText(e.text),
      tool: e.tool ? clip(cleanSessionText(e.tool), 100) : null,
      ok: e.ok ?? null,
    }))
    const full = input.events.length > room
    if (full) {
      values.push({ runId, seq: last + 1 + take.length, at: now, kind: 'note', text: `session_full:${SESSION_STEPS_MAX}`, tool: null, ok: null })
    }
    const rows = values.length ? await tx.insert(runSessionEvents).values(values).returning() : []
    // 1.81.0: the agent started: the task's give-back notices are done with (give-back.ts).
    if (last === 0 && rows.length && run.taskId) await clearGiveBackNotices(tx, run.taskId)
    return { run, rows, full }
  })
  if (stored.rows.length) {
    const place = await runPlace(deps.db, stored.run)
    if (place) {
      deps.bus.publish({
        type: 'run.session',
        projectId: place.projectId,
        workItemId: place.workItemId,
        taskId: place.taskId,
        conversationId: null,
        personId: null,
        payload: { runId, events: stored.rows.map(toStep) },
      })
    }
  }
  return { stored: stored.rows.length, full: stored.full }
}

/** 404 unless the run exists and `me` (staff) sees its project. Returns the run and where it belongs. */
export async function visibleRun(db: Db, me: Me, runId: string): Promise<{ run: RunRow; place: Where }> {
  if (!me.isStaff) throw forbidden()
  const [run] = await db.select().from(agentRuns).where(eq(agentRuns.id, runId))
  const place = run ? await runPlace(db, run) : null
  if (!run || !place || !(await canSeeProject(db, me, place.projectId))) throw notFound()
  return { run, place }
}

async function runViews(db: Db, where: ReturnType<typeof eq>): Promise<RunSessionRun[]> {
  const rows = await db
    .select({
      id: agentRuns.id,
      state: agentRuns.state,
      runnerName: runners.name,
      startedAt: agentRuns.startedAt,
      endedAt: agentRuns.endedAt,
      steps: sql<number>`(select count(*)::int from ${runSessionEvents} s where s.run_id = ${agentRuns.id})`,
    })
    .from(agentRuns)
    .innerJoin(runners, eq(runners.id, agentRuns.runnerId))
    .where(where)
    .orderBy(desc(agentRuns.startedAt), desc(agentRuns.id))
    .limit(20)
  return rows.map((r) => ({
    id: r.id,
    state: r.state as RunSessionRun['state'],
    runnerName: r.runnerName,
    startedAt: r.startedAt.toISOString(),
    endedAt: r.endedAt?.toISOString() ?? null,
    steps: Number(r.steps),
  }))
}

/** `GET /tasks/:id/runs`: a workflow task's runner runs, newest first (staff who see its project). */
export async function listTaskRuns(db: Db, me: Me, taskId: string): Promise<RunSessionRun[]> {
  if (!me.isStaff) throw forbidden()
  const [t] = await db.select({ projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, taskId))
  if (!t || !(await canSeeProject(db, me, t.projectId))) throw notFound()
  return runViews(db, eq(agentRuns.taskId, taskId))
}

/** `GET /agent-tasks/:id/runs`: an agent task's runs, newest first (staff who see its project). */
export async function listAgentTaskRuns(db: Db, me: Me, agentTaskId: string): Promise<RunSessionRun[]> {
  if (!me.isStaff) throw forbidden()
  const [a] = await db.select({ projectId: agentTasks.projectId }).from(agentTasks).where(eq(agentTasks.id, agentTaskId))
  if (!a || !(await canSeeProject(db, me, a.projectId))) throw notFound()
  return runViews(db, eq(agentRuns.agentTaskId, agentTaskId))
}

/**
 * `GET /runs/:id/session?after=<seq>`: the run, its steps after `after` (a page, oldest first) and its progress
 * notes (`post_progress`, also all an older runner shows).
 */
export async function getRunSession(db: Db, me: Me, runId: string, after = 0): Promise<RunSession> {
  const { run, place } = await visibleRun(db, me, runId)
  const [view] = await runViews(db, eq(agentRuns.id, run.id))
  const rows = await db
    .select()
    .from(runSessionEvents)
    .where(and(eq(runSessionEvents.runId, runId), gt(runSessionEvents.seq, after)))
    .orderBy(asc(runSessionEvents.seq))
    .limit(PAGE + 1)
  const notes = await db
    .select({ at: events.createdAt, payload: events.payload })
    .from(events)
    .where(and(eq(events.type, 'run.progress'), eq(events.projectId, place.projectId), sql`${events.payload}->>'runId' = ${runId}`))
    .orderBy(asc(events.seq))
    .limit(200)
  const progress: RunProgressNote[] = notes.map((n) => ({
    at: n.at.toISOString(),
    note: cleanSessionText(String((n.payload as { note?: unknown } | null)?.note ?? '')),
  }))
  const page = rows.slice(0, PAGE).map(toStep)
  const [{ n }] = await db.select({ n: count() }).from(runSessionEvents).where(and(eq(runSessionEvents.runId, runId), eq(runSessionEvents.kind, 'note'), sql`${runSessionEvents.text} like 'session_full:%'`))
  return { run: view!, events: page, progress, more: rows.length > PAGE, full: n > 0 }
}

/** Nightly: removes the sessions of runs that ended more than `SESSION_RETENTION_DAYS` ago. */
export async function pruneSessions(db: Db, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - SESSION_RETENTION_DAYS * 86_400_000)
  const old = db.select({ id: agentRuns.id }).from(agentRuns).where(and(isNotNull(agentRuns.endedAt), lt(agentRuns.endedAt, cutoff)))
  const gone = await db.delete(runSessionEvents).where(inArray(runSessionEvents.runId, old)).returning({ id: runSessionEvents.id })
  return gone.length
}
