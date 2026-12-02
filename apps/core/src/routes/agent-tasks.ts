import { AgentPresetKey, AgentTaskCreate } from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireStaff } from '../auth/plugin.js'
import { cancelAgentTask, createAgentTask, decideAgentTask, getAgentTask, listAgentTasks, listPresets, listProjectAgentTasks } from '../agent-tasks/service.js'

const IdParams = z.object({ id: z.string().uuid() })

/** Agent tasks ("ให้ runner ช่วย"): staff only; requesters get 403 before any lookup (D9). */
export function agentTaskRoutes(app: FastifyInstance): void {
  app.get('/agent-presets', async (request) => {
    requireStaff(request)
    return listPresets()
  })

  app.get('/work-items/:id/agent-tasks', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return listAgentTasks(app.deps.db, request.me, id)
  })

  /** A project's agent tasks (`?preset=refresh`: the knowledge refresh runs), with its runner minutes this month. */
  app.get('/projects/:id/agent-tasks', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { preset } = z.object({ preset: AgentPresetKey.optional() }).parse(request.query)
    return listProjectAgentTasks(app.deps.db, request.me, id, preset)
  })

  app.post('/work-items/:id/agent-tasks', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = AgentTaskCreate.parse(request.body)
    const created = await createAgentTask(app.deps, request.me, id, body)
    return reply.status(201).send(await getAgentTask(app.deps.db, request.me, created))
  })

  app.get('/agent-tasks/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return getAgentTask(app.deps.db, request.me, id)
  })

  app.post('/agent-tasks/:id/cancel', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await cancelAgentTask(app.deps, request.me, id)
    return getAgentTask(app.deps.db, request.me, id)
  })

  app.post('/agent-tasks/:id/accept', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await decideAgentTask(app.deps, request.me, id, 'accept')
    return getAgentTask(app.deps.db, request.me, id)
  })

  app.post('/agent-tasks/:id/discard', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await decideAgentTask(app.deps, request.me, id, 'discard')
    return getAgentTask(app.deps.db, request.me, id)
  })
}
