import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { sharedFileOf } from '../agent-tasks/shares.js'
import { forbidden, HttpError, invalidState, notFound, requireSignedIn, requireStaff, tooLarge, unsupportedType } from '../auth/plugin.js'
import { attachmentInConversation, requireConversation } from '../chat/service.js'
import { extractText } from '../attachments/extract.js'
import { orBusy } from '../extract/busy.js'
import {
  ALLOWED_TYPES,
  getAttachment,
  listAttachments,
  sanitizeFileName,
  type AttachmentStoredHook,
} from '../attachments/service.js'
import { attachments, defectReports, discussions, tasks, workItems } from '../db/schema.js'
import { purgeOne } from '../defects/retention.js'
import { canManageProject, requireActiveProject } from '../projects/access.js'
import { propagateAttachmentNoAi } from '../knowledge/service.js'
import { recordEvent, runWork } from '../work/context.js'
import { canSeeProject } from '../work/queries.js'
import { RateLimiter, UPLOAD_LIMITS } from '../settings/rate-limit.js'

const IdParams = z.object({ id: z.string().uuid() })
const ListQuery = z.object({ workItemId: z.string().uuid().optional(), taskId: z.string().uuid().optional() })
const Patch = z.object({ noAi: z.boolean() })
const RemoveBody = z.object({ reason: z.string().trim().min(1).max(500) })
const OptionalUuid = z.string().uuid().optional()
const ConversationFileParams = z.object({ conversationId: z.string().uuid(), id: z.string().uuid() })

type Upload = { name: string; type: string; buf: Buffer }

