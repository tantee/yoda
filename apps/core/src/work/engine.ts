import {
  ACTIVE_TASK_STATES,
  DEFAULT_MAX_SEND_BACKS,
  type IntakeTriage,
  type Me,
  type SkipRule,
  type TaskResult,
  type KudosInput,
  TaskViewData,
  type RunTests,
  type TemplateTask,
  type TaskState,
  type WorkflowTemplateDef,
  type WorkItemCreate,
  type WorkItemPatch,
  type WorkItemIntake,
  type RequestSource,
  adaptDefinition,
  ItemAdaptations,
  NO_ADAPTATIONS,
  floorApprovalKeys,
  isExtensionOnlyTemplate,
  cleanViewData,
  composeResultText,
  findTemplateTask,
  inferTaskView,
  viewMisfit,
  type ViewLang,
} from '@yoda/shared'
import { revokeTaskOutsideLinks } from '../handoffs/revoke.js'
import { reviewGateHolds } from '../coordinator/gate.js'
import { and, asc, desc, eq, inArray, isNull, like, or, sql } from 'drizzle-orm'
import {
  commentRequired,
  decisionRequired,
  emptyPatch,
  forbidden,
  HttpError,
  invalidState,
  notFound,
  notMember,
} from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import {
  attachments,
  agentRuns,
  conversations,
  discussions,
  projectRepos,
  workItemRepos,
  events,
  knowledgeEntries,
  mergeRequests,
  people,
  projectMembers,
  projects,
  proposals,
  requests,
  runners,
  streams,
  taskTeammates,
  taskTeams,
  tasks,
  workItems,
} from '../db/schema.js'
import { recordConvertedRequest } from '../requests/service.js'
import { usableLabelIds } from '../requests/labels.js'
import { createProposal, supersedePending } from '../proposals/service.js'
import { notTaskDraftFile, taskDraftFile } from '../attachments/service.js'
import { addAttachmentEntry, confirmEntry, createEntry } from '../knowledge/service.js'
import { withdrawItemDiscussions } from '../discussions/service.js'
import { lockProject, requireActiveProject } from '../projects/access.js'
import { latestTemplate, templateById } from '../workflow/seed.js'
import { holdingRule, skipFacts, skipRuleText, type SkipFacts } from '../workflow/skip.js'
import { floorGaps, requiredTags } from '../workflow/policy.js'
import { calibrationOf, projectWorkflows, settleSuggestion } from '../workflow/select.js'
import { captureDecision, captureOnAccept } from '../knowledge/capture.js'
import { recordEvent, type WorkCtx } from './context.js'
import { boundWorkspaces, workspaceKindOf } from '../workspace/enabled.js'
import { checkAdvanceGuards, guardText, type GuardTrip } from './guards.js'
import { ownerFloorBarred } from './assign.js'
import { createTaskAttempt } from './tasks.js'
import { lateInputsFollowUp } from './late-inputs.js'
import { commentsFeedback, markSent, openReviewComments } from './review-comments.js'
import { sendBackCount } from './send-back.js'
import { draftChanged, dropTaskDrafts, myDraftData, requireDraftDropped, unseenDraftFiles, waitingDraft } from './drafts.js'
import { recordKudos } from '../motivation/kudos.js'
import { queueIssueSync } from '../gitlab/sync.js'
import {
  notifyChangesRequested,
  notifyIntakeByAi,
  notifyReturned,
  notifySentBack,
  notifyRequestEnded,
  notifyTaskAssigned,
} from '../notifications/service.js'
import { sensitiveDefectIds } from '../defects/ai-view.js'
import { blockingDefectCount, foundDefects } from '../test-env/defects.js'
import { getTestEnvironment, NO_TEST_ENVIRONMENT_RESULT } from '../test-env/service.js'
import { agentTaskSkipped, queueWorkflowAgentTask, skippedResult } from '../agent-tasks/workflow.js'
import { liveCheckRun } from './auto-check.js'
import { blockingRepos } from './repo-plan.js'
import { queueCleanup, stopItemRuns } from './cleanup.js'
import { cancelPhases, finishPhaseItem, maybeDecideRepos, maybeStartPlanning, phasedStepComplete, phaseItemPassed, phaseTurn, redoPhases } from './phases.js'

const ACTIVE_STATES: readonly TaskState[] = ACTIVE_TASK_STATES
const isActive = (state: string) => (ACTIVE_STATES as readonly string[]).includes(state)

export type WorkItemRow = typeof workItems.$inferSelect
type TaskRow = typeof tasks.$inferSelect

// Lock order everywhere: project row (only work item creation and member removal), then work_items row
// FOR NO KEY UPDATE, then the task row. Serialising on the work item is what makes concurrent sibling
// completions advance a step once. NO KEY UPDATE (not FOR UPDATE) still excludes other work item lockers
// but not the FOR KEY SHARE that FK checks take: a path holding a discussion lock that inserts an event
// referencing the item must not wait on the item lock, or it deadlocks against decide/withdraw (item, then
// discussion).

export async function lockItem(tx: Tx, workItemId: string): Promise<WorkItemRow> {
  const [row] = await tx.select().from(workItems).where(eq(workItems.id, workItemId)).for('no key update')
  if (!row) throw notFound()
  return row
}

/** Locks the task's work item, then the task itself; both rows are re-read under the lock. */
export async function lockTask(tx: Tx, taskId: string): Promise<{ item: WorkItemRow; task: TaskRow }> {
  // work_item_id never changes, so an unlocked read is enough to find which item to lock.
  const [ref] = await tx.select({ workItemId: tasks.workItemId }).from(tasks).where(eq(tasks.id, taskId))
  if (!ref) throw notFound()
  const item = await lockItem(tx, ref.workItemId)
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for('update')
  if (!task) throw notFound()
  return { item, task }
}

export async function memberRoles(tx: Db | Tx, projectId: string, personId: string): Promise<string[] | null> {
  const [row] = await tx
    .select({ roles: projectMembers.roles })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.personId, personId)))
  return row?.roles ?? null
}

export async function isPmOrAdmin(tx: Db | Tx, me: Me, projectId: string): Promise<boolean> {
  if (me.isAdmin) return true
  return (await memberRoles(tx, projectId, me.id))?.includes('PM') ?? false
}

/**
 * Large projects D2: the PM (or admin), or the lead of the item's stream while still a project member. A lead acts
 * like a PM on the items of their stream (assign, advance, send back past the limit, edit), never on policy floor
 * approvals: those stay with their roles, as for a PM.
 */
export async function isPmOrLead(tx: Db | Tx, me: Me, item: { projectId: string; streamId: string | null }): Promise<boolean> {
  if (await isPmOrAdmin(tx, me, item.projectId)) return true
  return isStreamLead(tx, me, item)
}

/** `me` leads the item's stream and is still a member of its project. */
export async function isStreamLead(tx: Db | Tx, me: Me, item: { projectId: string; streamId: string | null }): Promise<boolean> {
  if (!item.streamId) return false
  const [s] = await tx.select({ leadId: streams.leadId, projectId: streams.projectId }).from(streams).where(eq(streams.id, item.streamId))
  if (!s || s.leadId !== me.id || s.projectId !== item.projectId) return false
  return (await memberRoles(tx, item.projectId, me.id)) !== null
}

/**
 * May `me` act on (start / submit) this task they are assigned to? Project members and admins may; anyone
 * else only on a REQUESTER task assigned to them (a requester is not a project member). Returns whether the
 * requester path was used.
 */
/**
 * OWNER tasks (the access and patient-data floors, D5 and D11): the person must hold the OWNER role in the project
 * (admins too) and must not be the item's requester, creator or owner. 403 `owner_role_required` /
 * `owner_not_independent`.
 */
export function requireOwnerApprover(item: WorkItemRow, roles: string[] | null, personId: string): void {
  if (!roles?.includes('OWNER')) throw new HttpError(403, { error: 'forbidden', reason: 'owner_role_required' })
  if (ownerFloorBarred(item).includes(personId)) throw new HttpError(403, { error: 'forbidden', reason: 'owner_not_independent' })
}

/** The shared space (งานส่วนกลาง) is staff-only: its membership alone does not let a non-staff person act there. */
async function isSharedProject(tx: Tx, projectId: string): Promise<boolean> {
  const [p] = await tx.select({ kind: projects.kind }).from(projects).where(eq(projects.id, projectId))
  return p?.kind === 'shared'
}

async function requireCanActOn(tx: Tx, me: Me, task: TaskRow): Promise<{ asRequester: boolean }> {
  if (task.assigneeId !== me.id) throw forbidden()
  if (me.isAdmin || ((await memberRoles(tx, task.projectId, me.id)) && (me.isStaff || !(await isSharedProject(tx, task.projectId))))) {
    return { asRequester: false }
  }
  if (task.role === 'REQUESTER') return { asRequester: true }
  throw forbidden()
}

/**
 * A read-only check of the rule `submitTask` applies first (security review of #179, M1): `me` may act on the task and
 * it is open or in progress. The design hand-off runs it before writing files to storage; `submitTask` checks again
 * under the lock.
 */
export async function requireCanSubmit(db: Db | Tx, me: Me, taskId: string): Promise<void> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId))
  if (!task) throw notFound()
  await requireCanActOn(db as Tx, me, task)
  if (task.state !== 'open' && task.state !== 'in_progress') throw invalidState()
}

/**
 * The task's own saved template, else its item's workflow; null when that template is gone (phase D: tips, the
 * drafter's view and kudos then fall back instead of failing).
 */
export async function taskDefinition(db: Db | Tx, task: Pick<TaskRow, 'templateId'>, item: Pick<WorkItemRow, 'templateId' | 'adaptations'>): Promise<WorkflowTemplateDef | null> {
  if (task.templateId) return templateById(db, task.templateId)
  const def = await templateById(db, item.templateId)
  return def ? adaptDefinition(def, item.adaptations) : null
}

export async function definitionOf(tx: Tx, item: WorkItemRow): Promise<WorkflowTemplateDef> {
  const def = await templateById(tx, item.templateId)
  if (!def) throw new Error(`workflow template ${item.templateId} missing`)
  // The steps added to this item (workflow customization §8.2) run as part of its workflow.
  return adaptDefinition(def, item.adaptations)
}

export async function createWorkItem(
  ctx: WorkCtx,
  me: Me,
  projectId: string,
  input: WorkItemCreate,
  /** Repos to link instead of all of the project's (an imported issue links its own repo, issue known). */
  opts: {
    repos?: { repoId: string; issueIid: number; issueUrl: string }[]
    /** Only the defect service (Yoda Reporter) may use an extension-only template (plan decision 12). */
    allowExtensionOnly?: boolean
    /**
     * The secretary creates it from a requester's confirmed chat intake: `me` (the requester) need not be a
     * member, `ownerId` must be given, and no person is recorded as its creator.
     */
    system?: boolean
    /** The chat intake summary the request came from (pre-fills, or lets the AI complete, the intake step). */
    intake?: WorkItemIntake
    /**
     * Policy floors (workflow library D5): the request type, and whether its words are read for signals (off for
     * sources that only carry a type, such as a GitLab issue import). Checked for every source but Yoda Tester.
     */
    floor?: { type?: string | null; signals?: boolean }
    /**
     * 1.47.0 (branch imports): start at this step instead of the first; the steps before it are recorded as skipped
     * (`work_item.step_skipped`, reason `imported`). The caller checks it is one `importStartSteps` allows.
     */
    startStep?: string
    /**
     * Request triage (1.90.0): the request this item is made from, and the person whose triage counts as its intake
     * step (D15; null keeps the intake step for a person). Without it, `requestSource` records a request already
     * converted (D7, D5, D2: an incident, a Tester defect, a PM's own work), in a project with triage on.
     */
    request?: { id: string; triagedBy: string | null }
    requestSource?: RequestSource
    /**
     * Request triage phase B (1.111.0): the AI's triage from the chat intake. When the request skips triage its values
     * apply (§7): the labels go on the item, impact and urgency on the request recorded as converted.
     */
    requestTriage?: IntakeTriage | null
  } = {},
): Promise<string> {
  const { tx } = ctx
  if (!opts.allowExtensionOnly && isExtensionOnlyTemplate(input.templateKey)) {
    throw new HttpError(422, { error: 'invalid_state', reason: 'extension_only_template' })
  }
  // Waits for any in-flight member removal, so the new item's tasks never go to a departing member.
  await lockProject(tx, projectId, 'share')
  if (opts.system ? !input.ownerId : !me.isAdmin && !(await memberRoles(tx, projectId, me.id))) throw notFound()
  await requireActiveProject(tx, projectId)
  const ownerId = input.ownerId ?? me.id
  if (!(await memberRoles(tx, projectId, ownerId))) throw notMember()
  // Any person may be the requester (staff or not); they need not be a project member.
  const requesterId = input.requesterId ?? null
  if (requesterId) {
    const [p] = await tx.select({ id: people.id }).from(people).where(eq(people.id, requesterId))
    if (!p) throw notFound()
  }
  const template = await latestTemplate(tx, input.templateKey)
  if (!template) throw notFound()
  if (!opts.allowExtensionOnly) {
    // Only workflows the project offers, and only one that keeps every floor this request needs (D5).
    const pw = await projectWorkflows(tx, projectId)
    if (!pw.templates.has(input.templateKey)) throw new HttpError(422, { error: 'invalid_state', reason: 'workflow_not_offered' })
    const required = requiredTags({ type: opts.floor?.type, text: `${input.title}\n${input.description}`, signals: opts.floor?.signals }, pw.typeFloors)
    const gaps = floorGaps(template.definition, required, pw.clinical)
    if (gaps.length) throw new HttpError(422, { error: 'invalid_state', reason: 'policy_floor', missing: gaps })
  }

  const [row] = await tx
    .insert(workItems)
    .values({
      projectId,
      templateId: template.id,
      title: input.title,
      description: input.description,
      priority: input.priority,
      ownerId,
      requesterId,
      intake: opts.intake ?? null,
      requestType: opts.floor?.type ?? null,
      requestId: opts.request?.id ?? null,
      triagedBy: opts.request?.triagedBy ?? null,
      createdBy: opts.system ? null : me.id,
    })
    .returning({ id: workItems.id })
  const workItemId = row!.id
  if (opts.repos) {
    if (opts.repos.length) await tx.insert(workItemRepos).values(opts.repos.map((r) => ({ workItemId, ...r })))
  } else {
    // Every repo linked to the project so far; the PM can narrow the set until the Dev step starts.
    const repos = await tx.select({ id: projectRepos.id }).from(projectRepos).where(eq(projectRepos.projectId, projectId))
    if (repos.length) await tx.insert(workItemRepos).values(repos.map((r) => ({ workItemId, repoId: r.id })))
  }
  await recordEvent(ctx, { type: 'work_item.created', projectId, workItemId, taskId: null })
  if (!opts.request && opts.requestSource) {
    const t = opts.requestTriage ?? null
    const labelIds = t?.suggestion ? await usableLabelIds(tx, projectId, t.suggestion.labelIds) : []
    if (labelIds.length) await tx.update(workItems).set({ labels: labelIds }).where(eq(workItems.id, workItemId))
    await recordConvertedRequest(ctx, {
      triage: t,
      labelIds,
      impact: t?.suggestion?.impact ?? null,
      urgency: t?.suggestion?.urgency ?? null,
      projectId,
      workItemId,
      title: input.title,
      summary: input.description,
      requestType: opts.floor?.type ?? null,
      priority: input.priority,
      templateKey: input.templateKey,
      source: opts.requestSource,
      requesterId: requesterId ?? (opts.system ? null : me.id),
      filedBy: opts.system ? null : me.id,
      convertedBy: opts.system || ctx.actorKind !== 'person' || opts.requestSource === 'tester' ? 'auto' : 'person',
    })
  }
  if (input.suggestionId) await settleSuggestion(tx, input.suggestionId, { projectId, workItemId, chosenKey: input.templateKey, by: opts.system ? null : me.id })
  await startWorkItem(ctx, workItemId, opts.startStep)
  return workItemId
}

