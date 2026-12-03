import { InfraChangeApprove, InfraChangeReject, InfraChangeRequest, InfraChangeRevise, InfraEmergencyRecord, InfraEmergencyReview, InfraPolicy, prodPathOverlaps } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { forbidden, HttpError, notFound, requireStaff } from '../auth/plugin.js'
import { projectRepos, projects } from '../db/schema.js'
import { rolesOf } from '../agent-tasks/presets.js'
import {
  approveInfraChange,
  cancelInfraChange,
  getInfraChange,
  infraChangeSummary,
  listAssetChanges,
  listProjectChanges,
  policyOf,
  recordEmergencyChange,
  rejectInfraChange,
  requestInfraChange,
  reviewInfraChange,
  reviseInfraChange,
} from '../infra/changes.js'
import { checkProdReadiness, createGateToken, infraGate, listProdReadiness, prodReady } from '../infra/prod-readiness.js'
import { lockProject } from '../projects/access.js'
import { recordEvent, runWork } from '../work/context.js'
import { canSeeProject } from '../work/queries.js'

const IdParams = z.object({ id: z.string().uuid() })
const RepoParams = z.object({ id: z.string().uuid(), repoId: z.string().uuid() })
const ListQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) })

/**
 * Infra changes (docs/design/infra-assets-proposal.md §6, phases C and D): the plan card, its approval, and the change history
 * of a project and of an asset. Staff of the project read them; a DEV or PM asks for a change; who may approve
 * depends on the environment (§6.3). The project's infra policy: its PM lowers the levels, an admin sets the routine
 * actions auto-approved on dev and preview.
 */
