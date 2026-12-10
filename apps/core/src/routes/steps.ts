import { StepRunView } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { forbidden, HttpError, notFound, requireStaff } from '../auth/plugin.js'
import { cancelAgentTaskBySystem } from '../agent-tasks/service.js'
import { departmentStepAgent, latestStepRun, stopStepRun, toStepRunView } from '../ai/steps.js'
import { aiStepRuns, discussions, tasks, workItems } from '../db/schema.js'
import { requireDiscussionVisible } from '../discussions/queries.js'
import { canManage as canManageDiscussion } from '../discussions/service.js'
import { runWork } from '../work/context.js'
import { failAiTask, isPmOrLead } from '../work/engine.js'
import { mayPlan } from '../work/phases.js'
import { requireTaskVisible, requireWorkItemVisible } from '../work/queries.js'
import { canEditItem, visibleItem } from '../discussions/agenda-items.js'

const IdParams = z.object({ id: z.string().uuid() })

/**
 * Agentic steps (1.63.0): the work log of a task's draft or a discussion's brief (staff who can see it), the stop
 * button (who may: see the route), and the department's step limits (a PM sets a project's within them).
 */
export function stepRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db

  app.get('/tasks/:id/step-run', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await requireTaskVisible(db(), request.me, id)
    // The task's draft (ถาม AI runs are shown with their answers, not here).
    const row = await latestStepRun(db(), { taskId: id }, ['draft'])
    return row ? StepRunView.parse(toStepRunView(row)) : null
  })

  /**
   * The work log of a work item's phase plan (1.64.0), or with `?kind=replan` of the coordinator's latest re-plan
   * (1.65.0): staff who can see the item.
   */
  app.get('/work-items/:id/step-run', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { kind } = z.object({ kind: z.enum(['phase_plan', 'replan']).default('phase_plan') }).parse(request.query ?? {})
    await requireWorkItemVisible(db(), request.me, id)
    const row = await latestStepRun(db(), { workItemId: id }, [kind])
    return row ? StepRunView.parse(toStepRunView(row)) : null
  })

  /** The work log of an agenda item's deck (1.64.0): staff who can see the topic. */
  app.get('/agenda-items/:id/step-run', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await visibleItem(db(), request.me, id)
    const row = await latestStepRun(db(), { agendaItemId: id }, ['deck'])
    return row ? StepRunView.parse(toStepRunView(row)) : null
  })

  app.get('/discussions/:id/step-run', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const [d] = await db().select().from(discussions).where(eq(discussions.id, id))
    if (!d) throw notFound()
    await requireDiscussionVisible(db(), request.me, d)
    const row = await latestStepRun(db(), { discussionId: id }, ['brief'])
    return row ? StepRunView.parse(toStepRunView(row)) : null
  })

  /**
   * Stops a run ("หยุด"). A task draft: a PM or lead of the item, or an admin; the task goes back to people (do it by
   * hand, or try the AI again). A discussion brief: whoever may edit the brief (its raiser, a decider); the brief
   * fails with `ai_stopped` and can be written by hand or retried (review #12). A phase plan (1.64.0): whoever may
   * plan (a PM, lead or SA, or an admin); the item goes on as one phase and the plan can be asked for again. A deck
   * (1.64.0): whoever may edit the agenda item; the deck is marked stopped. ถาม AI is not stopped here (it answers
   * the request that asked).
   */
  app.post('/step-runs/:id/stop', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const [run] = await db().select().from(aiStepRuns).where(eq(aiStepRuns.id, id))
    if (!run) throw notFound()
    if (run.kind === 'ask') throw notFound()
    if (run.workItemId) {
      await requireWorkItemVisible(db(), request.me, run.workItemId)
      const [item] = await db().select().from(workItems).where(eq(workItems.id, run.workItemId))
      if (!item) throw notFound()
      if (!request.me.isAdmin && !(await mayPlan(db(), request.me, item))) throw forbidden()
    } else if (run.agendaItemId) {
      const { d, meeting } = await visibleItem(
        db(),
        request.me,
        run.agendaItemId,
      )
      if (!(await canEditItem(db(), request.me, d, meeting))) throw forbidden()
    } else if (run.taskId) {
      await requireTaskVisible(db(), request.me, run.taskId)
      const [row] = await db().select({ item: workItems }).from(tasks).innerJoin(workItems, eq(workItems.id, tasks.workItemId)).where(eq(tasks.id, run.taskId))
      if (!row) throw notFound()
      if (!request.me.isAdmin && !(await isPmOrLead(db(), request.me, row.item))) throw forbidden()
    } else if (run.discussionId) {
      const [d] = await db().select().from(discussions).where(eq(discussions.id, run.discussionId))
      if (!d) throw notFound()
      await requireDiscussionVisible(db(), request.me, d)
      if (!(await db().transaction((tx) => canManageDiscussion(tx, request.me, d)))) throw forbidden()
    } else throw notFound()
    const { stopped, row: ended } = await stopStepRun(db(), id)
    if (!stopped || !ended) throw new HttpError(409, { error: 'invalid_state', reason: 'step_ended' })
    // Decided from the row the stop itself changed, not the one read before (review #6): a run that had just started
    // waiting has `waitingFor` (suspend sets it), and no loop is left to end it, so its runner task is cancelled and
    // the task goes back here. A run still in its loop ends itself (aborted here, or at its next round elsewhere).
    if (ended.taskId && ended.waitingFor) {
      await cancelAgentTaskBySystem(app.deps, ended.waitingFor, 'step_stopped').catch(() => undefined)
      await runWork(app.deps, { id: null, kind: 'system' }, (ctx) => failAiTask(ctx, ended.taskId!, 'ai_stopped'))
    }
    const [after] = await db().select().from(aiStepRuns).where(eq(aiStepRuns.id, id))
    return StepRunView.parse(toStepRunView(after!))
  })

  app.get('/step-agent/department', async (request) => {
    requireStaff(request)
    return departmentStepAgent(db())
  })
}
