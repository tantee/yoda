import { TaskDraftResponse, type Me, type TaskDraftInput } from '@yoda/shared'
import { and, eq, inArray, ne, sql } from 'drizzle-orm'
import { invalidState } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { taskDrafts, tasks } from '../db/schema.js'

/**
 * Drafts of a task (task views D12): what the assignee has filled in but not sent, saved as they type. Callers check
 * that `me` may see the task (`requireTaskVisible`, requester tasks included) before these run.
 */

const ACTIVE = ['open', 'in_progress']

/**
 * Drops the drafts of tasks that left their person: accepted, rejected or cancelled, skipped, confirmed from the AI's
 * draft, or unassigned or given to someone else. With `keepPersonId`, the draft of that person (the new assignee)
 * stays; the rest go.
 */
export async function dropTaskDrafts(tx: Tx, taskIds: readonly string[], keepPersonId?: string | null): Promise<void> {
  if (!taskIds.length) return
  const these = inArray(taskDrafts.taskId, [...taskIds])
  await tx.delete(taskDrafts).where(keepPersonId ? and(these, ne(taskDrafts.personId, keepPersonId)) : these)
}

/** The caller's draft of a task that is still open, else null. */
export async function getTaskDraft(db: Db | Tx, me: Me, taskId: string): Promise<TaskDraftResponse> {
  const [row] = await db
    .select({ d: taskDrafts, state: tasks.state })
    .from(taskDrafts)
    .innerJoin(tasks, eq(tasks.id, taskDrafts.taskId))
    .where(and(eq(taskDrafts.taskId, taskId), eq(taskDrafts.personId, me.id)))
  if (!row || !ACTIVE.includes(row.state)) return { draft: null }
  return TaskDraftResponse.parse({
    draft: { data: row.d.data ?? null, text: row.d.text, checks: row.d.checks, updatedAt: row.d.updatedAt.toISOString() },
  })
}

/** Saves the caller's draft: only the assignee of an open task (409 `invalid_state` otherwise). */
export async function saveTaskDraft(tx: Tx, me: Me, taskId: string, input: TaskDraftInput): Promise<TaskDraftResponse> {
  const [task] = await tx.select({ state: tasks.state, assigneeId: tasks.assigneeId }).from(tasks).where(eq(tasks.id, taskId))
  if (!task || !ACTIVE.includes(task.state) || task.assigneeId !== me.id) throw invalidState()
  const values = { data: input.data, text: input.text, checks: [...new Set(input.checks)].sort((a, b) => a - b) }
  const [row] = await tx
    .insert(taskDrafts)
    .values({ taskId, personId: me.id, ...values })
    .onConflictDoUpdate({ target: [taskDrafts.taskId, taskDrafts.personId], set: { ...values, updatedAt: sql`now()` } })
    .returning()
  return TaskDraftResponse.parse({
    draft: { data: row!.data ?? null, text: row!.text, checks: row!.checks, updatedAt: row!.updatedAt.toISOString() },
  })
}