export async function startWorkItem(ctx: WorkCtx, workItemId: string, startStep?: string): Promise<void> {
  const item = await lockItem(ctx.tx, workItemId)
  const def = await definitionOf(ctx.tx, item)
  const at = startStep ? def.steps.findIndex((s) => s.key === startStep) : 0
  if (at < 0) throw new HttpError(422, { error: 'invalid_state', reason: 'not_a_start_step' })
  await recordSkippedForImport(ctx, item, def, 0, at)
  await ctx.tx
    .update(workItems)
    .set({ currentStepKey: def.steps[at]!.key, updatedAt: sql`now()` })
    .where(eq(workItems.id, workItemId))
  await progressWorkItem(ctx, workItemId)
}

/** 1.47.0: steps `from` up to (not including) `to` were passed by because an imported branch already did them. */
async function recordSkippedForImport(ctx: WorkCtx, item: WorkItemRow, def: WorkflowTemplateDef, from: number, to: number): Promise<void> {
  for (let i = from; i < to; i++) {
    await recordEvent(ctx, {
      type: 'work_item.step_skipped',
      projectId: item.projectId,
      workItemId: item.id,
      taskId: null,
      reason: 'imported',
      payload: { step: def.steps[i]!.key, to: def.steps[i + 1]!.key, by: 'import' },
    })
  }
}

/**
 * 1.47.0: an imported branch moves its item forward to `stepKey` (a later step, up to its code step; the caller checks
 * `importStartSteps`). Under the work item lock: the active tasks of the steps passed by are rejected (reason
 * `imported`), pending proposals superseded, each step passed by recorded as skipped, and the item progresses there.
 */
export async function jumpToStepForImport(ctx: WorkCtx, workItemId: string, stepKey: string): Promise<void> {
  const { tx } = ctx
  const item = await lockItem(tx, workItemId)
  if (item.state !== 'active') throw invalidState()
  const def = await definitionOf(tx, item)
  const current = def.steps.findIndex((s) => s.key === item.currentStepKey)
  const target = def.steps.findIndex((s) => s.key === stepKey)
  if (current < 0 || target <= current) throw new HttpError(422, { error: 'invalid_state', reason: 'not_a_start_step' })
  const passed = def.steps.slice(current, target).map((s) => s.key)
  await withdrawItemDiscussions(ctx, workItemId, 'work_item_reopened')
  const rejected = await tx
    .update(tasks)
    .set({ state: 'rejected', updatedAt: sql`now()` })
    .where(and(eq(tasks.workItemId, workItemId), inArray(tasks.state, [...ACTIVE_STATES]), inArray(tasks.stepKey, passed)))
    .returning({ id: tasks.id })
  rejected.sort((a, b) => a.id.localeCompare(b.id))
  await dropTaskDrafts(tx, rejected.map((r) => r.id))
  for (const r of rejected) await recordEvent(ctx, { type: 'task.rejected', projectId: item.projectId, workItemId, taskId: r.id, reason: 'imported' })
  await supersedePending(ctx, workItemId, 'step_advance')
  await recordSkippedForImport(ctx, item, def, current, target)
  await tx.update(workItems).set({ currentStepKey: stepKey, sendBack: null, updatedAt: sql`now()` }).where(eq(workItems.id, workItemId))
  await progressWorkItem(ctx, workItemId)
}

export type StepStatus = {
  def: WorkflowTemplateDef
  step: WorkflowTemplateDef['steps'][number]
  next: WorkflowTemplateDef['steps'][number] | undefined
  /** Latest current (not superseded) attempt per task key. */
  latest: Map<string, TaskRow>
  /** Latest attempt per task key, superseded ones included (attempt numbers never repeat). */
  lastAttempt: Map<string, TaskRow>
  active: Set<string>
  satisfied: (key: string) => boolean
  /** Every task of the current step is accepted (latest attempt). */
  complete: boolean
  /** Open or scheduled discussions on the item: while any exist the step does not advance. */
  openDiscussions: number
}

/**
 * Open / scheduled discussions linked to the work item. Read under the work item lock: raising, deciding and
 * withdrawing a linked discussion all hold that lock, so the count cannot change until the caller commits.
 */
export async function openDiscussionCount(tx: Tx, workItemId: string): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(discussions)
    .where(and(eq(discussions.workItemId, workItemId), inArray(discussions.state, ['open', 'scheduled'])))
  return row?.n ?? 0
}

/** Where the (locked, active) work item stands on its current step. */
async function stepStatus(tx: Tx, item: WorkItemRow): Promise<StepStatus> {
  const def = await definitionOf(tx, item)
  const stepIndex = def.steps.findIndex((s) => s.key === item.currentStepKey)
  if (stepIndex < 0) throw new Error(`work item ${item.id} has unknown step ${item.currentStepKey}`)
  const step = def.steps[stepIndex]!
  const next = def.steps[stepIndex + 1]
  const rows = await tx.select().from(tasks).where(eq(tasks.workItemId, item.id))
  const latest = new Map<string, TaskRow>()
  const lastAttempt = new Map<string, TaskRow>()
  const active = new Set<string>()
  for (const r of rows) {
    const last = lastAttempt.get(r.templateTaskKey)
    if (!last || r.attempt > last.attempt) lastAttempt.set(r.templateTaskKey, r)
    if (isActive(r.state)) active.add(r.templateTaskKey)
    if (r.supersededAt) continue
    const cur = latest.get(r.templateTaskKey)
    if (!cur || r.attempt > cur.attempt) latest.set(r.templateTaskKey, r)
  }
  const satisfied = (key: string) => latest.get(key)?.state === 'accepted'
  // Development phases: a step the phases run is done when they are (phases.ts).
  const complete = (await phasedStepComplete(tx, item, step, latest, active)) ?? step.tasks.every((t) => satisfied(t.key))
  // Only a finished step can be held back, so the count is read only then.
  const openDiscussions = complete ? await openDiscussionCount(tx, item.id) : 0
  return { def, step, next, latest, lastAttempt, active, satisfied, complete, openDiscussions }
}

/**
 * Moves the locked work item from `status.step` to the next step (or completes it after the last step).
 * The caller re-runs progressWorkItem to create the new step's tasks.
 */
async function advanceStep(ctx: WorkCtx, item: WorkItemRow, status: StepStatus): Promise<void> {
  const { tx } = ctx
  const { step, next } = status
  const base = { projectId: item.projectId, workItemId: item.id, taskId: null }
  await recordEvent(ctx, {
    type: 'work_item.step_advanced',
    ...base,
    payload: { from: step.key, to: next?.key ?? null },
  })
  if (!next) {
    await tx
      .update(workItems)
      .set({ state: 'done', currentStepKey: null, updatedAt: sql`now()` })
      .where(eq(workItems.id, item.id))
    await recordEvent(ctx, { type: 'work_item.done', ...base })
    await notifyRequestEnded(ctx, item, 'done')
    // Nothing left to decide for a finished item (e.g. a pending raise_discussion); work item lock held.
    await supersedePending(ctx, item.id)
    // The secretary reacts in its own job, after this transaction (and its locks) are released.
    ctx.jobs.push({ name: 'secretary-event', id: item.id })
    return
  }
  await tx.update(workItems).set({ currentStepKey: next.key, updatedAt: sql`now()` }).where(eq(workItems.id, item.id))
  // Adaptive steps (§8.2): the AI may suggest a change to the steps ahead, in its own job after this transaction.
  ctx.jobs.push({ name: 'step-suggest', id: item.id })
}

