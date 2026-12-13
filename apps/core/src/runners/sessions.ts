import { KEEP_IDLE_DAYS, redactLog, renderDigest, runnerReaches, type KeptSessionsInput, type PackSession, type RunSessionReport, type SessionDigest } from '@yoda/shared'
import { and, eq, inArray, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { mergeRequests, people, projectMembers, projects, runners, runnerSettings, tasks, workItems, workSessions } from '../db/schema.js'
import { sensitiveDefectIds } from '../defects/ai-view.js'
import type { RunnerCtx } from './claims.js'
import { checkSafeguards } from './safeguards.js'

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
/** 1.82.0: the same for tasks parked on a command approval a person just answered (by the tasks' ids). */
export async function startHomeWindowOfTasks(tx: Tx, taskIds: string[]): Promise<void> {
  if (!taskIds.length) return
  await tx.execute(sql`
    update ${tasks} t
    set home_until = now() + make_interval(mins => coalesce((select rs.affinity_minutes from ${runnerSettings} rs where rs.id = 1), 10))
    where t.id in (${sql.join(taskIds.map((id) => sql`${id}`), sql`, `)})
      and t.home_runner_id is not null
      and coalesce((select rs.affinity_minutes from ${runnerSettings} rs where rs.id = 1), 10) > 0`)
}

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
 * Could the home runner take a follow-up in `projectId` right now (review of #112)? Online (heard from in the last
 * 2 minutes), unattended, with the `code-change` capability, its owner still a member of the project (or an admin),
 * and the usual safeguards passing: no pause, within its working hours, a free slot, AI allowed and budget left.
 * Otherwise nobody waits for it.
 */
export async function homeReady(db: Conn, homeRunnerId: string, projectId: string, now: Date, capability: 'code-change' | 'agent' = 'code-change'): Promise<typeof runners.$inferSelect | null> {
  const [home] = await db.select().from(runners).where(eq(runners.id, homeRunnerId))
  if (!home || home.revokedAt || home.paused || !home.lastSeenAt || now.getTime() - home.lastSeenAt.getTime() >= HOME_ONLINE_MS) return null
  if (home.mode !== 'unattended' || !home.capabilities.includes(capability)) return null
  const [owner] = await db.select({ isAdmin: people.isAdmin }).from(people).where(eq(people.id, home.ownerId))
  if (!owner) return null
  if (!owner.isAdmin) {
    const [m] = await db
      .select({ id: projectMembers.personId })
      .from(projectMembers)
      .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.personId, home.ownerId)))
    if (!m) return null
  }
  const refusal = await checkSafeguards(db as Tx, { runner: home } as RunnerCtx, { unattended: true, projectId, now })
  return refusal ? null : home
}

/** Home runners other than `runnerId` that hold open follow-ups in their window and could take them now. */
export async function blockingHomes(db: Conn, runnerId: string, now: Date): Promise<{ runnerId: string; projectId: string }[]> {
  const pairs = await db
    .select({ runnerId: tasks.homeRunnerId, projectId: tasks.projectId })
    .from(tasks)
    .where(and(eq(tasks.state, 'open'), sql`${tasks.homeRunnerId} is not null and ${tasks.homeRunnerId} <> ${runnerId}`, sql`${tasks.homeUntil} > ${now.toISOString()}::timestamptz`))
    .groupBy(tasks.homeRunnerId, tasks.projectId)
  const out: { runnerId: string; projectId: string }[] = []
  for (const p of pairs) if (p.runnerId && (await homeReady(db, p.runnerId, p.projectId, now))) out.push({ runnerId: p.runnerId, projectId: p.projectId })
  return out
}

/**
 * The list gate (an SQL condition on `tasks`): hides a follow-up whose home runner is one of `blocking` (in its
 * window and able to take it now, `blockingHomes`).
 */
export function homeAllows(now: Date, blocking: { runnerId: string; projectId: string }[]) {
  if (!blocking.length) return sql`true`
  const pairs = sql.join(blocking.map((b) => sql`(${b.runnerId}::uuid, ${b.projectId}::uuid)`), sql`, `)
  return sql`not (
    ${tasks.homeUntil} is not null and ${tasks.homeUntil} > ${now.toISOString()}::timestamptz
    and (${tasks.homeRunnerId}, ${tasks.projectId}) in (${pairs})
  )`
}

/** Does the task wait for its home runner now (for a runner other than `runnerId`)? Its name and window end when so. */
export async function waitsForHome(
  db: Conn,
  task: { homeRunnerId: string | null; homeUntil: Date | null; projectId: string },
  runnerId: string | null,
  now: Date,
): Promise<{ runner: string; runnerId: string; until: Date } | null> {
  if (!task.homeRunnerId || task.homeRunnerId === runnerId || !task.homeUntil || task.homeUntil <= now) return null
  const home = await homeReady(db, task.homeRunnerId, task.projectId, now)
  return home ? { runner: home.name, runnerId: home.id, until: task.homeUntil } : null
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
  if (!ws?.digest || !(await digestAllowed(db, task.workItemId))) return { session: { id: run.id, resume: false }, digest: null }
  const digest = renderDigest(ws.digest)
  return { session: { id: run.id, resume: false }, digest: digest || null }
}

/**
 * May the item's stored digest go to an agent now (review of #112)? Not when the item is (or became) a sensitive
 * defect, or its project is "do not send to AI": the check runs when the pack is built, not only when it was stored.
 */
async function digestAllowed(db: Conn, workItemId: string): Promise<boolean> {
  const [row] = await db
    .select({ noAi: projects.noAi })
    .from(workItems)
    .innerJoin(projects, eq(projects.id, workItems.projectId))
    .where(eq(workItems.id, workItemId))
  if (!row || row.noAi) return false
  return (await sensitiveDefectIds(db, [workItemId])).size === 0
}

/** The digest as stored: each part redacted (tokens, keys, passwords, ID and HN numbers) like any runner log. */
export const redactDigest = (d: SessionDigest): SessionDigest => ({ decided: redactLog(d.decided), tried: redactLog(d.tried), open: redactLog(d.open) })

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
  const sensitive = !(await digestAllowed(tx, task.workItemId))
  const digest = !sensitive && report.digest ? redactDigest(report.digest) : null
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
