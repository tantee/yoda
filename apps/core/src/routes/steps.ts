import { StepRunView } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { forbidden, HttpError, notFound, requireStaff } from '../auth/plugin.js'
import { cancelAgentTask } from '../agent-tasks/service.js'
import { departmentStepAgent, latestStepRun, stopStepRun, toStepRunView } from '../ai/steps.js'
import { aiStepRuns, discussions, tasks, workItems } from '../db/schema.js'
import { requireDiscussionVisible } from '../discussions/queries.js'
import { runWork } from '../work/context.js'
import { failAiTask, isPmOrLead } from '../work/engine.js'
import { requireTaskVisible } from '../work/queries.js'

const IdParams = z.object({ id: z.string().uuid() })

/**
 * Agentic steps (1.63.0): the work log of a task's draft or a discussion's brief (staff who can see it), the stop
 * button (a PM or lead of the item, or an admin), and the department's step limits (a PM sets a project's within them).
 */
export function stepRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db

  app.get('/tasks/:id/step-run', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await requireTaskVisible(db(), request.me, id)
    const row = await latestStepRun(db(), { taskId: id })
    return row ? StepRunView.parse(toStepRunView(row)) : null
  })

  app.get('/discussions/:id/step-run', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const [d] = await db().select().from(discussions).where(eq(discussions.id, id))
    if (!d) throw notFound()
    await requireDiscussionVisible(db(), request.me, d)
    const row = await latestStepRun(db(), { discussionId: id })
    return row ? StepRunView.parse(toStepRunView(row)) : null
  })

  /** Stops a task draft's run ("หยุด"): the task goes back to people (do it by hand, or try the AI again). */
  app.post('/step-runs/:id/stop', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const [run] = await db().select().from(aiStepRuns).where(eq(aiStepRuns.id, id))
    if (!run?.taskId) throw notFound()
    await requireTaskVisible(db(), request.me, run.taskId)
    const [row] = await db().select({ item: workItems }).from(tasks).innerJoin(workItems, eq(workItems.id, tasks.workItemId)).where(eq(tasks.id, run.taskId))
    if (!row) throw notFound()
    if (!request.me.isAdmin && !(await isPmOrLead(db(), request.me, row.item))) throw forbidden()
    const { stopped } = await stopStepRun(db(), id)
    if (!stopped) throw new HttpError(409, { error: 'invalid_state', reason: 'step_ended' })
    // A run waiting for a runner has no loop to end it: its runner task is cancelled and the task goes back here.
    if (run.state === 'waiting_runner') {
      if (run.waitingFor) await cancelAgentTask(app.deps, request.me, run.waitingFor).catch(() => undefined)
      await runWork(app.deps, { id: null, kind: 'system' }, (ctx) => failAiTask(ctx, run.taskId!, 'ai_stopped'))
    }
    const [after] = await db().select().from(aiStepRuns).where(eq(aiStepRuns.id, id))
    return StepRunView.parse(toStepRunView(after!))
  })

  app.get('/step-agent/department', async (request) => {
    requireStaff(request)
    return departmentStepAgent(db())
  })
}
