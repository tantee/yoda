import { WorkspaceDocumentInput, WorkspaceMessageInput, WorkspaceOpsInput, WorkspaceVersionInput } from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireStaff } from '../auth/plugin.js'
import { HandOffInput, handOff, workspaceDocument } from '../workspace/document.js'
import { agreeVersion, editWorkspace, importAnswers, openWorkspace, restoreVersion, workspaceDiff, workspaceVersion, workspaceView } from '../workspace/service.js'
import { postMessage } from '../workspace/turn.js'

const IdParams = z.object({ id: z.string().uuid() })
const VersionParams = IdParams.extend({ n: z.coerce.number().int().min(1) })
const DiffQuery = z.object({ from: z.coerce.number().int().min(1), to: z.coerce.number().int().min(1) })

/** The requirements workspace (1.89.0, docs/design/requirements-workspace.md): staff only (requesters get a 404). */
export function workspaceRoutes(app: FastifyInstance): void {
  const deps = () => app.deps

  app.post('/tasks/:id/workspace', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return openWorkspace(deps(), request.me, id)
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

  app.post('/workspaces/:id/ops', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const out = await editWorkspace(deps(), request.me, id, WorkspaceOpsInput.parse(request.body))
    return { ...out, workspace: await workspaceView(deps(), request.me, id) }
  })

  app.post('/workspaces/:id/restore', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await restoreVersion(deps(), request.me, id, WorkspaceVersionInput.parse(request.body).n)
    return workspaceView(deps(), request.me, id)
  })

  app.post('/workspaces/:id/answers', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await importAnswers(deps(), request.me, id)
    return workspaceView(deps(), request.me, id)
  })

  app.post('/workspaces/:id/agree', async (request) => {
    requireStaff(request)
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

  app.post('/workspaces/:id/document', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return workspaceDocument(deps(), request.me, id, WorkspaceDocumentInput.parse(request.body))
  })

  app.post('/workspaces/:id/handoff', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return handOff(deps(), request.me, id, HandOffInput.parse(request.body))
  })
}
