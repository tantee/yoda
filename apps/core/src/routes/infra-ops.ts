import { ApprovePlanInput, RejectPlanInput } from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { forbidden, requireStaff } from '../auth/plugin.js'
import { canSeeHostOps } from '../infra/ssh/access.js'
import { approvePlan, expireDuePlan, pauseRun, proposePlan, recheckPlan, redactStep, rejectPlan, resumeRun, startRun, stopRun } from '../infra/ssh/ops.js'
import { summariseRun } from '../infra/ssh/ops-summary.js'
import { hostPlans, planView, recentPlans, runLog, runRow, runView } from '../infra/ssh/ops-views.js'
import { runWork } from '../work/context.js'

const IdParams = z.object({ id: z.string().uuid() })
const LogQuery = z.object({ assetId: z.string().uuid().optional() })

/**
 * Server operations over SSH, phase 2 (docs/design/2026-12-19-infra-ssh-operations.md §7–§9, 1.103.0): plans of typed
 * steps (proposed by the chat's AI or a person), their dry run, approvals bound to the plan and dry-run hashes, runs
 * in batches, and the per-host log. Staff only; every route checks the person's rights on the plan's hosts.
 */
export function infraOpsRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  const asPerson = <T>(id: string, fn: Parameters<typeof runWork<T>>[2]) => runWork(app.deps, { id, kind: 'person' }, fn)

  app.post('/infra/ops/plans', async (request, reply) => {
    requireStaff(request)
    const me = request.me
    const id = await asPerson(me.id, (ctx) => proposePlan(ctx, me, request.body))
    return reply.status(201).send({ id })
  })

  app.get('/infra/ops/plans', async (request) => {
    requireStaff(request)
    return recentPlans(db(), request.me)
  })

  app.get('/infra/ops/plans/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return planView(db(), request.me, id)
  })

  app.get('/infra/ops/plans/:id/log', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { assetId } = LogQuery.parse(request.query)
    return runLog(db(), request.me, { planId: id, assetId })
  })

  app.post('/infra/ops/plans/:id/approve', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = ApprovePlanInput.parse(request.body)
    const me = request.me
    // A plan past its time is marked expired in its own transaction, so that stays when the approval then fails (L6).
    await asPerson(me.id, (ctx) => expireDuePlan(ctx, id))
    return asPerson(me.id, (ctx) => approvePlan(ctx, me, id, body))
  })

  app.post('/infra/ops/plans/:id/reject', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { reason } = RejectPlanInput.parse(request.body)
    const me = request.me
    await asPerson(me.id, (ctx) => rejectPlan(ctx, me, id, reason))
    return { ok: true }
  })

  app.post('/infra/ops/plans/:id/recheck', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    const planId = await asPerson(me.id, (ctx) => recheckPlan(ctx, me, id))
    return reply.status(201).send({ id: planId })
  })

  app.post('/infra/ops/plans/:id/start', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await asPerson(me.id, (ctx) => expireDuePlan(ctx, id))
    const runId = await asPerson(me.id, (ctx) => startRun(ctx, me, id))
    return reply.status(201).send({ runId })
  })

  app.get('/infra/ops/runs/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return runView(db(), request.me, id)
  })

  app.get('/infra/ops/runs/:id/log', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { assetId } = LogQuery.parse(request.query)
    return runLog(db(), request.me, { runId: id, assetId })
  })

  /** Hide one log row (a secret the masking missed): vault managers and admins (B3). */
  app.post('/infra/ops/steps/:seq/redact', async (request) => {
    requireStaff(request)
    const { seq } = z.object({ seq: z.coerce.number().int().positive() }).parse(request.params)
    const me = request.me
    await asPerson(me.id, (ctx) => redactStep(ctx, me, seq))
    return { ok: true }
  })

  for (const [action, fn] of [
    ['pause', pauseRun],
    ['resume', resumeRun],
    ['stop', stopRun],
  ] as const) {
    app.post(`/infra/ops/runs/:id/${action}`, async (request) => {
      requireStaff(request)
      const { id } = IdParams.parse(request.params)
      const me = request.me
      await asPerson(me.id, (ctx) => fn(ctx, me, id))
      return runView(db(), me, id)
    })
  }

  /** Write the AI summary again (after a model was configured, or to refresh it). */
  app.post('/infra/ops/runs/:id/summarise', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { run } = await runRow(db(), request.me, id)
    await summariseRun(app.deps, run.id)
    return runView(db(), request.me, id)
  })

  app.get('/infra/assets/:id/plans', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    if (!(await canSeeHostOps(db(), request.me, id))) throw forbidden()
    return hostPlans(db(), request.me, id)
  })
}
