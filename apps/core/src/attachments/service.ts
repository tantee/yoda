import { MAX_UPLOAD_BYTES, StoredAttachmentRole, UPLOAD_ALLOWED_TYPES, type Attachment } from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, type SQL } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { attachments, people } from '../db/schema.js'

export type AttachmentRow = typeof attachments.$inferSelect

export { MAX_UPLOAD_BYTES }

export const ALLOWED_TYPES: ReadonlySet<string> = new Set(UPLOAD_ALLOWED_TYPES)

/** Called after the attachment row is committed; wired per app in buildApp (default: knowledge entry). */
export type AttachmentStoredHook = (attachment: AttachmentRow, extractedText: string | null) => Promise<void>

/**
 * A file in a person's unsent task draft (1.117.11: the วางผลงาน drop box, a hand-back link). Only its uploader may see
 * it until they submit; an agent task's draft files (`agentTaskId`) follow that task's own rules.
 */
export const isTaskDraftFile = (a: Pick<AttachmentRow, 'draft' | 'agentTaskId'>) => a.draft && !a.agentTaskId
export const taskDraftFile = () => and(eq(attachments.draft, true), isNull(attachments.agentTaskId))!
export const notTaskDraftFile = () => or(eq(attachments.draft, false), isNotNull(attachments.agentTaskId))!

/** Storage-key-safe file name: no path separators or control characters, bounded length; Thai is kept. */
export function sanitizeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? ''
  const clean = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120)
  return clean || 'file'
}

const columns = {
  id: attachments.id,
  projectId: attachments.projectId,
  conversationId: attachments.conversationId,
  workItemId: attachments.workItemId,
  taskId: attachments.taskId,
  fileName: attachments.fileName,
  contentType: attachments.contentType,
  sizeBytes: attachments.sizeBytes,
  noAi: attachments.noAi,
  hasText: attachments.extractedText,
  uploadedById: attachments.uploadedBy,
  uploadedByName: people.displayName,
  createdAt: attachments.createdAt,
  role: attachments.role,
  purgedAt: attachments.purgedAt,
  capture: attachments.capture,
}

function toAttachment(r: {
  id: string
  projectId: string | null
  conversationId: string | null
  workItemId: string | null
  taskId: string | null
  fileName: string
  contentType: string
  sizeBytes: number
  noAi: boolean
  hasText: string | null
  uploadedById: string
  uploadedByName: string
  createdAt: Date
  role: string | null
  purgedAt: Date | null
  capture: Attachment['capture']
}): Attachment {
  return {
    ...r,
    hasText: r.hasText != null,
    createdAt: r.createdAt.toISOString(),
    // A role this build does not know (a newer writer, an old row) reads as none: a file label never fails a page.
    role: StoredAttachmentRole.safeParse(r.role).success ? (r.role as Attachment['role']) : null,
    purgedAt: r.purgedAt?.toISOString() ?? null,
  }
}

export async function getAttachment(db: Db, id: string): Promise<Attachment | null> {
  const [r] = await db
    .select(columns)
    .from(attachments)
    .innerJoin(people, eq(people.id, attachments.uploadedBy))
    .where(eq(attachments.id, id))
  return r ? toAttachment(r) : null
}

export async function listAttachments(
  db: Db,
  projectId: string,
  filter: { workItemId?: string; taskId?: string },
): Promise<Attachment[]> {
  // An agent task's draft files show on its card only, until its result is kept.
  const conds: SQL[] = [eq(attachments.projectId, projectId), eq(attachments.draft, false)]
  if (filter.workItemId) conds.push(eq(attachments.workItemId, filter.workItemId))
  if (filter.taskId) conds.push(eq(attachments.taskId, filter.taskId))
  const rows = await db
    .select(columns)
    .from(attachments)
    .innerJoin(people, eq(people.id, attachments.uploadedBy))
    .where(and(...conds))
    .orderBy(desc(attachments.createdAt), desc(attachments.id))
  return rows.map(toAttachment)
}

/** Attachments linked to each of the given tasks, oldest first (never a file of someone's unsent draft). */
export async function attachmentsByTask(db: Db | Tx, taskIds: string[]): Promise<Map<string, Attachment[]>> {
  const out = new Map<string, Attachment[]>()
  const ids = [...new Set(taskIds)]
  if (!ids.length) return out
  const rows = await db
    .select(columns)
    .from(attachments)
    .innerJoin(people, eq(people.id, attachments.uploadedBy))
    .where(and(inArray(attachments.taskId, ids), eq(attachments.draft, false)))
    .orderBy(asc(attachments.createdAt), asc(attachments.id))
  for (const r of rows) {
    const list = out.get(r.taskId!) ?? []
    list.push(toAttachment(r))
    out.set(r.taskId!, list)
  }
  return out
}

/** The given attachments by id (unknown ids are skipped). */
export async function attachmentsByIds(db: Db | Tx, ids: string[]): Promise<Map<string, Attachment>> {
  const set = [...new Set(ids)]
  if (!set.length) return new Map()
  const rows = await db
    .select(columns)
    .from(attachments)
    .innerJoin(people, eq(people.id, attachments.uploadedBy))
    .where(inArray(attachments.id, set))
  return new Map(rows.map((r) => [r.id, toAttachment(r)]))
}