export async function progressWorkItem(ctx: WorkCtx, workItemId: string): Promise<void> {
  const { tx } = ctx
  for (;;) {
    const item = await lockItem(tx, workItemId)
    if (item.state !== 'active') return
    const status = await stepStatus(tx, item)
    const { step, next, latest, lastAttempt, active, satisfied } = status
    // Development phases: a phase item past its repeated step (a skip, a workflow edit) still finishes its phase.
    if (item.parentId && (await phaseItemPassed(ctx, item, status.def)) === 'stop') return
    if (item.sendBack && item.currentStepKey === item.sendBack.from) {
      await arrivedBack(ctx, item, status.def)
      continue
    }
    // An input a code change reads arrived after its runner started (test cases accepted late): a follow-up to it.
    if (!status.complete && (await lateInputsFollowUp(ctx, item, status.def))) continue

    if (status.complete) {
      // An open discussion holds the finished step: no advance, no proposal, no guard check. Deciding or
      // withdrawing it re-runs this (resumeAfterDiscussion), so the item continues exactly once.
      if (status.openDiscussions > 0) return
      // Development phases: a phase item ends with its repeated step; the design approved before a repeated step may
      // ask the AI for a phase plan (phases.ts).
      // One that ships on its own goes on through the later steps (QC, acceptance, the release approvals) itself.
      if (item.parentId && step.repeatPerPhase && (await finishPhaseItem(ctx, item)) === 'stop') return
      if (next?.repeatPerPhase && !item.parentId) await maybeStartPlanning(ctx, item)
      // 1.67.0: a code step without phases on an item linked to several repositories: the AI decides which it needs.
      else await maybeDecideRepos(ctx, item, next)
      // D14: an item sent back goes on towards the step that sent it without a step-advance proposal (that move was
      // decided when it was sent back). Steps in between whose tasks are still accepted pass at once; an approval in
      // between was superseded, so its step waits for it again.
      if (item.sendBack && next) {
        const r = await returnStep(ctx, item, status)
        if (r === 'proposed') return
        if (r === 'moved') continue
      }
      // `propose` projects confirm each step advance: a pending proposal waits for the PM (decideProposal
      // advances on accept). `auto-assign` projects advance directly unless a guard rail trips, which makes
      // it the same proposal with the guard's reason. The last step always completes the work item directly.
      // D12: a fast-track workflow (incidents) leaves its first step at once, in every project mode, when the item was
      // filed as an incident or a staff member chose the workflow; a PM reviews it in the next step.
      const fastTrack =
        !!status.def.fastTrack && step.key === status.def.steps[0]!.key && (item.requestType === 'incident' || item.createdBy !== null)
      // Request triage (D15): a triaged request's intake step leaves at once, in every project mode: the triage was the
      // PM's decision (a reopen to it, a later attempt, is decided again as usual).
      // Only when the triage did the whole step: a QC's or an owner's task done by them goes through the usual checks.
      const triaged =
        !!item.triagedBy &&
        triageIntakeStep(status.def) === step.key &&
        step.tasks.every((t) => {
          const last = lastAttempt.get(t.key)
          return !last || (last.attempt === 1 && last.assigneeId === item.triagedBy)
        })
      if (next && !fastTrack && !triaged) {
        const autonomy = await projectAutonomy(tx, item.projectId)
        const guard = autonomy === 'auto-assign' ? await checkAdvanceGuards(tx, item, step, next) : null
        if (autonomy === 'propose' || guard) {
          await proposeStepAdvance(ctx, item, step.key, next.key, guard)
          return
        }
      }
      await advanceStep(ctx, item, status)
      if (!next) return
      continue
    }

    // Development phases: the repeated step of an item with a phase plan runs as phase items, not here.
    if ((await phaseTurn(ctx, item, status)) === 'wait') return

    // An optional step whose skip rule holds, reached with nothing done in it yet (a reopen redoes it), is passed by
    // (workflow customization §8.1). Its step was entered by a normal advance, so no second proposal is asked for.
    // A step holding a task a policy floor rests on is never skipped, whatever its definition says.
    const floorKeys = floorApprovalKeys(status.def)
    const untouched = step.tasks.every((t) => !lastAttempt.has(t.key) && !floorKeys.has(t.key))
    // A skip agreed from an AI suggestion, under the same conditions. A PM's decision stands; one auto-assign applied
    // without a person is re-checked now (its rule still holds, the project's calibration does not hold auto-apply),
    // since the facts may have changed since it was suggested.
    if (step.optional && next && untouched) {
      const adapt = ItemAdaptations.parse(item.adaptations ?? NO_ADAPTATIONS)
      let by: 'pm' | 'auto-assign' | null = adapt.skipped.includes(step.key) ? 'pm' : null
      let rule: SkipRule | null = null
      if (!by && adapt.autoSkipped.includes(step.key)) {
        rule = holdingRule(step.skipWhen, await skipFacts(tx, item))
        if (rule && !(await calibrationOf(tx, item.projectId)).held) by = 'auto-assign'
      }
      if (by) {
        await recordEvent(ctx, {
          type: 'work_item.step_skipped',
          projectId: item.projectId,
          workItemId: item.id,
          taskId: null,
          reason: 'suggestion',
          payload: { step: step.key, to: next.key, by, ...(rule ? { rule } : {}) },
        })
        await tx.update(workItems).set({ currentStepKey: next.key, updatedAt: sql`now()` }).where(eq(workItems.id, item.id))
        continue
      }
    }
    if (step.optional && step.skipWhen?.length && next && untouched) {
      const rule = holdingRule(step.skipWhen, await skipFacts(tx, item))
      if (rule) {
        await recordEvent(ctx, {
          type: 'work_item.step_skipped',
          projectId: item.projectId,
          workItemId: item.id,
          taskId: null,
          reason: 'skip_rule',
          payload: { step: step.key, to: next.key, rule },
        })
        await tx.update(workItems).set({ currentStepKey: next.key, updatedAt: sql`now()` }).where(eq(workItems.id, item.id))
        continue
      }
    }

    // Request triage (D15): the person who triaged the request accepted its intake (first attempt only: a reopen to
    // the intake step is the PM's again). Never an approval a policy floor counts (a data or system owner's).
    if (item.triagedBy && triageIntakeStep(status.def) === step.key && step.tasks.every((t) => !lastAttempt.has(t.key))) {
      const keys = await triageTaskKeys(tx, item, status.def, step)
      if (keys.length) {
        await completeIntakeByTriage(ctx, item, step, keys)
        continue
      }
    }

    // A requester's confirmed chat summary may stand for the intake step (first attempt only: a reopen to the
    // intake step is the PM's again). The loop then continues as if the PM had accepted it.
    // Only the PM's tasks: an approval a policy floor requires (a data or system owner's) is never done by the AI.
    if (
      item.intake?.completeByAi &&
      status.def.intake?.step === step.key &&
      step.tasks.some((t) => t.role === 'PM' && !floorKeys.has(t.key)) &&
      step.tasks.every((t) => !lastAttempt.has(t.key))
    ) {
      await completeIntakeByAi(ctx, item, status.def, step, item.intake)
      continue
    }

    // An agent step task whose agent task was skipped (no repository or agent runner, §4) is completed with a note,
    // so the work never waits on an investigation nobody can run.
    let skippedAgent = false
    for (const t of step.tasks) {
      if (t.capability !== 'agent' || !active.has(t.key)) continue
      const row = latest.get(t.key)
      if (!row || row.state !== 'open' || row.assigneeId !== null || row.executor !== 'ai') continue
      const reason = await agentTaskSkipped(tx, row.id)
      if (!reason) continue
      await acceptTask(ctx, item, row, skippedResult(reason), { reason: 'agent_skipped', noKnowledge: true })
      skippedAgent = true
    }
    if (skippedAgent) continue

    let openedGate = false
    // A "ready for test" gate in a project without a test environment is skipped at once (whoever opened it:
    // the step, a reopen or a rejection), so the work never waits on it.
    const gate = step.tasks.find((t) => t.gate === 'test-deployment' && active.has(t.key))
    const gateRow = gate ? latest.get(gate.key) : undefined
    if (gateRow && isActive(gateRow.state) && !(await getTestEnvironment(tx, item.projectId))) {
      await acceptTask(ctx, item, gateRow, NO_TEST_ENVIRONMENT_RESULT, { reason: 'no_test_environment' })
      continue
    }

    // Optional tasks whose skip rule holds, never tried before, are accepted at once with a note (§8.1); the tasks
    // that depend on them then open as usual.
    let skippedTask = false
    let facts: SkipFacts | null = null
    for (const t of step.tasks) {
      if (!t.optional || !t.skipWhen?.length || floorKeys.has(t.key) || lastAttempt.has(t.key) || !t.dependsOn.every(satisfied)) continue
      const rule = holdingRule(t.skipWhen, (facts ??= await skipFacts(tx, item)))
      if (!rule) continue
      await insertSkippedTask(ctx, item, step.key, t, rule)
      skippedTask = true
    }
    if (skippedTask) continue

    for (const t of step.tasks) {
      if (satisfied(t.key) || active.has(t.key) || !t.dependsOn.every(satisfied)) continue
      // Coordinator phase C (D3): a phase's code review waits for the independent review of the AI's code attempt.
      if (item.parentId && t.type === 'review') {
        const codeKey = step.tasks.find((x) => x.capability === 'code-change' && t.dependsOn.includes(x.key))?.key
        const code = codeKey ? latest.get(codeKey) : undefined
        if (code && (await reviewGateHolds(ctx, item, code))) continue
      }
      const prev = latest.get(t.key)
      const prevText = prev?.state === 'rejected' ? (prev.result as { text?: string } | null)?.text : undefined
      // After a reopen the superseded attempt still names who did it last.
      const last = lastAttempt.get(t.key)
      await createTaskAttempt(ctx, {
        workItemId,
        projectId: item.projectId,
        stepKey: step.key,
        task: t,
        attempt: (last?.attempt ?? 0) + 1,
        feedback: prevText && prevText.trim() ? prevText : null,
        assigneeHint: last?.assigneeId ?? null,
        executor: t.type === 'ai' ? 'ai' : 'human',
      })
      if (t.gate || t.capability === 'agent') openedGate = true
    }
    // A gate or an agent task just opened: one more pass, which skips it when the project has no test environment
    // (no repository or agent runner).
    if (openedGate) continue
    return
  }
}

/** A skipped optional task: recorded as accepted by the system, with the rule that held as its result. */
async function insertSkippedTask(ctx: WorkCtx, item: WorkItemRow, stepKey: string, t: TemplateTask, rule: SkipRule): Promise<void> {
  const words = skipRuleText(rule)
  const [row] = await ctx.tx
    .insert(tasks)
    .values({
      workItemId: item.id,
      projectId: item.projectId,
      stepKey,
      templateTaskKey: t.key,
      attempt: 1,
      type: t.type,
      role: t.role,
      executor: t.type === 'ai' ? 'ai' : 'human',
      state: 'accepted',
      result: {
        text: `ข้ามตามเงื่อนไข: ${words.th}\nSkipped by rule: ${words.en}`,
        attachmentIds: [],
        ...(t.type === 'review' || t.type === 'approval' ? { decision: 'approve' as const } : {}),
      },
    })
    .returning({ id: tasks.id })
  const base = { projectId: item.projectId, workItemId: item.id, taskId: row!.id }
  await recordEvent(ctx, { type: 'task.created', ...base, reason: 'skip_rule' })
  await recordEvent(ctx, { type: 'task.accepted', ...base, reason: 'skip_rule', payload: { rule } })
}

/**
 * The intake step's tasks, accepted by the AI with the requester's confirmed summary as their result; the
 * timeline says so and the project's PMs are told (not asked). Guard rails still apply when the step advances.
 */
async function completeIntakeByAi(ctx: WorkCtx, item: WorkItemRow, def: WorkflowTemplateDef, step: StepStatus['step'], intake: WorkItemIntake): Promise<void> {
  // Never an approval a policy floor counts (security review of PR #101): only a person gives that one.
  const floorKeys = floorApprovalKeys(def)
  for (const t of step.tasks.filter((x) => x.role === 'PM' && !floorKeys.has(x.key))) {
    const [row] = await ctx.tx
      .insert(tasks)
      .values({
        workItemId: item.id,
        projectId: item.projectId,
        stepKey: step.key,
        templateTaskKey: t.key,
        attempt: 1,
        type: t.type,
        role: t.role,
        executor: 'ai',
        state: 'accepted',
        result: {
          text: intake.text,
          ...(t.type === 'approval' || t.type === 'review' ? { decision: 'approve' as const } : {}),
          attachmentIds: [],
          confidence: intake.confidence,
          missing: intake.missing,
        },
      })
      .returning({ id: tasks.id })
    const base = { projectId: item.projectId, workItemId: item.id, taskId: row!.id }
    await recordEvent(ctx, { type: 'task.created', ...base })
    await recordEvent(ctx, { type: 'task.accepted', ...base, payload: { byAi: true, intake: true } })
  }
  await recordEvent(ctx, {
    type: 'work_item.intake_by_ai',
    projectId: item.projectId,
    workItemId: item.id,
    taskId: null,
    payload: { step: step.key, sessionId: intake.sessionId, confirmedBy: intake.confirmedBy },
  })
  await notifyIntakeByAi(ctx, { projectId: item.projectId, workItemId: item.id, title: item.title })
}

/**
 * The step a request's triage stands for (D15): the workflow's intake step, else a first step that only holds PM or QC
 * approvals (the defect workflow's `triage`). Null: no such step (an incident's acknowledge, a release).
 */
export function triageIntakeStep(def: WorkflowTemplateDef): string | null {
  if (def.intake?.step) return def.intake.step
  const first = def.steps[0]
  if (first && first.tasks.length && first.tasks.every((t) => t.type === 'approval' && (t.role === 'PM' || t.role === 'QC'))) return first.key
  return null
}

/**
 * The intake step's tasks the triage stands for: the PM's (the triager decided as PM or admin), and a QC's only when
 * the triager is a QC of the project themself. Never an approval a policy floor counts (a data or system owner's).
 */
async function triageTaskKeys(tx: Tx, item: WorkItemRow, def: WorkflowTemplateDef, step: StepStatus['step']): Promise<string[]> {
  if (!item.triagedBy) return []
  const floorKeys = floorApprovalKeys(def)
  const roles = (await memberRoles(tx, item.projectId, item.triagedBy)) ?? []
  return step.tasks.filter((t) => !floorKeys.has(t.key) && (t.role === 'PM' || (t.role === 'QC' && roles.includes('QC')))).map((t) => t.key)
}

/**
 * The intake step's tasks in `keys`, accepted by the person who triaged the request (D15), with the request as their
 * result; the step's other tasks (a QC's, an owner's) stay open and the step waits for them. The timeline says so.
 */
async function completeIntakeByTriage(ctx: WorkCtx, item: WorkItemRow, step: StepStatus['step'], keys: string[]): Promise<void> {
  const [req] = item.requestId ? await ctx.tx.select({ number: requests.number }).from(requests).where(eq(requests.id, item.requestId)) : []
  const label = req ? `R-${req.number}` : ''
  const text = [`รับเรื่องจากการคัดแยกคำขอ ${label}`.trim(), `Accepted in request triage ${label}`.trim(), '', item.intake?.text ?? item.description].join('\n').trim()
  for (const t of step.tasks.filter((x) => keys.includes(x.key))) {
    const [row] = await ctx.tx
      .insert(tasks)
      .values({
        workItemId: item.id,
        projectId: item.projectId,
        stepKey: step.key,
        templateTaskKey: t.key,
        attempt: 1,
        type: t.type,
        role: t.role,
        executor: 'human',
        state: 'accepted',
        assigneeId: item.triagedBy,
        result: { text, ...(t.type === 'approval' || t.type === 'review' ? { decision: 'approve' as const } : {}), attachmentIds: [] },
      })
      .returning({ id: tasks.id })
    const base = { projectId: item.projectId, workItemId: item.id, taskId: row!.id }
    await recordEvent(ctx, { type: 'task.created', ...base, reason: 'triage' })
    await recordEvent(ctx, { type: 'task.accepted', ...base, reason: 'triage', payload: { triage: true, requestId: item.requestId } })
  }
  await recordEvent(ctx, {
    type: 'work_item.intake_by_triage',
    projectId: item.projectId,
    workItemId: item.id,
    taskId: null,
    payload: { step: step.key, requestId: item.requestId, triagedBy: item.triagedBy },
  })
}

async function projectAutonomy(tx: Tx, projectId: string): Promise<string> {
  const [row] = await tx.select({ autonomy: projects.autonomy }).from(projects).where(eq(projects.id, projectId))
  return row?.autonomy ?? 'propose'
}

/**
 * Creates the work item's `step_advance` proposal unless one is pending. Runs under the work item lock, which
 * every creator holds, so the check cannot race (the partial unique index backs it up).
 */
async function proposeStepAdvance(
  ctx: WorkCtx,
  item: WorkItemRow,
  fromStep: string,
  toStep: string,
  guard: GuardTrip | null = null,
): Promise<void> {
  const [pending] = await ctx.tx
    .select({ id: proposals.id })
    .from(proposals)
    .where(and(eq(proposals.workItemId, item.id), eq(proposals.kind, 'step_advance'), eq(proposals.state, 'pending')))
  if (pending) return
  await createProposal(
    { ...ctx, actorKind: 'system' },
    {
      projectId: item.projectId,
      workItemId: item.id,
      kind: 'step_advance',
      summary: '',
      reason: guard ? guardText(guard) : '',
      payload: guard
        ? { fromStep, toStep, guard: guard.reason, ...(guard.detail ? { guardDetail: guard.detail } : {}) }
        : { fromStep, toStep },
      onBehalfOf: null,
    },
  )
}

/**
 * Accepting a `step_advance` proposal (work item locked by the caller): the advance still applies only while
 * the item is active, on `fromStep`, with every task of that step accepted and `toStep` next. Returns the
 * step status to pass to applyStepAdvance, or null when the situation changed. A step held by an open
 * discussion → 409 `invalid_state` (a pending proposal stays pending until the discussion ends).
 */
