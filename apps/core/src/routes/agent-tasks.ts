import { AgentApplyInput, AgentPresetInput, AgentPresetKey, AgentTaskConfirm, AgentTaskCreate, AgentTaskRevise, AgentTaskShareInput, ArtifactCommentInput, ProjectAgentTaskCreate, type RunnerMinutesUse } from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { minutesUseView } from '../agent-tasks/budget.js'
import { notFound, requireStaff } from '../auth/plugin.js'
import { canSeeProject } from '../work/queries.js'
import {
  agentTasksByIds,
  cancelAgentTask,
  confirmAgentTask,
  createAgentTask,
  createProjectAgentTask,
  decideAgentTask,
  declineAgentTask,
  getAgentTask,
  listAgendaAgentTasks,
  listAgentTasks,
  listProjectAgentTasks,
  runOnGateway,
} from '../agent-tasks/service.js'
import { shareAgentTask, withdrawShare } from '../agent-tasks/shares.js'
import { applyResult, closeApply, draftApply, getApplyView } from '../agent-tasks/apply.js'
import { addArtifactComment, deleteArtifactComment, listArtifactComments, reviseMockup, saveScreenSpec } from '../agent-tasks/mockups.js'
import { approveWrite, declineWrite } from '../agent-tasks/write.js'
import { prototypeScreen } from '../agent-tasks/prototype.js'
import { setAgentTaskTextOnly } from '../runners/text-only.js'
import { archivePreset, listEditablePresets, listPresets, savePreset } from '../agent-tasks/presets.js'

const IdParams = z.object({ id: z.string().uuid() })
const PrototypeQuery = z.object({ screen: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).optional() })
const PresetParams = z.object({ id: z.string().uuid(), presetId: z.string().uuid() })

