import {
  classifyGiveBack,
  GIVE_BACK_BLOCKED_MINUTES,
  GIVE_BACK_STRIKE_AFTER,
  giveBackBackoffMinutes,
  giveBackBlockedThai,
  giveBackThai,
  redactGiveBack,
  TRANSIENT_GIVE_BACKS,
  type GiveBackCause,
  type GiveBackView,
  type HostName,
} from '@yoda/shared'
import { and, desc, eq, inArray, isNull, like, ne, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { agentRuns, codeHostConnections, events, notifications, projectRepos, tasks, workItems } from '../db/schema.js'
import { notify, projectPms } from '../notifications/service.js'
import type { WorkCtx } from '../work/context.js'

/**
 * 1.81.0: a run given back with a cause (docs/design/runner-supervised-approvals.md, part G).
 *
 * - The cause is kept on the run (`agent_runs.give_back`), redacted again here, with how many runs of the task in a
 *   row gave it back for the same cause (`count`, `since`) and when the task may be claimed again (`retryAt`: 1, 2,
 *   5, 10, then every 15 minutes). Core enforces the wait (claims.ts): for every runner when the code host failed, for
 *   the runner that gave it back when its own machine did. From the 7th give-back of a code-host streak each one is a
 *   strike; a machine's own streak never strikes the task, and that runner then waits an hour between tries.
 * - The timeline has one entry per cause in a row: the first give-back's `run.released` (or `run.failed`), its
 *   `giveBack` updated with each repeat (count, last time, next retry). A repeat adds no entry.
 * - A cause that does not pass by itself (the runner's credentials, its disk, a missing agent) is a needs-attention
 *   notice to the PMs and the assignee, once per run of causes. After 30 minutes blocked on one cause they hear it once
 *   ("รอบพัฒนาไม่เริ่ม เพราะ GitLab ใช้ไม่ได้"). Both are cleared (marked read) when a run of the task succeeds.
 */

/**
 * Security re-review of 1.81.0 (R2): past `GIVE_BACK_STRIKE_AFTER` give-backs of one machine's own cause, that runner
 * waits an hour between tries (a code-host cause strikes the task instead). Other runners are not held.
 */
export const GIVE_BACK_MACHINE_HOLD_MINUTES = 60

export type StoredGiveBack = NonNullable<typeof agentRuns.$inferSelect.giveBack>

const RUNNER_ENVIRONMENT = 'runner_environment: '

/**
 * The cause of a release: the runner's own (1.81+), redacted again; for an older runner, read from its
 * `runner_environment: …` reason. Null for a release without one (the runner stopped, the task went away).
 */
export function causeOf(input: { reason: string; cause?: GiveBackCause | undefined }, now: Date): GiveBackCause | null {
  if (input.cause) return { category: input.cause.category, message: redactGiveBack(input.cause.message), at: input.cause.at }
  if (!input.reason.startsWith(RUNNER_ENVIRONMENT)) return null
  const text = input.reason.slice(RUNNER_ENVIRONMENT.length)
  return { category: classifyGiveBack(text), message: redactGiveBack(text), at: now.toISOString() }
}

/**
 * The give-back to store on the run: the streak it continues and the backoff. Security review of 1.81.0 (M3): a cause
 * of the code host's (transient: every runner meets it) continues the task's streak (its run before this one); a
 * cause of this machine's (its access, disk, agent) continues only this runner's own streak on the task, so another
 * runner's run in between neither ends nor adds to it.
 */
export async function nextGiveBack(tx: Tx, taskId: string, runId: string, runnerId: string, cause: GiveBackCause, now: Date): Promise<StoredGiveBack> {
  const transient = TRANSIENT_GIVE_BACKS.has(cause.category)
  const [prev] = await tx
    .select({ giveBack: agentRuns.giveBack })
    .from(agentRuns)
    .where(and(eq(agentRuns.taskId, taskId), ne(agentRuns.id, runId), ...(transient ? [] : [eq(agentRuns.runnerId, runnerId)])))
    .orderBy(desc(agentRuns.startedAt), desc(agentRuns.id))
    .limit(1)
  const same = prev?.giveBack && prev.giveBack.category === cause.category ? prev.giveBack : null
  const count = (same?.count ?? 0) + 1
  const [task] = await tx.select({ projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, taskId))
  return {
    ...cause,
    host: task ? await hostNameOf(tx, task.projectId) : 'GitLab',
    count,
    since: same?.since ?? now.toISOString(),
    retryAt: new Date(now.getTime() + (!transient && count > GIVE_BACK_STRIKE_AFTER ? GIVE_BACK_MACHINE_HOLD_MINUTES : giveBackBackoffMinutes(count)) * 60_000).toISOString(),
  }
}

/** As the task page shows it. */
export const giveBackView = (g: StoredGiveBack): GiveBackView => ({
  category: g.category,
  message: g.message,
  at: g.at,
  count: g.count,
  since: g.since,
  // Kept even when passed: the page says "ลองใหม่ใน N นาที" only while it is ahead (by the viewer's clock).
  retryAt: g.retryAt,
  transient: TRANSIENT_GIVE_BACKS.has(g.category),
  host: g.host ?? 'GitLab',
})

/**
 * A repeat of a cause in a row: the streak's timeline entry (its first give-back's) gets the new count, time and
 * retry instead of a new entry. False when there is none to update (the caller records one).
 */
export async function updateStreakEvent(ctx: WorkCtx, task: { id: string; projectId: string; workItemId: string }, g: StoredGiveBack): Promise<boolean> {
  const [ev] = await ctx.tx
    .select({ id: events.id, payload: events.payload })
    .from(events)
    .where(and(eq(events.taskId, task.id), inArray(events.type, ['run.released', 'run.failed']), sql`${events.payload} -> 'giveBack' ->> 'since' = ${g.since}`))
    .orderBy(desc(events.createdAt))
    .limit(1)
  if (!ev) return false
  const payload = { ...(ev.payload as Record<string, unknown>), giveBack: { ...g, lastAt: g.at } }
  await ctx.tx.update(events).set({ payload }).where(eq(events.id, ev.id))
  ctx.emitted.push({ type: 'run.released', projectId: task.projectId, workItemId: task.workItemId, taskId: task.id, conversationId: null, personId: null })
  return true
}

/** The code host's name for the notices: GitHub when every repository of the project is on GitHub, else GitLab. */
export async function hostNameOf(tx: Db | Tx, projectId: string): Promise<HostName> {
  const rows = await tx
    .select({ type: codeHostConnections.type })
    .from(projectRepos)
    .innerJoin(codeHostConnections, eq(codeHostConnections.id, projectRepos.connectionId))
    .where(eq(projectRepos.projectId, projectId))
  return rows.length && rows.every((r) => r.type === 'github') ? 'GitHub' : 'GitLab'
}

const noticeKeys = (taskId: string) => [`give-back:${taskId}:%`, `give-back-blocked:${taskId}:%`]

/**
 * The notices of a give-back: a cause that needs a person (not transient), once per streak; and a round blocked for
 * `GIVE_BACK_BLOCKED_MINUTES` on one cause, once per streak. To the PMs and lead of the item and the task's assignee.
 */
export async function noticeGiveBack(ctx: WorkCtx, task: { id: string; projectId: string; workItemId: string; assigneeId: string | null }, g: StoredGiveBack, now: Date): Promise<void> {
  const transient = TRANSIENT_GIVE_BACKS.has(g.category)
  const blocked = now.getTime() - Date.parse(g.since) >= GIVE_BACK_BLOCKED_MINUTES * 60_000
  if (transient && !blocked) return
  const host = g.host ?? 'GitLab'
  // The task's assignee; an AI task has none, so the work item's owner (who waits for the round).
  const [item] = task.assigneeId ? [] : await ctx.tx.select({ ownerId: workItems.ownerId }).from(workItems).where(eq(workItems.id, task.workItemId))
  const assignee = task.assigneeId ?? item?.ownerId ?? null
  const people = new Set([...(await projectPms(ctx, task.projectId, task.workItemId)), ...(assignee ? [assignee] : [])])
  for (const personId of people) {
    if (!transient) {
      await notify(ctx, {
        personId,
        kind: 'action',
        title: `รันเนอร์ทำงานนี้ไม่ได้: ${giveBackThai(g, host)} / A runner cannot work this task`,
        // Security review of 1.81.0 (L1): no runner message in a notice (it may go out by e-mail, LINE or Telegram);
        // the task page has it for staff.
        body: 'ต้องมีคนแก้ที่เครื่องรันเนอร์หรือสิทธิ์ของมัน ดูรายละเอียดในหน้างาน / Someone needs to fix the runner or its access; the task page has the details.',
        link: `/todo/${task.id}`,
        dedupeKey: `give-back:${task.id}:${g.since}`,
      })
    }
    if (blocked) {
      await notify(ctx, {
        personId,
        kind: 'work_item_stuck',
        title: `${giveBackBlockedThai(g.category, host)} / The round has not started for ${GIVE_BACK_BLOCKED_MINUTES} minutes`,
        body: `${giveBackThai(g, host)} (${g.count} ครั้ง / times)`,
        link: `/todo/${task.id}`,
        dedupeKey: `give-back-blocked:${task.id}:${g.since}`,
      })
    }
  }
}

/**
 * A run of the task succeeded: its give-back notices are done with (marked read). Security review of 1.81.0 (M2): not
 * when a retry merely starts, which would hide a task that keeps failing at the same place.
 */
export async function clearGiveBackNotices(tx: Db | Tx, taskId: string): Promise<void> {
  await tx
    .update(notifications)
    .set({ readAt: sql`now()` })
    .where(and(isNull(notifications.readAt), sql`(${like(notifications.dedupeKey, noticeKeys(taskId)[0]!)} or ${like(notifications.dedupeKey, noticeKeys(taskId)[1]!)})`))
}

const TRANSIENT_SQL = sql.raw(`(${[...TRANSIENT_GIVE_BACKS].map((c) => `'${c}'`).join(', ')})`)

/**
 * SQL: the task waits out a give-back's backoff for this runner. Security review of 1.81.0 (M3): a cause of the code
 * host's holds every runner off; a cause of one machine's (its access, disk, agent) holds off that runner only.
 */
export const backingOff = (now: Date, runnerId: string) =>
  sql<boolean>`exists (select 1 from ${agentRuns} gb where gb.task_id = ${tasks.id} and (gb.give_back ->> 'retryAt')::timestamptz > ${now.toISOString()}::timestamptz and ((gb.give_back ->> 'category') in ${TRANSIENT_SQL} or gb.runner_id = ${runnerId}))`

/** When this runner may claim the task again, or null (no give-back's backoff ahead for it). */
export async function retryAtOf(tx: Db | Tx, taskId: string, now: Date, runnerId: string): Promise<string | null> {
  const [row] = await tx
    .select({ at: sql<string | null>`max((${agentRuns.giveBack} ->> 'retryAt')::timestamptz)` })
    .from(agentRuns)
    .where(and(eq(agentRuns.taskId, taskId), sql`((${agentRuns.giveBack} ->> 'category') in ${TRANSIENT_SQL} or ${agentRuns.runnerId} = ${runnerId})`))
  const at = row?.at ? new Date(row.at) : null
  return at && at.getTime() > now.getTime() ? at.toISOString() : null
}