export async function stepAdvanceReady(
  tx: Tx,
  item: WorkItemRow,
  fromStep: unknown,
  toStep: unknown,
): Promise<StepStatus | null> {
  if (item.state !== 'active' || item.currentStepKey !== fromStep) return null
  const status = await stepStatus(tx, item)
  if (!status.complete || !status.next) return null
  // `toStep` undefined: a direct advance to whatever step is next.
  if (toStep !== undefined && status.next.key !== toStep) return null
  if (status.openDiscussions > 0) throw invalidState()
  return status
}

/** Advances the item as checked by stepAdvanceReady and creates the next step's tasks. */
export async function applyStepAdvance(ctx: WorkCtx, item: WorkItemRow, status: StepStatus): Promise<void> {
  await advanceStep(ctx, item, status)
  await progressWorkItem(ctx, item.id)
}

/**
 * PM/admin: advances a work item whose current step is finished, without (or instead of) a proposal: the way
 * out after a step_advance proposal was rejected. Re-checked under the work item lock; 409 when not ready.
 * A pending step_advance proposal is superseded.
 */
export async function advanceWorkItem(ctx: WorkCtx, me: Me, workItemId: string): Promise<void> {
  const { tx } = ctx
  const item = await lockItem(tx, workItemId)
  await requireActiveProject(tx, item.projectId)
  if (!(await isPmOrLead(tx, me, item))) throw forbidden()
  const status = await stepAdvanceReady(tx, item, item.currentStepKey, undefined)
  if (!status) throw invalidState()
  await supersedePending(ctx, workItemId, 'step_advance')
  await applyStepAdvance(ctx, item, status)
}

/**
 * PM/admin: sends an active work item back to `stepKey`, an earlier step of its template (else 422
 * `invalid_state`; 409 when the item is no longer active), e.g. after the requester asked for changes on the
 * delivery. Under the work item lock: rejects every active task from `stepKey` on (reason `reopened`),
 * supersedes every attempt of `stepKey` and later steps (they must be done again), moves the item to
 * `stepKey`, and creates new attempts of that step's root tasks (no `dependsOn`, or only agent tasks) carrying the requester's
 * latest change request as feedback and the previous attempt's assignee as hint. Pending step_advance
 * proposals are superseded.
 */
export async function reopenWorkItem(ctx: WorkCtx, me: Me, workItemId: string, stepKey: string): Promise<void> {
  const { tx } = ctx
  const item = await lockItem(tx, workItemId)
  await requireActiveProject(tx, item.projectId)
  if (!(await isPmOrLead(tx, me, item))) throw forbidden()
  if (item.state !== 'active') throw invalidState()
  const def = await definitionOf(tx, item)
  const current = def.steps.findIndex((s) => s.key === item.currentStepKey)
  const target = def.steps.findIndex((s) => s.key === stepKey)
  // Not an earlier step: a bad request about this item's template rather than a race.
  if (current < 0 || target < 0 || target >= current) throw new HttpError(422, { error: 'invalid_state' })
  const base = { projectId: item.projectId, workItemId, taskId: null }
  // A phase item is reopened only within its own steps (from its repeated step on): its design is its work item's.
  const repeatAt = def.steps.findIndex((s) => s.repeatPerPhase)
  if (item.parentId && target < repeatAt) throw new HttpError(422, { error: 'invalid_state', reason: 'phase_item' })
  // The steps they were raised on are redone: whatever they asked is moot.
  await withdrawItemDiscussions(ctx, workItemId, 'work_item_reopened')

  const rejected = await tx
    .update(tasks)
    .set({ state: 'rejected', updatedAt: sql`now()` })
    .where(
      and(
        eq(tasks.workItemId, workItemId),
        inArray(tasks.state, [...ACTIVE_STATES]),
        // Current and later steps (from the target on, in case an earlier step still had one open).
        inArray(tasks.stepKey, def.steps.slice(target).map((s) => s.key)),
      ),
    )
    .returning({ id: tasks.id })
  rejected.sort((a, b) => a.id.localeCompare(b.id))
  await dropTaskDrafts(tx, rejected.map((r) => r.id))
  for (const r of rejected) await recordEvent(ctx, { type: 'task.rejected', ...base, taskId: r.id, reason: 'reopened' })
  await supersedePending(ctx, workItemId, 'step_advance')

  // Everything from the target step on is redone: earlier attempts no longer satisfy their step.
  await tx
    .update(tasks)
    .set({ supersededAt: sql`now()` })
    .where(
      and(
        eq(tasks.workItemId, workItemId),
        isNull(tasks.supersededAt),
        inArray(tasks.stepKey, def.steps.slice(target).map((s) => s.key)),
      ),
    )
  await tx.update(workItems).set({ currentStepKey: stepKey, sendBack: null, updatedAt: sql`now()` }).where(eq(workItems.id, workItemId))
  await recordEvent(ctx, { type: 'work_item.reopened', ...base, payload: { from: item.currentStepKey, to: stepKey } })

  const [change] = await tx
    .select({ result: tasks.result })
    .from(tasks)
    .where(
      and(
        eq(tasks.workItemId, workItemId),
        eq(tasks.role, 'REQUESTER'),
        eq(tasks.state, 'rejected'),
        sql`${tasks.result}->>'decision' = 'changes'`,
      ),
    )
    .orderBy(desc(tasks.updatedAt), desc(tasks.id))
    .limit(1)
  const comment = change?.result?.text?.trim() ? change.result.text : null
  // Development phases: a repeated step in the span is redone by its phases (the item opens none of its tasks).
  const phased = await redoPhases(ctx, item, def, target, current, 'reopened', comment)

  const step = def.steps[target]!
  // Roots, and tasks that wait only on an agent task (investigate before implement): the change request reaches
  // the people who did the work last time, while the agent task runs again beside them.
  const agentKeys = new Set(step.tasks.filter((x) => x.capability === 'agent').map((x) => x.key))
  for (const t of phased && step.repeatPerPhase ? [] : step.tasks.filter((x) => x.dependsOn.every((d) => agentKeys.has(d)))) {
    const [prev] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.workItemId, workItemId), eq(tasks.templateTaskKey, t.key)))
      .orderBy(desc(tasks.attempt))
      .limit(1)
    await createTaskAttempt(ctx, {
      workItemId,
      projectId: item.projectId,
      stepKey: step.key,
      task: t,
      attempt: (prev?.attempt ?? 0) + 1,
      feedback: comment,
      assigneeHint: prev?.assigneeId ?? null,
      // A task a person took over from the AI stays with people.
      executor: (prev?.executor as 'ai' | 'human' | undefined) ?? (t.type === 'ai' ? 'ai' : 'human'),
    })
  }
  await progressWorkItem(ctx, workItemId)
}

/**
 * D14: the locked item's finished step is on the way back to the step that sent it (`item.sendBack`): moves it to the
 * next step and, on reaching the sender, clears the send back and tells whoever sent it. False when the next step
 * lies past the sender (the send back no longer applies), so the caller advances as usual.
 */
async function returnStep(ctx: WorkCtx, item: WorkItemRow, status: StepStatus): Promise<'moved' | 'proposed' | 'not_returning'> {
  const sb = item.sendBack!
  const { def, step, next } = status
  const nextAt = def.steps.findIndex((s) => s.key === next!.key)
  const fromAt = def.steps.findIndex((s) => s.key === sb.from)
  if (fromAt < 0 || nextAt > fromAt) {
    await ctx.tx.update(workItems).set({ sendBack: null }).where(eq(workItems.id, item.id))
    return 'not_returning'
  }
  // The guard rails still hold on the way back (rework, low confidence, …): a tripped guard asks the PM, as an
  // auto-assign advance would; accepting it moves on and the item still returns (arrivedBack).
  const guard = await checkAdvanceGuards(ctx.tx, item, step, next!)
  if (guard) {
    await proposeStepAdvance(ctx, item, step.key, next!.key, guard)
    return 'proposed'
  }
  const base = { projectId: item.projectId, workItemId: item.id, taskId: null }
  await recordEvent(ctx, { type: 'work_item.step_advanced', ...base, payload: { from: step.key, to: next!.key, returning: true } })
  await ctx.tx.update(workItems).set({ currentStepKey: next!.key, updatedAt: sql`now()` }).where(eq(workItems.id, item.id))
  return 'moved'
}

/** D14: the item sent back is at the step that sent it again: the send-back ends and its sender is told. */
async function arrivedBack(ctx: WorkCtx, item: WorkItemRow, def: WorkflowTemplateDef): Promise<void> {
  const sb = item.sendBack!
  await ctx.tx.update(workItems).set({ sendBack: null, updatedAt: sql`now()` }).where(eq(workItems.id, item.id))
  await recordEvent(ctx, { type: 'work_item.returned', projectId: item.projectId, workItemId: item.id, taskId: null, payload: { from: sb.to, to: sb.from } })
  const name = def.steps.find((s) => s.key === sb.from)?.name.th ?? sb.from
  if (sb.byId) await notifyReturned(ctx, { workItemId: item.id, personId: sb.byId, fromName: name, seq: sb.at })
}

/**
 * D14, send back: from the item's current step to one of the step's `sendBackTo` steps, with a reason. Who may: a PM
 * or admin, or a staff member assigned to an active (open or in progress) task of the current step. Past the edge's
 * `maxSendBacks` only a PM or admin (403 `send_back_limit`). Under the work item lock: the current step's active tasks
 * are rejected (reason `sent_back`); every attempt of the target step and of the current step is superseded (both
 * are done again); in the steps in between, approvals and reviews are superseded (they approved the earlier content)
 * and, with `redoBetween`, every task. The target step's root tasks open with the reason as feedback; the item
 * returns to the current step once the target step is done (progressWorkItem → returnStep).
 */
export async function sendBackWorkItem(ctx: WorkCtx, me: Me, workItemId: string, input: { toStep: string; reason: string; redoBetween: boolean }): Promise<void> {
  const { tx } = ctx
  // Development phases: a phase item at its repeated step sends its work item back (its design), never itself
  // (parent_id never changes). A phase that ships on its own and went on past the step (QC, acceptance) sends itself
  // back within its own steps, even while its work item is at the same step: the work item is not touched.
  const [ref] = await tx.select().from(workItems).where(eq(workItems.id, workItemId))
  if (ref?.parentId) {
    const repeat = (await definitionOf(tx, ref)).steps.find((s) => s.repeatPerPhase)?.key
    const [parent] = await tx.select({ step: workItems.currentStepKey }).from(workItems).where(eq(workItems.id, ref.parentId))
    if (repeat && ref.currentStepKey === repeat && parent?.step === repeat) return sendBackFromPhase(ctx, me, ref.parentId, workItemId, input)
  }
  return sendBackLocked(ctx, me, await lockItem(tx, workItemId), input, false)
}

/**
 * Send back from a phase: the parent (locked first), from its repeated step, to one of that step's send-back steps. Who
 * may: as for the parent's step, or someone working an active task of the phase item. Every phase under way is held.
 */
async function sendBackFromPhase(ctx: WorkCtx, me: Me, parentId: string, childId: string, input: { toStep: string; reason: string; redoBetween: boolean }): Promise<void> {
  const { tx } = ctx
  const parent = await lockItem(tx, parentId)
  const child = await lockItem(tx, childId)
  if (child.state !== 'active' || parent.state !== 'active' || parent.currentStepKey !== child.currentStepKey) throw invalidState()
  if (!(await definitionOf(tx, child)).steps.find((s) => s.key === child.currentStepKey)?.repeatPerPhase) throw invalidState()
  let authorized = await isPmOrLead(tx, me, parent)
  if (!authorized && (await memberRoles(tx, child.projectId, me.id))) {
    const [mine] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.workItemId, child.id), eq(tasks.assigneeId, me.id), inArray(tasks.state, [...ACTIVE_STATES]), sql`${tasks.role} <> 'REQUESTER'`))
      .limit(1)
    authorized = !!mine
  }
  if (!authorized) throw forbidden()
  await recordEvent(ctx, { type: 'work_item.sent_back', projectId: child.projectId, workItemId: child.id, taskId: null, reason: input.reason, payload: { from: child.currentStepKey, to: input.toStep, parentId, phase: true } })
  await sendBackLocked(ctx, me, parent, input, true)
}

