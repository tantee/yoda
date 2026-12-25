import { randomUUID } from 'node:crypto'
import { and, eq, inArray, isNotNull } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { attachments, requests } from '../db/schema.js'
import type { Storage } from '../storage/s3.js'
import { lockRequest } from './service.js'

/**
 * 1.113.2 (re-review of PR #223, N1): the parts of a split request share the parent's files, and a file belongs to one
 * work item. The first part made into work takes the file itself; each later part made into work gets its own copy,
 * linked to its work item, and its request then lists the copy. Only a file of the parent that a sibling part's work
 * item holds is copied: nothing else is reached. Runs after the conversion commits (`request-split-files`, the part's
 * id); running it again copies nothing twice.
 */
export async function copySplitFiles(deps: { db: Db; storage: Storage }, requestId: string): Promise<number> {
  const { db, storage } = deps
  const [r] = await db
    .select({ state: requests.state, workItemId: requests.workItemId, projectId: requests.projectId, splitFromId: requests.splitFromId, attachmentIds: requests.attachmentIds })
    .from(requests)
    .where(eq(requests.id, requestId))
  if (!r || r.state !== 'converted' || !r.workItemId || !r.projectId || !r.splitFromId || !r.attachmentIds.length) return 0
  const [parent] = await db.select({ attachmentIds: requests.attachmentIds }).from(requests).where(eq(requests.id, r.splitFromId))
  const shared = r.attachmentIds.filter((f) => parent?.attachmentIds.includes(f))
  if (!shared.length) return 0
  const siblings = await db
    .select({ workItemId: requests.workItemId })
    .from(requests)
    .where(and(eq(requests.splitFromId, r.splitFromId), isNotNull(requests.workItemId)))
  const theirs = new Set(siblings.map((s) => s.workItemId).filter((w): w is string => !!w && w !== r.workItemId))
  const files = await db.select().from(attachments).where(inArray(attachments.id, shared))
  let copied = 0
  for (const f of files) {
    if (!f.workItemId || !theirs.has(f.workItemId) || f.purgedAt) continue
    const chunks: Buffer[] = []
    for await (const c of await storage.get(f.storageKey)) chunks.push(Buffer.from(c as Uint8Array))
    const storageKey = `projects/${r.projectId}/${randomUUID()}/${f.fileName}`
    await storage.put(storageKey, Buffer.concat(chunks), f.contentType)
    let done: boolean
    try {
      done = await db.transaction(async (tx) => {
        // The part is locked: two runs of this job never both swap the same file.
        const now = await lockRequest(tx, requestId)
        if (!now.attachmentIds.includes(f.id) || now.workItemId !== r.workItemId) return false
        const [copy] = await tx
          .insert(attachments)
          .values({
            projectId: r.projectId,
            workItemId: r.workItemId,
            storageKey,
            fileName: f.fileName,
            contentType: f.contentType,
            sizeBytes: f.sizeBytes,
            noAi: f.noAi,
            extractedText: f.extractedText,
            uploadedBy: f.uploadedBy,
            origin: 'request',
          })
          .returning({ id: attachments.id })
        await tx
          .update(requests)
          .set({ attachmentIds: now.attachmentIds.map((id) => (id === f.id ? copy!.id : id)) })
          .where(eq(requests.id, requestId))
        return true
      })
    } catch (err) {
      await storage.remove(storageKey).catch(() => {})
      throw err
    }
    if (done) copied++
    else await storage.remove(storageKey).catch(() => {})
  }
  return copied
}
