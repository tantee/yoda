import { OUTSIDE_LINK_MAX_FILES, TaskDraftResponse, cleanViewData, type Attachment, type Me, type TaskDraftInput, type TaskViewData } from '@yoda/shared'
import { and, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { invalidState } from '../auth/plugin.js'
import { attachmentsByIds } from '../attachments/service.js'
import type { Db, Tx } from '../db/client.js'
import { attachments, taskDrafts, tasks } from '../db/schema.js'
import { foundDefects } from '../test-env/defects.js'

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

/** Resolves draft attachment ids in order, skipping rows that no longer exist. */
async function draftFiles(db: Db | Tx, ids: string[]): Promise<Attachment[]> {
  if (!ids.length) return []
  const byId = await attachmentsByIds(db, ids)
  return ids.map((id) => byId.get(id)).filter((a): a is Attachment => !!a && !a.purgedAt)
}

/** The files attached to the caller's draft of a task (newest last, in upload order). */
export async function draftFilesOf(db: Db | Tx, taskId: string, personId: string): Promise<Attachment[]> {
  const [row] = await db
    .select({ ids: taskDrafts.attachmentIds })
    .from(taskDrafts)
    .where(and(eq(taskDrafts.taskId, taskId), eq(taskDrafts.personId, personId)))
  return row ? draftFiles(db, row.ids) : []
}

/** The attachment ids of the caller's draft (for submit: files uploaded for the draft join the result). */
export async function myDraftAttachmentIds(db: Db | Tx, taskId: string, personId: string): Promise<string[]> {
  const [row] = await db
    .select({ ids: taskDrafts.attachmentIds })
    .from(taskDrafts)
    .where(and(eq(taskDrafts.taskId, taskId), eq(taskDrafts.personId, personId)))
  return row?.ids ?? []
}

/** The caller's draft of a task that is still open, else null. */
export async function getTaskDraft(db: Db | Tx, me: Me, taskId: string): Promise<TaskDraftResponse> {
  const [row] = await db
    .select({ d: taskDrafts, state: tasks.state })
    .from(taskDrafts)
    .innerJoin(tasks, eq(tasks.id, taskDrafts.taskId))
    .where(and(eq(taskDrafts.taskId, taskId), eq(taskDrafts.personId, me.id)))
  if (!row || !ACTIVE.includes(row.state)) return { draft: null }
  return draftResponse(db, me.id, taskId, row.d)
}

async function draftResponse(
  db: Db | Tx,
  personId: string,
  taskId: string,
  row: typeof taskDrafts.$inferSelect,
): Promise<TaskDraftResponse> {
  const attachments = await draftFiles(db, row.attachmentIds)
  return TaskDraftResponse.parse({
    draft: {
      data: row.data ?? null,
      text: row.text,
      checks: row.checks,
      updatedAt: row.updatedAt.toISOString(),
      ...(attachments.length ? { attachmentIds: attachments.map((a) => a.id), attachments } : {}),
    },
  })
}

/** Saves the caller's draft: only the assignee of an open task (409 `invalid_state` otherwise). */
export async function saveTaskDraft(tx: Tx, me: Me, taskId: string, input: TaskDraftInput): Promise<TaskDraftResponse> {
  const [task] = await tx
    .select({ state: tasks.state, assigneeId: tasks.assigneeId, workItemId: tasks.workItemId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
  if (!task || !ACTIVE.includes(task.state) || task.assigneeId !== me.id) throw invalidState()
  const data = input.data ? await cleanDraftData(tx, me, taskId, task.workItemId, input.data) : input.data
  const values = { data, text: input.text, checks: [...new Set(input.checks)].sort((a, b) => a - b) }
  const [row] = await tx
    .insert(taskDrafts)
    .values({ taskId, personId: me.id, ...values })
    .onConflictDoUpdate({ target: [taskDrafts.taskId, taskDrafts.personId], set: { ...values, updatedAt: sql`now()` } })
    .returning()
  return draftResponse(tx, me.id, taskId, row!)
}

/** Adds a file to the caller's draft (creating the draft row if needed); at most 20 files. */
export async function addTaskDraftFile(tx: Tx, taskId: string, personId: string, attachmentId: string): Promise<void> {
  await tx.insert(taskDrafts).values({ taskId, personId, attachmentIds: [] }).onConflictDoNothing()
  const [row] = await tx
    .select({ ids: taskDrafts.attachmentIds })
    .from(taskDrafts)
    .where(and(eq(taskDrafts.taskId, taskId), eq(taskDrafts.personId, personId)))
    .for('update')
  if (!row) throw invalidState()
  if (row.ids.includes(attachmentId)) return
  if (row.ids.length >= OUTSIDE_LINK_MAX_FILES) throw invalidState('too_many_files')
  await tx
    .update(taskDrafts)
    .set({ attachmentIds: [...row.ids, attachmentId], updatedAt: sql`now()` })
    .where(and(eq(taskDrafts.taskId, taskId), eq(taskDrafts.personId, personId)))
}

/** Removes a file from the caller's draft; true when it was there. */
export async function removeTaskDraftFile(tx: Tx, taskId: string, personId: string, attachmentId: string): Promise<boolean> {
  const [row] = await tx
    .select({ ids: taskDrafts.attachmentIds })
    .from(taskDrafts)
    .where(and(eq(taskDrafts.taskId, taskId), eq(taskDrafts.personId, personId)))
    .for('update')
  if (!row || !row.ids.includes(attachmentId)) return false
  await tx
    .update(taskDrafts)
    .set({ attachmentIds: row.ids.filter((id) => id !== attachmentId), updatedAt: sql`now()` })
    .where(and(eq(taskDrafts.taskId, taskId), eq(taskDrafts.personId, personId)))
  return true
}

/** The caller's saved draft data of a task, else null (the runbook times a submit keeps). */
export async function myDraftData(db: Db | Tx, taskId: string, personId: string): Promise<TaskViewData | null> {
  const [row] = await db
    .select({ data: taskDrafts.data })
    .from(taskDrafts)
    .where(and(eq(taskDrafts.taskId, taskId), eq(taskDrafts.personId, personId)))
  return row?.data ?? null
}

/**
 * A draft is cleaned like a submit (security review of PR #128): evidence only from files the caller uploaded that are
 * not another task's, defects only those found testing the item, unique ids and boxes, and runbook times stamped by
 * the server against the draft saved before.
 */
async function cleanDraftData(tx: Tx, me: Me, taskId: string, workItemId: string, data: TaskViewData): Promise<TaskViewData> {
  const evidence = data.view === 'verify' ? [...new Set(data.cases.flatMap((c) => c.evidence ?? []))] : []
  const files = evidence.length
    ? await tx
        .select({ id: attachments.id })
        .from(attachments)
        .where(and(inArray(attachments.id, evidence), eq(attachments.uploadedBy, me.id), or(isNull(attachments.taskId), eq(attachments.taskId, taskId))))
    : []
  const wantsDefects = data.view === 'verify' && data.cases.some((c) => c.defects?.length)
  const defectIds = wantsDefects ? (await foundDefects(tx, workItemId)).map((d) => d.workItemId) : []
  const previous = data.view === 'deploy' ? await myDraftData(tx, taskId, me.id) : null
  return cleanViewData(data, { attachmentIds: files.map((f) => f.id), defectIds, previous })
}
