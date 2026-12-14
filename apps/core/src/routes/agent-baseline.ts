import {
  BaselineGitImport,
  BaselineHooksPatch,
  BaselineItemInput,
  BaselineItemPatch,
  BaselineOverridePatch,
  BaselinePublishInput,
  RECOMMENDED_BASELINE,
  RECOMMENDED_INSTRUCTIONS,
  SetupScanPick,
  screenText,
  type Me,
} from '@yoda/shared'
import { and, desc, eq, isNull } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { FastifyRequest } from 'fastify'
import { recentlyAuthenticated } from './admin-settings.js'
import { forbidden, HttpError, notFound, requireAdmin, requireStaff } from '../auth/plugin.js'
import { agentBaselineItems, knowledgeEntries, runners } from '../db/schema.js'
import { effectiveBaseline } from '../agent-baseline/effective.js'
import { listScans, getScan, pickScan, requestScan } from '../agent-baseline/scans.js'
import {
  assertScopeEditor,
  createTextItem,
  deleteItem,
  importFromGit,
  itemText,
  publish,
  republish,
  previewRepin,
  repin,
  scopeView,
  setHooks,
  setOrgItemForProject,
  updateItem,
} from '../agent-baseline/service.js'
import type { SourceDeps } from '../agent-baseline/source.js'
import { canManageProject } from '../projects/access.js'
import { outboundFetch } from '../settings/outbound.js'

/**
 * 1.83.0: the agent baseline's admin and project API (docs/design/runner-agent-baseline.md, section 2.1). The org
 * baseline is an admin's; a project's is its PM's (D3). Reading the org baseline is open to staff, so a PM sees what
 * their project gets and can switch org items off.
 */

const IdParams = z.object({ id: z.string().uuid() })
const ScopeQuery = z.object({ projectId: z.string().uuid().optional() })
const ItemCreate = BaselineItemInput.extend({ projectId: z.string().uuid().nullable().default(null) })
const PublishBody = BaselinePublishInput.extend({ projectId: z.string().uuid().nullable().default(null) })
const RepinPreviewBody = z.object({ ref: z.string().min(1).max(200).regex(/^[A-Za-z0-9._/-]+$/) })
const RepinBody = z.object({ commit: z.string().regex(/^[0-9a-f]{40}$/), digest: z.string().regex(/^[0-9a-f]{64}$/) })

/**
 * Security review of PR #164 (L4): what brings code onto every runner (a fetch from GitHub, a re-pin, the recommended
 * set, a scan's picks, keeping a plugin's language servers) needs a sign-in within the last few minutes, like the
 * other sensitive settings (401 `reauth_required`: the portal signs in again).
 */
function requireStepUp(request: FastifyRequest): void {
  if (!recentlyAuthenticated(request)) throw new HttpError(401, { error: 'reauth_required' })
}
const ScanCreate = z.object({ runnerId: z.string().uuid() })
const MemoryQuery = z.object({ projectId: z.string().uuid().optional(), status: z.enum(['draft', 'confirmed']).optional() })