async function sendBackLocked(ctx: WorkCtx, me: Me, item: WorkItemRow, input: { toStep: string; reason: string; redoBetween: boolean }, authorized: boolean): Promise<void> {
  const { tx } = ctx
  const workItemId = item.id
  await requireActiveProject(tx, item.projectId)
  if (item.state !== 'active' || !item.currentStepKey) throw invalidState()
  const def = await definitionOf(tx, item)
  const current = def.steps.findIndex((s) => s.key === item.currentStepKey)
  const target = def.steps.findIndex((s) => s.key === input.toStep)
  const step = def.steps[current]
  if (!step || target < 0 || target >= current || !(step.sendBackTo ?? []).includes(input.toStep)) {
    throw new HttpError(422, { error: 'invalid_state', reason: 'not_a_send_back_step' })
  }
  const pm = await isPmOrLead(tx, me, item)
  if (!pm && !authorized) {
    // Staff (a project member) assigned to an active task of this step; never a requester.
    if (!(await memberRoles(tx, item.projectId, me.id))) throw forbidden()
    const [mine] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.workItemId, workItemId),
          eq(tasks.stepKey, step.key),
          eq(tasks.assigneeId, me.id),
          inArray(tasks.state, [...ACTIVE_STATES]),
          sql`${tasks.role} <> 'REQUESTER'`,
        ),
      )
      .limit(1)
    if (!mine) throw forbidden()
  }
  const used = await sendBackCount(tx, workItemId, step.key, input.toStep)
  const max = step.maxSendBacks ?? DEFAULT_MAX_SEND_BACKS
  if (used >= max && !pm) throw new HttpError(403, { error: 'forbidden', reason: 'send_back_limit', count: used })

  if (item.parentId && target < def.steps.findIndex((s) => s.repeatPerPhase)) throw new HttpError(422, { error: 'invalid_state', reason: 'phase_item' })

  const base = { projectId: item.projectId, workItemId, taskId: null }
  await withdrawItemDiscussions(ctx, workItemId, 'work_item_sent_back')
  const feedback = `ส่งกลับจากขั้น ${step.name.th} / Sent back from ${step.name.en}:\n\n${input.reason}`
  // Development phases: a repeated step in the span is redone by its phases, with the reason (none of its tasks here).
  const phased = await redoPhases(ctx, item, def, target, current, 'sent_back', feedback)
  const span = def.steps.slice(target, current + 1).map((s) => s.key)
  const rejected = await tx
    .update(tasks)
    .set({ state: 'rejected', updatedAt: sql`now()` })
    .where(and(eq(tasks.workItemId, workItemId), inArray(tasks.state, [...ACTIVE_STATES]), inArray(tasks.stepKey, span)))
    .returning({ id: tasks.id })
  rejected.sort((a, b) => a.id.localeCompare(b.id))
  await dropTaskDrafts(tx, rejected.map((r) => r.id))
  for (const r of rejected) await recordEvent(ctx, { type: 'task.rejected', ...base, taskId: r.id, reason: 'sent_back' })
  await supersedePending(ctx, workItemId, 'step_advance')

  // Done again: the target step and the step that sent it; in between, approvals and reviews (or all, redoBetween).
  const between = def.steps.slice(target + 1, current)
  const redo = new Set([def.steps[target]!.key, step.key, ...(input.redoBetween ? between.map((s) => s.key) : [])])
  const decides = input.redoBetween
    ? []
    : between.flatMap((s) => s.tasks.filter((t) => t.type === 'approval' || t.type === 'review').map((t) => t.key))
  await tx
    .update(tasks)
    .set({ supersededAt: sql`now()` })
    .where(
      and(
        eq(tasks.workItemId, workItemId),
        isNull(tasks.supersededAt),
        or(inArray(tasks.stepKey, [...redo]), decides.length ? inArray(tasks.templateTaskKey, decides) : sql`false`),
      ),
    )
  const sendBack = { from: step.key, to: input.toStep, reason: input.reason, byId: me.id, at: new Date().toISOString(), redoBetween: input.redoBetween }
  await tx.update(workItems).set({ currentStepKey: input.toStep, sendBack, updatedAt: sql`now()` }).where(eq(workItems.id, workItemId))
  await recordEvent(ctx, {
    type: 'work_item.sent_back',
    ...base,
    reason: input.reason,
    payload: { from: step.key, to: input.toStep, count: used + 1, redoBetween: input.redoBetween },
  })
  // Knowledge capture (1.48): why the work went back is a decision worth keeping.
  await captureDecision(ctx, {
    projectId: item.projectId,
    workItemId,
    sourceRef: `sendback:${step.key}>${input.toStep}:${used + 1}`,
    what: `Sent back from step "${step.name.en}" to "${def.steps[target]!.name.en}"`,
    text: input.reason,
    actorId: me.id,
  })

  const to = def.steps[target]!
  const agentKeys = new Set(to.tasks.filter((x) => x.capability === 'agent').map((x) => x.key))
  const people: string[] = []
  for (const t of phased && to.repeatPerPhase ? [] : to.tasks.filter((x) => x.dependsOn.every((d) => agentKeys.has(d)))) {
    const [prev] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.workItemId, workItemId), eq(tasks.templateTaskKey, t.key)))
      .orderBy(desc(tasks.attempt))
      .limit(1)
    if (prev?.assigneeId) people.push(prev.assigneeId)
    await createTaskAttempt(ctx, {
      workItemId,
      projectId: item.projectId,
      stepKey: to.key,
      task: t,
      attempt: (prev?.attempt ?? 0) + 1,
      feedback,
      assigneeHint: prev?.assigneeId ?? null,
      executor: (prev?.executor as 'ai' | 'human' | undefined) ?? (t.type === 'ai' ? 'ai' : 'human'),
    })
  }
  await notifySentBack(ctx, { projectId: item.projectId, workItemId, toName: to.name.th, reason: input.reason, people, count: used + 1 })
  await progressWorkItem(ctx, workItemId)
}

export async function startTask(ctx: WorkCtx, me: Me, taskId: string): Promise<void> {
  const { task } = await lockTask(ctx.tx, taskId)
  await requireActiveProject(ctx.tx, task.projectId)
  await requireCanActOn(ctx.tx, me, task)
  if (task.state !== 'open') throw invalidState()
  await ctx.tx.update(tasks).set({ state: 'in_progress', updatedAt: sql`now()` }).where(eq(tasks.id, taskId))
  await recordEvent(ctx, { type: 'task.started', projectId: task.projectId, workItemId: task.workItemId, taskId })
}

/**
 * D14: where a review/approval task's "changes" sends the item back, or null to redo work in the same step. A deciding
 * task with work before it in its own step, directly or through other decisions, redoes in place (a code review
 * reopens the code change; a design approval after a feasibility review stays in the design step). With only
 * decisions or nothing before it, the changes are about an earlier step's work: the closest `sendBackTo` step.
 * A phase's own item cannot go back before the repeated step, so it keeps redoing in place.
 */
function reviewSendBackStep(def: WorkflowTemplateDef, stepKey: string, taskKey: string, isPhase: boolean): string | null {
  const at = def.steps.findIndex((s) => s.key === stepKey)
  const step = def.steps[at]
  const decides = (t: Pick<TemplateTask, 'type'> | undefined) => t?.type === 'review' || t?.type === 'approval'
  const byKey = new Map(step?.tasks.map((t) => [t.key, t]))
  if (!step || !decides(byKey.get(taskKey))) return null
  const before = new Set(byKey.get(taskKey)!.dependsOn)
  for (const key of before) {
    if (!decides(byKey.get(key))) return null
    for (const dep of byKey.get(key)!.dependsOn) before.add(dep)
  }
  const from = isPhase ? def.steps.findIndex((s) => s.repeatPerPhase) : 0
  return def.steps.slice(Math.max(from, 0), at).findLast((s) => step.sendBackTo?.includes(s.key))?.key ?? null
}

/** Where an applied runner's result came from (1.50.0): the agent task, its run, the apply draft and who asked the runner. */
export type RunnerResultVia = { agentTaskId: string; runId: string | null; applyId?: string | null; startedBy?: string | null }

/**
 * `via`: the submit applies a runner's result (1.50.0, "ใช้ผลนี้กับงาน"): recorded on `task.accepted` (reason
 * `runner_result`, the agent task, run and apply) so the timeline says where the result came from.
 */
export async function submitTask(
  ctx: WorkCtx,
  me: Me,
  taskId: string,
  result: TaskResult,
  via?: RunnerResultVia,
  /** Task views (D1): the language the text composed from `result.data` is written in. */
  lang: ViewLang = 'th',
  /** Task views phase D (D9): ทำได้ดี / ขอบคุณทีม given with an approval (ignored otherwise). */
  kudos?: KudosInput,
  /**
   * What happens to the files in the person's own draft, which go when the task is submitted. `page`: the task page sends
   * every file it shows, so one it left out is 409 `draft_changed`. Any other caller brings its own result, so a file
   * or an AI's waiting result there is 409 `draft_changed` too, unless `drop` (the ids the person agreed to lose) has it.
   */
  draft: 'page' | { drop: readonly string[] } = { drop: [] },
): Promise<void> {
  const { tx } = ctx
  const { item, task } = await lockTask(tx, taskId)
  const { asRequester } = await requireCanActOn(tx, me, task)
  if (task.state !== 'open' && task.state !== 'in_progress') throw invalidState()
  const decides = task.type === 'review' || task.type === 'approval'
  // An OWNER task is a policy floor (D5): only a system owner who did not drive the item completes it.
  if (task.role === 'OWNER') requireOwnerApprover(item, await memberRoles(tx, task.projectId, me.id), me.id)
  if (decides) {
    if (!result.decision) throw decisionRequired()
    // The person's own words, not the text composed from a reason chip: asking for changes says what to change.
    if (result.decision === 'changes' && !result.text.trim()) throw commentRequired()
  }
  // 1.89.0: the workspace hand-off (core only, never a client) brings the SRS as the text and the requirements as data.
  if (result.workspace) result = await workspaceResult(tx, item, task, result)
  else if (result.data) result = await withViewText(tx, item, task, result, lang, await myDraftData(tx, taskId, me.id))
  if (decides && result.decision === 'approve') await requireNoBlockingDefects(tx, item, task)
  const base = { projectId: task.projectId, workItemId: task.workItemId, taskId }
  // confidence / missing are the AI drafter's own note; a person's submission never carries them.
  const { confidence: _confidence, missing: _missing, ...submitted } = result
  result = { ...submitted, attachmentIds: [...new Set(result.attachmentIds)] }
  if (draft !== 'page') await requireDraftDropped(tx, taskId, me.id, draft.drop)
  else if ((await unseenDraftFiles(tx, taskId, me.id, result.attachmentIds)).length) throw draftChanged()
  // A requester may only attach files they uploaded themselves, never other project files.
  const fromDraft = await linkAttachments(tx, task, result.attachmentIds, me, asRequester)

  if (via && decides) throw invalidState('approval_not_applicable')
  // 1.67.0: a code change across repositories is done only when every repository it needs has its merge request, or a
  // person said (with the reason) that it needs no change (repo-plan.ts `blockingRepos`).
  if (!decides) {
    const waiting = await reposBlockingCode(tx, item, task)
    if (waiting.length) throw new HttpError(409, { error: 'invalid_state', reason: 'repos_pending', repos: waiting })
  }
  if (!decides || result.decision === 'approve') {
    const heads = await reviewedHeads(tx, item, task)
    await acceptTask(ctx, item, task, result, via ? { reason: 'runner_result', payload: { ...heads, ...via } } : { payload: heads })
    // 1.117.11: only now, with the submit, do files from the draft become project knowledge.
    for (const f of fromDraft) await addAttachmentEntry(ctx, f, f.extractedText)
    // ทำได้ดี / ขอบคุณทีม go with a person's approval only (never a runner's), stored apart from the result.
    if (kudos && decides && !via) {
      const def = await taskDefinition(tx, task, item)
      await recordKudos(ctx, me, task, def, kudos)
    }
  } else {
    const comment = result.text
    await tx.update(tasks).set({ state: 'rejected', result, updatedAt: sql`now()` }).where(eq(tasks.id, taskId))
    await recordEvent(ctx, { type: 'task.rejected', ...base, reason: comment })

    const def = await definitionOf(tx, item)
    const step = def.steps.find((s) => s.key === task.stepKey)
    const templateTask = step?.tasks.find((t) => t.key === task.templateTaskKey)
    // D14: a review/approval that asks for changes on the step's work as a whole sends the item back to the earlier
    // step (with its comment as the reason); the review is tried afresh once the item returns. When work of its own step
    // comes before it, what it depends on is redone here instead (below, as before).
    const backTo = item.currentStepKey === task.stepKey ? reviewSendBackStep(def, task.stepKey, task.templateTaskKey, !!item.parentId) : null
    if (backTo) {
      await dropTaskDrafts(tx, [taskId])
      await sendBackLocked(ctx, me, item, { toStep: backTo, reason: comment, redoBetween: false }, true)
      return
    }
    if (task.role === 'REQUESTER') {
      await notifyChangesRequested(ctx, { projectId: task.projectId, workItemId: task.workItemId, taskId, comment })
    }
    for (const depKey of templateTask?.dependsOn ?? []) {
      const depDef = step!.tasks.find((t) => t.key === depKey)!
      const [prev] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.workItemId, task.workItemId), eq(tasks.templateTaskKey, depKey)))
        .orderBy(desc(tasks.attempt))
        .limit(1)
      // D10: changes on a code review take the merge request's open review comments along (they are then sent).
      const comments = depDef.capability === 'code-change' ? await openReviewComments(tx, task.workItemId) : []
      const newId = await createTaskAttempt(ctx, {
        workItemId: task.workItemId,
        projectId: task.projectId,
        stepKey: task.stepKey,
        task: depDef,
        attempt: (prev?.attempt ?? 0) + 1,
        feedback: comments.length ? `${comment}\n\n${commentsFeedback(comments)}` : comment,
        assigneeHint: prev?.assigneeId ?? null,
        executor: (prev?.executor as 'ai' | 'human' | undefined) ?? (depDef.type === 'ai' ? 'ai' : 'human'),
      })
      if (comments.length) await markSent(tx, comments.map((c) => c.id), newId, me.id)
    }
  }
  // The draft is sent (D12): every person's draft of this task goes, the task is no longer theirs to work on.
  await dropTaskDrafts(tx, [taskId])
  await progressWorkItem(ctx, task.workItemId)
}

/**
 * Task views D1: a result with a view's fields gets its text written from them (then the person's own text), and a
 * testing view's rows are also kept as `cases`. The fields must belong to a view that fits the task (422 otherwise).
 */
/** The longest result text stored (a person's submit is refused over it; an AI draft is cut). */
const RESULT_MAX = 50000

/** The workspace hand-off's result: its data only when the task's form takes it, the text within the result limit. */
async function workspaceResult(tx: Tx, item: WorkItemRow, task: TaskRow, result: TaskResult): Promise<TaskResult> {
  const def = task.templateId ? await templateById(tx, task.templateId) : await definitionOf(tx, item)
  const tt = def ? findTemplateTask(def, task.stepKey, task.templateTaskKey) : undefined
  // 1.90.3: or the workspace turned on for this template task (an item on an older workflow version).
  if (!tt || !workspaceKindOf(def, task.stepKey, task.templateTaskKey, (await boundWorkspaces(tx, [item.id])).get(item.id))) throw new HttpError(422, { error: 'view_mismatch' })
  if (result.text.length > RESULT_MAX) throw new HttpError(422, { error: 'result_too_long' })
  const { data, ...rest } = result
  return data && !viewMisfit(tt, data.view) ? { ...rest, data } : rest
}

