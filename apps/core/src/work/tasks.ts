import type { GuardReason, TaskExecutor, TemplateTask } from '@yoda/shared'
import { and, eq, sql } from 'drizzle-orm'
import type { Tx } from '../db/client.js'
import { projectMembers, projects, tasks, workItems } from '../db/schema.js'
import { notifyTaskAssigned, notifyTaskProposed } from '../notifications/service.js'
import { lockAutoAssign, ownerFloorBarred, pickAssignee } from './assign.js'
import { templateById } from '../workflow/seed.js'
import { queueMrReconcile } from '../gitlab/reconcile.js'
import { queueIssueSync } from '../gitlab/sync.js'
import { recordEvent, type WorkCtx } from './context.js'
import { guardText, REPEATED_REWORK, reworkCount } from './guards.js'
import { gateOpened, testUrlForTask } from '../test-env/service.js'
import { queueWorkflowAgentTask } from '../agent-tasks/workflow.js'
import { setHomeRunner } from '../runners/sessions.js'
import { decideReposBeforeCode } from './phases.js'

type AttemptInput = {
  workItemId: string
  projectId: string
  stepKey: string
  task: TemplateTask
  attempt: number
  feedback: string | null
  assigneeHint: string | null
  executor: TaskExecutor
}

/** Who gets a new or handed-over task: assigned, or proposed to the PM (with the guard rail that asked), or nobody. */
type Chosen = { state: 'open' | 'proposed'; assigneeId: string | null; proposedAssigneeId: string | null; noCandidate: boolean; guard: GuardReason | null; auto: boolean }

async function chooseAssignee(ctx: WorkCtx, input: AttemptInput): Promise<Chosen> {
  const { tx } = ctx
  let state: 'open' | 'proposed' = 'open'
  let assigneeId: string | null = null
  let proposedAssigneeId: string | null = null
  let noCandidate = false
  // An `auto-assign` guard rail that turned an automatic assignment into a proposal.
  let guard: GuardReason | null = null
  // Automatic staff assignments carry `auto: true` on their task.assigned event; the daily cap counts those.
  let auto = false

  if (input.task.role === 'REQUESTER') {
    // The person who asked does the work directly: never proposed, no load balancing, no assignee hint.
    // Without a recorded requester, the work item's owner stands in while still a project member;
    // otherwise the task is left for the PM.
    const [item] = await tx
      .select({ requesterId: workItems.requesterId, ownerId: workItems.ownerId })
      .from(workItems)
      .where(eq(workItems.id, input.workItemId))
    if (!item) throw new Error(`work item ${input.workItemId} missing`)
    if (item.requesterId) assigneeId = item.requesterId
    else if (await isMember(tx, input.projectId, item.ownerId)) assigneeId = item.ownerId
    else noCandidate = true
  } else if (input.executor !== 'ai') {
    const [proj] = await tx.select({ autonomy: projects.autonomy }).from(projects).where(eq(projects.id, input.projectId))
    const autoProject = proj?.autonomy === 'auto-assign'
    // An OWNER approval (a policy floor) never goes to the people who drove the item.
    let exclude: string[] = []
    if (input.task.role === 'OWNER') {
      const [w] = await tx
        .select({ requesterId: workItems.requesterId, createdBy: workItems.createdBy, ownerId: workItems.ownerId })
        .from(workItems)
        .where(eq(workItems.id, input.workItemId))
      exclude = w ? ownerFloorBarred(w) : []
    }
    // The previous attempt's assignee keeps the task only while still a project member.
    const hint =
      input.assigneeHint && !exclude.includes(input.assigneeHint) && (await isMember(tx, input.projectId, input.assigneeHint)) ? input.assigneeHint : null
    if (autoProject && input.attempt > 1 && (await sentBackOften(tx, input))) {
      // G2: a task sent back again and again is proposed (to whoever did it last), not handed out silently.
      proposedAssigneeId = hint ?? (await pickAssignee(tx, input.projectId, input.task.role, { exclude }))
      if (proposedAssigneeId) {
        state = 'proposed'
        guard = 'repeated_rework'
      } else noCandidate = true
    } else if (hint) {
      assigneeId = hint
      auto = true
    } else {
      if (autoProject) {
        // Candidates already at today's cap are skipped. G6: with all of them capped, the least-loaded one is
        // proposed to the PM instead.
        await lockAutoAssign(tx)
        assigneeId = await pickAssignee(tx, input.projectId, input.task.role, { cap: ctx.dailyTaskCap, exclude })
        if (assigneeId) auto = true
        else if ((proposedAssigneeId = await pickAssignee(tx, input.projectId, input.task.role, { exclude }))) {
          state = 'proposed'
          guard = 'daily_cap'
        } else noCandidate = true
      } else {
        proposedAssigneeId = await pickAssignee(tx, input.projectId, input.task.role, { exclude })
        if (proposedAssigneeId) state = 'proposed'
        else noCandidate = true
      }
    }
  }
  return { state, assigneeId, proposedAssigneeId, noCandidate, guard, auto }
}

