import { PhasePlanInput, PhaseReasonInput, RepoProceedInput, RepoScopeInput } from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireStaff } from '../auth/plugin.js'
import { runWork } from '../work/context.js'
import { cancelPhase, getPhasePlan, replanForRepos, requestPhasePlan, runAsOnePhase, savePhasePlan } from '../work/phases.js'
import { getItemRepos, putRepoScope } from '../work/repo-plan.js'
import { proceedRepo } from '../work/repo-order.js'

const IdParams = z.object({ id: z.string().uuid() })
const PhaseParams = z.object({ id: z.string().uuid(), phaseId: z.string().uuid() })
const RepoParams = z.object({ id: z.string().uuid(), repoId: z.string().uuid() })
const OptionalReason = z.object({ reason: z.string().trim().max(2000).default('') })

/**
 * Development phases (1.53.0): the phase plan of a work item. Reading: staff who see the project. Changing: the
 * project's PMs, SAs, the stream lead and admins; each change is recorded on the item's timeline.
 */
export function phaseRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db

  /** 1.67.0: each repository's part of the work (staff who see the project). */
  app.get('/work-items/:id/repos', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return getItemRepos(db(), request.me, id)
  })

  /** 1.67.0: a person says whether the change needs a repository (`no_change` with the reason; PM, SA, DEV, lead). */
  app.put('/work-items/:id/repos/:repoId/scope', async (request) => {
    requireStaff(request)
    const { id, repoId } = RepoParams.parse(request.params)
    const input = RepoScopeInput.parse(request.body ?? {})
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      const change = await putRepoScope(ctx, me, id, repoId, input)
      if (change) await replanForRepos(ctx, change)
    })
    return getItemRepos(db(), me, id)
  })

  /**
   * 1.79.0: a PM (stream lead, admin) lets the work that waits for this repository go on although it is not ready
   * (with a reason); DELETE takes it back (docs/design/repo-order-and-mr-watch.md).
   */
  app.post('/work-items/:id/repos/:repoId/proceed', async (request) => {
    requireStaff(request)
    const { id, repoId } = RepoParams.parse(request.params)
    const input = RepoProceedInput.parse(request.body ?? {})
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => proceedRepo(ctx, me, id, repoId, input))
    return getItemRepos(db(), me, id)
  })

  app.delete('/work-items/:id/repos/:repoId/proceed', async (request) => {
    requireStaff(request)
    const { id, repoId } = RepoParams.parse(request.params)
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => proceedRepo(ctx, me, id, repoId, null))
    return getItemRepos(db(), me, id)
  })

  app.get('/work-items/:id/phases', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return getPhasePlan(db(), request.me, id)
  })

  /** Ask the AI for a phase plan (again); the repeated step waits for it. Replacing a confirmed plan needs a reason. */
  app.post('/work-items/:id/phases/propose', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { reason } = OptionalReason.parse(request.body ?? {})
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => requestPhasePlan(ctx, me, id, reason))
    return getPhasePlan(db(), me, id)
  })

  /** Confirm the plan, or change it (add, split, reorder, edit, remove planned phases; a reason once confirmed). */
  app.put('/work-items/:id/phases', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const input = PhasePlanInput.parse(request.body ?? {})
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => savePhasePlan(ctx, me, id, input))
    return getPhasePlan(db(), me, id)
  })

  /** Run the repeated step as one (no phase may have started). */
  app.post('/work-items/:id/phases/single', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { reason } = OptionalReason.parse(request.body ?? {})
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => runAsOnePhase(ctx, me, id, reason))
    return getPhasePlan(db(), me, id)
  })

  /** Cancel a phase with a reason (its work item too, when it started). */
  app.post('/work-items/:id/phases/:phaseId/cancel', async (request) => {
    requireStaff(request)
    const { id, phaseId } = PhaseParams.parse(request.params)
    const { reason } = PhaseReasonInput.parse(request.body ?? {})
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => cancelPhase(ctx, me, id, phaseId, reason))
    return getPhasePlan(db(), me, id)
  })
}