async function withViewText(tx: Tx, item: WorkItemRow, task: TaskRow, result: TaskResult, lang: ViewLang, previous: TaskViewData | null): Promise<TaskResult> {
  const data = result.data!
  const def = task.templateId ? await templateById(tx, task.templateId) : await definitionOf(tx, item)
  const found = def ? findTemplateTask(def, task.stepKey, task.templateTaskKey) : undefined
  // A task keeps the type it was opened with, also when its library step has changed since.
  const tt = found && { ...found, type: task.type as TemplateTask['type'] }
  if (!tt || viewMisfit(tt, data.view)) throw new HttpError(422, { error: 'view_mismatch' })
  // Evidence only from this result's files and the defects found testing this item (task views phase C).
  const wantsDefects = data.view === 'verify' && data.cases.some((c) => c.defects?.length)
  const defectIds = wantsDefects ? (await foundDefects(tx, item.id)).map((d) => d.workItemId) : []
  // A runbook's tick and rollback times are stamped here against the person's saved draft, not taken from the browser.
  const clean = cleanViewData(data, { attachmentIds: result.attachmentIds ?? [], defectIds, previous })
  const text = composeResultText(clean, result.text, lang, result.decision)
  if (text.length > RESULT_MAX) throw new HttpError(422, { error: 'result_too_long' })
  return { ...result, data: clean, text, ...(clean.view === 'verify' ? { cases: clean.cases } : {}) }
}

/**
 * A person's approval of a code review records the commits it approved (`heads`: open merge request id → head commit):
 * a release merge (gate.ts) needs the merge requests to still be at those commits (security review of PR #113).
 */
async function reviewedHeads(tx: Tx, item: WorkItemRow, task: TaskRow): Promise<Record<string, unknown> | undefined> {
  if (task.type !== 'review') return undefined
  const def = await definitionOf(tx, item)
  const step = def.steps.find((s) => s.key === task.stepKey)
  const codeKeys = new Set(step?.tasks.filter((t) => t.capability === 'code-change').map((t) => t.key) ?? [])
  const reviewsCode = step?.tasks.find((t) => t.key === task.templateTaskKey)?.dependsOn.some((k) => codeKeys.has(k))
  if (!reviewsCode) return undefined
  const open = await tx
    .select({ id: mergeRequests.id, headSha: mergeRequests.headSha })
    .from(mergeRequests)
    .where(and(eq(mergeRequests.workItemId, item.id), eq(mergeRequests.state, 'opened')))
  return { heads: Object.fromEntries(open.filter((m) => m.headSha).map((m) => [m.id, m.headSha])) }
}

/**
 * D9: an approval the template holds for blocking defects (`heldByBlockingDefects`, e.g. approve-release) is refused
 * (409 `blocking_defects`) while a defect found testing this item is still active and blocker / critical or marked
 * as blocking the release. Asking for changes stays possible.
 */
async function requireNoBlockingDefects(tx: Tx, item: WorkItemRow, task: TaskRow): Promise<void> {
  const def = await definitionOf(tx, item)
  const held = def.steps.find((s) => s.key === task.stepKey)?.tasks.find((t) => t.key === task.templateTaskKey)?.heldByBlockingDefects
  if (!held) return
  const count = await blockingDefectCount(tx, item.id)
  if (count > 0) throw new HttpError(409, { error: 'invalid_state', reason: 'blocking_defects', count })
}

/**
 * The task (locked with its work item) is accepted with `result`: the row, a `task.accepted` event (with
 * `reason` / `payload` when given) and the knowledge it yields. The caller runs progressWorkItem.
 */
async function acceptTask(
  ctx: WorkCtx,
  item: WorkItemRow,
  task: TaskRow,
  result: TaskResult,
  ev: { reason?: string; payload?: Record<string, unknown>; noKnowledge?: boolean } = {},
): Promise<void> {
  await ctx.tx.update(tasks).set({ state: 'accepted', result, updatedAt: sql`now()` }).where(eq(tasks.id, task.id))
  await dropTaskDrafts(ctx.tx, [task.id])
  await recordEvent(ctx, {
    type: 'task.accepted',
    projectId: task.projectId,
    workItemId: task.workItemId,
    taskId: task.id,
    reason: ev.reason ?? null,
    payload: ev.payload,
  })
  if (!ev.noKnowledge) {
    await recordAcceptedKnowledge(ctx, item, task, result)
    // Knowledge capture (1.48): a task the workflow marks `capture` drafts project knowledge (batched, a little later).
    const def = await definitionOf(ctx.tx, item)
    const templateTask = def.steps.find((s) => s.key === task.stepKey)?.tasks.find((t) => t.key === task.templateTaskKey)
    await captureOnAccept(ctx, task, templateTask)
  }
}

/**
 * Accepts a task on the system's behalf (GitLab effects; the context's actor is `{ id: null, kind: 'system' }`)
 * through the same internals as a person's approving submit, then advances the work item as usual (open
 * discussions hold the step, auto-assign guard rails and `propose` proposals apply). No-op (false) unless the
 * item is active, the task belongs to its current step and is still active (not accepted, rejected or
 * superseded): a person's earlier decision wins.
 */
export async function acceptTaskAsSystem(
  ctx: WorkCtx,
  taskId: string,
  result: TaskResult,
  ev: { reason: string; payload?: Record<string, unknown> },
): Promise<boolean> {
  const { item, task } = await lockTask(ctx.tx, taskId)
  if (item.state !== 'active' || task.stepKey !== item.currentStepKey || task.supersededAt || !isActive(task.state)) return false
  const decides = task.type === 'review' || task.type === 'approval'
  if (decides && result.decision !== 'approve') throw new Error('acceptTaskAsSystem: a deciding task needs decision approve')
  await acceptTask(ctx, item, task, result, ev)
  await progressWorkItem(ctx, task.workItemId)
  return true
}

/**
 * An `auto-assign` project's automatic apply of a runner's result (1.50.0): accepts a person's task of the current
 * step with `result` on the system's behalf, linking the runner's files of the work item (`attachmentIds`, not yet on
 * another task). Only a plain `human` task that is still active, not REQUESTER or OWNER, and still exactly as it was
 * when the apply was scheduled (`expect`: same assignee, same state, no change since); the caller has checked floors
 * and gates. Returns false (nothing changed) when the task is no longer there to take it.
 */
/**
 * 1.67.0: the repositories (paths) a code-change task waits for before it may be done: across repositories, each one
 * the work needs without its merge request or a person's "no change" (repo-plan.ts `blockingRepos`). Empty for any
 * other task.
 */
export async function reposBlockingCode(tx: Tx, item: WorkItemRow, task: TaskRow): Promise<string[]> {
  const capability = (await taskDefinition(tx, task, item))?.steps.find((st) => st.key === task.stepKey)?.tasks.find((t) => t.key === task.templateTaskKey)?.capability
  if (capability !== 'code-change') return []
  return (await blockingRepos(tx, item.id)).map((r) => r.path)
}

export async function acceptRunnerResultAsSystem(
  ctx: WorkCtx,
  taskId: string,
  result: TaskResult,
  via: RunnerResultVia,
  expect: { assigneeId: string | null; state: string; updatedAt: string },
): Promise<boolean> {
  const { tx } = ctx
  const { item, task } = await lockTask(tx, taskId)
  if (item.state !== 'active' || task.stepKey !== item.currentStepKey || task.supersededAt || !isActive(task.state)) return false
  if (task.type !== 'human' || task.executor !== 'human' || task.role === 'REQUESTER' || task.role === 'OWNER') return false
  if (task.assigneeId !== expect.assigneeId || task.state !== expect.state || task.updatedAt.toISOString() !== expect.updatedAt) return false
  // The same rule as a person's submit (security review M3): a code change is not done while a repository waits.
  if ((await reposBlockingCode(tx, item, task)).length) return false
  // The assignee has files or an AI's result waiting in their draft: theirs to decide, never dropped by the system.
  if (task.assigneeId && (await waitingDraft(tx, taskId, task.assigneeId))) return false
  const ids = [...new Set(result.attachmentIds)]
  if (ids.length) {
    const rows = await tx
      .select({ id: attachments.id })
      .from(attachments)
      .where(
        and(
          inArray(attachments.id, ids),
          eq(attachments.projectId, task.projectId),
          eq(attachments.workItemId, task.workItemId),
          or(isNull(attachments.taskId), eq(attachments.taskId, task.id)),
        ),
      )
      .for('update')
    if (rows.length !== ids.length) return false
    await tx.update(attachments).set({ taskId: task.id }).where(inArray(attachments.id, ids))
  }
  await acceptTask(ctx, item, task, { ...result, attachmentIds: ids }, { reason: 'runner_result', payload: { ...via, auto: true } })
  await progressWorkItem(ctx, task.workItemId)
  return true
}

/**
 * Links attachments to the task. Allowed: files of the task's project (for a requester, only ones they
 * uploaded), and project-less files the submitter uploaded in their own personal/intake conversation (a
 * requester's samples), which join the task's project. Anything else → 404 (never confirms other projects' or
 * people's ids). A file already linked to another task, or on another work item → 409 `invalid_state`,
 * so a submit never moves files off other tasks. Project-level files join the task's work item. A file of the
 * submitter's own unsent draft of this task stops being a draft (another person's is 404); those rows are returned.
 */
async function linkAttachments(tx: Tx, task: TaskRow, ids: string[], me: Me, asRequester: boolean): Promise<(typeof attachments.$inferSelect)[]> {
  if (!ids.length) return []
  const ownChatFile = and(
    isNull(attachments.projectId),
    eq(attachments.uploadedBy, me.id),
    inArray(
      attachments.conversationId,
      tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.ownerId, me.id)),
    ),
  )
  const rows = await tx
    .select({ id: attachments.id, taskId: attachments.taskId, workItemId: attachments.workItemId })
    .from(attachments)
    .where(
      and(
        inArray(attachments.id, ids),
        or(notTaskDraftFile(), and(eq(attachments.uploadedBy, me.id), eq(attachments.taskId, task.id))),
        or(
          and(eq(attachments.projectId, task.projectId), asRequester ? eq(attachments.uploadedBy, me.id) : undefined),
          ownChatFile,
        ),
      ),
    )
    .orderBy(asc(attachments.id))
    .for('update')
  if (rows.length !== ids.length) throw notFound()
  const foreign = (r: (typeof rows)[number]) =>
    (r.taskId !== null && r.taskId !== task.id) || (r.workItemId !== null && r.workItemId !== task.workItemId)
  if (rows.some(foreign)) throw invalidState()
  await tx
    .update(attachments)
    .set({ projectId: task.projectId, taskId: task.id, workItemId: task.workItemId })
    .where(inArray(attachments.id, ids))
  return tx.update(attachments).set({ draft: false }).where(and(inArray(attachments.id, ids), taskDraftFile())).returning()
}

/**
 * Knowledge from accepted work (system writes, no permission checks: the submitter's rights were checked).
 * Call after the task row is `accepted` with `result` (submitTask, and the AI runner's submitAiResult).
 * - An `ai` / `human` task with result text → a `progress` entry; `draft` when the AI did the work.
 * - An approving `review` / `approval` → a confirmed `document` entry for each task it depends on
 *   (latest accepted attempt), and that task's draft progress entries become confirmed.
 */
export async function recordAcceptedKnowledge(ctx: WorkCtx, item: WorkItemRow, task: TaskRow, result: TaskResult): Promise<void> {
  const { tx } = ctx
  const def = await definitionOf(tx, item)
  const step = def.steps.find((s) => s.key === task.stepKey)
  const templateTask = step?.tasks.find((t) => t.key === task.templateTaskKey)
  if (!step || !templateTask) return
  // Work accepted in the Dev step (e.g. QC's draft test cases) refreshes the work item's GitLab issues.
  if (step.tasks.some((t) => t.capability === 'code-change')) await queueIssueSync(ctx, item.id, { withIssues: true })
  // A sensitive defect's follow-up notes (triage, fix, retest) may repeat the report's data: never AI material.
  const sensitive = (await sensitiveDefectIds(tx, [item.id])).has(item.id)
  const entry = (sourceTask: TaskRow, title: string, body: string) =>
    ({
      scope: 'work_item',
      projectId: sourceTask.projectId,
      workItemId: sourceTask.workItemId,
      title,
      body,
      noAi: sensitive,
      sourceKind: 'task',
      sourceRef: sourceTask.id,
    }) as const

  if (task.type === 'ai' || task.type === 'human') {
    if (!result.text.trim()) return
    await createEntry(ctx, null, {
      ...entry(task, templateTask.title.th, result.text),
      type: 'progress',
      status: task.executor === 'ai' ? 'draft' : 'confirmed',
    })
    return
  }
  if (result.decision !== 'approve') return
  for (const depKey of templateTask.dependsOn) {
    const depDef = step.tasks.find((t) => t.key === depKey)
    const [dep] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.workItemId, task.workItemId), eq(tasks.templateTaskKey, depKey), eq(tasks.state, 'accepted')))
      .orderBy(desc(tasks.attempt))
      .limit(1)
    if (!dep || !depDef) continue
    const text = (dep.result as TaskResult | null)?.text ?? ''
    if (text.trim()) {
      await createEntry(ctx, null, { ...entry(dep, depDef.title.th, text), type: 'document', status: 'confirmed' })
    }
    const drafts = await tx
      .select({ id: knowledgeEntries.id })
      .from(knowledgeEntries)
      .where(
        and(
          eq(knowledgeEntries.sourceKind, 'task'),
          eq(knowledgeEntries.sourceRef, dep.id),
          eq(knowledgeEntries.type, 'progress'),
          eq(knowledgeEntries.status, 'draft'),
          isNull(knowledgeEntries.supersededAt),
        ),
      )
      .orderBy(asc(knowledgeEntries.id))
      // Locked, and the filter is re-checked after any wait: a draft a person edited or confirmed
      // meanwhile is no longer a current draft and is skipped instead of failing the approval.
      .for('update')
    for (const d of drafts) await confirmEntry(ctx, null, d.id)
  }
}

