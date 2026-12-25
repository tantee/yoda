import { AssetEnvironment, AssetRemoveInput, AssetKind, AssetState, DriftState, InfraAssetCreate, InfraAssetPatch, InfraImport, InfraLinkCreate, InfraSourceCreate, InfraSourcePatch } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { HttpError, notFound, requireAdmin, requireStaff } from '../auth/plugin.js'
import { infraSources, projects } from '../db/schema.js'
import { createSource, deleteSource, listSources, requestCollect, updateSource } from '../infra/collect.js'
import { addLink, assertMayRetire, confirmAsset, createAsset, deleteAssetForever, getAsset, graphFor, importAssets, linksAmong, listAssets, projectCounts, removeLink, restoreAsset, retireAsset, updateAsset } from '../infra/service.js'
import { recentlyAuthenticated } from './admin-settings.js'
import { bootstrapLive, cancelRemoveOps, removeOpsRunning } from '../infra/ssh/add-server.js'
import { requestRemoveOps } from '../infra/ssh/add-server-flow.js'
import type { WorkCtx } from '../work/context.js'
import { runWork } from '../work/context.js'
import { canSeeProject } from '../work/queries.js'

const IdParams = z.object({ id: z.string().uuid() })
const flag = z.enum(['1', 'true']).transform(() => true)
const ListQuery = z.object({
  projectId: z.string().uuid().optional(),
  kind: AssetKind.optional(),
  environment: AssetEnvironment.optional(),
  drift: DriftState.optional(),
  due: flag.optional(),
  state: AssetState.optional(),
  unassigned: flag.optional(),
  q: z.string().trim().min(1).max(200).optional(),
})
const GraphQuery = z.object({
  depth: z.coerce.number().int().min(1).max(4).default(2),
  direction: z.enum(['both', 'dependents', 'dependencies']).default('both'),
})
const SourcesQuery = z.object({ projectId: z.string().uuid().optional() })

/**
 * Infrastructure assets (docs/design/infra-assets-proposal.md, phases A and B). Staff read the assets of their projects;
 * an admin, an asset's owners and the PMs and DEVs of its projects change them. Sources (where facts come from) are an
 * admin's; a project's PM may ask for one to be collected again.
 */
