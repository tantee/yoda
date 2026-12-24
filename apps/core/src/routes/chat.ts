import { activeBot } from '../project-bots/service.js'
import { ChatAttachmentPatch, ChatUndoInput, ComposerInfo, ConversationCreate, ConversationPatch, ConversationQuery, ConversationSummary, INTAKE_EDIT, IntakeDecide, MessageCreate, OwnConversationCreate } from '@yoda/shared'
import type { Me } from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireSignedIn, requireStaff } from '../auth/plugin.js'
import {
  checkMessageAttachments,
  createConversation,
  createOwnConversation,
  ensurePersonalConversation,
  getConversation,
  getMessage,
  listConversations,
  listMessages,
  markRead,
  patchOwnConversation,
  postMessage,
  requireConversation,
  requireOwnConversation,
} from '../chat/service.js'
import { and, eq, sql } from 'drizzle-orm'
import { getAttachment } from '../attachments/service.js'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import { attachments, messages, projects } from '../db/schema.js'
import { runningProgress, stopTurn } from '../secretary/chat.js'
import { undoExchange } from '../secretary/undo.js'
import { canSeeProject } from '../work/queries.js'
import { confirmIntake, editIntake, intakeViews } from '../secretary/intake.js'
import { runWork } from '../work/context.js'

const IdParams = z.object({ id: z.string().uuid() })
const Page = z.object({
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
})
const Read = z.object({ seq: z.number().int().min(0) })
const IntakeParams = z.object({ id: z.string().uuid(), intakeId: z.string().uuid() })
const EditBody = IntakeDecide.extend({ text: z.string().trim().min(1).max(500).optional() })