/** Records and tells who got the task. */
async function announceAssignee(ctx: WorkCtx, input: AttemptInput, taskId: string, { assigneeId, proposedAssigneeId, guard, auto }: Chosen): Promise<void> {
  const { tx } = ctx
  const base = { projectId: input.projectId, workItemId: input.workItemId, taskId }
  if (assigneeId) {
    await recordEvent(ctx, { type: 'task.assigned', ...base, payload: auto ? { assigneeId, auto: true } : { assigneeId } })
    // A gate is Yoda's to complete: its assignee is not asked to act (it stays on their list in case it stalls).
    if (!input.task.gate) {
      await notifyTaskAssigned(ctx, {
        taskId,
        workItemId: input.workItemId,
        role: input.task.role,
        personId: assigneeId,
        taskTitle: input.task.title.th,
        testUrl: await testUrlForTask(tx, input.workItemId, input.stepKey, input.task.dependsOn),
      })
    }
  } else if (proposedAssigneeId) {
    await recordEvent(ctx, { type: 'task.proposed', ...base, reason: guard, payload: { proposedAssigneeId } })
    // A guard rail handed this assignment back: the PMs hear why (plain proposals show up in their to-do).
    if (guard) await notifyTaskProposed(ctx, { ...base, taskTitle: input.task.title.th, reason: guardText({ reason: guard }) })
  }
}

/**
 * A check neither the deep AI nor a runner can do (work/auto-check.ts; the task is locked and waits for the AI) becomes a
 * person's: handed out by its role as any person's task is.
 */
export async function handToPerson(ctx: WorkCtx, task: typeof tasks.$inferSelect, tt: TemplateTask): Promise<void> {
  const input: AttemptInput = { workItemId: task.workItemId, projectId: task.projectId, stepKey: task.stepKey, task: tt, attempt: task.attempt, feedback: task.feedback, assigneeHint: null, executor: 'human' }
  const chosen = await chooseAssignee(ctx, input)
  await ctx.tx
    .update(tasks)
    .set({ executor: 'human', state: chosen.state, assigneeId: chosen.assigneeId, proposedAssigneeId: chosen.proposedAssigneeId, updatedAt: sql`now()` })
    .where(eq(tasks.id, task.id))
  await announceAssignee(ctx, input, task.id, chosen)
}

async function noAiProject(tx: Tx, projectId: string): Promise<boolean> {
  const [p] = await tx.select({ noAi: projects.noAi }).from(projects).where(eq(projects.id, projectId))
  return !!p?.noAi
}

