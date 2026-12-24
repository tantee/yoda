import { ItemAdaptations, LIVE_AGENT_TASK_STATES, type TemplateTask } from '@yoda/shared'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { errorSummary } from '../ai/gateway.js'
import { queueWorkflowAgentTask } from '../agent-tasks/workflow.js'
import type { Db, Tx } from '../db/client.js'
import { agentTasks, projects, taskDrafts, tasks, workItems } from '../db/schema.js'
import { sensitiveDefectIds } from '../defects/ai-view.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from './context.js'
import { awaitingAi, failAiTask, lockTask, taskDefinition } from './engine.js'
import { handToPerson } from './tasks.js'

/**
 * Checks that run by themselves (1.117.24, `TemplateTask.runBy: 'deep-or-runner'`; today the library's data impact
 * check): the deep AI model does the check when the project has one, else a runner does (read-only), else a person. The
 * drafter (ai/drafter.ts) decides which; this module is the runner and the person part.
 */

type TaskRow = typeof tasks.$inferSelect

/** The template task when `task` is such a check, else null. */
export async function autoCheckOf(db: Db | Tx, task: Pick<TaskRow, 'templateId' | 'workItemId' | 'stepKey' | 'templateTaskKey'>): Promise<TemplateTask | null> {
  const [item] = await db.select({ templateId: workItems.templateId, adaptations: workItems.adaptations }).from(workItems).where(eq(workItems.id, task.workItemId))
  const def = item ? await taskDefinition(db, task, item) : null
  const tt = def?.steps.find((s) => s.key === task.stepKey)?.tasks.find((t) => t.key === task.templateTaskKey)
  return tt?.runBy ? tt : null
}

/** The step task's agent task a runner has not finished yet (never one the deep model's own loop asked for). */
export async function liveCheckRun(db: Db | Tx, taskIds: string[]): Promise<Set<string>> {
  if (!taskIds.length) return new Set()
  const rows = await db
    .select({ taskId: agentTasks.taskId })
    .from(agentTasks)
    .where(and(inArray(agentTasks.taskId, taskIds), eq(agentTasks.origin, 'workflow'), inArray(agentTasks.state, [...LIVE_AGENT_TASK_STATES, 'submitted'])))
  return new Set(rows.flatMap((r) => (r.taskId ? [r.taskId] : [])))
}

/**
 * Why the deep AI does not do the check: the project has none (`no_deep_ai`), its rules keep the check from every AI
 * (`no_ai`, `sensitive_data`), or it tried and failed (a drafter's reason such as `budget_exceeded` or `ai_failed`).
 */
export type NoDeepReason = 'no_deep_ai' | 'no_ai' | 'sensitive_data' | 'project_archived' | (string & {})

/**
 * The deep AI does not do this check: a runner does it, or a person when none can. One runner task per attempt: a second
 * call while it works does nothing. When the deep AI only failed and no runner can help, the task stays with the AI as
 * failed (the PM can retry or hand it over), as any AI draft does.
 */
export async function checkWithoutDeepAi(deps: WorkDeps, taskId: string, why: NoDeepReason): Promise<void> {
  await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const { tx } = ctx
    const { item, task } = await lockTask(tx, taskId)
    if (item.state !== 'active' || !awaitingAi(task) || task.supersededAt || item.currentStepKey !== task.stepKey) return
    const tt = await autoCheckOf(tx, task)
    if (!tt) return
    if ((await liveCheckRun(tx, [taskId])).size) return
    if (why === 'project_archived') return failAiTask(ctx, taskId, why)
    if (why === 'no_ai' || why === 'sensitive_data') return giveToPerson(ctx, task, tt, why)
    const skipped = await queueWorkflowAgentTask(ctx, { taskId, workItemId: item.id, projectId: task.projectId, task: tt, feedback: task.feedback })
    if (!skipped) return
    if (skipped === 'project_archived') return failAiTask(ctx, taskId, skipped)
    if (why === 'no_deep_ai') return giveToPerson(ctx, task, tt, skipped === 'no_ai' ? 'no_ai' : `no_deep_ai_${skipped}`)
    await failAiTask(ctx, taskId, why)
  })
}