export function infraRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  const asPerson = <T>(id: string, fn: Parameters<typeof runWork<T>>[2]) => runWork(app.deps, { id, kind: 'person' }, fn)

  app.get('/infra/assets', async (request) => {
    requireStaff(request)
    const q = ListQuery.parse(request.query)
    if (q.projectId && !(await canSeeProject(db(), request.me, q.projectId))) throw notFound()
    return listAssets(db(), request.me, { ...q, unassigned: q.unassigned && request.me.isAdmin })
  })

  /** The assets and the links among them, for the project tab's tree (same filters as the list). */
  app.get('/infra/map', async (request) => {
    requireStaff(request)
    const q = ListQuery.parse(request.query)
    if (q.projectId && !(await canSeeProject(db(), request.me, q.projectId))) throw notFound()
    const assets = await listAssets(db(), request.me, { ...q, unassigned: q.unassigned && request.me.isAdmin })
    return { assets, links: await linksAmong(db(), request.me, assets.map((a) => a.id)) }
  })

  app.get('/infra/assets/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return getAsset(db(), request.me, id)
  })

  app.post('/infra/assets', async (request, reply) => {
    requireStaff(request)
    const body = InfraAssetCreate.parse(request.body)
    const me = request.me
    const id = await asPerson(me.id, (ctx) => createAsset(ctx, me, body))
    return reply.status(201).send(await getAsset(db(), me, id))
  })

  app.patch('/infra/assets/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const patch = InfraAssetPatch.parse(request.body)
    const me = request.me
    await asPerson(me.id, (ctx) => updateAsset(ctx, me, id, patch, { recentSignIn: recentlyAuthenticated(request) }))
    return getAsset(db(), me, id)
  })

  /** Still correct (ยืนยันว่าถูกต้อง); adopts an asset a collector found. */
  app.post('/infra/assets/:id/confirm', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await asPerson(me.id, (ctx) => confirmAsset(ctx, me, id))
    return getAsset(db(), me, id)
  })

  /**
   * A password job may still create yoda-ops on the server: retire and delete wait for it (security review of #280, S2),
   * or yoda-ops would stay there with full sudo and no record.
   */
  const noBootstrap = async (ctx: WorkCtx, id: string) => {
    if (await bootstrapLive(ctx.tx, id)) throw new HttpError(409, { error: 'bootstrap_running' })
  }
  /** A removal of yoda-ops a runner is doing now would take the login off a restored server (re-check A3). */
  const noRemovalRunning = async (ctx: WorkCtx, id: string) => {
    if (await removeOpsRunning(ctx.tx, { assetId: id })) throw new HttpError(409, { error: 'remove_ops_running' })
  }

  // 1.120.0: `removeOps` also takes yoda-ops and its key off the server (the answer says when it cannot, and, when the
  // person may not run it, whom to ask: `removeBy`).
  app.post('/infra/assets/:id/retire', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { removeOps } = AssetRemoveInput.parse(request.body ?? {})
    const me = request.me
    const removed = await asPerson(me.id, async (ctx) => {
      // Rights first (re-check A4): an outsider learns nothing about a password job.
      await assertMayRetire(ctx, me, id)
      await noBootstrap(ctx, id)
      await retireAsset(ctx, me, id)
      return removeOps ? requestRemoveOps(ctx, me, id, 'retire') : { jobId: null, reason: null, removeBy: [] as string[] }
    })
    return { ...(await getAsset(db(), me, id)), removeJobId: removed.jobId, removeReason: removed.reason, removeBy: removed.removeBy ?? [] }
  })

  /** Take yoda-ops off a retired server again (the last try ran out of time or could not reach it). */
  app.post('/infra/assets/:id/remove-ops', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    const removed = await asPerson(me.id, async (ctx) => {
      // Re-check A4: the rights retiring needs, on a retired asset, before anything else.
      await assertMayRetire(ctx, me, id, { retired: true })
      await noBootstrap(ctx, id)
      return requestRemoveOps(ctx, me, id, 'retry')
    })
    return { removeJobId: removed.jobId, removeReason: removed.reason, removeBy: removed.removeBy ?? [] }
  })

  app.post('/infra/assets/:id/restore', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await asPerson(me.id, async (ctx) => {
      await assertMayRetire(ctx, me, id)
      await noRemovalRunning(ctx, id)
      await restoreAsset(ctx, me, id)
      // A removal still queued would take the login off the server in use again (security review of #280, M4).
      await cancelRemoveOps(ctx, { assetId: id }, 'restored')
      // 1.121.1: a runner may have taken the removal between the first check and the cancel; as add-again does, check again.
      await noRemovalRunning(ctx, id)
    })
    return getAsset(db(), me, id)
  })

  /** Delete a retired asset for good (confirmed in the page; its history stays). */
  app.post('/infra/assets/:id/delete', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { removeOps } = AssetRemoveInput.parse(request.body ?? {})
    const me = request.me
    return asPerson(me.id, async (ctx) => {
      await assertMayRetire(ctx, me, id, { retired: true })
      await noBootstrap(ctx, id)
      const removed = removeOps ? await requestRemoveOps(ctx, me, id, 'delete') : { jobId: null, reason: null, removeBy: [] as string[] }
      await deleteAssetForever(ctx, me, id)
      return { removeJobId: removed.jobId, removeReason: removed.reason, removeBy: removed.removeBy ?? [] }
    })
  })

  app.get('/infra/assets/:id/graph', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const q = GraphQuery.parse(request.query)
    return graphFor(db(), request.me, id, q.depth, q.direction)
  })

  app.post('/infra/links', async (request, reply) => {
    requireStaff(request)
    const body = InfraLinkCreate.parse(request.body)
    const me = request.me
    const id = await asPerson(me.id, (ctx) => addLink(ctx, me, body))
    return reply.status(201).send({ id })
  })

  app.delete('/infra/links/:id', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await asPerson(me.id, (ctx) => removeLink(ctx, me, id))
    return reply.status(204).send()
  })

  /** A prepared list (CSV or JSON in the portal) for one project. */
  app.post('/infra/import', { bodyLimit: 2 * 1024 * 1024 }, async (request) => {
    requireStaff(request)
    const body = InfraImport.parse(request.body)
    const me = request.me
    return asPerson(me.id, (ctx) => importAssets(ctx, me, body))
  })

  app.get('/projects/:id/infra/summary', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const [p] = await db().select({ id: projects.id }).from(projects).where(eq(projects.id, id))
    if (!p || !(await canSeeProject(db(), request.me, id))) throw notFound()
    return projectCounts(db(), id)
  })

  /** Admins: every source. Staff: the sources of a project they belong to (`projectId`). */
  app.get('/infra/sources', async (request) => {
    requireStaff(request)
    const { projectId } = SourcesQuery.parse(request.query)
    if (!projectId) {
      requireAdmin(request)
      return listSources(db())
    }
    if (!(await canSeeProject(db(), request.me, projectId))) throw notFound()
    return (await listSources(db())).filter((s) => s.projectId === projectId)
  })

  app.post('/infra/sources', async (request, reply) => {
    requireAdmin(request)
    const body = InfraSourceCreate.parse(request.body)
    const me = request.me
    const id = await asPerson(me.id, (ctx) => createSource(ctx, me, body))
    return reply.status(201).send((await listSources(db())).find((s) => s.id === id))
  })

  app.patch('/infra/sources/:id', async (request) => {
    requireAdmin(request)
    const { id } = IdParams.parse(request.params)
    const patch = InfraSourcePatch.parse(request.body)
    const me = request.me
    await asPerson(me.id, (ctx) => updateSource(ctx, me, id, patch))
    return (await listSources(db())).find((s) => s.id === id)
  })

  app.delete('/infra/sources/:id', async (request, reply) => {
    requireAdmin(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await asPerson(me.id, (ctx) => deleteSource(ctx, me, id))
    return reply.status(204).send()
  })

  /** Collect again (สำรวจใหม่): an admin, or the PM of the source's project. */
  app.post('/infra/sources/:id/collect', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    const [s] = await db().select({ projectId: infraSources.projectId }).from(infraSources).where(eq(infraSources.id, id))
    if (!s || (!me.isAdmin && !(s.projectId && (await canSeeProject(db(), me, s.projectId))))) throw notFound()
    await asPerson(me.id, (ctx) => requestCollect(ctx, me, id))
    return (await listSources(db())).find((x) => x.id === id)
  })
}