export async function createTaskAttempt(
  ctx: WorkCtx,
  input: AttemptInput,
): Promise<string> {
  const { tx } = ctx
  // A check that runs by itself (work/auto-check.ts) starts by itself on every new attempt, whoever did the last one; in
  // a "no AI" project a person does it, and the task says why.
  // 1.128.1: work a person chose to do outside Yoda stays theirs in every round, whatever opens the attempt (a review, a
  // reopen, a redone phase): runners refuse a marked task, so an AI attempt of it would wait for ever.
  const [marked] = await tx.select({ outside: workItems.outsideTasks }).from(workItems).where(eq(workItems.id, input.workItemId))
  const mark = marked?.outside?.[input.task.key]
  if (mark) input = { ...input, executor: 'human', assigneeHint: input.assigneeHint ?? mark.assigneeId }
  const check = !!input.task.runBy && !mark
  const byHand = check && (await noAiProject(tx, input.projectId))
  if (check) input = { ...input, executor: byHand ? 'human' : 'ai' }
  const chosen = await chooseAssignee(ctx, input)
  const [row] = await tx
    .insert(tasks)
    .values({
      workItemId: input.workItemId,
      projectId: input.projectId,
      stepKey: input.stepKey,
      templateTaskKey: input.task.key,
      attempt: input.attempt,
      type: input.task.type,
      role: input.task.role,
      executor: input.executor,
      feedback: input.feedback,
      state: chosen.state,
      assigneeId: chosen.assigneeId,
      proposedAssigneeId: chosen.proposedAssigneeId,
    })
    .returning({ id: tasks.id })
  const taskId = row!.id
  const base = { projectId: input.projectId, workItemId: input.workItemId, taskId }

  await recordEvent(ctx, { type: 'task.created', ...base, reason: chosen.guard ?? (chosen.noCandidate ? 'no_candidate' : null) })
  if (byHand) await recordEvent(ctx, { type: 'ai.failed', ...base, reason: 'no_ai' })
  await announceAssignee(ctx, input, taskId, chosen)

  // D8: a follow-up on a code task goes first to the runner that holds its agent session.
  if (input.executor === 'ai') await setHomeRunner(tx, taskId, input.workItemId, input.task.key)
  if (input.task.gate === 'test-deployment') await gateOpened(ctx, input.workItemId, input.projectId)
  // AI drafting runs after commit; a noAi project gets no AI calls at all (its AI tasks wait for a person).
  if (input.executor === 'ai' && input.task.capability === 'draft-text') {
    const [proj] = await tx.select({ noAi: projects.noAi }).from(projects).where(eq(projects.id, input.projectId))
    if (proj && !proj.noAi) ctx.jobs.push({ name: 'draft-task', id: taskId })
  }
  // 1.94.0: a workspace task that starts with the AI's draft (the BA step as one workspace): drafted after commit.
  if (input.task.workspace === 'requirements' && input.task.aiDraft) {
    const [proj] = await tx.select({ noAi: projects.noAi }).from(projects).where(eq(projects.id, input.projectId))
    if (proj && !proj.noAi) ctx.jobs.push({ name: 'workspace-draft', id: taskId })
  }
  // An agent step task (agent tasks §4): its agent task is queued now, acting as the project.
  if (input.executor === 'ai' && input.task.capability === 'agent') {
    await queueWorkflowAgentTask(ctx, { taskId, workItemId: input.workItemId, projectId: input.projectId, task: input.task, feedback: input.feedback })
  }
  // The Dev step started (or the code was sent back with feedback): create / refresh the GitLab issues, and
  // pull MR state (an MR may exist already, or a webhook delivery may have been lost).
  if (input.task.capability === 'code-change') {
    await queueIssueSync(ctx, input.workItemId, { withIssues: false })
    queueMrReconcile(ctx, input.workItemId)
    // 1.70.0: a code run of an item linked to several repositories nobody planned (designed before 1.67, planning
    // failed, back at its code step) waits for the AI to decide which ones the change needs.
    await decideReposBeforeCode(ctx, input.workItemId, 'code_task')
  }
  return taskId
}

/** G2 on assignment: the task was sent back at least REPEATED_REWORK times in its current round. */
async function sentBackOften(tx: Tx, input: { workItemId: string; stepKey: string; task: TemplateTask }): Promise<boolean> {
  const [item] = await tx.select({ templateId: workItems.templateId }).from(workItems).where(eq(workItems.id, input.workItemId))
  const def = item ? await templateById(tx, item.templateId) : null
  const step = def?.steps.find((s) => s.key === input.stepKey)
  if (!step) return false
  return (await reworkCount(tx, input.workItemId, step, input.task.key)) >= REPEATED_REWORK
}

export async function isMember(tx: Tx, projectId: string, personId: string): Promise<boolean> {
  const [row] = await tx
    .select({ personId: projectMembers.personId })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.personId, personId)))
  return !!row
}
