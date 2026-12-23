import { DecisionState, KnowledgeAcceptVersion, KnowledgeCaptureConfirm, KnowledgeCreate, KnowledgeStatus, KnowledgeType, KnowledgeUpdate } from '@yoda/shared'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { invalidState, notFound, requireStaff } from '../auth/plugin.js'
import { requestEntryRefresh } from '../agent-tasks/refresh.js'
import { queueCodebaseOnboarding } from '../agent-tasks/onboarding.js'
import { getAgentTask } from '../agent-tasks/service.js'
import { searchKnowledge } from '../knowledge/search.js'
import { confirmCapture, dropCapture, listCaptures } from '../knowledge/capture.js'
import {
  acceptVersion,
  confirmEntry,
  countEntries,
  createEntry,
  getEntry,
  listEntries,
  listVersions,
  keepVersion,
  markChecked,
  updateEntry,
  workItemProject,
} from '../knowledge/service.js'
import { runWork } from '../work/context.js'
import { canSeeProject } from '../work/queries.js'

const IdParams = z.object({ id: z.string().uuid() })
const ScopeQuery = z.object({ projectId: z.string().uuid().optional(), workItemId: z.string().uuid().optional() })
const ListQuery = ScopeQuery.extend({
  type: KnowledgeType.optional(),
  status: KnowledgeStatus.optional(),
  /** `due=1`: only entries due for review. */
  due: z.enum(['1', 'true']).transform(() => true).optional(),
  /** Decision records by standing (1.58): `active`, `open` (ประเด็นเปิด) or `superseded`. */
  decisionState: DecisionState.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
})
const SearchQuery = ScopeQuery.extend({
  q: z.string().trim().min(1).max(500),
  limit: z.coerce.number().int().min(1).max(50).optional(),
})

export function knowledgeRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db

  /** 404 unless the filtered project / work item is visible. */
  async function checkScope(request: FastifyRequest, q: z.infer<typeof ScopeQuery>): Promise<void> {
    const me = request.me
    if (q.workItemId) {
      const p = await workItemProject(db(), q.workItemId)
      if (!p || (q.projectId && q.projectId !== p) || !(await canSeeProject(db(), me, p))) throw notFound()
    }
    if (q.projectId && !(await canSeeProject(db(), me, q.projectId))) throw notFound()
  }

  async function entryOr404(request: FastifyRequest, id: string) {
    const e = await getEntry(db(), request.me, id)
    if (!e) throw notFound()
    return e
  }

  /**
   * Newest first. With `limit` (1-200, default 200) or `offset` the list is a page and `x-total-count` gives the
   * matching total; without them there is no count query.
   */
  app.get('/knowledge', async (request, reply) => {
    requireStaff(request)
    const q = ListQuery.parse(request.query)
    await checkScope(request, q)
    if (q.limit === undefined && q.offset === undefined) return listEntries(db(), request.me, q)
    const [entries, total] = await Promise.all([listEntries(db(), request.me, q), countEntries(db(), request.me, q)])
    reply.header('x-total-count', String(total))
    return entries
  })

  app.get('/knowledge/search', async (request) => {
    requireStaff(request)
    const q = SearchQuery.parse(request.query)
    await checkScope(request, q)
    return searchKnowledge(
      db(),
      request.me,
      { query: q.q, projectId: q.projectId, workItemId: q.workItemId, limit: q.limit },
      app.deps.ai,
    )
  })

  app.get('/knowledge/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return entryOr404(request, id)
  })

  app.get('/knowledge/:id/versions', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const versions = await listVersions(db(), request.me, id)
    if (!versions) throw notFound()
    return versions
  })

  app.post('/knowledge', async (request, reply) => {
    requireStaff(request)
    const body = KnowledgeCreate.parse(request.body)
    const me = request.me
    const id = await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => createEntry(ctx, me, { ...body, sourceKind: 'person' }))
    return reply.status(201).send(await entryOr404(request, id))
  })

  app.patch('/knowledge/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const patch = KnowledgeUpdate.parse(request.body)
    const me = request.me
    const newId = await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => updateEntry(ctx, me, id, patch))
    return entryOr404(request, newId)
  })

  app.post('/knowledge/:id/confirm', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    const newId = await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => confirmEntry(ctx, me, id))
    return entryOr404(request, newId)
  })

  /** A proposed new version (`supersedesId`): accept it into the entry it replaces, as written or edited first. */
  app.post('/knowledge/:id/accept-version', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const edits = KnowledgeAcceptVersion.parse(request.body ?? {})
    const me = request.me
    const newId = await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => acceptVersion(ctx, me, id, edits))
    return entryOr404(request, newId)
  })

  /** Keep the current entry: the proposal is dropped and the entry counts as checked. Returns the current entry. */
  app.post('/knowledge/:id/keep-version', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    const keptId = await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => keepVersion(ctx, me, id))
    return entryOr404(request, keptId)
  })

  /** Still correct: the review period starts again (no new version). */
  app.post('/knowledge/:id/check', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => markChecked(ctx, me, id))
    return entryOr404(request, id)
  })

  /** ขอให้ AI อัปเดต: a refresh task (runner agent) for this one entry. Returns the queued agent task. */
  app.post('/knowledge/:id/refresh', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    const taskId = await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => requestEntryRefresh(ctx, me, id))
    return reply.status(201).send(await getAgentTask(app.deps.db, me, taskId))
  })

  /**
   * 1.117.13: "สร้างความรู้จากโค้ด" — staff who see the project queue (or re-run) a read-only runner agent that
   * drafts knowledge from every linked repository for people to confirm. A live onboarding task is returned as it
   * is (never duplicated); otherwise a new attempt covers all linked repositories. Same guards as agent tasks.
   */
  app.post('/projects/:id/knowledge/onboarding', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    if (!(await canSeeProject(db(), me, id))) throw notFound()
    const taskId = await queueCodebaseOnboarding(app.deps, id, { me, trigger: 'manual' })
    if (!taskId) throw invalidState('repo_not_linked')
    return reply.status(201).send(await getAgentTask(app.deps.db, me, taskId))
  })

  // ---------- knowledge capture (1.49) ----------

  /** ความรู้ที่จะบันทึก: the item's captures with their drafts and the entries they would change. */
  app.get('/work-items/:id/knowledge-captures', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return listCaptures(db(), request.me, id)
  })

  /** One-click confirm (optionally with edits) by the step's people, PMs and admins. Returns the confirmed entry. */
  app.post('/knowledge-captures/:id/confirm', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const edits = KnowledgeCaptureConfirm.parse(request.body ?? {})
    const me = request.me
    const out = await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => confirmCapture(ctx, me, id, edits))
    // Blocked: the skip is recorded (committed above); the person is told why nothing was confirmed.
    if ('blocked' in out) throw invalidState(out.blocked === 'no_ai' ? 'capture_no_ai' : 'capture_sensitive')
    return entryOr404(request, out.entryId)
  })

  /** ไม่บันทึก: drop the draft (a proposed version: the current entry is kept). */
  app.post('/knowledge-captures/:id/drop', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => dropCapture(ctx, me, id))
    return reply.status(204).send()
  })
}
