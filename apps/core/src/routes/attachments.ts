import { and, eq } from 'drizzle-orm'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { sharedFileOf } from '../agent-tasks/shares.js'
import { forbidden, HttpError, invalidState, notFound, requireSignedIn, requireStaff } from '../auth/plugin.js'
import { attachmentInConversation, requireConversation } from '../chat/service.js'
import { getAttachment, isTaskDraftFile, listAttachments, type AttachmentStoredHook } from '../attachments/service.js'
import { readUpload as readMultipart, storeUpload as storeMultipart } from '../attachments/upload.js'
import { attachments, defectReports, discussions, tasks, workItems } from '../db/schema.js'
import { purgeOne } from '../defects/retention.js'
import { canManageProject, requireActiveProject } from '../projects/access.js'
import { queueScreening } from '../knowledge/screen-queue.js'
import { decideFile } from '../knowledge/screen.js'
import { propagateAttachmentNoAi } from '../knowledge/service.js'
import { recordEvent, runWork } from '../work/context.js'
import { canSeeProject } from '../work/queries.js'
import { RateLimiter, UPLOAD_LIMITS } from '../settings/rate-limit.js'

const IdParams = z.object({ id: z.string().uuid() })
const ListQuery = z.object({ workItemId: z.string().uuid().optional(), taskId: z.string().uuid().optional() })
/** `noAi`: do not send the file to AI. `knowledge` (1.122.0): a person's word on keeping it as project knowledge. */
const Patch = z.object({ noAi: z.boolean().optional(), knowledge: z.enum(['keep', 'skip']).optional() }).refine((b) => b.noAi !== undefined || b.knowledge !== undefined, 'nothing to change')
const RemoveBody = z.object({ reason: z.string().trim().min(1).max(500) })
const OptionalUuid = z.string().uuid().optional()
const ConversationFileParams = z.object({ conversationId: z.string().uuid(), id: z.string().uuid() })

export function attachmentRoutes(app: FastifyInstance, opts: { onStored: AttachmentStoredHook }): void {
  const db = () => app.deps.db
  const storage = () => app.deps.storage
  // Per person, across both upload routes: every file may be parsed (review of 1.76.0, L1).
  const uploadLimit = new RateLimiter(UPLOAD_LIMITS)

  /** Reads the single `file` part (type-checked, size-limited by the multipart plugin) and the text fields. */
  async function readUpload(request: FastifyRequest, reply: FastifyReply) {
    return readMultipart(request, reply, uploadLimit, request.me.id)
  }

  /** Extracts text, stores the bytes under `<prefix>/<uuid>/<name>` and inserts the row (removing the bytes on failure). */
  async function storeUpload(
    prefix: string,
    file: { name: string; type: string; buf: Buffer },
    values: Parameters<typeof storeMultipart>[4],
  ) {
    return storeMultipart(db(), storage(), prefix, file, values)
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
    if (isTaskDraftFile(row) && row.uploadedBy !== request.me.id) throw notFound()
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
    if (isTaskDraftFile(row) && row.uploadedBy !== me.id) throw notFound()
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
    if (isTaskDraftFile(row) && row.uploadedBy !== me.id) throw notFound()
    // Any member keeps knowledge, as any member writes it; the AI flag is its uploader's and the PM's.
    const { noAi } = body
    if (noAi !== undefined && row.uploadedBy !== me.id && !(await canManageProject(db(), me, row.projectId))) throw forbidden()
    // A Yoda Tester file may go to AI only when its own report is neither from a production site nor sensitive
    // (core decides both, never the extension): marking it "do not send" is always allowed, clearing it is not there.
    if (noAi === false && row.role && row.workItemId) {
      const [d] = await db()
        .select({ productionSite: defectReports.productionSite, sensitive: defectReports.sensitive })
        .from(defectReports)
        .where(eq(defectReports.workItemId, row.workItemId))
      if (!d || d.productionSite || d.sensitive) throw invalidState('defect_file_kept_from_ai')
    }
    await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      if (noAi !== undefined) {
        await ctx.tx.update(attachments).set({ noAi }).where(eq(attachments.id, id))
        // In place on the current entry: a handling flag, not a content change (see propagateAttachmentNoAi).
        await propagateAttachmentNoAi(ctx, id, noAi)
        if (row.noAi !== noAi) {
          await recordEvent(ctx, {
            type: 'attachment.no_ai',
            projectId: row.projectId!,
            workItemId: row.workItemId,
            taskId: row.taskId,
            payload: { attachmentId: id, noAi, role: row.role },
          })
          // The AI may read it now.
          if (!noAi && !row.draft) queueScreening(ctx, row.projectId!)
        }
      }
      if (body.knowledge) await decideFile(ctx, me, id, body.knowledge)
    })
    return getAttachment(db(), id)
  })
}

function encodeRFC5987(name: string): string {
  return encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}
