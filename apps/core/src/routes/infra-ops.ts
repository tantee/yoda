import { ApprovePlanInput, InfraRequestWaysQuery, type LookSettings, LookProposeInput, LookSettingsInput, LookStartInput, OneAdminApproval, PatientAnswerInput, RejectPlanInput, ServerRequestInput, StartPlanInput } from '@yoda/shared'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { forbidden, HttpError, requireAdmin, requireStaff } from '../auth/plugin.js'
import { requestServerWork, requestWays } from '../infra/request-ways.js'
import { canManageCredentials, canSeeHostOps } from '../infra/ssh/access.js'
import { approvePlan, expireDuePlan, pauseRun, proposePlan, recheckPlan, redactStep, rejectPlan, resumeRun, startRun, stopRun } from '../infra/ssh/ops.js'
import { answerPatientData, deleteLookOutputs, lookOffer, lookRows, lookSettings, lookView, setLookSettings, startLook, stopLook } from '../infra/ssh/look.js'
import { askForPlan } from '../infra/ssh/look-plan.js'
import { finishAside, setAsideRows } from '../infra/ssh/set-aside.js'
import { oneAdminApproval, setOneAdminApproval } from '../infra/ssh/one-admin.js'
import { summariseRun } from '../infra/ssh/ops-summary.js'
import { hostPlans, planView, recentPlans, runLog, runRow, runView } from '../infra/ssh/ops-views.js'
import { addWindow, listWindows, removeWindow } from '../infra/ssh/ops-windows.js'
import { runWork } from '../work/context.js'
import { actorOf, recentlyAuthenticated } from './admin-settings.js'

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

  /** 1.125.0: the ways a change to these assets can be made, who could approve and when it may run (the request dialog). */
  app.get('/infra/request-ways', async (request) => {
    requireStaff(request)
    const q = InfraRequestWaysQuery.parse(request.query)
    return requestWays(db(), request.me, q.assetIds, q.projectId ?? null)
  })

  /** 1.125.0: a request about servers from their page, sent to the person's own chat. */
  app.post('/infra/server-requests', async (request, reply) => {
    requireStaff(request)
    return reply.status(201).send(await requestServerWork(app.deps, request.me, ServerRequestInput.parse(request.body)))
  })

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
    return asPerson(me.id, (ctx) => approvePlan(ctx, me, id, body, new Date(), { recentSignIn: recentlyAuthenticated(request) }))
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
    const input = StartPlanInput.parse(request.body ?? {})
    await asPerson(me.id, (ctx) => expireDuePlan(ctx, id))
    const runId = await asPerson(me.id, (ctx) => startRun(ctx, me, id, input))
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

  /**
   * The "one admin" setting (1.126.0): admins read and change it. Turning it on needs a recent sign-in, as the sensitive
   * settings do; turning it off never waits for one.
   */
  app.get('/infra/ops/one-admin', async (request): Promise<OneAdminApproval> => {
    requireAdmin(request)
    return { on: await oneAdminApproval(db()) }
  })
  app.put('/infra/ops/one-admin', async (request): Promise<OneAdminApproval> => {
    requireAdmin(request)
    const { on } = OneAdminApproval.parse(request.body)
    const me = request.me
    const store = app.deps.settings
    if (!store) throw new HttpError(503, { error: 'settings_unavailable' })
    if (on && !recentlyAuthenticated(request)) throw new HttpError(401, { error: 'reauth_required' })
    return asPerson(me.id, (ctx) => setOneAdminApproval(ctx, me, on, store, actorOf(request)))
  })

  /**
   * Looking sessions (1.127.0): the AI looks at one server for a person's question. Only a person signed in on the page starts
   * one, answers for patient data or deletes what was read: a token without a sign-in time is not a page's. Stopping is open to
   * any of the person's tokens.
   */
  const onPage = (request: FastifyRequest) => {
    if (request.authTime === null) throw new HttpError(403, { error: 'forbidden', reason: 'page_only' })
  }
  app.get('/infra/looks/settings', async (request): Promise<LookSettings> => {
    requireAdmin(request)
    return lookSettings(db())
  })
  app.put('/infra/looks/settings', async (request): Promise<LookSettings> => {
    requireAdmin(request)
    const body = LookSettingsInput.parse(request.body)
    const me = request.me
    const store = app.deps.settings
    if (!store) throw new HttpError(503, { error: 'settings_unavailable' })
    return asPerson(me.id, (ctx) => setLookSettings(ctx, me, body, store, actorOf(request), recentlyAuthenticated(request)))
  })
  app.get('/infra/assets/:id/look-offer', async (request) => {
    requireStaff(request)
    return lookOffer(db(), app.deps.ai, request.me, IdParams.parse(request.params).id)
  })
  app.post('/infra/assets/:id/patient-data', async (request) => {
    requireStaff(request)
    onPage(request)
    const { id } = IdParams.parse(request.params)
    const body = PatientAnswerInput.parse(request.body)
    const me = request.me
    await asPerson(me.id, (ctx) => answerPatientData(ctx, me, id, body))
    return lookOffer(db(), app.deps.ai, me, id)
  })
  app.post('/infra/looks', async (request, reply) => {
    requireStaff(request)
    onPage(request)
    const body = LookStartInput.parse(request.body)
    const me = request.me
    const id = await asPerson(me.id, (ctx) => startLook(ctx, app.deps.ai, me, body))
    await app.deps.jobs.send('infra-look', { id })
    return reply.status(201).send({ id })
  })
  app.get('/infra/looks', async (request) => {
    requireStaff(request)
    const q = z.object({ assetId: z.string().uuid(), offerId: z.string().uuid().optional() }).parse(request.query)
    return lookRows(db(), request.me, q.assetId, q.offerId)
  })
  app.get('/infra/looks/:id', async (request) => {
    requireStaff(request)
    return lookView(db(), app.deps.ai, request.me, IdParams.parse(request.params).id)
  })
  app.post('/infra/looks/:id/stop', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await asPerson(me.id, (ctx) => stopLook(ctx, me, id))
    return lookView(db(), app.deps.ai, me, id)
  })
  app.delete('/infra/looks/:id/outputs', async (request) => {
    requireStaff(request)
    onPage(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await asPerson(me.id, (ctx) => deleteLookOutputs(ctx, me, id))
    return lookView(db(), app.deps.ai, me, id)
  })

  /**
   * 1.128.0: a plan after a look. The press on the look's page starts an AI run of its own; what it makes is an ordinary plan
   * with this person as its requester. Folders that a plan moved aside are put back or deleted by a plan too, written by code.
   */
  app.post('/infra/looks/:id/propose', async (request) => {
    requireStaff(request)
    onPage(request)
    const { id } = IdParams.parse(request.params)
    const { wish } = LookProposeInput.parse(request.body ?? {})
    const me = request.me
    const proposalId = await asPerson(me.id, (ctx) => askForPlan(ctx, app.deps.ai, me, id, wish))
    await app.deps.jobs.send('infra-look-plan', { id: proposalId })
    return lookView(db(), app.deps.ai, me, id)
  })
  app.get('/infra/assets/:id/set-aside', async (request) => {
    requireStaff(request)
    return setAsideRows(db(), request.me, IdParams.parse(request.params).id)
  })
  app.post('/infra/set-aside/:id', async (request) => {
    requireStaff(request)
    onPage(request)
    const { id } = IdParams.parse(request.params)
    const { action } = z.object({ action: z.enum(['delete', 'restore']) }).strict().parse(request.body)
    const me = request.me
    return asPerson(me.id, (ctx) => finishAside(ctx, me, id, action))
  })

  /** Maintenance windows (phase 3, §8.3): every staff member may read them; admins and infra operators set them. */
  app.get('/infra/ops/windows', async (request) => {
    requireStaff(request)
    return { windows: await listWindows(db()), canManage: await canManageCredentials(db(), request.me) }
  })
  app.post('/infra/ops/windows', async (request, reply) => {
    requireStaff(request)
    const me = request.me
    const id = await asPerson(me.id, (ctx) => addWindow(ctx, me, request.body))
    return reply.status(201).send({ id })
  })
  app.delete('/infra/ops/windows/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await asPerson(me.id, (ctx) => removeWindow(ctx, me, id))
    return { ok: true }
  })

  app.get('/infra/assets/:id/plans', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    if (!(await canSeeHostOps(db(), request.me, id))) throw forbidden()
    return hostPlans(db(), request.me, id)
  })
}
