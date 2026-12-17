import { PinInput, SendBackInput, WorkspaceDocumentInput, WorkspaceMessageInput, WorkspaceOpsInput, WorkspaceVersionInput } from '@yoda/shared'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { HttpError, requireStaff } from '../auth/plugin.js'
import { RateLimiter } from '../settings/rate-limit.js'
import { HandOffInput, handOff, workspaceDocument } from '../workspace/document.js'
import { agreeVersion, editWorkspace, enableWorkspace, importAnswers, openWorkspace, restoreVersion, workspaceDiff, workspaceVersion, workspaceView } from '../workspace/service.js'
import { postMessage } from '../workspace/turn.js'
import { addPin, rebaseWorkspace, resolvePin, sendBackFromDesign } from '../workspace/design.js'

const IdParams = z.object({ id: z.string().uuid() })
const VersionParams = IdParams.extend({ n: z.coerce.number().int().min(1) })
const PinParams = IdParams.extend({ pinId: z.string().uuid() })
const DiffQuery = z.object({ from: z.coerce.number().int().min(1), to: z.coerce.number().int().min(1) })

/** The requirements workspace (1.89.0, docs/design/requirements-workspace.md): staff only (requesters get a 404). */
export function workspaceRoutes(app: FastifyInstance): void {
  const deps = () => app.deps
  // Per person, per core process (security review of #176, M1): every change makes or folds a version, so changes are
  // limited to 60 a minute and 600 an hour; document previews (each may write an introduction) to 20 a minute.
  const writeLimit = new RateLimiter([
    { max: 60, windowMs: 60_000 },
    { max: 600, windowMs: 3_600_000 },
  ])
  const documentLimit = new RateLimiter([{ max: 20, windowMs: 60_000 }])
  // A restore has no use for bursts (security re-review L-2): 10 a minute, 30 an hour, on top of the change limit.
  const restoreLimit = new RateLimiter([
    { max: 10, windowMs: 60_000 },
    { max: 30, windowMs: 3_600_000 },
  ])
  const limit = (limiter: RateLimiter, request: FastifyRequest, reply: FastifyReply) => {
    const r = limiter.take(request.me.id)
    if (!r.ok) {
      reply.header('retry-after', String(r.retryAfter))
      throw new HttpError(429, { error: 'rate_limited', retryAfter: r.retryAfter })
    }
  }

  app.post('/tasks/:id/workspace', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return openWorkspace(deps(), request.me, id)
  })

  // 1.90.3: turn the workspace on for the BA's task of an item on a workflow version from before 1.89.0.
  app.post('/tasks/:id/workspace/enable', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    limit(writeLimit, request, reply)
    return enableWorkspace(deps(), request.me, id)
  })

  app.get('/workspaces/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return workspaceView(deps(), request.me, id)
  })

  app.get('/workspaces/:id/versions/:n', async (request) => {
    requireStaff(request)
    const { id, n } = VersionParams.parse(request.params)
    return workspaceVersion(deps().db, request.me, id, n)
  })

  app.get('/workspaces/:id/diff', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { from, to } = DiffQuery.parse(request.query)
    return workspaceDiff(deps().db, request.me, id, from, to)
  })

  app.post('/workspaces/:id/ops', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    const out = await editWorkspace(deps(), request.me, id, WorkspaceOpsInput.parse(request.body))
    return { ...out, workspace: await workspaceView(deps(), request.me, id) }
  })

  app.post('/workspaces/:id/restore', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    limit(restoreLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    await restoreVersion(deps(), request.me, id, WorkspaceVersionInput.parse(request.body).n)
    return workspaceView(deps(), request.me, id)
  })

  app.post('/workspaces/:id/answers', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    await importAnswers(deps(), request.me, id)
    return workspaceView(deps(), request.me, id)
  })

  app.post('/workspaces/:id/agree', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    await agreeVersion(deps(), request.me, id, WorkspaceVersionInput.parse(request.body).n)
    return workspaceView(deps(), request.me, id)
  })

  /** The BA's message and the AI's turn; the answer comes when the turn ends (its steps stream as `ai_step.progress`). */
  app.post('/workspaces/:id/messages', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { text } = WorkspaceMessageInput.parse(request.body)
    // As ถาม AI (review M3): when the person goes away the turn stops, and nothing more is billed.
    const gone = new AbortController()
    const onClose = () => {
      if (!reply.raw.writableEnded) gone.abort()
    }
    reply.raw.on('close', onClose)
    try {
      return await postMessage(deps(), request.me, id, text, { signal: gone.signal })
    } finally {
      reply.raw.off('close', onClose)
    }
  })

  app.post('/workspaces/:id/document', async (request, reply) => {
    requireStaff(request)
    limit(documentLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    return workspaceDocument(deps(), request.me, id, WorkspaceDocumentInput.parse(request.body))
  })

  // 1.94.0, the design workspace: DEV review pins, a requirement gap sent back to the BA, and a design moved onto a
  // newer agreed requirement. Each is a write (the change limit); a send-back also has its own (it moves the item).
  const sendBackLimit = new RateLimiter([
    { max: 5, windowMs: 60_000 },
    { max: 20, windowMs: 3_600_000 },
  ])
  app.post('/workspaces/:id/pins', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    await addPin(deps(), request.me, id, PinInput.parse(request.body))
    return workspaceView(deps(), request.me, id)
  })

  app.post('/workspaces/:id/pins/:pinId/resolve', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    const { id, pinId } = PinParams.parse(request.params)
    await resolvePin(deps(), request.me, id, pinId)
    return workspaceView(deps(), request.me, id)
  })

  app.post('/workspaces/:id/send-back', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    limit(sendBackLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    return sendBackFromDesign(deps(), request.me, id, SendBackInput.parse(request.body))
  })

  app.post('/workspaces/:id/rebase', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    await rebaseWorkspace(deps(), request.me, id)
    return workspaceView(deps(), request.me, id)
  })

  // A hand-off submits a task (and a design's writes files to storage): 5 a minute, 30 an hour, on top of the change
  // limit (security review of #179, M1).
  const handOffLimit = new RateLimiter([
    { max: 5, windowMs: 60_000 },
    { max: 30, windowMs: 3_600_000 },
  ])
  app.post('/workspaces/:id/handoff', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    limit(handOffLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    return handOff(deps(), request.me, id, HandOffInput.parse(request.body))
  })
}
