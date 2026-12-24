import type { AgentResult, TaskResult, TemplateTask } from '@yoda/shared'
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { events, people, projectMembers, projects, runners, tasks } from '../db/schema.js'
import { recordEvent, type WorkCtx } from '../work/context.js'
import { autoCheckOf } from '../work/auto-check.js'
import { awaitingAi, failAiTask, submitAiResult } from '../work/engine.js'
import { presetByKey } from './presets.js'
import { minutesUse, overBudget } from './budget.js'
import { insertAgentTask, taskRepos, type AgentTaskRow } from './service.js'
import { stepAttachmentIds } from '../runners/step-files.js'

/** The result a workflow step's agent task leaves on its step task when it is skipped (no code to read, no runner). */
export function skippedResult(reason: string): TaskResult {
  const why =
    reason === 'no_repo'
      ? 'โครงการยังไม่ได้เชื่อม repository'
      : reason === 'no_agent_runner'
        ? 'โครงการยังไม่มี runner ที่รับงาน agent'
        : 'ไม่พบ preset ที่ขั้นตอนนี้ใช้'
  return { text: `ข้ามการตรวจด้วย runner: ${why} (${reason})`, attachmentIds: [], confidence: 'high', missing: [] }
}

/** Does the project have a runner that takes agent tasks (`agent`, not revoked, its owner a member or an admin)? */
export async function hasAgentRunner(tx: Db | Tx, projectId: string): Promise<boolean> {
  const [row] = await tx
    .select({ one: sql<number>`1` })
    .from(runners)
    .innerJoin(people, eq(people.id, runners.ownerId))
    .where(
      and(
        sql`'agent' = any(${runners.capabilities})`,
        isNull(runners.revokedAt),
        sql`(${people.isAdmin} or exists (select 1 from ${projectMembers} pm where pm.project_id = ${projectId} and pm.person_id = ${runners.ownerId}))`,
      ),
    )
    .limit(1)
  return !!row
}

/**
 * A workflow step opened an AI task with `"capability": "agent"` (§4): queues its agent task, acting as the project
 * (no starter, D8). Nothing in a "do not send to AI" project (the task waits for a person, as drafts do). When the
 * task needs the code and the project has no linked repository or no agent runner, or the preset is unknown, it is
 * recorded `agent_task.skipped`: the work item's progress then completes the step task with a note.
 *
 * 1.117.24, a `runBy` check without a deep model (work/auto-check.ts) queues the same way, but nothing is recorded when
 * it cannot: the reason is returned and a person does the check. It also needs runner minutes left this month.
 */
export async function queueWorkflowAgentTask(
  ctx: WorkCtx,
  input: { taskId: string; workItemId: string; projectId: string; task: TemplateTask; feedback: string | null },
): Promise<string | null> {
  const { tx } = ctx
  const spec = input.task.agent
  if (!spec) return 'unknown_preset'
  const [project] = await tx.select({ noAi: projects.noAi, status: projects.status }).from(projects).where(eq(projects.id, input.projectId))
  if (!project || project.noAi) return 'no_ai'
  const check = !!input.task.runBy
  const skip = async (reason: string) => {
    if (!check) await recordEvent(ctx, { type: 'agent_task.skipped', projectId: input.projectId, workItemId: input.workItemId, taskId: input.taskId, reason })
    return reason
  }
  if (project.status !== 'active') return skip('project_archived')
  const preset = await presetByKey(tx, input.projectId, spec.preset)
  if (!preset || !preset.startableBy.includes('workflow')) return skip('unknown_preset')
  const repoIds = preset.repos ? await taskRepos(tx, input.projectId, input.workItemId) : []
  // A UI mockup reads the code for the app's look when there is some; without, it still designs from the requirements.
  if (preset.repos && !repoIds.length && preset.presetKey !== 'ui-mockup') return skip('no_repo')
  const light = !repoIds.length && !preset.exec && !preset.needs.length
  if (!light && !(await hasAgentRunner(tx, input.projectId))) return skip('no_agent_runner')
  if (check && overBudget(await minutesUse(tx, input.projectId))) return skip('runner_minutes')
  const goal = input.feedback ? `${spec.goal.th}\n\nคำแนะนำจากรอบก่อน: ${input.feedback}` : spec.goal.th
  await insertAgentTask(ctx, {
    projectId: input.projectId,
    workItemId: input.workItemId,
    taskId: input.taskId,
    preset,
    goal: [...goal].slice(0, 4000).join(''),
    repoIds,
    web: spec.web,
    createdBy: null,
    origin: 'workflow',
    // The step's real files (runner-step-files §2): the work item's own (Yoda Tester's included) and earlier steps'.
    attachmentIds: await stepAttachmentIds(tx, input.taskId),
    fileTemplateKey: input.task.fileTemplate ?? null,
  })
  return null
}

/** Was the step task's latest agent task skipped (not queued since, e.g. by a retry)? Its reason, or null. */
export async function agentTaskSkipped(tx: Tx, taskId: string): Promise<string | null> {
  const [ev] = await tx
    .select({ type: events.type, reason: events.reason })
    .from(events)
    .where(and(eq(events.taskId, taskId), inArray(events.type, ['agent_task.skipped', 'ai.retried'])))
    .orderBy(desc(events.seq))
    .limit(1)
  return ev?.type === 'agent_task.skipped' ? (ev.reason ?? 'skipped') : null
}

/** The text a kept agent result leaves on its step task: the summary, the report, and the proposed patch. */
export function resultText(r: AgentResult): string {
  const parts = [r.summary.trim(), r.report.trim()]
  if (r.patch && !r.report.includes(r.patch.trim())) parts.push(`\`\`\`diff\n${r.patch.trim()}\n\`\`\``)
  return parts.filter(Boolean).join('\n\n')
}

/**
 * 1.117.24: a runner handed back a `runBy` check. It only reports, so its result is kept at once and shows on the step
 * task; when a person took the task over meanwhile, it stays a draft on the item for them.
 */
export async function keepsItself(tx: Tx, row: AgentTaskRow): Promise<boolean> {
  if (row.origin !== 'workflow' || !row.taskId) return false
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, row.taskId))
  return !!task && awaitingAi(task) && !!(await autoCheckOf(tx, task))
}

/** A person kept a workflow step's agent result: its step task is done (as an AI draft is), and the work item moves on. */
export async function workflowAgentKept(ctx: WorkCtx, row: AgentTaskRow): Promise<void> {
  if (!row.taskId || !row.result) return
  await submitAiResult(ctx, row.taskId, resultText(row.result), {
    model: row.route === 'gateway' ? 'agent:gateway' : 'agent:runner',
    confidence: row.result.confidence === 'low' || row.result.partial ? 'low' : 'high',
  })
}

/** A workflow step's agent task ended without a kept result: the step task goes back to people (retry or do it by hand). */
export async function workflowAgentDropped(ctx: WorkCtx, row: AgentTaskRow, why: string): Promise<void> {
  if (!row.taskId) return
  await failAiTask(ctx, row.taskId, `agent_${why}`)
}