/** Records why nobody but a person can do the check (`ai.failed`, shown on the task), and hands it out as a person's task. */
async function giveToPerson(ctx: WorkCtx, task: TaskRow, tt: TemplateTask, reason: string): Promise<void> {
  await recordEvent(ctx, { type: 'ai.failed', projectId: task.projectId, workItemId: task.workItemId, taskId: task.id, reason })
  await handToPerson(ctx, task, tt)
}

/** Rules that keep a check from every AI, before any model is asked; null when the AI may do it. */
export async function checkBlocked(db: Db | Tx, task: Pick<TaskRow, 'projectId' | 'workItemId'>): Promise<'no_ai' | 'sensitive_data' | 'project_archived' | null> {
  const [p] = await db.select({ noAi: projects.noAi, status: projects.status }).from(projects).where(eq(projects.id, task.projectId))
  if (!p || p.status !== 'active') return 'project_archived'
  if (p.noAi) return 'no_ai'
  // A sensitive defect's text is withheld from every AI: a check of nothing would only look like one.
  return (await sensitiveDefectIds(db, [task.workItemId])).has(task.workItemId) ? 'sensitive_data' : null
}

/**
 * Part of `secretary-sweep`: a data impact check an item got before 1.117.24 waits for a person as a review. While
 * nobody has begun it (not started, no saved draft), it becomes the automatic one. Never in a "no AI" or archived
 * project; idempotent, since the task is no longer a review afterwards.
 */
export async function adoptWaitingChecks(deps: WorkDeps): Promise<void> {
  const rows = await deps.db
    .select({ task: tasks, adaptations: workItems.adaptations })
    .from(tasks)
    .innerJoin(workItems, eq(workItems.id, tasks.workItemId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(tasks.type, 'review'),
        inArray(tasks.state, ['proposed', 'open']),
        isNull(tasks.supersededAt),
        isNull(tasks.templateId),
        sql`${tasks.stepKey} like 'added-%'`,
        eq(workItems.state, 'active'),
        eq(workItems.currentStepKey, tasks.stepKey),
        eq(projects.noAi, false),
        eq(projects.status, 'active'),
        sql`not exists (select 1 from ${taskDrafts} d where d.task_id = ${tasks.id})`,
      ),
    )
  for (const r of rows) {
    if (!ItemAdaptations.safeParse(r.adaptations).data?.added.some((a) => a.step.key === r.task.stepKey)) continue
    try {
      await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
        const { item, task } = await lockTask(ctx.tx, r.task.id)
        if (item.state !== 'active' || task.type !== 'review' || (task.state !== 'open' && task.state !== 'proposed')) return
        if (!(await autoCheckOf(ctx.tx, task))) return
        const [draft] = await ctx.tx.select({ taskId: taskDrafts.taskId }).from(taskDrafts).where(eq(taskDrafts.taskId, task.id)).limit(1)
        if (draft) return
        await ctx.tx
          .update(tasks)
          .set({ type: 'ai', executor: 'ai', state: 'open', assigneeId: null, proposedAssigneeId: null, updatedAt: sql`now()` })
          .where(eq(tasks.id, task.id))
        await recordEvent(ctx, { type: 'task.unassigned', projectId: task.projectId, workItemId: task.workItemId, taskId: task.id, reason: 'automatic_check', payload: { assigneeId: task.assigneeId ?? task.proposedAssigneeId } })
        ctx.jobs.push({ name: 'draft-task', id: task.id })
      })
    } catch (err) {
      console.error(`secretary-sweep: could not start the automatic check of task ${r.task.id}: ${errorSummary(err)}`)
    }
  }
}