export async function assignTask(ctx: WorkCtx, me: Me, taskId: string, personId: string): Promise<void> {
  const { tx } = ctx
  const { item, task } = await lockTask(tx, taskId)
  await requireActiveProject(tx, task.projectId)
  if (!(await isPmOrLead(tx, me, item))) throw forbidden()
  if (!isActive(task.state)) throw invalidState()
  // A REQUESTER task may also go (back) to the work item's requester, who is usually not a member.
  const toRequester = task.role === 'REQUESTER' && personId === item.requesterId
  const roles = toRequester ? null : await memberRoles(tx, task.projectId, personId)
  if (!toRequester && !roles) throw notMember()
  if (task.role === 'OWNER') requireOwnerApprover(item, roles, personId)
  const takeover = task.executor === 'ai'
  await tx
    .update(tasks)
    .set({
      assigneeId: personId,
      proposedAssigneeId: null,
      state: task.state === 'proposed' ? 'open' : task.state,
      executor: 'human',
      updatedAt: sql`now()`,
    })
    .where(eq(tasks.id, taskId))
  // The person it was taken from loses their unsent work on it.
  await dropTaskDrafts(tx, [taskId], personId)
  // 1.117.11: a hand-back link of the previous assignee stops at once.
  if (task.assigneeId !== personId) await revokeTaskOutsideLinks(ctx, taskId, 'reassigned', me.id)
  await recordEvent(ctx, {
    type: 'task.assigned',
    projectId: task.projectId,
    workItemId: task.workItemId,
    taskId,
    payload: takeover ? { assigneeId: personId, takeover: true } : { assigneeId: personId },
  })
  await notifyManualAssignment(ctx, item, task, personId)
}

export async function confirmTask(ctx: WorkCtx, me: Me, taskId: string): Promise<void> {
  const { tx } = ctx
  const { item, task } = await lockTask(tx, taskId)
  await requireActiveProject(tx, task.projectId)
  if (!(await isPmOrLead(tx, me, item))) throw forbidden()
  if (task.state !== 'proposed' || !task.proposedAssigneeId) throw invalidState()
  const assigneeId = task.proposedAssigneeId
  if (!(await memberRoles(tx, task.projectId, assigneeId))) throw notMember()
  await tx
    .update(tasks)
    .set({ assigneeId, proposedAssigneeId: null, state: 'open', updatedAt: sql`now()` })
    .where(eq(tasks.id, taskId))
  await recordEvent(ctx, {
    type: 'task.assigned',
    projectId: task.projectId,
    workItemId: task.workItemId,
    taskId,
    payload: { assigneeId },
  })
  await notifyManualAssignment(ctx, item, task, assigneeId)
}

/** A PM's own decision to give a task to `personId`: they are told, unless they did it to themselves. */
async function notifyManualAssignment(ctx: WorkCtx, item: WorkItemRow, task: TaskRow, personId: string): Promise<void> {
  if (personId === ctx.actorId) return
  const def = await definitionOf(ctx.tx, item)
  const taskTitle = def.steps.flatMap((s) => s.tasks).find((t) => t.key === task.templateTaskKey)?.title.th ?? ''
  await notifyTaskAssigned(ctx, {
    taskId: task.id,
    workItemId: task.workItemId,
    role: task.role,
    personId,
    taskTitle,
  })
}

/**
 * Called when `personId` leaves the project (after the membership row is deleted, same transaction), or with
 * `roles` when they lose those roles (after the membership row is updated):
 * every active task they hold or are proposed for becomes unassigned `open`, so it lands in the PM's
 * confirmations — except REQUESTER tasks they hold as the work item's requester.
 *
 * Locks the project, then every active work item of the project (not only the ones holding this
 * person's tasks), then reads the tasks. A concurrent progress/assign holds a work item lock while it
 * picks an assignee from a membership snapshot that may still include this person; waiting for all
 * item locks means such a task is committed, and therefore visible, before we look for it. New items
 * cannot appear meanwhile because createWorkItem takes the project lock in share mode.
 */
export async function unassignMemberTasks(
  ctx: WorkCtx,
  projectId: string,
  personId: string,
  /** Role removal: only tasks with one of these roles (reason `role_removed`). Omitted: member removal. */
  roles?: string[],
): Promise<void> {
  if (roles && roles.length === 0) return
  const { tx } = ctx
  await lockProject(tx, projectId)
  await tx
    .select({ id: workItems.id })
    .from(workItems)
    .where(and(eq(workItems.projectId, projectId), eq(workItems.state, 'active')))
    .orderBy(asc(workItems.id))
    .for('no key update')
  const cleared = await tx
    .update(tasks)
    .set({ assigneeId: null, proposedAssigneeId: null, state: 'open', updatedAt: sql`now()` })
    .where(
      and(
        eq(tasks.projectId, projectId),
        inArray(tasks.state, [...ACTIVE_STATES]),
        or(eq(tasks.assigneeId, personId), eq(tasks.proposedAssigneeId, personId)),
        roles ? inArray(tasks.role, roles) : undefined,
        // The work item's requester keeps their requester tasks: those never depended on membership.
        sql`not (${tasks.role} = 'REQUESTER' and ${tasks.assigneeId} is not distinct from (select w.requester_id from work_items w where w.id = ${tasks.workItemId}))`,
      ),
    )
    .returning({ id: tasks.id, workItemId: tasks.workItemId })
  await dropTaskDrafts(tx, cleared.map((t) => t.id))
  cleared.sort((a, b) => (a.workItemId + a.id).localeCompare(b.workItemId + b.id))
  for (const t of cleared) {
    await recordEvent(ctx, {
      type: 'task.unassigned',
      projectId,
      workItemId: t.workItemId,
      taskId: t.id,
      reason: roles ? 'role_removed' : 'member_removed',
      payload: roles ? { personId, roles } : { personId },
    })
  }
  // Security review of #212, L1: no longer a member, no longer on any team of the project's tasks (a later re-add
  // brings none of them back). Role removal keeps them: a teammate needs membership, not a role.
  if (!roles) {
    await tx
      .update(taskTeammates)
      .set({ removedAt: sql`now()`, removedReason: 'project', updatedAt: sql`now()` })
      .where(and(eq(taskTeammates.personId, personId), isNull(taskTeammates.removedAt), inArray(taskTeammates.teamId, tx.select({ id: taskTeams.id }).from(taskTeams).where(eq(taskTeams.projectId, projectId)))))
  }
}

export async function cancelWorkItem(ctx: WorkCtx, me: Me, workItemId: string): Promise<void> {
  const { tx } = ctx
  const item = await lockItem(tx, workItemId)
  await requireActiveProject(tx, item.projectId)
  // A phase item is cancelled as a phase of its work item (a planner, with a reason, recorded there): phases.ts.
  if (item.parentId) throw invalidState('phase_item')
  const ownerStillMember = item.ownerId === me.id && (await memberRoles(tx, item.projectId, me.id)) !== null
  if (!ownerStillMember && !(await isPmOrAdmin(tx, me, item.projectId))) throw forbidden()
  if (item.state !== 'active') throw invalidState()
  await withdrawItemDiscussions(ctx, workItemId, 'work_item_cancelled')
  // 1.110.0: a runner still working one of its tasks stops first (nothing more is pushed to the branch it will delete).
  await stopItemRuns(ctx, workItemId, 'work_item_cancelled')

  const rejected = await tx
    .update(tasks)
    .set({ state: 'rejected', updatedAt: sql`now()` })
    .where(and(eq(tasks.workItemId, workItemId), inArray(tasks.state, [...ACTIVE_STATES])))
    .returning({ id: tasks.id })
  await dropTaskDrafts(tx, rejected.map((r) => r.id))
  for (const r of rejected) {
    await recordEvent(ctx, {
      type: 'task.rejected',
      projectId: item.projectId,
      workItemId,
      taskId: r.id,
      reason: 'work_item_cancelled',
    })
  }
  await tx.update(workItems).set({ state: 'cancelled', updatedAt: sql`now()` }).where(eq(workItems.id, workItemId))
  await recordEvent(ctx, { type: 'work_item.cancelled', projectId: item.projectId, workItemId, taskId: null })
  // Development phases: an item's phases go with it.
  await cancelPhases(ctx, item)
  // 1.110.0: after commit, its open merge requests (and its phases') are closed and Yoda's branches deleted (work-cleanup).
  await queueCleanup(ctx, workItemId)
  await notifyRequestEnded(ctx, item, 'cancelled')
  // Nothing left to decide for a cancelled item (work item lock held, so proposals are locked after it).
  await supersedePending(ctx, workItemId)
}

/**
 * Edits an active item: the target date (the PM, the stream lead, or the owner while still a member), its stream
 * (D1), its feature flag and "breaking" (§4.4, D7). Each change records its event; unchanged fields do nothing.
 */
export async function patchWorkItem(ctx: WorkCtx, me: Me, workItemId: string, patch: WorkItemPatch): Promise<void> {
  const { tx } = ctx
  if (patch.targetDate === undefined && patch.streamId === undefined && patch.featureFlag === undefined && patch.breaking === undefined) throw emptyPatch()
  const item = await lockItem(tx, workItemId)
  await requireActiveProject(tx, item.projectId)
  const roles = await memberRoles(tx, item.projectId, me.id)
  const ownerStillMember = item.ownerId === me.id && roles !== null
  const pmOrLead = await isPmOrLead(tx, me, item)
  if (item.state !== 'active') throw invalidState()

  if (patch.targetDate !== undefined && patch.targetDate !== item.targetDate) {
    if (!ownerStillMember && !pmOrLead) throw forbidden()
    await tx.update(workItems).set({ targetDate: patch.targetDate, updatedAt: sql`now()` }).where(eq(workItems.id, workItemId))
    await recordEvent(ctx, {
      type: 'work_item.target_date_changed',
      projectId: item.projectId,
      workItemId,
      taskId: null,
      payload: { from: item.targetDate, to: patch.targetDate },
    })
  }

  // D1: into or out of a stream of the same project. The PM, or a lead of both the stream it leaves and the one it joins.
  if (patch.streamId !== undefined && patch.streamId !== item.streamId) {
    if (patch.streamId) {
      const [target] = await tx.select({ projectId: streams.projectId }).from(streams).where(eq(streams.id, patch.streamId))
      if (!target || target.projectId !== item.projectId) throw new HttpError(422, { error: 'invalid_state', reason: 'stream_not_in_project' })
    }
    const pm = await isPmOrAdmin(tx, me, item.projectId)
    const leadsFrom = !item.streamId || (await isStreamLead(tx, me, item))
    const leadsTo = !patch.streamId || (await isStreamLead(tx, me, { projectId: item.projectId, streamId: patch.streamId }))
    if (!pm && !(leadsFrom && leadsTo && (item.streamId || patch.streamId))) throw forbidden()
    await tx.update(workItems).set({ streamId: patch.streamId, updatedAt: sql`now()` }).where(eq(workItems.id, workItemId))
    await recordEvent(ctx, { type: 'work_item.stream_changed', projectId: item.projectId, workItemId, taskId: null, payload: { from: item.streamId, to: patch.streamId } })
  }

  // §4.4 / D7: the feature flag and "breaking": the PM or lead, the owner, or a DEV of the project.
  const flagChanged = patch.featureFlag !== undefined && patch.featureFlag !== item.featureFlag
  const breakingChanged = patch.breaking !== undefined && patch.breaking !== item.breaking
  if (flagChanged || breakingChanged) {
    if (!pmOrLead && !ownerStillMember && !roles?.includes('DEV')) throw forbidden()
    await tx
      .update(workItems)
      .set({ ...(flagChanged ? { featureFlag: patch.featureFlag } : {}), ...(breakingChanged ? { breaking: patch.breaking } : {}), updatedAt: sql`now()` })
      .where(eq(workItems.id, workItemId))
    await recordEvent(ctx, {
      type: 'work_item.flags_changed',
      projectId: item.projectId,
      workItemId,
      taskId: null,
      payload: { ...(flagChanged ? { featureFlag: { from: item.featureFlag, to: patch.featureFlag } } : {}), ...(breakingChanged ? { breaking: patch.breaking } : {}) },
    })
  }
}

/** The AI runner may still act on the task: open, unassigned and executed by the AI. */
export const awaitingAi = (task: TaskRow) => task.state === 'open' && task.assigneeId === null && task.executor === 'ai'

/**
 * Stores an AI draft as the task's result (actor kind `ai`). No-op when the task was taken over, cancelled or
 * already finished meanwhile. Records `ai.drafted` then `task.accepted`, a draft progress entry, then advances
 * the work item so the next (human) task appears.
 */
export async function submitAiResult(
  ctx: WorkCtx,
  taskId: string,
  text: string,
  meta: { model: string; overBudget?: boolean; confidence?: 'high' | 'low'; missing?: string[]; view?: unknown },
): Promise<boolean> {
  const { item, task } = await lockTask(ctx.tx, taskId)
  if (item.state !== 'active' || !awaitingAi(task)) return false
  // §7.3: the drafter's view fields are kept only when they validate as the view this task produces (else text only).
  // With them, the stored text is composed from the fields like a person's submit, so later steps read what the form
  // holds; over the result limit, the fields are dropped and the draft stays text only.
  const def = meta.view === undefined ? null : await taskDefinition(ctx.tx, task, item)
  let data = meta.view === undefined ? undefined : draftViewData(def, task.stepKey, task.templateTaskKey, meta.view)
  let stored = text
  if (data) {
    stored = composeResultText(data, text, /[\u0E00-\u0E7F]/.test(text) ? 'th' : 'en')
    if (stored.length > RESULT_MAX) {
      data = undefined
      stored = text
    }
  }
  await acceptAiTask(ctx, item, task, stored.slice(0, RESULT_MAX), {
    ...(data ? { data } : {}),
    confidence: meta.confidence,
    missing: meta.missing,
    drafted: meta.overBudget ? { model: meta.model, overBudget: true } : { model: meta.model },
  })
  return true
}