export function infraChangeRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db

  app.get('/projects/:id/infra-changes', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { limit } = ListQuery.parse(request.query)
    return listProjectChanges(db(), request.me, id, limit)
  })

  app.post('/projects/:id/infra-changes', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const input = InfraChangeRequest.parse(request.body)
    const changeId = await requestInfraChange(app.deps, request.me, id, input)
    return reply.status(201).send(await getInfraChange(db(), request.me, changeId))
  })

  /** Break-glass (D12): a change people made outside Yoda, recorded afterwards. */
  app.post('/projects/:id/infra-changes/emergency', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const input = InfraEmergencyRecord.parse(request.body)
    const changeId = await recordEmergencyChange(app.deps, request.me, id, input)
    return reply.status(201).send(await getInfraChange(db(), request.me, changeId))
  })

  app.get('/infra/assets/:id/changes', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return listAssetChanges(db(), request.me, id)
  })

  app.get('/infra-changes/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return getInfraChange(db(), request.me, id)
  })

  app.post('/infra-changes/:id/approve', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { planHash, blastRadiusAck } = InfraChangeApprove.parse(request.body)
    await approveInfraChange(app.deps, request.me, id, planHash, { blastRadiusAck })
    return getInfraChange(db(), request.me, id)
  })

  app.post('/infra-changes/:id/reject', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { reason } = InfraChangeReject.parse(request.body ?? {})
    await rejectInfraChange(app.deps, request.me, id, reason)
    return getInfraChange(db(), request.me, id)
  })

  /** ขอแก้ไข: this plan is rejected and a new one is planned with the note; answers the new change. */
  app.post('/infra-changes/:id/revise', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const input = InfraChangeRevise.parse(request.body)
    const next = await reviseInfraChange(app.deps, request.me, id, input)
    return reply.status(201).send(await getInfraChange(db(), request.me, next))
  })

  /** D12: a PM or an admin reviews after the fact an emergency change or an unapproved merge. */
  app.post('/infra-changes/:id/review', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { note } = InfraEmergencyReview.parse(request.body)
    await reviewInfraChange(app.deps, request.me, id, note)
    return getInfraChange(db(), request.me, id)
  })

  app.post('/infra-changes/:id/cancel', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await cancelInfraChange(app.deps, request.me, id)
    return getInfraChange(db(), request.me, id)
  })

  app.get('/projects/:id/infra-policy', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    if (!(await canSeeProject(db(), request.me, id))) throw notFound()
    return policyOf(db(), id)
  })

  /**
   * The project's infra policy (§6.5): its PM (or an admin) sets the level per environment, never above the ceiling
   * (the schema's: direct on test-like environments, as code on production); only an admin changes the routine
   * actions auto-approved on dev and preview (D8).
   */
  app.put('/projects/:id/infra-policy', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    if (!(await canSeeProject(db(), me, id))) throw notFound()
    if (!me.isAdmin && !(await rolesOf(db(), me, id)).includes('PM')) throw forbidden()
    const next = InfraPolicy.parse(request.body)
    return runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      await lockProject(ctx.tx, id)
      const current = await policyOf(ctx.tx, id)
      // The auto-approved routines, the files changes as code may touch and the change windows are an admin's (D7, D8, §6.5).
      const sameList = [...current.autoApprove].sort().join(',') === [...next.autoApprove].sort().join(',')
      const samePaths = JSON.stringify(current.codePaths) === JSON.stringify(next.codePaths)
      const sameWindows = JSON.stringify(current.changeWindows) === JSON.stringify(next.changeWindows)
      if ((!sameList || !samePaths || !sameWindows) && !me.isAdmin) throw forbidden()
      const linked = new Set((await ctx.tx.select({ id: projectRepos.id }).from(projectRepos).where(eq(projectRepos.projectId, id))).map((r) => r.id))
      if (next.codePaths.some((c) => !linked.has(c.repoId))) throw new HttpError(422, { error: 'bad_request', reason: 'repo_not_linked' })
      // A test-like environment's files never overlap production's (a test change must not edit production).
      const overlaps = prodPathOverlaps(next)
      if (overlaps.length) throw new HttpError(422, { error: 'bad_request', reason: 'paths_overlap_prod', issues: overlaps.slice(0, 10).map((o) => ({ key: `${o.environment}:${o.glob}`, message: `overlaps the production path ${o.prodGlob}` })) })
      // D7: production paths (new or changed) only for a repository whose code host protects production.
      const prodOf = (p: InfraPolicy, repoId: string) => JSON.stringify(p.codePaths.filter((c) => c.repoId === repoId && c.environment === 'prod'))
      for (const repoId of new Set(next.codePaths.filter((c) => c.environment === 'prod').map((c) => c.repoId))) {
        if (prodOf(next, repoId) !== prodOf(current, repoId) && !(await prodReady(ctx.tx, repoId))) throw new HttpError(422, { error: 'bad_request', reason: 'prod_not_ready', key: repoId })
      }
      await ctx.tx.update(projects).set({ infraPolicy: next }).where(eq(projects.id, id))
      await recordEvent(ctx, { type: 'project.infra_policy_changed', projectId: id, workItemId: null, taskId: null, payload: { infraPolicy: next } })
      return next
    })
  })

  /** D7: the last production readiness check of each linked repository. */
  app.get('/projects/:id/infra-prod-readiness', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return listProdReadiness(db(), request.me, id)
  })

  /** D7 (an admin): checks in the code host that the repository's production is protected. */
  app.post('/projects/:id/infra-prod-readiness/:repoId', async (request) => {
    requireStaff(request)
    const { id, repoId } = RepoParams.parse(request.params)
    return checkProdReadiness(app.deps, request.me, id, repoId, request.body)
  })

  /** D7 (an admin): a new token for the repository's production deploy gate, shown once. */
  app.post('/projects/:id/infra-gate-token/:repoId', async (request, reply) => {
    requireStaff(request)
    const { id, repoId } = RepoParams.parse(request.params)
    reply.header('cache-control', 'no-store')
    return reply.status(201).send(await createGateToken(app.deps, request.me, id, repoId))
  })

  /** The production deploy job asks whether a commit carries Yoda's two-person approval (gate token, never a session). */
  app.get('/infra/gate', { config: { public: true } }, async (request) => {
    return infraGate(app.deps, request.headers.authorization, request.query)
  })

  /** An admin's view: urgent changes, unapproved merges and reviews due, per project. */
  app.get('/infra/changes/summary', async (request) => {
    requireStaff(request)
    return infraChangeSummary(db(), request.me)
  })
}
