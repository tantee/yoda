import type { Me } from '@yoda/shared'
import { eq, sql } from 'drizzle-orm'
import { forbidden, invalidState, notFound } from '../auth/plugin.js'
import { agentTasks, tasks } from '../db/schema.js'
import { lockProject } from '../projects/access.js'
import { recordEvent, runWork, type WorkDeps } from '../work/context.js'
import { isPmOrAdmin, lockItem, memberRoles } from '../work/engine.js'
import { canSeeProject } from '../work/queries.js'
import { lockForPerson, requireDecider } from '../agent-tasks/service.js'

/**
 * "Run without the files" (docs/design/runner-step-files.md §4): when no runner of the project can take a step's
 * files, a person may choose to run it text only (the runner gets the context pack without `in/`, and runners too old
 * for files may take it), or undo that choice. A workflow task: its project's PMs, admins and members in the task's
 * role, while it waits for a runner (open). Records `task.text_only`.
 */
export async function setTaskTextOnly(deps: WorkDeps, me: Me, taskId: string, textOnly: boolean): Promise<void> {
  if (!me.isStaff) throw forbidden()
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const { tx } = ctx
    const [ref] = await tx.select({ projectId: tasks.projectId, workItemId: tasks.workItemId }).from(tasks).where(eq(tasks.id, taskId))
    if (!ref || !(await canSeeProject(tx, me, ref.projectId))) throw notFound()
    await lockProject(tx, ref.projectId, 'share')
    await lockItem(tx, ref.workItemId)
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for('update')
    if (!task) throw notFound()
    if (!(await isPmOrAdmin(tx, me, task.projectId)) && !(await memberRoles(tx, task.projectId, me.id))?.includes(task.role)) throw forbidden()
    if (task.executor !== 'ai' || task.state !== 'open' || task.supersededAt) throw invalidState('task_unavailable')
    if (task.textOnly === textOnly) return
    await tx.update(tasks).set({ textOnly, updatedAt: sql`now()` }).where(eq(tasks.id, task.id))
    await recordEvent(ctx, { type: 'task.text_only', projectId: task.projectId, workItemId: task.workItemId, taskId: task.id, payload: { textOnly } })
  })
}

/** The same for an agent task waiting in the queue: the people who may cancel it (its starter, PMs, admins, the step's role). */
export async function setAgentTaskTextOnly(deps: WorkDeps, me: Me, id: string, textOnly: boolean): Promise<void> {
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const row = await lockForPerson(ctx.tx, me, id)
    await requireDecider(ctx.tx, me, row)
    if (row.state !== 'queued') throw invalidState('not_queued')
    if (row.textOnly === textOnly) return
    await ctx.tx.update(agentTasks).set({ textOnly, updatedAt: sql`now()` }).where(eq(agentTasks.id, id))
    await recordEvent(ctx, {
      type: 'task.text_only',
      projectId: row.projectId,
      workItemId: row.workItemId,
      taskId: row.taskId,
      payload: { agentTaskId: row.id, textOnly },
    })
  })
}
