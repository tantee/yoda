import { KEEP_IDLE_DAYS, renderDigest, runnerReaches, type KeptSessionsInput, type PackSession, type RunSessionReport } from '@yoda/shared'
import { and, eq, inArray, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { mergeRequests, runners, runnerSettings, tasks, workItems, workSessions } from '../db/schema.js'
import { sensitiveDefectIds } from '../defects/ai-view.js'
import type { RunnerCtx } from './claims.js'

type Conn = Db | Tx

/** Runners that keep worktrees, resume sessions and report them (`session` in the pack and in `submit_result`). */
export const RUNNER_SESSIONS_VERSION = '1.44.0'

/** D8: the home runner counts as online for the affinity when core heard from it this recently. */
export const HOME_ONLINE_MS = 2 * 60_000

/** The runner may keep and resume sessions (its reported version). */
export const keepsSessions = (runner: { version: string | null }) => runnerReaches(runner.version, RUNNER_SESSIONS_VERSION)

/**
 * D8: a new AI attempt of a task whose agent session a runner holds is offered to that runner only, for the admin's
 * affinity window (default 10 minutes, `runner_settings.affinity_minutes`; 0 turns it off). Called when the attempt
 * is created (changes requested, review comments sent, a failed pipeline, a send back, a reopen).
 */
export async function setHomeRunner(tx: Tx, taskId: string, workItemId: string, templateTaskKey: string): Promise<void> {
  await tx.execute(sql`
    update ${tasks} t
    set home_runner_id = ws.runner_id,
        home_until = now() + make_interval(mins => coalesce((select rs.affinity_minutes from ${runnerSettings} rs where rs.id = 1), 10))
    from ${workSessions} ws
    where t.id = ${taskId}
      and ws.work_item_id = ${workItemId}
      and ws.template_task_key = ${templateTaskKey}
      and ws.runner_id is not null
      and coalesce((select rs.affinity_minutes from ${runnerSettings} rs where rs.id = 1), 10) > 0`)
}

/** A runner's question was answered: the parked task's home runner (if any) gets it first, for the window. */
export async function startHomeWindow(tx: Tx, discussionIds: string[]): Promise<void> {
  if (!discussionIds.length) return
  await tx.execute(sql`
    update ${tasks} t
    set home_until = now() + make_interval(mins => coalesce((select rs.affinity_minutes from ${runnerSettings} rs where rs.id = 1), 10))
    where t.parked_discussion_id in (${sql.join(discussionIds.map((id) => sql`${id}`), sql`, `)})
      and t.home_runner_id is not null
      and coalesce((select rs.affinity_minutes from ${runnerSettings} rs where rs.id = 1), 10) > 0`)
}

/**
 * The claim gate (an SQL condition on `tasks`): the task has no home runner in its window, or `runnerId` is that
 * runner, or the home runner is offline (not heard from for 2 minutes), revoked or paused.
 */
export function homeAllows(runnerId: string, now: Date) {
  const at = now.toISOString()
  const online = new Date(now.getTime() - HOME_ONLINE_MS).toISOString()
  return sql`(
    ${tasks.homeRunnerId} is null or ${tasks.homeRunnerId} = ${runnerId} or ${tasks.homeUntil} is null or ${tasks.homeUntil} <= ${at}::timestamptz
    or not exists (
      select 1 from ${runners} hr where hr.id = ${tasks.homeRunnerId}
        and hr.revoked_at is null and not hr.paused and hr.last_seen_at > ${online}::timestamptz
    )
  )`
}

/** Does the task wait for its home runner now (for a runner other than `runnerId`)? Its name and window end when so. */
export async function waitsForHome(
  db: Conn,
  task: { homeRunnerId: string | null; homeUntil: Date | null },
  runnerId: string | null,
  now: Date,
): Promise<{ runner: string; runnerId: string; until: Date } | null> {
  if (!task.homeRunnerId || task.homeRunnerId === runnerId || !task.homeUntil || task.homeUntil <= now) return null
  const [home] = await db.select().from(runners).where(eq(runners.id, task.homeRunnerId))
  if (!home || home.revokedAt || home.paused || !home.lastSeenAt || now.getTime() - home.lastSeenAt.getTime() >= HOME_ONLINE_MS) return null
  return { runner: home.name, runnerId: home.id, until: task.homeUntil }
}

/**
 * The session a code run works in (D8), for its context pack: the work session this runner holds is resumed (its id);
 * otherwise a fresh session under the run's id. With a digest of an earlier session held elsewhere (or dropped), the
 * "# Previous attempts" section carries it. Null for runners too old to keep sessions.
 */
export async function packSession(
  db: Conn,
  rc: RunnerCtx,
  run: { id: string },
  task: { workItemId: string; templateTaskKey: string },
): Promise<{ session: PackSession; digest: string | null } | null> {
  if (!keepsSessions(rc.runner)) return null
  const [ws] = await db
    .select()
    .from(workSessions)
    .where(and(eq(workSessions.workItemId, task.workItemId), eq(workSessions.templateTaskKey, task.templateTaskKey)))
  if (ws && ws.runnerId === rc.runner.id) {
    await db.update(workSessions).set({ lastUsedAt: sql`now()` }).where(eq(workSessions.id, ws.id))
    return { session: { id: ws.sessionId, resume: true }, digest: null }
  }
  const digest = ws?.digest ? renderDigest(ws.digest) : ''
  return { session: { id: run.id, resume: false }, digest: digest || null }
}

/**
 * A code run's session after `submit_result` (or a question that parked it): this runner holds it when it kept the
 * worktree (`kept`), else nobody does. The digest is kept for a fresh session elsewhere, never for a sensitive item.
 */
export async function recordSession(
  tx: Tx,
  rc: RunnerCtx,
  task: { workItemId: string; templateTaskKey: string },
  branch: string | null,
  report: RunSessionReport,
): Promise<void> {
  const sensitive = (await sensitiveDefectIds(tx, [task.workItemId])).size > 0
  const digest = !sensitive && report.digest ? report.digest : null
  await tx
    .insert(workSessions)
    .values({
      workItemId: task.workItemId,
      templateTaskKey: task.templateTaskKey,
      runnerId: report.kept ? rc.runner.id : null,
      sessionId: report.id,
      branch,
      digest,
    })
    .onConflictDoUpdate({
      target: [workSessions.workItemId, workSessions.templateTaskKey],
      set: {
        runnerId: report.kept ? rc.runner.id : null,
        sessionId: report.id,
        branch,
        lastUsedAt: sql`now()`,
        // A run that wrote no digest leaves the last one.
        ...(digest ? { digest } : {}),
        ...(sensitive ? { digest: null } : {}),
      },
    })
}

/**
 * `kept_sessions` (D9): the runner lists the sessions it keeps (and those it dropped for its disk cap); core answers
 * which it may drop: unknown or held by another runner, the item no longer active, idle for 7 days, or its merge
 * request merged or closed (none still open on the branch). Dropped sessions stop holding their tasks.
 */
export async function keptSessions(db: Db, rc: RunnerCtx, input: KeptSessionsInput, now = new Date()): Promise<{ drop: string[] }> {
  const kept = [...new Set(input.kept)]
  const rows = kept.length
    ? await db
        .select({ ws: workSessions, itemState: workItems.state })
        .from(workSessions)
        .innerJoin(workItems, eq(workItems.id, workSessions.workItemId))
        .where(and(inArray(workSessions.sessionId, kept), eq(workSessions.runnerId, rc.runner.id)))
    : []
  const idleBefore = new Date(now.getTime() - KEEP_IDLE_DAYS * 86_400_000)
  const drop = new Set(kept.filter((id) => !rows.some((r) => r.ws.sessionId === id)))
  for (const { ws, itemState } of rows) {
    if (itemState !== 'active' || ws.lastUsedAt < idleBefore) {
      drop.add(ws.sessionId)
      continue
    }
    if (!ws.branch) continue
    const mrs = await db
      .select({ state: mergeRequests.state })
      .from(mergeRequests)
      .where(and(eq(mergeRequests.workItemId, ws.workItemId), eq(mergeRequests.sourceBranch, ws.branch)))
    if (mrs.length && !mrs.some((m) => m.state === 'opened')) drop.add(ws.sessionId)
  }
  const release = [...new Set([...drop, ...input.dropped])]
  if (release.length) {
    const held = await db
      .update(workSessions)
      .set({ runnerId: null })
      .where(and(inArray(workSessions.sessionId, release), eq(workSessions.runnerId, rc.runner.id)))
      .returning({ workItemId: workSessions.workItemId, key: workSessions.templateTaskKey })
    for (const h of held) {
      await db
        .update(tasks)
        .set({ homeRunnerId: null, homeUntil: null })
        .where(and(eq(tasks.workItemId, h.workItemId), eq(tasks.templateTaskKey, h.key), eq(tasks.homeRunnerId, rc.runner.id)))
    }
  }
  return { drop: [...drop] }
}
