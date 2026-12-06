import { ACTIVE_TASK_STATES, type WorkflowTemplateDef } from '@yoda/shared'
import { and, eq, inArray, isNull, min, sql } from 'drizzle-orm'
import { agentRuns, tasks } from '../db/schema.js'
import { recordEvent, type WorkCtx } from './context.js'
import { createTaskAttempt } from './tasks.js'
import { dropTaskDrafts } from './drafts.js'

type TaskRow = typeof tasks.$inferSelect

const isActive = (state: string) => (ACTIVE_TASK_STATES as readonly string[]).includes(state)

/**
 * An input that arrived late (workflow task inputs §4): a code change may start before a task it reads without waiting
 * for it (the test cases drafted beside it). When such an input is accepted after the runner started on the code's
 * latest attempt, and that attempt is done (accepted, its merge request open) with a review of it still open, the code
 * goes back to the same AI session as a follow-up (session affinity), as review comments do: the open reviews are
 * rejected with the note and a new attempt of the code task asks the runner to check its change against the new input.
 * A code attempt still running is left alone: this runs again once it is accepted. A queued attempt nobody has
 * claimed reads the input when it starts. Idempotent: the new attempt's run starts after the input was accepted.
 * Returns true when it sent a follow-up.
 */
export async function lateInputsFollowUp(
  ctx: WorkCtx,
  item: { id: string; projectId: string; currentStepKey: string | null },
  def: WorkflowTemplateDef,
): Promise<boolean> {
  const { tx } = ctx
  const step = def.steps.find((s) => s.key === item.currentStepKey)
  if (!step) return false
  let sent = false
  for (const code of step.tasks.filter((t) => t.capability === 'code-change' && t.inputs?.length)) {
    const reviewKeys = step.tasks.filter((t) => t.dependsOn.includes(code.key)).map((t) => t.key)
    if (!reviewKeys.length) continue
    const rows = await tx
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.workItemId, item.id),
          inArray(tasks.templateTaskKey, [code.key, ...reviewKeys, ...code.inputs!]),
          isNull(tasks.supersededAt),
        ),
      )
    const latestOf = (key: string): TaskRow | undefined => rows.filter((r) => r.templateTaskKey === key).sort((a, b) => b.attempt - a.attempt)[0]
    const latest = latestOf(code.key)
    if (!latest || latest.state !== 'accepted' || latest.executor !== 'ai' || latest.stepKey !== step.key) continue
    const reviews = reviewKeys.map(latestOf).filter((r): r is TaskRow => !!r && isActive(r.state))
    if (!reviews.length) continue
    const [run] = await tx.select({ at: min(agentRuns.startedAt) }).from(agentRuns).where(eq(agentRuns.taskId, latest.id))
    if (!run?.at) continue
    const started = run.at
    const late = code.inputs!
      .map((k) => rows.filter((r) => r.templateTaskKey === k && r.state === 'accepted').sort((a, b) => b.attempt - a.attempt)[0])
      .filter((r): r is TaskRow => !!r && r.updatedAt > started)
    if (!late.length) continue
    const titles = late.map((r) => {
      const t = def.steps.flatMap((s) => s.tasks).find((x) => x.key === r.templateTaskKey)
      return t ? `"${t.title.en}"` : r.templateTaskKey
    })
    const feedback = [
      `New input accepted after this change was written: ${titles.join(', ')} (see "Inputs from previous steps").`,
      'Check your change against it. When it holds test cases, treat each case as an acceptance criterion: add the automated tests that are missing, fix what fails, and report each case (TC-n: pass | fail | not automated, and why).',
    ].join(' ')
    for (const r of reviews) {
      await tx
        .update(tasks)
        .set({ state: 'rejected', result: { text: feedback, decision: 'changes', attachmentIds: [] }, updatedAt: sql`now()` })
        .where(eq(tasks.id, r.id))
      await dropTaskDrafts(tx, [r.id])
      await recordEvent(ctx, { type: 'task.rejected', projectId: item.projectId, workItemId: item.id, taskId: r.id, reason: feedback, payload: { via: 'late_input' } })
    }
    await createTaskAttempt(ctx, {
      workItemId: item.id,
      projectId: item.projectId,
      stepKey: step.key,
      task: code,
      attempt: latest.attempt + 1,
      feedback,
      assigneeHint: latest.assigneeId,
      executor: 'ai',
    })
    sent = true
  }
  return sent
}
