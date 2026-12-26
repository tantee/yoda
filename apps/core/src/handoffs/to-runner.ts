import type { Me, RunnerOffer, RunnerOfferBlock, WaitReason } from '@yoda/shared'
import { and, desc, eq, lt } from 'drizzle-orm'
import { forbidden, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { agentRuns, taskHandoffs, tasks } from '../db/schema.js'
import { monthUsage } from '../ai/gateway.js'
import { presetByKey } from '../agent-tasks/presets.js'
import { taskRepos } from '../agent-tasks/service.js'
import { hasAgentRunner } from '../agent-tasks/workflow.js'
import { isManualPhase } from '../coordinator/hold.js'
import { notify } from '../notifications/service.js'
import { gaveUp } from '../runners/claims.js'
import { heldReason, runnerOutlook } from '../runners/queue.js'
import { askReviewRunner, reviewOffer } from '../work/ai-draft.js'
import { runWork } from '../work/context.js'
import { dropTaskDrafts, requireDraftDropped } from '../work/drafts.js'
import { requireActiveProject } from '../projects/access.js'
import { isPmOrLead } from '../work/engine.js'
import { canSeeProject } from '../work/queries.js'
import { awaitsPlanner, current, giveToAi, lockPlace, markOf, type HandoffDeps, type Place } from './service.js'

/**
 * Sending a task a person holds to a runner (1.128.1). A task keeps whoever did it when a review sends it back, so work
 * done once in a code agent, or taken over by a person, never reached a runner again. The choice is made here, for any
 * round, from the task as it stands (no stored state: a task already in its second round has it too): an AI task goes
 * back to the AI (`giveToAi`), a code review has a runner read its merge requests (its AI draft); the person decides.
 */

/** The AI task a person holds (or nobody can take): what sending it means. Null: not an AI task, or a runner has it. */
async function heldKind(db: Db | Tx, p: Place): Promise<'do' | 'draft' | null> {
  if (p.task.type !== 'ai' || !p.tt?.capability || !(current(p) || awaitsPlanner(p))) return null
  const [run] = await db.select({ id: agentRuns.id }).from(agentRuns).where(and(eq(agentRuns.taskId, p.task.id), eq(agentRuns.state, 'running'))).limit(1)
  if (run) return null
  // With the AI already, unless it is marked for outside or was left started: runners take neither.
  if (p.task.executor === 'ai' && !p.task.assigneeId && p.task.state === 'open' && !markOf(p.item, p.task.templateTaskKey)) return null
  return p.tt.capability === 'draft-text' ? 'draft' : 'do'
}

/** Why the viewer (or anyone) cannot send the AI task now. */
async function blockOf(db: Db | Tx, me: Me, p: Place, planner: boolean): Promise<RunnerOfferBlock | null> {
  if (p.archived) return 'project_archived'
  if (p.noAi) return 'no_ai'
  if (awaitsPlanner(p) && !planner) return 'needs_pm'
  if (!planner && p.task.assigneeId !== me.id) return 'not_yours'
  if (!planner && (await gaveUp(db, p.task.id))) return 'attempts'
  if (await isManualPhase(db, p.item.id)) return 'phase_taken_over'
  if (p.tt?.capability === 'agent' && !p.tt.runBy && p.tt.agent) {
    const preset = await presetByKey(db, p.task.projectId, p.tt.agent.preset)
    const repos = preset?.repos ? await taskRepos(db as Tx, p.task.projectId, p.item.id) : []
    if (preset?.repos && !repos.length && preset.presetKey !== 'ui-mockup') return 'no_repo'
    if (!(await hasAgentRunner(db, p.task.projectId))) return 'no_agent_runner'
  }
  return null
}

/** How the round before was done; null in the first one. */
async function lastRound(db: Db | Tx, p: Place): Promise<RunnerOffer['last']> {
  const [prev] = await db
    .select({ id: tasks.id, executor: tasks.executor })
    .from(tasks)
    .where(and(eq(tasks.workItemId, p.item.id), eq(tasks.templateTaskKey, p.task.templateTaskKey), lt(tasks.attempt, p.task.attempt)))
    .orderBy(desc(tasks.attempt))
    .limit(1)
  if (!prev) return null
  if (prev.executor === 'ai') return 'runner'
  const [out] = await db.select({ id: taskHandoffs.id }).from(taskHandoffs).where(and(eq(taskHandoffs.taskId, prev.id), eq(taskHandoffs.state, 'handed_back'))).limit(1)
  return out || markOf(p.item, p.task.templateTaskKey) ? 'outside' : 'person'
}

export async function runnerOffer(deps: HandoffDeps, me: Me, p: Place, planner: boolean): Promise<RunnerOffer | null> {
  const { db } = deps
  const kind = await heldKind(db, p)
  if (!kind) return reviewOffer(db, me, p.task, planner)
  const blocked = await blockOf(db, me, p, planner)
  let waits: WaitReason[] = []
  if (!blocked) {
    const usage = await monthUsage(db, p.task.projectId)
    const held = await heldReason(db, p.item, p.tt?.capability === 'code-change' ? p.task.id : null)
    if (held) waits = [held]
    else if (usage.budgetUsd !== null && usage.costUsd >= usage.budgetUsd) waits = [{ code: 'ai_budget' }]
    else if (kind === 'do') waits = await runnerOutlook(db, me, { taskId: p.task.id, projectId: p.task.projectId, capability: p.tt!.capability! })
  }
  return { kind, round: p.task.attempt, last: await lastRound(db, p), can: !blocked, blocked, waits, running: false }
}

/**
 * POST /tasks/:id/to-runner. An AI task: the mark goes, a live handoff ends, and the task is the runners' again with its
 * feedback, its branch and its merge request; the caller's own unsent files are asked about first. A review of code: a
 * runner reads the merge request for the reviewer.
 */
export async function sendToRunner(deps: HandoffDeps & Parameters<typeof askReviewRunner>[0], me: Me, taskId: string, drop: readonly string[] = []): Promise<void> {
  const review = await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const p = await lockPlace(ctx.tx, taskId)
    if (!(await canSeeProject(ctx.tx, me, p.task.projectId))) throw notFound()
    const kind = await heldKind(ctx.tx, p)
    if (!kind) return p.task.type === 'review' ? p.task : null
    await requireActiveProject(ctx.tx, p.task.projectId)
    const blocked = await blockOf(ctx.tx, me, p, await isPmOrLead(ctx.tx, me, p.item))
    if (blocked === 'not_yours') throw forbidden()
    if (blocked) throw invalidState(blocked)
    const from = p.task.assigneeId
    if (from === me.id) await requireDraftDropped(ctx.tx, taskId, me.id, drop)
    await dropTaskDrafts(ctx.tx, [taskId])
    await giveToAi(ctx, p, me.id)
    if (from && from !== me.id) {
      await notify(ctx, {
        personId: from,
        kind: 'task_assigned',
        title: `ส่งให้ runner ทำต่อ · ${p.item.title}`,
        body: 'งานนี้ไม่ได้อยู่กับคุณแล้ว runner จะทำรอบนี้ต่อจากงานเดิม',
        link: `/todo/${taskId}`,
        dedupeKey: `to-runner:${taskId}:${from}:${Date.now()}`,
      })
    }
    return 'sent' as const
  })
  if (review === 'sent') return
  if (!review) throw invalidState('not_for_runner')
  await askReviewRunner(deps, me, review)
}