/** Agent tasks ("ให้ runner ช่วย"): staff only; requesters get 403 before any lookup (D9). */
export function agentTaskRoutes(app: FastifyInstance): void {
  /** Presets a staff member may start (`?projectId=`: with the department's and that project's). */
  app.get('/agent-presets', async (request) => {
    requireStaff(request)
    const { projectId } = z.object({ projectId: z.string().uuid().optional() }).parse(request.query)
    return listPresets(app.deps.db, request.me, projectId)
  })

  // Department presets (admins) and project presets (the project's PMs): D3, a simple form in the portal.
  app.get('/admin/agent-presets', async (request) => {
    requireStaff(request)
    return listEditablePresets(app.deps.db, request.me, null)
  })
  app.post('/admin/agent-presets', async (request, reply) => {
    requireStaff(request)
    return reply.status(201).send(await savePreset(app.deps, request.me, null, null, AgentPresetInput.parse(request.body)))
  })
  app.put('/admin/agent-presets/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return savePreset(app.deps, request.me, null, id, AgentPresetInput.parse(request.body))
  })
  app.delete('/admin/agent-presets/:id', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await archivePreset(app.deps, request.me, null, id)
    return reply.status(204).send()
  })
  app.get('/projects/:id/agent-presets', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return listEditablePresets(app.deps.db, request.me, id)
  })
  app.post('/projects/:id/agent-presets', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return reply.status(201).send(await savePreset(app.deps, request.me, id, null, AgentPresetInput.parse(request.body)))
  })
  app.put('/projects/:id/agent-presets/:presetId', async (request) => {
    requireStaff(request)
    const { id, presetId } = PresetParams.parse(request.params)
    return savePreset(app.deps, request.me, id, presetId, AgentPresetInput.parse(request.body))
  })
  app.delete('/projects/:id/agent-presets/:presetId', async (request, reply) => {
    requireStaff(request)
    const { id, presetId } = PresetParams.parse(request.params)
    await archivePreset(app.deps, request.me, id, presetId)
    return reply.status(204).send()
  })

  /** A task on the project (the chat's "ให้ runner ช่วย"; `conversationId` posts its card there). */
  app.post('/projects/:id/agent-tasks', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const created = await createProjectAgentTask(app.deps, request.me, id, ProjectAgentTaskCreate.parse(request.body))
    return reply.status(201).send(await getAgentTask(app.deps.db, request.me, created))
  })

  /** Agent tasks by id (`?ids=a,b`): the chat's cards. Tasks the person cannot see are left out. */
  app.get('/agent-tasks', async (request) => {
    requireStaff(request)
    const { ids } = z.object({ ids: z.string().max(2000) }).parse(request.query)
    const list = ids.split(',').map((s) => s.trim()).filter(Boolean)
    return agentTasksByIds(app.deps.db, request.me, z.array(z.string().uuid()).max(50).parse(list))
  })

  /** A meeting's agent tasks (agenda and minutes), for its page. */
  app.get('/agendas/:id/agent-tasks', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return listAgendaAgentTasks(app.deps.db, request.me, id)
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

  /** 1.122.3: the project's runner minutes this month, its limit and who may change it. */
  app.get('/projects/:id/runner-minutes', async (request): Promise<RunnerMinutesUse> => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    if (!(await canSeeProject(app.deps.db, request.me, id))) throw notFound()
    return minutesUseView(app.deps.db, request.me, id)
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

  /** "Run without the files" (runner-step-files §4): `{ textOnly }`, while the task waits in the queue. */
  app.post('/agent-tasks/:id/text-only', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { textOnly } = z.object({ textOnly: z.boolean() }).parse(request.body ?? {})
    await setAgentTaskTextOnly(app.deps, request.me, id, textOnly)
    return getAgentTask(app.deps.db, request.me, id)
  })
  app.post('/agent-tasks/:id/cancel', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await cancelAgentTask(app.deps, request.me, id)
    return getAgentTask(app.deps.db, request.me, id)
  })

  /** Repo write (phase 5): a DEV or PM of the project approves or declines a write task waiting for approval. */
  app.post('/agent-tasks/:id/approve-write', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await approveWrite(app.deps, request.me, id)
    return getAgentTask(app.deps.db, request.me, id)
  })
  app.post('/agent-tasks/:id/decline-write', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await declineWrite(app.deps, request.me, id)
    return getAgentTask(app.deps.db, request.me, id)
  })

  /** The secretary's card (D12): start it (optionally reworded or narrowed), or decline it. */
  app.post('/agent-tasks/:id/confirm', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await confirmAgentTask(app.deps, request.me, id, AgentTaskConfirm.parse(request.body ?? {}))
    return getAgentTask(app.deps.db, request.me, id)
  })

  app.post('/agent-tasks/:id/decline', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await declineAgentTask(app.deps, request.me, id)
    return getAgentTask(app.deps.db, request.me, id)
  })

  /** D13 "ลองด้วย AI ในระบบ": a queued task runs on the gateway instead, without the code. */
  app.post('/agent-tasks/:id/gateway', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await runOnGateway(app.deps, request.me, id)
    return getAgentTask(app.deps.db, request.me, id)
  })

  app.post('/agent-tasks/:id/accept', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await decideAgentTask(app.deps, request.me, id, 'accept')
    return getAgentTask(app.deps.db, request.me, id)
  })

  /** D9: share kept files and/or a summary with the requester of the task's request → the task. */
  app.post('/agent-tasks/:id/share', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await shareAgentTask(app.deps, request.me, id, AgentTaskShareInput.parse(request.body ?? {}))
    return getAgentTask(app.deps.db, request.me, id)
  })

  app.delete('/request-shares/:id', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await withdrawShare(app.deps, request.me, id)
    return reply.status(204).send()
  })

  /**
   * "ใช้ผลนี้กับงาน" (1.50.0): the draft of applying a result to its work item's current step (GET: with what it would
   * change and what the viewer may do), a new draft (`/apply/draft`, the AI maps it), applying it as kept or edited
   * (`/apply`), discarding the draft, and cancelling a scheduled automatic apply (the undo).
   */
  app.get('/agent-tasks/:id/apply', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return getApplyView(app.deps.db, request.me, id)
  })
  app.post('/agent-tasks/:id/apply/draft', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await draftApply(app.deps, request.me, id)
    return getApplyView(app.deps.db, request.me, id)
  })
  app.post('/agent-tasks/:id/apply', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await applyResult(app.deps, request.me, id, AgentApplyInput.parse(request.body ?? {}))
    return getAgentTask(app.deps.db, request.me, id)
  })
  app.post('/agent-tasks/:id/apply/discard', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await closeApply(app.deps, request.me, id, 'discard')
    return getAgentTask(app.deps.db, request.me, id)
  })
  app.post('/agent-tasks/:id/apply/cancel', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await closeApply(app.deps, request.me, id, 'cancel')
    return getAgentTask(app.deps.db, request.me, id)
  })

  app.post('/agent-tasks/:id/discard', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await decideAgentTask(app.deps, request.me, id, 'discard')
    return getAgentTask(app.deps.db, request.me, id)
  })

  /** UI mockups (1.52): comments per file, "แก้ตามคอมเมนต์" (a new round), and saving a kept mockup as the screen spec. */
  app.get('/agent-tasks/:id/artifact-comments', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return listArtifactComments(app.deps.db, request.me, id)
  })

  app.post('/agent-tasks/:id/artifact-comments', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const c = await addArtifactComment(app.deps, request.me, id, ArtifactCommentInput.parse(request.body ?? {}))
    return reply.status(201).send(c)
  })

  app.delete('/artifact-comments/:id', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await deleteArtifactComment(app.deps, request.me, id)
    return reply.status(204).send()
  })

  /** 1.100.1: one screen of the task's prototype zip as a page for the sandboxed mock frame (→ `AgentPrototypeScreen`). */
  app.get('/agent-tasks/:id/prototype', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { screen } = PrototypeQuery.parse(request.query ?? {})
    return prototypeScreen(app.deps, request.me, id, screen ?? null)
  })

  /** → the new round. */
  app.post('/agent-tasks/:id/revise', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const newId = await reviseMockup(app.deps, request.me, id, AgentTaskRevise.parse(request.body ?? {}))
    return reply.status(201).send(await getAgentTask(app.deps.db, request.me, newId))
  })

  /** → `{ entryId }`. */
  app.post('/agent-tasks/:id/save-spec', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return reply.status(201).send({ entryId: await saveScreenSpec(app.deps, request.me, id) })
  })
}
