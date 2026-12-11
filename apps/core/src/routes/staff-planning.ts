import {
  CertificationInput,
  CertificationVerify,
  CutoverRequest,
  ExpectationSet,
  GoalSet,
  IdpComment,
  IdpSave,
  PlanBasketSet,
  PlanDecide,
  PlanReopen,
  PlanSkillsSet,
  PlanSubmit,
} from '@yoda/shared'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { inArray } from 'drizzle-orm'
import { z } from 'zod'
import { staffProfiles } from '../db/schema.js'
import { forbidden, HttpError, notFound } from '../auth/plugin.js'
import { RateLimiter } from '../settings/rate-limit.js'
import { runWork } from '../work/context.js'
import { certificationsOf, createCertification, legacyResultsOf, reverifyCertification, verifyCertification } from '../staff/certification.js'
import { importCutover } from '../staff/cutover.js'
import {
  aiIdpDraft,
  commentIdp,
  decidePlan,
  listPlans,
  myCompetency,
  myPlan,
  planById,
  planBySupervisor,
  planningContext,
  reopenPerson,
  saveIdp,
  setBasket,
  setExpectation,
  setGoal,
  setMinSkills,
  setPlanSkills,
  submitPlan,
  trackOptions,
} from '../staff/planning.js'
import { auditReads, hrGate, profileById, requireHrAdmin, requireHrReader, supervisorOn, today } from '../staff/service.js'

const IdParams = z.object({ id: z.string().uuid() })
const CycleQuery = z.object({ cycleId: z.string().uuid() })
const OptionalCycle = z.object({ cycleId: z.string().uuid().optional() })

/**
 * บุคลากรและสมรรถนะ, phase 3: planning, expectations, goals, IDPs, certifications and the cut-over import (proposal
 * §6.3, §7.1, §9, §10). Every route goes through phase 1's gate (`hrGate`: 404 unless the module is on and the
 * caller is staff with a record or an HR grant), then checks the role itself (planning.ts). An HR reader's read of
 * other people's plans, expectations or certifications is audited; a supervisor reading their own team is not (§7.2).
 */
