import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { OUTSIDE_LINK_MAX_FILES, TaskDraftResponse, cleanViewData, settleProposal, type Attachment, type Me, type OutsideProposal, type TaskDraftInput, type TaskViewData, type WaitingDraft } from '@yoda/shared'
import { and, eq, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm'
import { HttpError, invalidState } from '../auth/plugin.js'
import { attachmentsByIds, taskDraftFile } from '../attachments/service.js'
import type { Db, Tx } from '../db/client.js'
import { attachments, storageRemovals, taskDrafts, tasks } from '../db/schema.js'
import type { Storage } from '../storage/s3.js'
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
 *
 * 1.117.11: the files of a dropped draft go with it, so an unsent file never reaches the next person or a result. Their
 * bytes are queued in `storage_removals` in the same transaction (`removeDroppedFiles` deletes them after the commit).
 */
export async function dropTaskDrafts(tx: Tx, taskIds: readonly string[], keepPersonId?: string | null): Promise<void> {
  if (!taskIds.length) return
  const these = inArray(taskDrafts.taskId, [...taskIds])
  await tx.delete(taskDrafts).where(keepPersonId ? and(these, ne(taskDrafts.personId, keepPersonId)) : these)
  await deleteDraftFiles(tx, and(inArray(attachments.taskId, [...taskIds]), keepPersonId ? ne(attachments.uploadedBy, keepPersonId) : undefined))
}

/** Deletes task draft files (never a submitted one) and queues their bytes for removal; how many went. */
async function deleteDraftFiles(tx: Tx, where: SQL | undefined): Promise<number> {
  const gone = await tx.delete(attachments).where(and(taskDraftFile(), where)).returning({ storageKey: attachments.storageKey })
  if (gone.length) await tx.insert(storageRemovals).values(gone).onConflictDoNothing()
  return gone.length
}

/** Removes the bytes queued by `deleteDraftFiles`; one that fails stays queued for the next run. */
export async function removeDroppedFiles(deps: { db: Db; storage: Pick<Storage, 'remove'> }): Promise<number> {
  const due = await deps.db.select({ key: storageRemovals.storageKey }).from(storageRemovals).orderBy(storageRemovals.createdAt).limit(500)
  let removed = 0
  for (const { key } of due) {
    try {
      await deps.storage.remove(key)
      await deps.db.delete(storageRemovals).where(eq(storageRemovals.storageKey, key))
      removed++
    } catch (err) {
      console.warn(`dropped draft file: storage removal failed, will retry: ${(err as Error).message}`)
    }
  }
  return removed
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

/**
 * Submit: the files of the person's draft that are not among `sent`, locked. The page sends every draft file it shows,
 * so one missing here arrived (from the drop box in another tab, or an AI's link) after the person last looked.
 */
export async function unseenDraftFiles(tx: Tx, taskId: string, personId: string, sent: readonly string[]): Promise<string[]> {
  const rows = await tx
    .select({ id: attachments.id })
    .from(attachments)
    .where(and(eq(attachments.taskId, taskId), eq(attachments.uploadedBy, personId), taskDraftFile()))
    .for('update')
  return rows.map((r) => r.id).filter((id) => !sent.includes(id))
}

/**
 * What would be lost with the person's draft of a task: files not sent, and an AI's result they have not decided on.
 * Null when there is neither. The files are locked; the caller holds the task's lock. `typed` (1.125.1, a workspace's
 * hand-off, whose document replaces the result): text the person typed on the task page counts too.
 */
export async function waitingDraft(tx: Tx, taskId: string, personId: string, opts: { typed?: boolean } = {}): Promise<WaitingDraft | null> {
  const files = await tx
    .select({ id: attachments.id, fileName: attachments.fileName })
    .from(attachments)
    .where(and(eq(attachments.taskId, taskId), eq(attachments.uploadedBy, personId), taskDraftFile()))
    .orderBy(attachments.createdAt, attachments.id)
    .for('update')
  const [row] = await tx
    .select({ proposal: taskDrafts.proposal, text: taskDrafts.text })
    .from(taskDrafts)
    .where(and(eq(taskDrafts.taskId, taskId), eq(taskDrafts.personId, personId)))
  const proposalId = row?.proposal?.id ?? null
  const typedId = opts.typed && row?.text.trim() ? textId(row.text) : null
  return files.length || proposalId || typedId ? { taskId, files, proposalId, ...(typedId ? { typedId } : {}) } : null
}

/** A uuid of exactly this text: typing more makes another, so agreeing to lose it never covers what came after. */
function textId(text: string): string {
  const h = createHash('sha256').update(text).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}

/** A hand-off from outside the task page: 409 `draft_changed`, saying what waits, unless the person agreed to drop all of it. */
export async function requireDraftDropped(tx: Tx, taskId: string, personId: string, agreed: readonly string[], typed = false): Promise<void> {
  const waiting = await waitingDraft(tx, taskId, personId, { typed })
  if (!waiting) return
  const ids = [...waiting.files.map((f) => f.id), ...(waiting.proposalId ? [waiting.proposalId] : []), ...(waiting.typedId ? [waiting.typedId] : [])]
  if (ids.some((id) => !agreed.includes(id))) throw new HttpError(409, { error: 'invalid_state', reason: 'draft_changed', waiting })
}

/** The outside panel's part of the caller's draft: a waiting AI result, and whether an earlier draft can come back. */
export async function outsideDraftOf(db: Db | Tx, taskId: string, personId: string): Promise<{ proposal: OutsideProposal | null; canRestore: boolean } | null> {
  const [row] = await db
    .select({ proposal: taskDrafts.proposal, previous: taskDrafts.previous })
    .from(taskDrafts)
    .where(and(eq(taskDrafts.taskId, taskId), eq(taskDrafts.personId, personId)))
  if (!row) return null
  if (!row.proposal) return { proposal: null, canRestore: !!row.previous }
  const { linkId: _linkId, ...proposal } = settleProposal(row.proposal)
  return { proposal, canRestore: !!row.previous }
}

/** The caller's draft of a task that is still open, else null. */
export async function getTaskDraft(db: Db | Tx, me: Me, taskId: string): Promise<TaskDraftResponse> {
  const [row] = await db
    .select({ d: taskDrafts, state: tasks.state })
    .from(taskDrafts)
    .innerJoin(tasks, eq(tasks.id, taskDrafts.taskId))
    .where(and(eq(taskDrafts.taskId, taskId), eq(taskDrafts.personId, me.id)))
  if (!row || !ACTIVE.includes(row.state)) return { draft: null }
  return draftResponse(db, row.d)
}

async function draftResponse(
  db: Db | Tx,
  row: typeof taskDrafts.$inferSelect,
): Promise<TaskDraftResponse> {
  const attachments = await draftFiles(db, row.attachmentIds)
  return TaskDraftResponse.parse({
    draft: {
      data: row.data ?? null,
      text: row.text,
      checks: row.checks,
      updatedAt: row.updatedAt.toISOString(),
      ...(row.appliedId ? { appliedId: row.appliedId } : {}),
      ...(attachments.length ? { attachmentIds: attachments.map((a) => a.id), attachments } : {}),
    },
  })
}

/** 409: the draft holds something the page has not shown (a result from outside, a file). */
export const draftChanged = () => new HttpError(409, { error: 'invalid_state', reason: 'draft_changed' })

/**
 * Saves the caller's draft: only the assignee of an open task (409 `invalid_state` otherwise). `basis` is the `appliedId`
 * the page loaded: when a result from outside has replaced the draft since, a late save must not overwrite it (409
 * `draft_changed`). `replace` puts a whole other draft there (a result from outside, or `previous` coming back): it takes
 * a new `appliedId` and keeps in `previous` the last draft the person typed, so a second result in a row does not push
 * their typing out. A result they edited counts as typed.
 */
export async function saveTaskDraft(tx: Tx, me: Me, taskId: string, input: TaskDraftInput, o: { basis: string | null } | { replace: 'result' | 'restore' }): Promise<TaskDraftResponse> {
  const [task] = await tx
    .select({ state: tasks.state, assigneeId: tasks.assigneeId, workItemId: tasks.workItemId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
  if (!task || !ACTIVE.includes(task.state) || task.assigneeId !== me.id) throw invalidState()
  const data = input.data ? await cleanDraftData(tx, me, taskId, task.workItemId, input.data) : input.data
  const values = { data, text: input.text, checks: [...new Set(input.checks)].sort((a, b) => a - b) }
  await tx.insert(taskDrafts).values({ taskId, personId: me.id }).onConflictDoNothing()
  const [now] = await tx
    .select()
    .from(taskDrafts)
    .where(and(eq(taskDrafts.taskId, taskId), eq(taskDrafts.personId, me.id)))
    .for('update')
  if (!now) throw invalidState()
  if ('basis' in o && now.appliedId !== o.basis) throw draftChanged()
  const previous = 'replace' in o ? keptDraft(now, o.replace) : editedDraft(now, values)
  const [row] = await tx
    .update(taskDrafts)
    .set({ ...values, ...('replace' in o ? { appliedId: randomUUID() } : {}), previous, updatedAt: sql`now()` })
    .where(and(eq(taskDrafts.taskId, taskId), eq(taskDrafts.personId, me.id)))
    .returning()
  return draftResponse(tx, row!)
}

type DraftRow = typeof taskDrafts.$inferSelect

/** `previous` after a save in place: once the person changes a result in their draft, that draft is their typing. */
function editedDraft(now: DraftRow, next: { data?: TaskViewData | null; text: string; checks: number[] }): DraftRow['previous'] {
  if (!now.previous?.underResult) return now.previous
  const same = next.text === now.text && isDeepStrictEqual(next.checks, now.checks) && isDeepStrictEqual(next.data ?? null, now.data ?? null)
  return same ? now.previous : { ...now.previous, underResult: false }
}

/** `previous` after another draft takes the place of `now`. */
function keptDraft(now: DraftRow, by: 'result' | 'restore'): DraftRow['previous'] {
  const old = now.previous
  // The draft is a result nobody edited, over something typed: the typing stays the one to bring back.
  if (by === 'result' && old?.underResult) return old
  if (!now.data && !now.text.trim() && !now.checks.length) return by === 'result' && old ? { ...old, underResult: true } : null
  return {
    data: now.data ?? null,
    text: now.text,
    checks: now.checks,
    // Bringing a draft back swaps the two, so what each of them is swaps too.
    underResult: by === 'result' || !!old?.isResult,
    isResult: by === 'restore' && !!old?.underResult,
  }
}

/** The caller's draft row, locked (null when there is none). */
export async function lockTaskDraft(tx: Tx, taskId: string, personId: string): Promise<typeof taskDrafts.$inferSelect | null> {
  const [row] = await tx
    .select()
    .from(taskDrafts)
    .where(and(eq(taskDrafts.taskId, taskId), eq(taskDrafts.personId, personId)))
    .for('update')
  return row ?? null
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

/** Removes a file from the caller's draft, with its row and (once committed) its bytes; true when it was there. */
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
  await deleteDraftFiles(tx, and(eq(attachments.id, attachmentId), eq(attachments.taskId, taskId), eq(attachments.uploadedBy, personId)))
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
