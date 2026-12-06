import { PhasePlanInput, PhaseReasonInput } from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireStaff } from '../auth/plugin.js'
import { runWork } from '../work/context.js'
import { cancelPhase, getPhasePlan, requestPhasePlan, runAsOnePhase, savePhasePlan } from '../work/phases.js'

const IdParams = z.object({ id: z.string().uuid() })
const PhaseParams = z.object({ id: z.string().uuid(), phaseId: z.string().uuid() })
const OptionalReason = z.object({ reason: z.string().trim().max(2000).default('') })

/**
 * Development phases (1.53.0): the phase plan of a work item. Reading: staff who see the project. Changing: the
 * project's PMs, SAs, the stream lead and admins; each change is recorded on the item's timeline.
 */
export function phaseRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db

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