export function staffPlanningRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  const gate = (request: FastifyRequest) => hrGate(db(), request.me)
  // Per person (as the skill draft, L7): IDP drafts 10 / min and 60 / hour.
  const idpLimit = new RateLimiter([
    { max: 10, windowMs: 60_000 },
    { max: 60, windowMs: 3_600_000 },
  ])

  app.get('/hr/planning', async (request) => planningContext(app.deps, await gate(request)))

  app.get('/hr/planning/tracks', async (request) => {
    await gate(request)
    return trackOptions(db())
  })

  /** HR admins: the minimum of approved skills per competency a plan chooses. */
  app.put('/hr/planning/settings', async (request) => {
    const a = await gate(request)
    requireHrAdmin(a)
    const { minSkills } = z.object({ minSkills: z.number().int().min(1).max(10) }).parse(request.body)
    await db().transaction((tx) => setMinSkills(tx, a.me, minSkills))
    return { minSkills }
  })

  // ---- my plan (supervisors) ----

  app.get('/hr/plans/mine', async (request) => {
    const a = await gate(request)
    const { cycleId } = CycleQuery.parse(request.query)
    return myPlan(db(), a, cycleId)
  })

  app.put('/hr/plans/mine/basket', async (request) => {
    const a = await gate(request)
    const body = PlanBasketSet.parse(request.body)
    await db().transaction((tx) => setBasket(tx, a, body))
    return myPlan(db(), a, body.cycleId)
  })

  app.put('/hr/plans/mine/skills', async (request) => {
    const a = await gate(request)
    const body = PlanSkillsSet.parse(request.body)
    await db().transaction((tx) => setPlanSkills(tx, a, body))
    return myPlan(db(), a, body.cycleId)
  })

  app.post('/hr/plans/mine/submit', async (request) => {
    const a = await gate(request)
    const body = PlanSubmit.parse(request.body)
    return runWork(app.deps, { id: a.me.id, kind: 'person' }, (ctx) => submitPlan(ctx, a, body))
  })

  // ---- every plan (HR readers) ----

  app.get('/hr/plans', async (request) => {
    const a = await gate(request)
    requireHrReader(a)
    const { cycleId } = CycleQuery.parse(request.query)
    const list = await listPlans(db(), cycleId)
    // The list names every supervisor and how far their team got: a read of their data, recorded (L5).
    const ids = list.map((p) => p.supervisor.staffId)
    const sups = ids.length ? await db().select().from(staffProfiles).where(inArray(staffProfiles.id, ids)) : []
    if (sups.length) await auditReads(db(), a, 'view_list', sups, 'plan', { cycleId })
    return list
  })

  /** A plan by its supervisor (HR readers; a plan nobody saved yet has no id). Audited: it shows people's data. */
  app.get('/hr/plans/by-supervisor/:id', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    const { cycleId } = CycleQuery.parse(request.query)
    if (!a.hrReader && a.profile?.id !== id) throw notFound()
    const plan = await planBySupervisor(db(), a, cycleId, id)
    if (a.profile?.id !== id) await auditReads(db(), a, 'view_list', plan.members.map((m) => ({ id: m.staffId, personId: m.personId, displayName: m.name })), 'plan', { cycle: plan.cycle.label })
    return plan
  })

  app.get('/hr/plans/:id', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    // planById authorizes before it builds anything (L3).
    const plan = await planById(db(), a, id)
    if (a.profile?.id !== plan.supervisor.staffId) await auditReads(db(), a, 'view_list', plan.members.map((m) => ({ id: m.staffId, personId: m.personId, displayName: m.name })), 'plan', { cycle: plan.cycle.label })
    return plan
  })

  app.post('/hr/plans/:id/decision', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    const body = PlanDecide.parse(request.body)
    return runWork(app.deps, { id: a.me.id, kind: 'person' }, (ctx) => decidePlan(ctx, a, id, body))
  })

  app.post('/hr/plans/:id/reopen', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    const body = PlanReopen.parse(request.body)
    return runWork(app.deps, { id: a.me.id, kind: 'person' }, (ctx) => reopenPerson(ctx, a, id, body))
  })

  // ---- expectations and IDPs ----

  app.post('/hr/expectations', async (request) => {
    const a = await gate(request)
    const body = ExpectationSet.parse(request.body)
    return db().transaction((tx) => setExpectation(tx, a, body))
  })

  app.put('/hr/idps/:id', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    const body = IdpSave.parse(request.body)
    return db().transaction((tx) => saveIdp(tx, a, id, body))
  })

  app.post('/hr/idps/:id/comment', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    const body = IdpComment.parse(request.body)
    return runWork(app.deps, { id: a.me.id, kind: 'person' }, (ctx) => commentIdp(ctx, a, id, body))
  })

  app.post('/hr/idps/:id/ai-draft', async (request, reply) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    const r = idpLimit.take(a.me.id)
    if (!r.ok) {
      reply.header('retry-after', String(r.retryAfter))
      throw new HttpError(429, { error: 'rate_limited', retryAfter: r.retryAfter })
    }
    return aiIdpDraft(app.deps, a, id)
  })

  // ---- สมรรถนะของฉัน ----

  app.get('/hr/me/competency', async (request) => {
    const a = await gate(request)
    const { cycleId } = OptionalCycle.parse(request.query)
    return myCompetency(db(), a, cycleId)
  })

  app.put('/hr/me/goal', async (request) => {
    const a = await gate(request)
    const body = GoalSet.parse(request.body)
    return db().transaction((tx) => setGoal(tx, a, body))
  })

  // ---- certifications ----

  /** A person's certifications and exam history: themselves, their supervisor today, or an HR reader (audited). */
  app.get('/hr/staff/:id/certifications', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    const staff = await profileById(db(), id)
    if (!staff) throw notFound()
    const own = a.profile?.id === staff.id
    const leads = !!a.profile && (await supervisorOn(db(), staff.id, today())) === a.profile.id
    if (!own && !leads && !a.hrReader) throw notFound()
    if (!own && !leads) await auditReads(db(), a, 'view', [staff], 'certification')
    return { certifications: (await certificationsOf(db(), [staff.id])).get(staff.id) ?? [], legacyResults: await legacyResultsOf(db(), staff.id) }
  })

  app.post('/hr/certifications', async (request, reply) => {
    const a = await gate(request)
    requireHrAdmin(a)
    const body = CertificationInput.parse(request.body)
    reply.code(201)
    return db().transaction((tx) => createCertification(tx, a.me, body))
  })

  app.post('/hr/certifications/:id/verify', async (request, reply) => {
    const a = await gate(request)
    requireHrAdmin(a)
    const { id } = IdParams.parse(request.params)
    const { reason } = CertificationVerify.parse(request.body ?? {})
    await db().transaction((tx) => verifyCertification(tx, a.me, id, reason))
    return reply.code(204).send()
  })

  /** A second look once the record is linked to who recorded or verified the certification (G1). */
  app.post('/hr/certifications/:id/reverify', async (request, reply) => {
    const a = await gate(request)
    requireHrAdmin(a)
    const { id } = IdParams.parse(request.params)
    const { reason } = CertificationVerify.parse(request.body ?? {})
    await db().transaction((tx) => reverifyCertification(tx, a.me, id, reason))
    return reply.code(204).send()
  })

  // ---- the cut-over import (D19) ----

  app.post('/hr/cutover/import', { bodyLimit: 16 * 1024 * 1024 }, async (request) => {
    const a = await gate(request)
    if (!a.hrAdmin) throw forbidden()
    const body = CutoverRequest.parse(request.body)
    return db().transaction((tx) => importCutover(tx, a.me, body.bundle, body.dryRun, body.commandId))
  })
}