export function attachmentRoutes(app: FastifyInstance, opts: { onStored: AttachmentStoredHook }): void {
  const db = () => app.deps.db
  const storage = () => app.deps.storage
  // Per person, across both upload routes: every file may be parsed (review of 1.76.0, L1).
  const uploadLimit = new RateLimiter(UPLOAD_LIMITS)

  /** Reads the single `file` part (type-checked, size-limited by the multipart plugin) and the text fields. */
  async function readUpload(request: FastifyRequest, reply: FastifyReply): Promise<{ file: Upload; fields: Record<string, string> }> {
    if (!request.isMultipart()) throw unsupportedType()
    const limited = uploadLimit.take(request.me.id)
    if (!limited.ok) {
      reply.header('retry-after', String(limited.retryAfter))
      throw new HttpError(429, { error: 'rate_limited', retryAfter: limited.retryAfter })
    }
    let file: Upload | undefined
    const fields: Record<string, string> = {}
    try {
      for await (const part of request.parts()) {
        if (part.type === 'file') {
          if (file || part.fieldname !== 'file') {
            part.file.resume()
            continue
          }
          const type = part.mimetype.split(';')[0].trim().toLowerCase()
          if (!ALLOWED_TYPES.has(type)) {
            part.file.resume()
            throw unsupportedType()
          }
          file = { name: part.filename, type, buf: await part.toBuffer() }
        } else if (typeof part.value === 'string') {
          fields[part.fieldname] = part.value
        }
      }
    } catch (err) {
      if ((err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') throw tooLarge()
      throw err
    }
    if (!file) throw z.ZodError.create([{ code: 'custom', path: ['file'], message: 'file is required' }])
    return { file, fields }
  }

  /** Extracts text, stores the bytes under `<prefix>/<uuid>/<name>` and inserts the row (removing the bytes on failure). */
  async function storeUpload(
    prefix: string,
    file: Upload,
    values: Pick<typeof attachments.$inferInsert, 'projectId' | 'conversationId' | 'workItemId' | 'taskId' | 'discussionId' | 'noAi' | 'uploadedBy'>,
  ): Promise<{ row: typeof attachments.$inferSelect; text: string | null }> {
    const fileName = sanitizeFileName(file.name)
    const storageKey = `${prefix}/${randomUUID()}/${fileName}`
    const text = await orBusy(() => extractText(file.buf, file.type, fileName, values.uploadedBy ?? null, 'throw'))
    await storage().put(storageKey, file.buf, file.type)
    try {
      const [row] = await db()
        .insert(attachments)
        .values({ ...values, storageKey, fileName, contentType: file.type, sizeBytes: file.buf.length, extractedText: text })
        .returning()
      return { row: row!, text }
    } catch (err) {
      await storage().remove(storageKey).catch(() => {})
      throw err
    }
  }

  /** Every download path: a removed or expired defect file is 404 `purged` (the row stays, the bytes are gone). */
  async function sendFile(reply: FastifyReply, row: typeof attachments.$inferSelect) {
    if (row.purgedAt) throw new HttpError(404, { error: 'not_found', reason: 'purged' })
    const stream = await storage().get(row.storageKey)
    return reply
      .header('Content-Type', row.contentType)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeRFC5987(row.fileName)}`)
      .send(stream)
  }

  app.post('/projects/:id/attachments', async (request, reply) => {
    requireStaff(request)
    const { id: projectId } = IdParams.parse(request.params)
    const me = request.me
    if (!(await canSeeProject(db(), me, projectId))) throw notFound()
    await requireActiveProject(db(), projectId)
    const { file, fields } = await readUpload(request, reply)

    const workItemId = OptionalUuid.parse(fields.workItemId || undefined)
    const taskId = OptionalUuid.parse(fields.taskId || undefined)
    const discussionId = OptionalUuid.parse(fields.discussionId || undefined)
    const noAi = z.enum(['true', 'false']).optional().parse(fields.noAi || undefined) === 'true'
    if (discussionId) {
      // A topic's file (1.58): the topic must be of this project.
      const [d] = await db()
        .select({ id: discussions.id })
        .from(discussions)
        .where(and(eq(discussions.id, discussionId), eq(discussions.projectId, projectId)))
      if (!d) throw notFound()
    }
    if (workItemId) {
      const [w] = await db()
        .select({ id: workItems.id })
        .from(workItems)
        .where(and(eq(workItems.id, workItemId), eq(workItems.projectId, projectId)))
      if (!w) throw notFound()
    }
    if (taskId) {
      const [t] = await db()
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId), workItemId ? eq(tasks.workItemId, workItemId) : undefined))
      if (!t) throw notFound()
    }

    const { row, text } = await storeUpload(`projects/${projectId}`, file, {
      projectId,
      workItemId: workItemId ?? null,
      taskId: taskId ?? null,
      discussionId: discussionId ?? null,
      noAi,
      uploadedBy: me.id,
    })
    await opts.onStored(row, text)
    return reply.status(201).send(await getAttachment(db(), row.id))
  })

  /**
   * Chat uploads: no knowledge entry; `project_id` / `work_item_id` are the conversation's (null for
   * personal/intake).
   */
  app.post('/conversations/:id/attachments', async (request, reply) => {
    requireSignedIn(request)
    const { id: conversationId } = IdParams.parse(request.params)
    const me = request.me
    const conversation = await requireConversation(db(), me, conversationId)
    const { file, fields } = await readUpload(request, reply)
    const noAi = z.enum(['true', 'false']).optional().parse(fields.noAi || undefined) === 'true'
    const { row } = await storeUpload(`conversations/${conversationId}`, file, {
      projectId: conversation.projectId,
      workItemId: conversation.workItemId,
      conversationId,
      noAi,
      uploadedBy: me.id,
    })
    return reply.status(201).send(await getAttachment(db(), row.id))
  })

  app.get('/conversations/:conversationId/attachments/:id/download', async (request, reply) => {
    requireSignedIn(request)
    const { conversationId, id } = ConversationFileParams.parse(request.params)
    const conversation = await requireConversation(db(), request.me, conversationId)
    if (!(await attachmentInConversation(db(), conversation, id))) throw notFound()
    const [row] = await db().select().from(attachments).where(eq(attachments.id, id))
    if (!row) throw notFound()
    return sendFile(reply, row)
  })

  /** D9: a file staff shared with the requester of a request; only its requester (404 for anyone else, staff too). */
  app.get('/me/requests/:id/shared/:shareId/download', async (request, reply) => {
    requireSignedIn(request)
    const { id, shareId } = z.object({ id: z.string().uuid(), shareId: z.string().uuid() }).parse(request.params)
    return sendFile(reply, await sharedFileOf(db(), request.me, id, shareId))
  })

  app.get('/projects/:id/attachments', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const q = ListQuery.parse(request.query)
    if (!(await canSeeProject(db(), request.me, id))) throw notFound()
    return listAttachments(db(), id, q)
  })

  app.get('/attachments/:id/download', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const [row] = await db().select().from(attachments).where(eq(attachments.id, id))
    if (!row?.projectId || !(await canSeeProject(db(), request.me, row.projectId))) throw notFound()
    return sendFile(reply, row)
  })

  /**
   * Removes a defect file (Yoda Reporter): the uploader, the project's PM or an admin, with a reason. The row
   * stays, marked purged; other uploads cannot be removed this way (409 `not_defect_attachment`).
   */
  app.delete('/attachments/:id', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { reason } = RemoveBody.parse(request.body ?? {})
    const me = request.me
    const [row] = await db().select().from(attachments).where(eq(attachments.id, id))
    if (!row?.projectId || !(await canSeeProject(db(), me, row.projectId))) throw notFound()
    if (!row.role) throw invalidState('not_defect_attachment')
    if (row.uploadedBy !== me.id && !(await canManageProject(db(), me, row.projectId))) throw forbidden()
    await purgeOne(app.deps, id, { kind: 'person', personId: me.id, reason })
    return reply.status(204).send()
  })

  app.patch('/attachments/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = Patch.parse(request.body)
    const me = request.me
    const [row] = await db().select().from(attachments).where(eq(attachments.id, id))
    if (!row?.projectId || !(await canSeeProject(db(), me, row.projectId))) throw notFound()
    if (row.uploadedBy !== me.id && !(await canManageProject(db(), me, row.projectId))) throw forbidden()
    // A Yoda Tester file may go to AI only when its own report is neither from a production site nor sensitive
    // (core decides both, never the extension): marking it "do not send" is always allowed, clearing it is not there.
    if (!body.noAi && row.role && row.workItemId) {
      const [d] = await db()
        .select({ productionSite: defectReports.productionSite, sensitive: defectReports.sensitive })
        .from(defectReports)
        .where(eq(defectReports.workItemId, row.workItemId))
      if (!d || d.productionSite || d.sensitive) throw invalidState('defect_file_kept_from_ai')
    }
    await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      await ctx.tx.update(attachments).set({ noAi: body.noAi }).where(eq(attachments.id, id))
      // In place on the current entry: a handling flag, not a content change (see propagateAttachmentNoAi).
      await propagateAttachmentNoAi(ctx, id, body.noAi)
      if (row.noAi !== body.noAi) {
        await recordEvent(ctx, {
          type: 'attachment.no_ai',
          projectId: row.projectId!,
          workItemId: row.workItemId,
          taskId: row.taskId,
          payload: { attachmentId: id, noAi: body.noAi, role: row.role },
        })
      }
    })
    return getAttachment(db(), id)
  })
}

function encodeRFC5987(name: string): string {
  return encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}