/** Chat for staff and requesters; every route only reaches conversations the caller can see (else 404). */
export function chatRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db

  // `q` searches titles and message text (archived conversations included); `archived=true` lists the archived ones.
  app.get('/conversations', async (request) => {
    requireSignedIn(request)
    const query = ConversationQuery.parse(request.query)
    return listConversations(db(), request.me, { q: query.q || undefined, archived: query.archived === undefined ? undefined : query.archived === 'true' })
  })

  // A new conversation with the assistant (the caller's own; staff and requesters alike).
  app.post('/conversations/own', async (request, reply) => {
    requireSignedIn(request)
    const body = OwnConversationCreate.parse(request.body ?? {})
    const id = await createOwnConversation(db(), request.me, body)
    return reply.status(201).send(await getConversation(db(), request.me, id))
  })

  // Rename, pin, archive or set the focus project of one of the caller's own conversations.
  app.patch('/conversations/:id', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    const patch = ConversationPatch.parse(request.body)
    await patchOwnConversation(db(), request.me, id, patch)
    return getConversation(db(), request.me, id)
  })

  // The rolling summary of the conversation's older messages ("สรุปก่อนหน้า").
  app.get('/conversations/:id/summary', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    const c = await requireConversation(db(), request.me, id)
    return ConversationSummary.parse({ summary: c.summary, uptoSeq: Number(c.summaryUptoSeq), at: c.summaryAt?.toISOString() ?? null })
  })

  app.get('/conversations/personal', async (request) => {
    requireSignedIn(request)
    const id = await ensurePersonalConversation(db(), request.me)
    return getConversation(db(), request.me, id)
  })

  app.post('/conversations', async (request, reply) => {
    requireStaff(request)
    const body = ConversationCreate.parse(request.body)
    const id = await createConversation(db(), request.me, body)
    return reply.status(201).send(await getConversation(db(), request.me, id))
  })

  app.get('/conversations/:id/messages', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    const page = Page.parse(request.query)
    await requireConversation(db(), request.me, id)
    return listMessages(db(), request.me, id, page)
  })

  app.post('/conversations/:id/messages', async (request, reply) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    const conversation = await requireConversation(db(), me, id)
    const body = MessageCreate.parse(request.body)
    // A project bot that was turned off (or whose project was archived) takes no new messages (1.72.0).
    // A bot's group conversation is written from its group only (PR #152 review).
    if (conversation.botGroup) throw new HttpError(409, { error: 'invalid_state', reason: 'group_conversation' })
    if (conversation.botProjectId && !(await activeBot(db(), conversation.botProjectId))?.web) throw new HttpError(409, { error: 'invalid_state', reason: 'bot_off' })
    // An archived project's threads stay readable; they take no new messages or AI turns.
    if (conversation.projectId) {
      const [p] = await db().select({ status: projects.status }).from(projects).where(eq(projects.id, conversation.projectId))
      if (p?.status === 'archived') throw invalidState('project_archived')
    }
    await checkMessageAttachments(db(), me, conversation, body.attachmentIds)
    const messageId = await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) =>
      postMessage(ctx, { conversationId: id, authorKind: 'person', authorId: me.id, text: body.text, attachmentIds: body.attachmentIds, cardAnswer: body.answer ?? null }),
    )
    return reply.status(201).send(await getMessage(db(), me, messageId))
  })

  // The secretary's intake in the caller's own conversation: its state (for the cards' buttons), the person's
  // confirm (which creates the request) and edit (which reopens it). Other people's conversations → 404.
  const ownConversation = (me: Me, id: string) => requireOwnConversation(db(), me, id)

  /** `intakes`: every request of the conversation, for its cards; `intake`: the current (or last) one, as before 1.117.2. */
  const views = async (id: string) => {
    const intakes = await intakeViews(db(), id)
    return { intake: intakes[0] ?? null, intakes }
  }

  app.get('/conversations/:id/intake', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    await ownConversation(request.me, id)
    return views(id)
  })

  app.post('/conversations/:id/intake/:intakeId/confirm', async (request) => {
    requireSignedIn(request)
    const { id, intakeId } = IntakeParams.parse(request.params)
    await ownConversation(request.me, id)
    const { version } = IntakeDecide.parse(request.body)
    const outcome = await runWork(app.deps, { id: request.me.id, kind: 'person' }, (ctx) => confirmIntake(ctx, request.me, id, intakeId, version))
    return { outcome, ...(await views(id)) }
  })

  app.post('/conversations/:id/intake/:intakeId/edit', async (request) => {
    requireSignedIn(request)
    const { id, intakeId } = IntakeParams.parse(request.params)
    await ownConversation(request.me, id)
    const body = EditBody.parse(request.body)
    const messageId = await runWork(app.deps, { id: request.me.id, kind: 'person' }, (ctx) =>
      editIntake(ctx, request.me, id, intakeId, body.version, body.text ?? INTAKE_EDIT.th),
    )
    return { message: await getMessage(db(), request.me, messageId!), ...(await views(id)) }
  })

  // The chat input: the model's image support and the thread's project (a context chip).
  app.get('/conversations/:id/composer', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    const c = await requireConversation(db(), request.me, id)
    let project: ComposerInfo['project'] = null
    let noAi = false
    if (c.projectId) {
      const [p] = await db().select({ id: projects.id, name: projects.name, noAi: projects.noAi }).from(projects).where(eq(projects.id, c.projectId))
      noAi = p?.noAi ?? false
      // Requesters in a work item thread see no project names.
      if (p && request.me.isStaff && (await canSeeProject(db(), request.me, p.id))) project = { id: p.id, name: p.name }
    }
    return ComposerInfo.parse({ images: app.deps.ai.acceptsImages('fast'), project, noAi })
  })

  // 1.117.22: the caller's own running turn, for coming back to the page; the live `chat.progress` events go on from here.
  app.get('/conversations/:id/progress', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    await requireConversation(db(), request.me, id)
    return { progress: runningProgress(id, request.me.id) }
  })

  // Stop: the secretary's turn for the caller's newest message is dropped (a running one is aborted).
  app.post('/conversations/:id/stop', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    await requireConversation(db(), request.me, id)
    return { stopped: await stopTurn(app.deps, request.me, id) }
  })

  // 1.117.7: take back the caller's latest prompt (stop it if running) and return its text/files for the composer.
  app.post('/conversations/:id/undo', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    const body = ChatUndoInput.parse(request.body ?? {})
    await requireConversation(db(), request.me, id)
    return undoExchange(app.deps, request.me, id, body)
  })

  // A chat file the caller uploaded and has not sent yet: "do not send to AI" on or off.
  app.patch('/conversations/:id/attachments/:attachmentId', async (request) => {
    requireSignedIn(request)
    const { id, attachmentId } = z.object({ id: z.string().uuid(), attachmentId: z.string().uuid() }).parse(request.params)
    await requireConversation(db(), request.me, id)
    const { noAi } = ChatAttachmentPatch.parse(request.body)
    const [row] = await db().select({ uploadedBy: attachments.uploadedBy }).from(attachments).where(and(eq(attachments.id, attachmentId), eq(attachments.conversationId, id)))
    if (!row) throw notFound()
    if (row.uploadedBy !== request.me.id) throw forbidden()
    // Once sent, the file is part of the conversation (and maybe of what the AI already saw): no longer here.
    const [sent] = await db().select({ id: messages.id }).from(messages).where(and(eq(messages.conversationId, id), sql`${attachmentId}::uuid = any(${messages.attachmentIds})`)).limit(1)
    if (sent) throw new HttpError(409, { error: 'invalid_state', reason: 'already_sent' })
    await db().update(attachments).set({ noAi }).where(eq(attachments.id, attachmentId))
    return getAttachment(db(), attachmentId)
  })

  app.post('/conversations/:id/read', async (request, reply) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    await requireConversation(db(), request.me, id)
    const { seq } = Read.parse(request.body)
    await markRead(db(), request.me, id, seq)
    return reply.status(204).send()
  })
}
