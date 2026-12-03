import {
  WorkflowBaseAction,
  WorkflowClone,
  WorkflowCreate,
  WorkflowDetail,
  WorkflowDraftResult,
  WorkflowDraftSave,
  WorkflowImport,
  WorkflowList,
  WorkflowMove,
  WorkflowMovePlan,
  WorkflowMoveResult,
  WorkflowPolicyView,
  WorkflowReport,
} from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireStaff } from '../auth/plugin.js'
import { runWork } from '../work/context.js'
import {
  baseAction,
  cloneWorkflow,
  createWorkflow,
  discardDraft,
  exportWorkflow,
  importWorkflow,
  listWorkflows,
  moveItems,
  movePlan,
  policyView,
  publishDraft,
  saveDraft,
  setArchived,
  setPolicy,
  workflowDetail,
  workflowVersion,
} from '../workflow/editor.js'
import { workflowReport } from '../workflow/report.js'

const KeyParams = z.object({ key: z.string().min(1).max(60) })
const VersionParams = KeyParams.extend({ version: z.coerce.number().int().min(1) })
const ListQuery = z.object({ projectId: z.string().uuid().optional() })
const ReportQuery = z.object({ projectId: z.string().uuid().optional(), days: z.coerce.number().int().min(7).max(365).default(90) })

/**
 * Workflow customization (docs/design/workflow-customization-proposal.md §6, phase B). Staff read; admins edit
 * department workflows and the department policy; a project's PMs and admins edit its own workflows (D6).
 */
export function workflowRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db

  app.get('/workflows', async (request) => {
    requireStaff(request)
    const { projectId } = ListQuery.parse(request.query ?? {})
    return WorkflowList.parse(await listWorkflows(db(), request.me, projectId ?? null))
  })

  app.post('/workflows', async (request, reply) => {
    requireStaff(request)
    const body = WorkflowCreate.parse(request.body ?? {})
    const key = await createWorkflow(db(), request.me, body)
    return reply.status(201).send(WorkflowDetail.parse(await workflowDetail(db(), request.me, key)))
  })

  app.post('/workflows/import', async (request, reply) => {
    requireStaff(request)
    const body = WorkflowImport.parse(request.body ?? {})
    const { key } = await importWorkflow(db(), request.me, body)
    return reply.status(201).send(WorkflowDetail.parse(await workflowDetail(db(), request.me, key)))
  })

  // ภาพรวมขั้นตอนงาน (§9.3): admins, and PMs for their projects. Registered before /workflows/:key.
  app.get('/workflows/report', async (request) => {
    requireStaff(request)
    const q = ReportQuery.parse(request.query ?? {})
    return WorkflowReport.parse(await workflowReport(db(), request.me, { projectId: q.projectId ?? null, days: q.days }))
  })

  app.get('/workflows/:key', async (request) => {
    requireStaff(request)
    const { key } = KeyParams.parse(request.params)
    return WorkflowDetail.parse(await workflowDetail(db(), request.me, key))
  })

  app.get('/workflows/:key/versions/:version', async (request) => {
    requireStaff(request)
    const { key, version } = VersionParams.parse(request.params)
    return workflowVersion(db(), request.me, key, version)
  })

  app.post('/workflows/:key/clone', async (request, reply) => {
    requireStaff(request)
    const { key } = KeyParams.parse(request.params)
    const body = WorkflowClone.parse(request.body ?? {})
    const created = await cloneWorkflow(db(), request.me, key, body)
    return reply.status(201).send(WorkflowDetail.parse(await workflowDetail(db(), request.me, created)))
  })

  app.put('/workflows/:key/draft', async (request) => {
    requireStaff(request)
    const { key } = KeyParams.parse(request.params)
    const body = WorkflowDraftSave.parse(request.body ?? {})
    const problems = await saveDraft(db(), request.me, key, body.definition)
    return WorkflowDraftResult.parse({ problems })
  })

  app.delete('/workflows/:key/draft', async (request, reply) => {
    requireStaff(request)
    const { key } = KeyParams.parse(request.params)
    await discardDraft(db(), request.me, key)
    return reply.status(204).send()
  })

  app.post('/workflows/:key/publish', async (request) => {
    requireStaff(request)
    const { key } = KeyParams.parse(request.params)
    await publishDraft(db(), request.me, key)
    return WorkflowDetail.parse(await workflowDetail(db(), request.me, key))
  })

  app.post('/workflows/:key/archive', async (request) => {
    requireStaff(request)
    const { key } = KeyParams.parse(request.params)
    await setArchived(db(), request.me, key, true)
    return WorkflowDetail.parse(await workflowDetail(db(), request.me, key))
  })

  app.post('/workflows/:key/restore', async (request) => {
    requireStaff(request)
    const { key } = KeyParams.parse(request.params)
    await setArchived(db(), request.me, key, false)
    return WorkflowDetail.parse(await workflowDetail(db(), request.me, key))
  })

  app.post('/workflows/:key/base', async (request) => {
    requireStaff(request)
    const { key } = KeyParams.parse(request.params)
    const { action } = WorkflowBaseAction.parse(request.body ?? {})
    await baseAction(db(), request.me, key, action)
    return WorkflowDetail.parse(await workflowDetail(db(), request.me, key))
  })

  app.get('/workflows/:key/export', async (request, reply) => {
    requireStaff(request)
    const { key } = KeyParams.parse(request.params)
    const file = await exportWorkflow(db(), request.me, key)
    return reply.header('content-disposition', `attachment; filename="workflow-${key}.json"`).send(file)
  })

  app.get('/workflows/:key/move', async (request) => {
    requireStaff(request)
    const { key } = KeyParams.parse(request.params)
    return WorkflowMovePlan.parse(await movePlan(db(), request.me, key))
  })

  app.post('/workflows/:key/move', async (request) => {
    requireStaff(request)
    const { key } = KeyParams.parse(request.params)
    const { workItemIds } = WorkflowMove.parse(request.body ?? {})
    const me = request.me
    const result = await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => moveItems(ctx, me, key, workItemIds))
    return WorkflowMoveResult.parse(result)
  })

  app.get('/admin/workflow-policy', async (request) => {
    requireStaff(request)
    return WorkflowPolicyView.parse(await policyView(db(), request.me))
  })

  app.put('/admin/workflow-policy', async (request) => {
    requireStaff(request)
    return WorkflowPolicyView.parse(await setPolicy(db(), request.me, request.body ?? {}))
  })
}
