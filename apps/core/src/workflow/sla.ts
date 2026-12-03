import { ACTIVE_TASK_STATES, type WorkflowTemplateDef } from '@yoda/shared'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { AppDeps } from '../app.js'
import { events, tasks, workflowTemplates, workItems } from '../db/schema.js'
import { notifySlaBreach } from '../notifications/service.js'
import { recordEvent, runWork } from '../work/context.js'

export type SlaDeps = Pick<AppDeps, 'db' | 'bus' | 'jobs' | 'config'>

/**
 * Service levels (workflow library §5.4): a task with an `sla` that is not started within `respondMinutes` (still
 * waiting for a person, or not begun), or not accepted within `completeHours` of opening, is recorded once
 * (`task.sla_breached`) and its assignee and the project's PMs are told. Runs with the secretary's sweep (every 15 minutes). Returns how many breaches it found.
 */
export async function slaSweep(deps: SlaDeps, now: Date = new Date()): Promise<number> {
  const rows = await deps.db
    .select({
      id: tasks.id,
      key: tasks.templateTaskKey,
      state: tasks.state,
      assigneeId: tasks.assigneeId,
      createdAt: tasks.createdAt,
      workItemId: tasks.workItemId,
      projectId: tasks.projectId,
      definition: workflowTemplates.definition,
    })
    .from(tasks)
    .innerJoin(workItems, eq(workItems.id, tasks.workItemId))
    .innerJoin(workflowTemplates, eq(workflowTemplates.id, workItems.templateId))
    .where(
      and(
        eq(workItems.state, 'active'),
        inArray(tasks.state, [...ACTIVE_TASK_STATES]),
        isNull(tasks.supersededAt),
        sql`${workflowTemplates.definition}::text like '%"sla"%'`,
      ),
    )
  let found = 0
  for (const r of rows) {
    const t = (r.definition as WorkflowTemplateDef).steps.flatMap((s) => s.tasks).find((x) => x.key === r.key)
    if (!t?.sla) continue
    const age = now.getTime() - r.createdAt.getTime()
    const kinds: ('respond' | 'complete')[] = []
    if (t.sla.respondMinutes !== undefined && (r.state === 'proposed' || r.state === 'open') && age > t.sla.respondMinutes * 60_000) kinds.push('respond')
    if (t.sla.completeHours !== undefined && age > t.sla.completeHours * 3_600_000) kinds.push('complete')
    for (const kind of kinds) {
      const [seen] = await deps.db
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.taskId, r.id), eq(events.type, 'task.sla_breached'), sql`${events.payload}->>'kind' = ${kind}`))
        .limit(1)
      if (seen) continue
      found++
      await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
        // Re-checked in the transaction: the task may have moved on since the read.
        const [cur] = await ctx.tx.select({ state: tasks.state }).from(tasks).where(eq(tasks.id, r.id))
        if (!cur || !(ACTIVE_TASK_STATES as readonly string[]).includes(cur.state)) return
        await recordEvent(ctx, { type: 'task.sla_breached', projectId: r.projectId, workItemId: r.workItemId, taskId: r.id, payload: { kind } })
        await notifySlaBreach(ctx, { projectId: r.projectId, workItemId: r.workItemId, taskId: r.id, taskTitle: t.title.th, assigneeId: r.assigneeId, kind })
      })
    }
  }
  return found
}