export function agentBaselineRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  const src = (): SourceDeps =>
    app.deps.baselineSource ?? { fetch: outboundFetch(app.deps.outbound ?? {}, { timeoutMs: 60_000, maxBytes: 200 * 1024 * 1024 }), githubApiUrl: app.deps.githubApiUrl }

  async function canRead(me: Me, projectId: string | null) {
    if (!me.isStaff) throw forbidden()
    if (projectId && !(await canManageProject(db(), me, projectId))) throw notFound()
  }

  app.get('/agent-baseline', async (request) => {
    requireStaff(request)
    const { projectId = null } = ScopeQuery.parse(request.query)
    await canRead(request.me, projectId)
    return scopeView(db(), projectId)
  })

  /** What a run of the project (or any run, without one) gets now, from the published revisions. */
  app.get('/agent-baseline/effective', async (request) => {
    requireStaff(request)
    const { projectId = null } = ScopeQuery.parse(request.query)
    await canRead(request.me, projectId)
    const eff = await effectiveBaseline(db(), projectId)
    if (!eff) return { revision: null, manifest: null, instructions: '', overrides: [] }
    return { revision: eff.revision, manifest: eff.manifest, instructions: eff.instructions?.toString('utf8') ?? '', overrides: eff.overrides }
  })

  app.post('/agent-baseline/items', async (request, reply) => {
    requireStaff(request)
    const body = ItemCreate.parse(request.body)
    const item = await db().transaction((tx) => createTextItem(tx, request.me, body.projectId, body))
    return reply.status(201).send(item)
  })

  app.get('/agent-baseline/items/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return itemText(db(), request.me, id)
  })

  app.patch('/agent-baseline/items/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const patch = BaselineItemPatch.parse(request.body)
    return db().transaction(async (tx) => {
      if (patch.keepLsp) requireStepUp(request)
      else if (patch.enabled === true) {
        // Security re-review of PR #164 (N2): switching on an item with scripts, or one imported from a runner (it
        // lands off), is when it is approved for every runner: a recent sign-in, like the pick and the pin.
        const [row] = await tx.select({ hasScripts: agentBaselineItems.hasScripts, source: agentBaselineItems.source }).from(agentBaselineItems).where(eq(agentBaselineItems.id, id))
        if (row && (row.hasScripts || row.source.type === 'runner')) requireStepUp(request)
      }
      return updateItem(tx, request.me, id, patch)
    })
  })

  app.delete('/agent-baseline/items/:id', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await db().transaction((tx) => deleteItem(tx, request.me, id))
    return reply.status(204).send()
  })

  app.post('/agent-baseline/import-git', async (request, reply) => {
    requireAdmin(request)
    requireStepUp(request)
    const body = BaselineGitImport.parse(request.body)
    const item = await db().transaction((tx) => importFromGit(tx, src(), request.me, body))
    return reply.status(201).send(item)
  })

  app.post('/agent-baseline/items/:id/repin/preview', async (request) => {
    requireAdmin(request)
    const { id } = IdParams.parse(request.params)
    const { ref } = RepinPreviewBody.parse(request.body)
    return db().transaction((tx) => previewRepin(tx, src(), request.me, id, ref))
  })

  app.post('/agent-baseline/items/:id/repin', async (request) => {
    requireAdmin(request)
    requireStepUp(request)
    const { id } = IdParams.parse(request.params)
    const { commit, digest } = RepinBody.parse(request.body)
    return db().transaction((tx) => repin(tx, src(), request.me, id, commit, digest))
  })

  /** เริ่มจากชุดแนะนำ: the starting baseline the owner approved (design section 8); names already there are skipped. */
  app.post('/agent-baseline/recommended', async (request) => {
    requireAdmin(request)
    requireStepUp(request)
    const me = request.me
    const view = await scopeView(db(), null)
    const has = new Set(view.items.map((i) => `${i.kind}:${i.name}`))
    const added: string[] = []
    const failed: { name: string; why: string }[] = []
    if (!has.has('instructions:how-we-work')) {
      await db().transaction((tx) => createTextItem(tx, me, null, { kind: 'instructions', name: 'how-we-work', description: 'Recommended org instructions', enabled: true, text: RECOMMENDED_INSTRUCTIONS }))
      added.push('how-we-work')
    }
    for (const r of RECOMMENDED_BASELINE) {
      if (has.has(`${r.input.kind}:${r.input.name}`)) continue
      try {
        await db().transaction((tx) => importFromGit(tx, src(), me, r.input))
        added.push(r.input.name ?? r.label)
      } catch (err) {
        failed.push({ name: r.input.name ?? r.label, why: err instanceof HttpError ? (err.body.reason ?? err.body.error) : 'failed' })
      }
    }
    return { added, failed }
  })

  app.patch('/agent-baseline/hooks', async (request) => {
    requireAdmin(request)
    const hooks = BaselineHooksPatch.parse(request.body)
    await db().transaction((tx) => setHooks(tx, request.me, hooks))
    return scopeView(db(), null)
  })

  app.post('/agent-baseline/projects/:id/org-items', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = BaselineOverridePatch.parse(request.body)
    await db().transaction((tx) => setOrgItemForProject(tx, request.me, id, body.itemId, body.enabled))
    return scopeView(db(), id)
  })

  app.post('/agent-baseline/publish', async (request, reply) => {
    requireStaff(request)
    const body = PublishBody.parse(request.body)
    const rev = await db().transaction((tx) => publish(tx, request.me, body.projectId, body.note))
    return reply.status(201).send(rev)
  })

  app.post('/agent-baseline/revisions/:id/republish', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { projectId = null } = ScopeQuery.parse(request.body ?? {})
    const rev = await db().transaction((tx) => republish(tx, request.me, projectId, id))
    return reply.status(201).send(rev)
  })

  // ---- shared memory (design 4): entries of type memory for the org or a project, with the filter's flags ----

  app.get('/agent-baseline/memory', async (request) => {
    requireStaff(request)
    const q = MemoryQuery.parse(request.query)
    const projectId = q.projectId ?? null
    if (projectId) await canRead(request.me, projectId)
    else if (!request.me.isAdmin) throw forbidden()
    const k = knowledgeEntries
    const rows = await db()
      .select()
      .from(k)
      .where(and(eq(k.type, 'memory'), isNull(k.supersededAt), isNull(k.workItemId), projectId ? eq(k.projectId, projectId) : isNull(k.projectId), ...(q.status ? [eq(k.status, q.status)] : [])))
      .orderBy(desc(k.createdAt))
      .limit(300)
    return rows.map((r) => {
      const s = screenText(`${r.title}\n${r.body}`)
      return {
        id: r.id,
        title: r.title,
        body: r.body,
        status: r.status,
        sourceKind: r.sourceKind,
        sourceRef: r.sourceRef,
        supersedesId: r.supersedesId,
        version: r.version,
        createdAt: r.createdAt.toISOString(),
        flags: [...s.blocked, ...s.flagged],
      }
    })
  })

  /** นำออก: the entry stops being shared (it is superseded; its history stays). */
  app.post('/agent-baseline/memory/:id/remove', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await db().transaction(async (tx) => {
      const [row] = await tx.select().from(knowledgeEntries).where(and(eq(knowledgeEntries.id, id), eq(knowledgeEntries.type, 'memory'), isNull(knowledgeEntries.supersededAt))).for('update')
      if (!row || row.workItemId) throw notFound()
      await assertScopeEditor(tx, request.me, row.projectId)
      await tx.update(knowledgeEntries).set({ supersededAt: new Date() }).where(eq(knowledgeEntries.id, id))
    })
    return reply.status(204).send()
  })

  // ---- import from a runner's machine (design 2.2) ----

  app.get('/agent-baseline/runners', async (request) => {
    requireAdmin(request)
    return db().select({ id: runners.id, name: runners.name, lastSeenAt: runners.lastSeenAt }).from(runners).where(isNull(runners.revokedAt)).orderBy(runners.name)
  })

  app.get('/agent-baseline/scans', async (request) => {
    requireAdmin(request)
    return listScans(db(), request.me)
  })

  app.post('/agent-baseline/scans', async (request, reply) => {
    requireAdmin(request)
    const { runnerId } = ScanCreate.parse(request.body)
    const scan = await db().transaction((tx) => requestScan(tx, request.me, runnerId))
    return reply.status(201).send(scan)
  })

  app.get('/agent-baseline/scans/:id', async (request) => {
    requireAdmin(request)
    const { id } = IdParams.parse(request.params)
    return getScan(db(), request.me, id)
  })

  app.post('/agent-baseline/scans/:id/picks', async (request) => {
    requireAdmin(request)
    requireStepUp(request)
    const { id } = IdParams.parse(request.params)
    const body = SetupScanPick.parse(request.body)
    return db().transaction((tx) => pickScan(tx, src(), request.me, id, body.picks, body.memoryProjectId))
  })
}