/**
 * A runner's result for an AI task it claimed (the context's actor is `{ owner, ai }`): accepted through the
 * drafter's path (`ai.drafted`, `task.accepted` with reason `runner_result`, a draft progress entry, then the
 * work item advances, so guard rails, proposals and open discussions apply alike). Unlike the drafter, the task
 * may be `in_progress` (claimed); the caller has checked the claim is this run's. No-op (false) unless the item
 * is active and the task is still an unassigned AI task of its current step, open or in progress: an MR effect
 * or a person may have finished it meanwhile.
 */
export async function submitRunnerResult(
  ctx: WorkCtx,
  taskId: string,
  text: string,
  meta: { model: string | null; runId: string; tests?: RunTests },
): Promise<'accepted' | 'needs_person' | false> {
  const { item, task } = await lockTask(ctx.tx, taskId)
  const claimable = (task.state === 'open' || task.state === 'in_progress') && task.assigneeId === null && task.executor === 'ai'
  if (item.state !== 'active' || task.supersededAt || task.stepKey !== item.currentStepKey || !claimable) return false
  // D12: the runner's own check of the tests failed. The task is not accepted: it waits for a person (the AI gave
  // up, `ai.failed` reason `tests_failing`), who may accept it anyway with a reason, send it to the AI again, or take
  // it over. The result is kept on the event for that.
  if (meta.tests?.status === 'failing') {
    // Open (not in progress) and unassigned: the PM's confirmations list it, people take it from there.
    await ctx.tx.update(tasks).set({ state: 'open', updatedAt: sql`now()` }).where(eq(tasks.id, taskId))
    await recordEvent(ctx, {
      type: 'ai.failed',
      projectId: task.projectId,
      workItemId: task.workItemId,
      taskId,
      reason: 'tests_failing',
      actorKind: 'system',
      payload: { runId: meta.runId, model: meta.model, text, tests: meta.tests },
    })
    return 'needs_person'
  }
  await acceptAiTask(ctx, item, task, text, {
    drafted: { model: meta.model, runId: meta.runId },
    accepted: { reason: 'runner_result', payload: { runId: meta.runId } },
    ...(meta.tests ? { tests: meta.tests } : {}),
  })
  return 'accepted'
}

/**
 * D12: a DEV or PM (or admin) accepts a runner's code result although its tests fail, with a reason. Only while the
 * task waits for people because of that (its latest AI event is `ai.failed` reason `tests_failing`). Records
 * `task.tests_overridden` and accepts the runner's result as the task's result; the reason is shown with it.
 */
/**
 * D12: the task's latest AI outcome when it is "the runner's checks fail" (`ai.failed`, reason `tests_failing`, not
 * retried since), else null. While it stands only the audited override or a passing run accepts the task.
 */
export async function testsFailingEvent(tx: Tx, taskId: string): Promise<{ payload: unknown } | null> {
  const [last] = await tx
    .select({ type: events.type, reason: events.reason, payload: events.payload })
    .from(events)
    .where(and(eq(events.taskId, taskId), inArray(events.type, ['ai.failed', 'ai.retried'])))
    .orderBy(desc(events.seq))
    .limit(1)
  return last && last.type === 'ai.failed' && last.reason === 'tests_failing' ? { payload: last.payload } : null
}

export async function overrideFailingTests(ctx: WorkCtx, me: Me, taskId: string, reason: string): Promise<void> {
  const { tx } = ctx
  const { item, task } = await lockTask(tx, taskId)
  await requireActiveProject(tx, task.projectId)
  const roles = await memberRoles(tx, task.projectId, me.id)
  if (!me.isAdmin && !roles?.includes('PM') && !roles?.includes('DEV')) throw forbidden()
  if (item.state !== 'active' || !awaitingAi(task) || task.supersededAt || task.stepKey !== item.currentStepKey) throw invalidState()
  const last = await testsFailingEvent(tx, taskId)
  if (!last) throw invalidState('not_tests_failing')
  const p = last.payload as { runId?: string; model?: string | null; text?: string; tests?: RunTests }
  // Independence (as for OWNER approvals): not the item's requester, creator or owner, and not the person the run
  // worked for (the runner's owner).
  const barred = ownerFloorBarred(item)
  if (p.runId) {
    const [run] = await tx.select({ ownerId: runners.ownerId }).from(agentRuns).innerJoin(runners, eq(runners.id, agentRuns.runnerId)).where(eq(agentRuns.id, p.runId))
    if (run) barred.push(run.ownerId)
  }
  if (barred.includes(me.id)) throw new HttpError(403, { error: 'forbidden', reason: 'override_not_independent' })
  await recordEvent(ctx, { type: 'task.tests_overridden', projectId: task.projectId, workItemId: task.workItemId, taskId, reason, payload: { runId: p.runId ?? null } })
  const note = `\n\n**ยอมรับทั้งที่เทสต์ไม่ผ่าน / Accepted with failing tests**: ${reason}`
  await acceptAiTask(ctx, item, task, `${p.text ?? ''}${note}`.slice(0, 50000), {
    drafted: { model: p.model ?? null, runId: p.runId ?? null },
    accepted: { reason: 'tests_overridden', payload: { runId: p.runId ?? null } },
    ...(p.tests ? { tests: p.tests } : {}),
  })
}

/** The AI's text becomes the (locked) task's accepted result; then the work item advances. */
async function acceptAiTask(
  ctx: WorkCtx,
  item: WorkItemRow,
  task: TaskRow,
  text: string,
  o: {
    confidence?: 'high' | 'low'
    missing?: string[]
    drafted: Record<string, unknown>
    accepted?: { reason: string; payload: Record<string, unknown> }
    tests?: RunTests
    /** The drafter's fields for the view its task produces (§7.3), already checked by `draftViewData`. */
    data?: TaskViewData
  },
): Promise<void> {
  const { tx } = ctx
  // The drafter's confidence note (guard G3 reads it when the step completes).
  const result: TaskResult = {
    text,
    attachmentIds: [],
    confidence: o.confidence ?? 'high',
    missing: o.missing ?? [],
    ...(o.tests ? { tests: o.tests } : {}),
    ...(o.data ? { data: o.data } : {}),
  }
  const base = { projectId: task.projectId, workItemId: task.workItemId, taskId: task.id }
  await tx.update(tasks).set({ state: 'accepted', result, updatedAt: sql`now()` }).where(eq(tasks.id, task.id))
  await dropTaskDrafts(tx, [task.id])
  await recordEvent(ctx, { type: 'ai.drafted', ...base, payload: o.drafted })
  await recordEvent(ctx, { type: 'task.accepted', ...base, reason: o.accepted?.reason ?? null, payload: o.accepted?.payload })
  await recordAcceptedKnowledge(ctx, item, task, result)
  await progressWorkItem(ctx, task.workItemId)
}

/**
 * Records that the AI could not draft the task (`ai.failed` with `reason`, actor kind `system`). The task stays
 * open and unassigned, so it remains in the PM's confirmations. No-op when it no longer awaits the AI.
 */
export async function failAiTask(ctx: WorkCtx, taskId: string, reason: string): Promise<void> {
  const { item, task } = await lockTask(ctx.tx, taskId)
  if (item.state !== 'active' || !awaitingAi(task)) return
  await recordEvent(ctx, {
    type: 'ai.failed',
    projectId: task.projectId,
    workItemId: task.workItemId,
    taskId,
    reason,
  })
}

/**
 * PM/admin: try the AI again on an open, unassigned AI task. A `draft-text` task gets another drafting job;
 * a runner task that the runners gave up on (`ai.failed`) is offered to runners again, with fresh strikes.
 */
export async function retryAiTask(ctx: WorkCtx, me: Me, taskId: string): Promise<void> {
  const { tx } = ctx
  const { item, task } = await lockTask(tx, taskId)
  await requireActiveProject(tx, task.projectId)
  if (!(await isPmOrLead(tx, me, item))) throw forbidden()
  if (item.state !== 'active' || !awaitingAi(task)) throw invalidState()
  const def = await definitionOf(tx, item)
  const templateTask = def.steps.find((s) => s.key === task.stepKey)?.tasks.find((t) => t.key === task.templateTaskKey)
  if (!templateTask?.capability) throw invalidState()
  const drafted = templateTask.capability === 'draft-text'
  const [proj] = await tx.select({ noAi: projects.noAi }).from(projects).where(eq(projects.id, task.projectId))
  if (!proj || proj.noAi) throw invalidState()
  // After a failed draft, or when no draft was ever attempted (e.g. its job was lost). A pending ai.retried
  // means a job is already queued. A duplicate job is harmless: the draft-task queue keeps one per task.
  // Runner tasks are listed until they fail, so only a failure can be retried.
  const [last] = await tx
    .select({ type: events.type })
    .from(events)
    .where(and(eq(events.taskId, taskId), like(events.type, 'ai.%')))
    .orderBy(desc(events.seq))
    .limit(1)
  if (drafted ? last && last.type !== 'ai.failed' : last?.type !== 'ai.failed') throw invalidState()
  // A runner is doing the check (work/auto-check.ts): nothing to retry yet.
  if (templateTask.runBy && (await liveCheckRun(tx, [taskId])).size) throw invalidState()
  await recordEvent(ctx, { type: 'ai.retried', projectId: task.projectId, workItemId: task.workItemId, taskId })
  if (drafted) ctx.jobs.push({ name: 'draft-task', id: taskId })
  // An agent step task gets a new agent task (the last one was discarded, failed or expired).
  if (templateTask.capability === 'agent') {
    await queueWorkflowAgentTask(ctx, { taskId, workItemId: task.workItemId, projectId: task.projectId, task: templateTask, feedback: null })
  }
}

/**
 * After a project's noAi is switched off: queues drafting for every `draft-text` task still waiting on the AI
 * (recording `ai.retried` where the last attempt failed, so the task shows as drafting again) and re-embeds the
 * project's current entries that have chunks without vectors.
 */
export async function resumeProjectAi(ctx: WorkCtx, projectId: string): Promise<void> {
  const { tx } = ctx
  const waiting = await tx
    .select({ task: tasks, item: workItems })
    .from(tasks)
    .innerJoin(workItems, eq(workItems.id, tasks.workItemId))
    .where(
      and(
        eq(tasks.projectId, projectId),
        eq(tasks.state, 'open'),
        eq(tasks.executor, 'ai'),
        isNull(tasks.assigneeId),
        eq(workItems.state, 'active'),
      ),
    )
  const defs = new Map<string, WorkflowTemplateDef>()
  for (const { task, item } of waiting) {
    let def = defs.get(item.templateId)
    if (!def) defs.set(item.templateId, (def = await definitionOf(tx, item)))
    const tt = def.steps.find((s) => s.key === task.stepKey)?.tasks.find((t) => t.key === task.templateTaskKey)
    if (tt?.capability !== 'draft-text') continue
    const [last] = await tx
      .select({ type: events.type })
      .from(events)
      .where(and(eq(events.taskId, task.id), like(events.type, 'ai.%')))
      .orderBy(desc(events.seq))
      .limit(1)
    if (last?.type === 'ai.failed') {
      await recordEvent(ctx, { type: 'ai.retried', projectId, workItemId: task.workItemId, taskId: task.id })
    }
    ctx.jobs.push({ name: 'draft-task', id: task.id })
  }
  const unembedded = await tx
    .select({ id: knowledgeEntries.id })
    .from(knowledgeEntries)
    .leftJoin(attachments, eq(attachments.id, knowledgeEntries.attachmentId))
    .where(
      and(
        eq(knowledgeEntries.projectId, projectId),
        isNull(knowledgeEntries.supersededAt),
        eq(knowledgeEntries.noAi, false),
        or(isNull(attachments.id), eq(attachments.noAi, false)),
        sql`exists (select 1 from knowledge_chunks c where c.entry_id = ${knowledgeEntries.id} and c.embedding is null)`,
      ),
    )
  for (const e of unembedded) ctx.jobs.push({ name: 'embed-entry', id: e.id })
}

type DraftView = 'requirements' | 'test-cases'
const DRAFT_VIEWS: readonly string[] = ['requirements', 'test-cases']

/**
 * The view an AI draft may fill as fields (§7.3): the requirements or test cases its task produces, else the one a
 * task of its step that depends on it shows (draft-requirements → clarify-requirements); else none.
 */
export function draftView(def: WorkflowTemplateDef | null | undefined, stepKey: string, taskKey: string): DraftView | null {
  const step = def?.steps.find((s) => s.key === stepKey)
  const tt = step?.tasks.find((t) => t.key === taskKey)
  if (!step || !tt) return null
  if (tt.produces && DRAFT_VIEWS.includes(tt.produces)) return tt.produces as DraftView
  for (const t of step.tasks) {
    if (!t.dependsOn.includes(taskKey) || t.type === 'ai') continue
    const v = t.view ?? inferTaskView(t)
    if (DRAFT_VIEWS.includes(v)) return v as DraftView
  }
  return null
}

/**
 * The drafter's `<!--yoda-view {...}-->` fields, kept only when they are exactly the view its task produces and pass
 * the same checks as a person's submit (schema, size limit, `cleanViewData`); anything else is dropped (text only).
 */
export function draftViewData(def: WorkflowTemplateDef | null | undefined, stepKey: string, taskKey: string, raw: unknown): TaskViewData | undefined {
  const view = draftView(def, stepKey, taskKey)
  if (!view) return undefined
  const parsed = TaskViewData.safeParse(raw)
  if (!parsed.success || parsed.data.view !== view) return undefined
  return cleanViewData(parsed.data, { attachmentIds: [], defectIds: [] })
}
