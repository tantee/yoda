import { ACTIVE_TASK_STATES, reorderAdaptations, type WorkflowTemplateDef } from '@yoda/shared'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { projects, tasks, workflowTemplates, workItems } from '../db/schema.js'
import { supersedePending } from '../proposals/service.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { dropTaskDrafts } from '../work/drafts.js'
import { lockItem, progressWorkItem } from '../work/engine.js'
import { maybeDecideRepos, maybeStartPlanning } from '../work/phases.js'
import { templateById } from './seed.js'

/**
 * Items whose library steps were added before 1.117.26 sit right after the step the item stood in at the time (a
 * requester preview before development). `reorderAdaptations` gives the corrected order and the step to go on at; this
 * applies it to the locked item. The caller progresses the item, which opens the step's tasks the usual way.
 *
 * Work done stays done. A task still open in the step the item was at is closed when that step now comes later, and
 * opens again when the item gets there. False when the item is already in order.
 */
export async function reorderSteps(ctx: WorkCtx, item: typeof workItems.$inferSelect): Promise<boolean> {
  const { tx } = ctx
  const def = await templateById(tx, item.templateId)
  const plan = def && reorderAdaptations(def, item.adaptations, item.currentStepKey)
  if (!def || !plan) return false
  const from = item.currentStepKey!
  const base = { projectId: item.projectId, workItemId: item.id, taskId: null }
  await tx.update(workItems).set({ adaptations: plan.adaptations, currentStepKey: plan.resume, updatedAt: sql`now()` }).where(eq(workItems.id, item.id))
  await recordEvent(ctx, { type: 'work_item.steps_reordered', ...base, payload: { from, to: plan.resume, steps: plan.steps } })
  // A pending advance names the step that used to be next; progressing asks again with the right one.
  await supersedePending(ctx, item.id, 'step_advance')
  if (plan.resume === from) return true

  const closed = await tx
    .update(tasks)
    .set({ state: 'rejected', supersededAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(eq(tasks.workItemId, item.id), eq(tasks.stepKey, from), inArray(tasks.state, [...ACTIVE_TASK_STATES])))
    .returning({ id: tasks.id })
  closed.sort((a, b) => a.id.localeCompare(b.id))
  await dropTaskDrafts(tx, closed.map((r) => r.id))
  for (const r of closed) await recordEvent(ctx, { type: 'task.rejected', ...base, taskId: r.id, reason: 'steps_reordered' })
  if (item.state !== 'active') return true
  // What entering a step does in an ordinary advance: plan its phases or repositories, and look at the steps ahead.
  const resume = def.steps.find((s) => s.key === plan.resume)
  if (resume?.repeatPerPhase && !item.parentId) await maybeStartPlanning(ctx, item)
  else await maybeDecideRepos(ctx, item, resume)
  ctx.jobs.push({ name: 'step-suggest', id: item.id })
  return true
}

/**
 * On start: puts every such item in order, each in its own transaction (a failure is logged and leaves the others;
 * the item is corrected when it next progresses). A cancelled item only gets its steps in order. Items of archived
 * projects are left alone until the project is active again. How many it corrected; none on later starts.
 */
export async function reorderAdaptedItems(deps: WorkDeps): Promise<number> {
  const rows = await deps.db
    .select({ id: workItems.id, step: workItems.currentStepKey, adaptations: workItems.adaptations, def: workflowTemplates.definition })
    .from(workItems)
    .innerJoin(workflowTemplates, eq(workflowTemplates.id, workItems.templateId))
    .innerJoin(projects, eq(projects.id, workItems.projectId))
    .where(and(inArray(workItems.state, ['active', 'cancelled']), eq(projects.status, 'active'), sql`jsonb_array_length(${workItems.adaptations}->'added') > 0`))
    .orderBy(asc(workItems.id))
  let n = 0
  for (const r of rows) {
    try {
      if (!reorderAdaptations(r.def as WorkflowTemplateDef, r.adaptations, r.step)) continue
      await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
        const item = await lockItem(ctx.tx, r.id)
        if (await reorderSteps(ctx, item)) n++
        await progressWorkItem(ctx, r.id)
      })
    } catch (err) {
      console.error(`steps order of work item ${r.id}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return n
}
