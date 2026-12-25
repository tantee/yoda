import type { Me } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import { insertUpload, putUpload, type StoredBytes, type UploadFile } from '../attachments/upload.js'
import { invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { attachments, tasks, workItems } from '../db/schema.js'
import type { Storage } from '../storage/s3.js'
import { recordEvent, runWork, type WorkCtx } from '../work/context.js'
import { addTaskDraftFile } from '../work/drafts.js'
import { canSeeProject } from '../work/queries.js'
import { current, isCode, lockPlace, markOf, placeOf, type HandoffDeps, type Place } from './service.js'

/**
 * Result files for a task done outside Yoda (1.117.11), from the วางผลงาน drop box or a hand-back link. They are the
 * person's draft: `attachments.draft` keeps them from everyone else, from AI and from project knowledge until that
 * person submits the task with them.
 */

export type DraftFileDeps = HandoffDeps & { storage: Pick<Storage, 'put' | 'remove'> }
type AttachmentRow = typeof attachments.$inferSelect

/**
 * Parses the file and stores its bytes with no lock held (either can take many seconds), then runs `write` in a
 * transaction. The bytes are removed when `write` refuses the file (null) or throws.
 */
export async function storeThenWrite<T>(
  deps: DraftFileDeps,
  o: { projectId: string; personId: string; actor: 'person' | 'ai'; file: UploadFile },
  write: (ctx: WorkCtx, stored: StoredBytes) => Promise<T | null>,
): Promise<T | null> {
  const stored = await putUpload(deps.storage, `projects/${o.projectId}`, o.file, o.personId)
  let out: T | null = null
  try {
    out = await runWork(deps, { id: o.personId, kind: o.actor }, (ctx) => write(ctx, stored))
    return out
  } finally {
    if (!out) await deps.storage.remove(stored.storageKey).catch(() => {})
  }
}

/** Writes the draft row, puts it in the person's draft and records it. The caller holds the task's lock. */
export async function insertDraftFile(ctx: WorkCtx, p: Place, personId: string, stored: StoredBytes, o: { keepFromAi: boolean; linkId?: string }): Promise<AttachmentRow> {
  const row = await insertUpload(ctx.tx, stored, {
    projectId: p.task.projectId,
    workItemId: p.task.workItemId,
    taskId: p.task.id,
    // Read under the lock: the project may have become "do not send to AI" while the file was being stored.
    noAi: o.keepFromAi || p.noAi,
    uploadedBy: personId,
    draft: true,
    // Made outside Yoda, by whoever: a summary of it always waits for a person (knowledge/screen.ts).
    origin: 'outside',
  })
  await addTaskDraftFile(ctx.tx, p.task.id, personId, row.id)
  await recordEvent(ctx, {
    type: 'task.outside_upload',
    projectId: p.task.projectId,
    workItemId: p.task.workItemId,
    taskId: p.task.id,
    payload: {
      channel: 'upload',
      ...(o.linkId ? { linkId: o.linkId } : {}),
      // Never the name: the project reads its events, but the file is the person's alone until they submit.
      attachmentId: row.id,
      contentType: row.contentType,
      sizeBytes: row.sizeBytes,
    },
  })
  return row
}

/** Who may use the drop box: the assignee of a current, non-code task marked ทำนอก Yoda, in an active project. */
async function requireDropBox(tx: Db | Tx, me: Me, p: Place): Promise<void> {
  if (!(await canSeeProject(tx, me, p.task.projectId))) throw notFound()
  if (p.archived) throw invalidState('project_archived')
  if (p.task.assigneeId !== me.id) throw invalidState()
  if (!current(p)) throw invalidState('not_active')
  if (isCode(p)) throw invalidState('not_code')
  if (markOf(p.item, p.task.templateTaskKey)?.mode !== 'outside') throw invalidState('not_outside')
}

/** Checked before the upload is read, so a refused caller costs no parsing. */
export async function checkDropBox(db: Db, me: Me, taskId: string): Promise<void> {
  const [found] = await db.select({ task: tasks, item: workItems }).from(tasks).innerJoin(workItems, eq(workItems.id, tasks.workItemId)).where(eq(tasks.id, taskId))
  if (!found) throw notFound()
  await requireDropBox(db, me, await placeOf(db, found.task, found.item))
}

/** POST /tasks/:id/draft/files. */
export async function storeDropBoxFile(deps: DraftFileDeps, me: Me, taskId: string, file: UploadFile, keepFromAi: boolean): Promise<AttachmentRow> {
  const [task] = await deps.db.select({ projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, taskId))
  if (!task) throw notFound()
  const row = await storeThenWrite(deps, { projectId: task.projectId, personId: me.id, actor: 'person', file }, async (ctx, stored) => {
    const p = await lockPlace(ctx.tx, taskId)
    await requireDropBox(ctx.tx, me, p)
    return insertDraftFile(ctx, p, me.id, stored, { keepFromAi })
  })
  return row!
}
