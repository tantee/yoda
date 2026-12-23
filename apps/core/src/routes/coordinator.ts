import { ReviewGateSkipInput, CoordinatorAnswerInput, CoordinatorHoldInput, CoordinatorPauseInput, DepartmentCoordinator, ProjectCoordinator, ProjectCoordinatorView } from '@yoda/shared'
import { eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { FastifyRequest } from 'fastify'
import { forbidden, HttpError, notFound, requireAdmin, requireStaff } from '../auth/plugin.js'
import type { Tx } from '../db/client.js'
import { departmentSettings, projects, settingsAudit } from '../db/schema.js'
import { aboveDepartment, coordinatorTidy, departmentCoordinator, getCoordinatorView, markRestart, projectCoordinator, queueProjectTicks, setPaused } from '../coordinator/service.js'
import { answerQuestion, forwardQuestion, giveBackPhase, myQuestions, setPhaseHold } from '../coordinator/act.js'
import { reviewOfPhaseItem, skipReviewGate } from '../coordinator/review.js'
import { canManageProject, lockProject, requireActiveProject } from '../projects/access.js'
import { recordEvent, runWork } from '../work/context.js'
import { canSeeProject } from '../work/queries.js'
import { actorOf } from './admin-settings.js'

const IdParams = z.object({ id: z.string().uuid() })
const PhaseParams = z.object({ id: z.string().uuid(), phaseId: z.string().uuid() })

/** A settings audit row (who, from where, before and after), in the change's transaction; never depends on the settings store. */
async function audit(tx: Tx, request: FastifyRequest, action: string, key: string, newValue: object): Promise<void> {
  const a = actorOf(request)
  await tx.insert(settingsAudit).values({ actorPerson: a.personId ?? null, actorLabel: a.label, source: a.source, ip: a.ip ?? null, requestId: a.requestId ?? null, action, key, newValue, result: 'ok' })
}

/**
 * The phase coordinator (phase A, docs/design/phase-coordinator-proposal.md): its panel on a work item, pause and
 * resume, a project's switch and caps (its PM or an admin), and the department's kill switch and default caps
 * (admins). Every change is audited: settings changes in the settings audit (and a project's on its timeline), pause
 * and resume on the item's timeline and in the coordinator's log.
 */
export function coordinatorRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db

  app.get('/work-items/:id/coordinator', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return getCoordinatorView(db(), request.me, id)
  })

  for (const [path, paused] of [['pause', true], ['resume', false]] as const) {
    app.post(`/work-items/:id/coordinator/${path}`, async (request) => {
      requireStaff(request)
      const { id } = IdParams.parse(request.params)
      const { reason } = CoordinatorPauseInput.parse(request.body ?? {})
      const me = request.me
      await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => setPaused(ctx, me, id, paused, reason))
      return getCoordinatorView(db(), me, id)
    })
  }

  // Phase B: a planner holds or resumes one phase (no runner takes its tasks while it is held).
  for (const [path, hold] of [['hold', true], ['resume', false]] as const) {
    app.post(`/work-items/:id/coordinator/phases/:phaseId/${path}`, async (request) => {
      requireStaff(request)
      const { id, phaseId } = PhaseParams.parse(request.params)
      const { reason } = CoordinatorHoldInput.parse(request.body ?? {})
      const me = request.me
      await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => setPhaseHold(ctx, me, id, phaseId, hold, reason))
      return getCoordinatorView(db(), me, id)
    })
  }

  // Phase C (D3): a planner opens the person's code review without waiting for the independent review, with a reason.
  app.post('/work-items/:id/coordinator/phases/:phaseId/review-gate/skip', async (request) => {
    requireStaff(request)
    const { id, phaseId } = PhaseParams.parse(request.params)
    const { reason } = ReviewGateSkipInput.parse(request.body ?? {})
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => skipReviewGate(ctx, me, id, phaseId, reason))
    return getCoordinatorView(db(), me, id)
  })

  // A planner gives a phase a person took over back to the coordinator and the runners.
  app.post('/work-items/:id/coordinator/phases/:phaseId/give-back', async (request) => {
    requireStaff(request)
    const { id, phaseId } = PhaseParams.parse(request.params)
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => giveBackPhase(ctx, me, id, phaseId))
    return getCoordinatorView(db(), me, id)
  })

  // The coordinator's questions: answered (or handed to the PM) by the person asked, or a planner. Not while the
  // department's kill switch is on: nothing the coordinator set up is carried out then.
  app.post('/coordinator/questions/:id/answer', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = CoordinatorAnswerInput.parse(request.body ?? {})
    if ((await departmentCoordinator(db())).killSwitch) throw new HttpError(409, { error: 'invalid_state', reason: 'coordinator_stopped' })
    const me = request.me
    // `withdrawn`: the question no longer applied (a move whose runner came back), so nothing was done.
    return runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => answerQuestion(ctx, me, id, body))
  })

  app.post('/coordinator/questions/:id/forward', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => forwardQuestion(ctx, me, id))
    return { ok: true }
  })

  // Phase C: the independent review of a phase item (its code review task shows it). It never approves.
  app.get('/work-items/:id/independent-review', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return reviewOfPhaseItem(db(), request.me, id)
  })

  app.get('/me/coordinator-questions', async (request) => {
    requireStaff(request)
    return myQuestions(db(), request.me)
  })

  app.get('/projects/:id/coordinator', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const project = await projectCoordinator(db(), id)
    if (!project || !(await canSeeProject(db(), request.me, id))) throw notFound()
    const [row] = await db().select({ status: projects.status }).from(projects).where(eq(projects.id, id))
    return ProjectCoordinatorView.parse({ project, department: await departmentCoordinator(db()), canManage: row?.status === 'active' && (await canManageProject(db(), request.me, id)) })
  })

  /** The project's switch (D4, off by default) and caps (D6): its PM or an admin; caps never above the department's. */
  app.put('/projects/:id/coordinator', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = ProjectCoordinator.parse(request.body)
    const me = request.me
    if (!(await canSeeProject(db(), me, id))) throw notFound()
    await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      await lockProject(ctx.tx, id)
      if (!(await canManageProject(ctx.tx, me, id))) throw forbidden()
      await requireActiveProject(ctx.tx, id)
      if (aboveDepartment(await departmentCoordinator(ctx.tx), body)) throw new HttpError(422, { error: 'bad_request', reason: 'above_department_limit' })
      const before = await projectCoordinator(ctx.tx, id)
      if (!before) throw notFound()
      if (JSON.stringify(before) === JSON.stringify(body)) return
      await ctx.tx.update(projects).set({ coordinator: body }).where(eq(projects.id, id))
      await recordEvent(ctx, { type: 'project.coordinator_changed', projectId: id, workItemId: null, taskId: null, payload: { before, after: body } })
      await audit(ctx.tx, request, 'coordinator.project_changed', `project:${id}`, { before, after: body })
      if (body.enabled && !before.enabled) {
        await markRestart(ctx.tx, id)
        await queueProjectTicks(ctx, id)
      }
    })
    // Turned off: its questions are withdrawn and its holds end now, not at the next sweep.
    await coordinatorTidy(app.deps, id)
    return ProjectCoordinatorView.parse({ project: await projectCoordinator(db(), id), department: await departmentCoordinator(db()), canManage: true })
  })

  app.get('/admin/coordinator', async (request) => {
    requireAdmin(request)
    return departmentCoordinator(db())
  })

  /** The kill switch and the default caps per item (admins). The kill switch stops every coordinator at once. */
  app.put('/admin/coordinator', async (request) => {
    requireAdmin(request)
    const body = DepartmentCoordinator.parse(request.body)
    await db().transaction(async (tx) => {
      const before = await departmentCoordinator(tx)
      const values = { coordinator: body, updatedBy: request.me.id, updatedAt: sql`now()` }
      await tx.insert(departmentSettings).values({ id: 1, ...values }).onConflictDoUpdate({ target: departmentSettings.id, set: values })
      await audit(tx, request, 'coordinator.department_changed', 'coordinator', { before, after: body })
      // Back on: the next sweep sends one summary per item, not what piled up while it was off.
      if (before.killSwitch && !body.killSwitch) await markRestart(tx, null)
    })
    if (body.killSwitch) await coordinatorTidy(app.deps)
    return departmentCoordinator(db())
  })
}
