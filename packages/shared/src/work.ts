import { z } from 'zod'
import { ProjectRole } from './projects.js'
import { Attachment } from './knowledge.js'
import { ActorKind } from './actors.js'
import { Proposal } from './proposals.js'
import { TaskRunSummary } from './runners.js'
import { DefectReportView } from './extension.js'
import { StepFilesState } from './agent-tasks.js'

export { ActorKind }

const uuid = z.string().uuid()
const keyRe = /^[a-z0-9-]+$/

export const LocalizedText = z.object({ th: z.string().min(1), en: z.string().min(1) })
export type LocalizedText = z.infer<typeof LocalizedText>

export const TaskType = z.enum(['ai', 'human', 'review', 'approval'])
export type TaskType = z.infer<typeof TaskType>
export const TaskExecutor = z.enum(['ai', 'human'])
export type TaskExecutor = z.infer<typeof TaskExecutor>
// `submitted` is reserved for plan 7 runner results; plan 2 submits resolve immediately.
export const TaskState = z.enum(['proposed', 'open', 'in_progress', 'submitted', 'accepted', 'rejected'])
export type TaskState = z.infer<typeof TaskState>
/** States in which a task is still in play (not yet accepted or rejected). */
export const ACTIVE_TASK_STATES = ['proposed', 'open', 'in_progress', 'submitted'] as const satisfies readonly TaskState[]
export const Priority = z.enum(['low', 'normal', 'high', 'urgent'])
export type Priority = z.infer<typeof Priority>
export const WorkItemState = z.enum(['active', 'done', 'cancelled'])
export type WorkItemState = z.infer<typeof WorkItemState>

/** A calendar date, `YYYY-MM-DD` (a real date: `2026-02-30` is refused). */
export const IsoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`)
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
  }, 'invalid date')
export type IsoDate = z.infer<typeof IsoDate>

export const TaskGate = z.enum(['test-deployment'])
export type TaskGate = z.infer<typeof TaskGate>

export const TaskCapability = z.enum(['draft-text', 'analyze-repo', 'code-change', 'run-tests', 'agent'])
export type TaskCapability = z.infer<typeof TaskCapability>

/** Project roles plus REQUESTER: the person who asked for the work. */
export const TemplateRole = z.enum([...ProjectRole.options, 'REQUESTER'])
export type TemplateRole = z.infer<typeof TemplateRole>

export const TemplateTask = z.object({
  key: z.string().regex(keyRe),
  type: TaskType,
  role: TemplateRole,
  title: LocalizedText,
  instructions: LocalizedText,
  dependsOn: z.array(z.string()).default([]),
  capability: TaskCapability.optional(),
  /**
   * `capability: "agent"` only: the agent task queued when the step opens (agent tasks §4). `preset` is a built-in
   * preset key (`explore`, `investigate`) or a department preset's key; `goal` is what to ask, with the work item
   * as context. The step task is done when a person keeps the result; it is skipped at once (with a note) when the
   * task needs the code and the project has no linked repository or no runner that takes agent tasks.
   */
  agent: z
    .object({
      preset: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/),
      goal: LocalizedText,
      web: z.boolean().default(true),
    })
    .optional(),
  /**
   * A gate Yoda completes itself (human tasks only): `test-deployment` is accepted by the system once the work
   * item's merged change is deployed to the project's test environment, or at once when the project has none.
   * A person may still complete it by hand (tested elsewhere).
   */
  gate: TaskGate.optional(),
  /** Approval tasks only: refused while a defect found testing this item blocks its release (D9). */
  heldByBlockingDefects: z.boolean().optional(),
  /**
   * Runner-backed steps (a runner capability, or `agent`): the key of a library template (the project's, else the
   * department's) the runner copies into `in/templates/`; the agent fills it, keeping its layout, and hands the filled
   * copy back through `out/`. A key with no live template is ignored.
   */
  fileTemplate: z
    .string()
    .regex(/^[a-z][a-z0-9-]{1,39}$/)
    .optional(),
})
export type TemplateTask = z.infer<typeof TemplateTask>

export const TemplateStep = z.object({
  key: z.string().regex(keyRe),
  name: LocalizedText,
  tasks: z.array(TemplateTask).min(1),
})
export type TemplateStep = z.infer<typeof TemplateStep>

/** The kinds of new request the secretary's intake tells apart (each maps to one template's `intake.types`). */
export const IntakeRequestType = z.enum(['bug', 'change', 'feature', 'data', 'access'])
export type IntakeRequestType = z.infer<typeof IntakeRequestType>

/**
 * One piece of information the secretary's intake collects for a request type. `text` is free text, `urgency`
 * one of the priorities (it becomes the work item's priority once the person confirms), `attachments` is
 * satisfied by files the person attached in the chat. `choices` are suggested answers shown as buttons.
 */
export const IntakeField = z.object({
  key: z.string().regex(/^[a-z0-9_]+$/),
  label: LocalizedText,
  kind: z.enum(['text', 'urgency', 'attachments']).default('text'),
  required: z.boolean().default(true),
  choices: z.array(LocalizedText).max(6).default([]),
})
export type IntakeField = z.infer<typeof IntakeField>

/**
 * A template's chat intake: the request types it serves with the fields each needs, and the step (the first)
 * whose tasks the AI may complete from a confirmed summary in `auto-assign` projects.
 */
export const TemplateIntake = z.object({
  step: z.string().regex(keyRe),
  types: z
    .array(z.object({ type: IntakeRequestType, label: LocalizedText, fields: z.array(IntakeField).min(1) }))
    .min(1),
})
export type TemplateIntake = z.infer<typeof TemplateIntake>

export const WorkflowTemplateDef = z.object({
  key: z.string().regex(keyRe),
  name: LocalizedText,
  steps: z.array(TemplateStep).min(1),
  intake: TemplateIntake.optional(),
})
export type WorkflowTemplateDef = z.infer<typeof WorkflowTemplateDef>

/** Executor is derived from the task type: only `ai` tasks run on AI. */
export function executorFor(type: TaskType): TaskExecutor {
  return type === 'ai' ? 'ai' : 'human'
}

/** Returns a list of problems; empty means the template is valid. */
export function validateTemplate(def: WorkflowTemplateDef): string[] {
  const problems: string[] = []
  const stepKeys = new Set<string>()
  const taskKeys = new Set<string>()
  for (const step of def.steps) {
    if (stepKeys.has(step.key)) problems.push(`duplicate step key: ${step.key}`)
    stepKeys.add(step.key)
    const earlierInStep = new Set<string>()
    step.tasks.forEach((task, i) => {
      if (taskKeys.has(task.key)) problems.push(`duplicate task key: ${task.key}`)
      taskKeys.add(task.key)
      for (const dep of task.dependsOn) {
        if (!earlierInStep.has(dep)) {
          problems.push(`task ${task.key} depends on ${dep}, which is not an earlier task in step ${step.key}`)
        }
      }
      if ((task.type === 'review' || task.type === 'approval') && task.dependsOn.length === 0 && i > 0) {
        problems.push(`${task.type} task ${task.key} must depend on an earlier task unless it is first in step ${step.key}`)
      }
      if (task.type === 'ai' && !task.capability) problems.push(`ai task ${task.key} must declare a capability`)
      if (task.type !== 'ai' && task.capability) problems.push(`task ${task.key} must not declare a capability (only ai tasks may)`)
      if (task.capability === 'agent' && !task.agent) problems.push(`agent task ${task.key} must name its agent preset and goal`)
      if (task.agent && task.capability !== 'agent') problems.push(`task ${task.key}: only agent tasks may have an agent block`)
      if (task.gate && (task.type !== 'human' || task.role === 'REQUESTER')) problems.push(`gate task ${task.key} must be a staff human task`)
      if (task.heldByBlockingDefects && task.type !== 'approval') problems.push(`task ${task.key}: only approval tasks may be held by blocking defects`)
      if (task.fileTemplate && (!task.capability || task.capability === 'draft-text')) {
        problems.push(`task ${task.key}: only runner-backed ai tasks (a runner capability or agent) may name a file template`)
      }
      if (task.role === 'REQUESTER' && task.type !== 'human' && task.type !== 'approval') {
        problems.push(`REQUESTER task ${task.key} must be a human or approval task`)
      }
      earlierInStep.add(task.key)
    })
  }
  if (def.intake) {
    const first = def.steps[0]!
    if (def.intake.step !== first.key) problems.push(`intake step ${def.intake.step} must be the first step (${first.key})`)
    else if (first.tasks.some((t) => t.type === 'ai' || t.role === 'REQUESTER')) {
      problems.push(`intake step ${first.key} may only have staff human, review or approval tasks`)
    }
    const types = def.intake.types.map((t) => t.type)
    if (new Set(types).size !== types.length) problems.push('duplicate intake request type')
    for (const t of def.intake.types) {
      const keys = t.fields.map((f) => f.key)
      if (new Set(keys).size !== keys.length) problems.push(`duplicate intake field in ${t.type}`)
      if (t.fields.filter((f) => f.kind === 'urgency').length > 1) problems.push(`more than one urgency field in ${t.type}`)
    }
  }
  return problems
}

export const WorkflowTemplateSummary = z.object({
  key: z.string(),
  version: z.number().int(),
  name: LocalizedText,
  steps: z.array(z.object({ key: z.string(), name: LocalizedText })),
})
export type WorkflowTemplateSummary = z.infer<typeof WorkflowTemplateSummary>

export const TaskResult = z.object({
  text: z.string().max(50000).default(''),
  decision: z.enum(['approve', 'changes']).optional(),
  /** Attachments of the task's project, linked to the task on submit. */
  attachmentIds: z.array(uuid).max(20).default([]),
  /** AI drafts: the drafter's own confidence note (missing note = high, nothing missing). */
  confidence: z.enum(['high', 'low']).optional(),
  missing: z.array(z.string()).optional(),
})
export type TaskResult = z.infer<typeof TaskResult>

export const Task = z.object({
  id: uuid,
  workItemId: uuid,
  projectId: uuid,
  stepKey: z.string(),
  templateTaskKey: z.string(),
  attempt: z.number().int().min(1),
  type: TaskType,
  role: TemplateRole,
  executor: TaskExecutor,
  title: LocalizedText,
  instructions: LocalizedText,
  feedback: z.string().nullable(),
  state: TaskState,
  assigneeId: uuid.nullable(),
  assigneeName: z.string().nullable(),
  proposedAssigneeId: uuid.nullable(),
  proposedAssigneeName: z.string().nullable(),
  result: TaskResult.nullable(),
  /** 'drafting' while an AI draft is pending, 'failed' (see aiFailReason) when it needs a person; null otherwise. */
  aiStatus: z.enum(['drafting', 'failed']).nullable(),
  aiFailReason: z.string().nullable(),
  /** The template task's capability (AI tasks only; null for people's tasks). */
  capability: TaskCapability.nullable(),
  /** The template task's gate (Yoda completes it itself); null for ordinary tasks. Absent from older responses. */
  gate: TaskGate.nullable().optional(),
  /** Work item detail and task detail (staff only): the task's latest runner run, null when none. Absent elsewhere. */
  run: TaskRunSummary.nullable().optional(),
  /** Alongside `run` (staff only): the task waits on a runner's question (an undecided parked discussion). */
  parked: z.boolean().optional(),
  /** Alongside `run` (staff only, runner-backed tasks): its files for the runner's `in/`, and the old-runner warning. */
  stepFiles: StepFilesState.nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type Task = z.infer<typeof Task>

export const TaskInput = z.object({
  templateTaskKey: z.string(),
  title: LocalizedText,
  executor: TaskExecutor,
  result: TaskResult,
  attachments: z.array(Attachment),
})
export type TaskInput = z.infer<typeof TaskInput>

export const TaskWithContext = Task.extend({
  workItemTitle: z.string(),
  workItemPriority: Priority,
  projectName: z.string(),
  inputs: z.array(TaskInput),
  attachments: z.array(Attachment),
  /**
   * The viewer sees this task only as its requester (a requester, or staff outside the project): the portal
   * shows the trimmed requester view (no project / work item links, uploads go to their own conversation).
   */
  viewerIsRequester: z.boolean(),
})
export type TaskWithContext = z.infer<typeof TaskWithContext>

export const TaskAssign = z.object({ personId: uuid })
export type TaskAssign = z.infer<typeof TaskAssign>

/** POST /work-items/:id/reopen: send the item back to an earlier step of its template. */
export const WorkItemReopen = z.object({ stepKey: z.string().min(1) })
export type WorkItemReopen = z.infer<typeof WorkItemReopen>

export const WorkItemCreate = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(10000).default(''),
  templateKey: z.string(),
  priority: Priority.default('normal'),
  ownerId: uuid.optional(),
  requesterId: uuid.optional(),
})
export type WorkItemCreate = z.infer<typeof WorkItemCreate>

export const WorkItem = z.object({
  id: uuid,
  projectId: uuid,
  title: z.string(),
  description: z.string(),
  templateKey: z.string(),
  templateVersion: z.number().int(),
  currentStepKey: z.string().nullable(),
  priority: Priority,
  /** Optional target date (`YYYY-MM-DD`, Asia/Bangkok), set by the PM or owner; overdue once it has passed. */
  targetDate: IsoDate.nullable(),
  ownerId: uuid,
  ownerName: z.string(),
  requesterId: uuid.nullable(),
  requesterName: z.string().nullable(),
  state: WorkItemState,
  /**
   * Active, every task of the current step accepted, a next step exists and no step_advance proposal is
   * pending (e.g. the PM rejected it): a PM may advance it with POST /work-items/:id/advance.
   */
  awaitingAdvance: z.boolean(),
  /** Open or scheduled discussions linked to this item (they block its step from advancing). */
  openDiscussions: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type WorkItem = z.infer<typeof WorkItem>

/** PATCH /work-items/:id (the PM or the owner). `targetDate: null` clears it. */
export const WorkItemPatch = z
  .object({
    targetDate: IsoDate.nullable().optional(),
  })
  .strict()
export type WorkItemPatch = z.infer<typeof WorkItemPatch>

/** A workflow step as shown on a work item: done, the current one, or still to come. */
export const WorkItemStep = z.object({ key: z.string(), name: LocalizedText, status: z.enum(['done', 'current', 'pending']) })
export type WorkItemStep = z.infer<typeof WorkItemStep>

/** To-do context: a work item named by a task or decision on the page, with its step track. */
export const TodoWorkItem = z.object({
  id: uuid,
  title: z.string(),
  projectId: uuid,
  projectName: z.string(),
  priority: Priority,
  targetDate: IsoDate.nullable(),
  steps: z.array(WorkItemStep),
})
export type TodoWorkItem = z.infer<typeof TodoWorkItem>

export const Todo = z.object({
  tasks: z.array(TaskWithContext),
  confirmations: z.array(TaskWithContext),
  proposals: z.array(Proposal),
  /** Work items (where the caller decides, as for confirmations) whose finished step waits to be advanced. */
  awaitingAdvance: z.array(WorkItem),
  /**
   * Context for the rows above, by work item id: only items of projects the caller sees as staff (never the
   * items of tasks shown in the requester view).
   */
  workItems: z.record(z.string(), TodoWorkItem).default({}),
  /** Names of the projects the rows above belong to (projects the caller sees), by id. */
  projectNames: z.record(z.string(), z.string()).default({}),
})
export type Todo = z.infer<typeof Todo>

export const EventType = z.enum([
  'work_item.created', 'work_item.step_advanced', 'work_item.done', 'work_item.cancelled',
  /** A PM sent the item back to an earlier step (payload `{ from, to }`). */
  'work_item.reopened',
  'task.created', 'task.proposed', 'task.assigned', 'task.unassigned', 'task.started', 'task.accepted', 'task.rejected',
  'ai.drafted', 'ai.failed', 'ai.retried', 'ai.budget_warning', 'ai.budget_exceeded',
  'knowledge.created', 'knowledge.updated', 'knowledge.confirmed',
  /** A person or a refresh run found the entry still correct (payload `{ entryId, title, commit?, note? }`). */
  'knowledge.checked',
  'proposal.created', 'proposal.accepted', 'proposal.rejected', 'proposal.superseded', 'work_item.priority_changed',
  /** The PM or owner set or cleared the target date (payload `{ from, to }`, `YYYY-MM-DD` or null). */
  'work_item.target_date_changed',
  /** The AI completed the intake step from a summary the requester confirmed in the chat (`auto-assign` projects). */
  'work_item.intake_by_ai',
  'code.issue_synced', 'code.issue_sync_failed', 'code.mr_opened', 'code.mr_merged', 'code.mr_closed',
  /** An MR whose source project is not its target (a fork): not recorded or linked (payload `{ repoId, mrIid, sourceProjectId }`). */
  'code.mr_fork_ignored', 'code.pipeline', 'code.note',
  'run.claimed', 'run.progress', 'run.succeeded', 'run.failed', 'run.expired', 'run.parked', 'run.released', 'code.mr_requested',
  /** The weekly AI summary was written (payload `{ week, entryId, version }`) or skipped (`reason`, payload `{ week }`). */
  'status.weekly_summary', 'status.weekly_summary_skipped',
  /** Live-only (never stored in `events`): how a weekly summary run ended (payload `WeeklySummaryOutcome`). */
  'status.weekly_summary_outcome',
  'discussion.raised', 'discussion.brief_ready', 'discussion.brief_failed', 'discussion.scheduled', 'discussion.decided', 'discussion.withdrawn',
  /** Live-only (never stored in `events`): someone gave an opinion or voted on a discussion. */
  'discussion.responded',
  /** Live-only (never stored in `events`): a runner's heartbeat on a task (throttled), so open pages refresh the run. */
  'run.heartbeat',
  /**
   * Live-only (never stored in `events`): new session steps of a run (payload `RunSessionLive`). Not sent on
   * `/stream`: only to `/runs/:id/session/stream`, which a page opens while it shows that run's session.
   */
  'run.session',
  /**
   * Agent tasks (payload `{ agentTaskId, … }`): created by a person, cancelled, a run's result submitted, kept or
   * discarded by a person, failed (three failed runs, or the timeout) or expired (no runner took it).
   */
  'agent_task.created', 'agent_task.cancelled', 'agent_task.submitted', 'agent_task.accepted', 'agent_task.discarded',
  'agent_task.failed', 'agent_task.expired',
  /**
   * Phase 3: the secretary proposed a task (a card; payload `{ agentTaskId, why }`), a person confirmed or declined
   * it, a workflow step skipped its agent task (no repository or agent runner), a department or project preset was
   * saved or archived (payload `{ presetId, key, version }`).
   */
  'agent_task.proposed', 'agent_task.confirmed', 'agent_task.declined', 'agent_task.skipped', 'agent_task.rerouted',
  'agent_preset.saved', 'agent_preset.archived',
  'agent_task.artifact',
  'agent_task.shared',
  'agent_task.share_withdrawn',
  /**
   * Phase 5 (repo write): a write task was asked for (payload `{ agentTaskId, repoId, branch, needsApproval }`), a DEV
   * or PM approved or declined the write, the task opened its merge request, core refused a write (an MR or a pushed
   * branch from a task without write on that repo), the runner pushed the task's branch (with the commit, recorded
   * before the merge request is opened), and the PM changed which repos agent tasks may write.
   */
  'agent_task.write_requested', 'agent_task.write_approved', 'agent_task.write_declined', 'agent_task.merge_request',
  'agent_task.write_refused', 'agent_task.pushed', 'project.agent_write_changed', 'project.infra_policy_changed',
  /** Live-only (never stored in `events`): a message was posted in `conversationId`. */
  'message.created',
  /** Live-only (never stored in `events`): a notification was created for `personId`. */
  'notification.created',
  /** Yoda Reporter: a defect report was filed; a defect file was removed by a person or purged by retention. */
  'defect.reported', 'attachment.removed', 'attachment.purged',
  /** Test environments: a defect was filed while testing this item (payload `{ defectWorkItemId, blocking }`). */
  'defect.found',
  /**
   * Infra changes (infra assets §6.9, phase C): asked for, planned (with the plan hash), approved (who, which plan
   * hash), rejected, applied, verified, rolled back, failed, cancelled; a plan refused for touching assets outside its
   * scope; and an emergency change people recorded afterwards (D12).
   */
  'infra.change.requested', 'infra.change.planned', 'infra.change.approved', 'infra.change.rejected', 'infra.change.applied',
  'infra.change.verified', 'infra.change.rolled_back', 'infra.change.failed', 'infra.change.cancelled', 'infra.change.refused', 'infra.change.dry_run', 'infra.change.merged_unapproved', 'infra.change.signed', 'infra.change.urgent', 'infra.change.reviewed', 'infra.prod.readiness_checked', 'infra.gate.token_created', 'infra.gate.checked',
  'infra.emergency.recorded', 'infra.emergency.reviewed',
  /**
   * Runner step files (1.30): a project template was saved or archived (payload `{ templateId, key, version }`); a
   * person chose to run a step without its files (`task.text_only`, payload `{ agentTaskId? }`); a runner handed back
   * a file of a workflow step (payload `{ runId, attachmentId }`).
   */
  'file_template.saved', 'file_template.archived', 'task.text_only', 'run.file', 'attachment.no_ai',
])
export type EventType = z.infer<typeof EventType>

/**
 * Key timeline events (proposal §6.9 "เหตุการณ์สำคัญ"): state changes and step moves of the item, decisions,
 * merge requests opened or merged, and tasks accepted or rejected. `GET /work-items/:id/events?kind=key`.
 */
export const KEY_EVENT_TYPES = [
  'work_item.created', 'work_item.step_advanced', 'work_item.done', 'work_item.cancelled', 'work_item.reopened',
  'work_item.priority_changed', 'work_item.target_date_changed', 'work_item.intake_by_ai',
  'proposal.accepted', 'proposal.rejected', 'discussion.decided',
  'code.mr_opened', 'code.mr_merged',
  'task.accepted', 'task.rejected',
] as const satisfies readonly EventType[]

export const EventEntry = z.object({
  id: uuid,
  type: EventType,
  actorKind: ActorKind,
  actorId: uuid.nullable(),
  actorName: z.string().nullable(),
  taskId: uuid.nullable(),
  reason: z.string().nullable(),
  payload: z.record(z.unknown()),
  createdAt: z.string(),
})
export type EventEntry = z.infer<typeof EventEntry>

/**
 * `GET /work-items/:id/events` (staff who see the item): `before` = a seq cursor, `limit` 1..100 (default 30),
 * `kind` all (default) or key events only.
 */
export const WorkItemEventsQuery = z.object({
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  /** `key`: only `KEY_EVENT_TYPES`. */
  kind: z.enum(['all', 'key']).default('all'),
})
export type WorkItemEventsQuery = z.infer<typeof WorkItemEventsQuery>

/** A timeline event with its position (`seq`, ascending in time), the paging cursor. */
export const SeqEventEntry = EventEntry.extend({ seq: z.number().int() })
export type SeqEventEntry = z.infer<typeof SeqEventEntry>

/** One page of a work item's timeline, newest first; `nextBefore` loads the older page (null at the start). */
export const WorkItemEventsPage = z.object({
  events: z.array(SeqEventEntry),
  nextBefore: z.number().int().nullable(),
})
export type WorkItemEventsPage = z.infer<typeof WorkItemEventsPage>

/** The timeline is not part of the detail: it is paged through `GET /work-items/:id/events`. */
export const WorkItemDetail = WorkItem.extend({
  steps: z.array(WorkItemStep),
  tasks: z.array(Task),
  /** The defect report of a `defect` (or extension-filed) item; null otherwise. */
  defect: DefectReportView.nullable().default(null),
})
export type WorkItemDetail = z.infer<typeof WorkItemDetail>

export const LiveEvent = z.object({
  type: EventType,
  projectId: uuid.nullable(),
  workItemId: uuid.nullable(),
  taskId: uuid.nullable(),
  conversationId: uuid.nullable(),
  /** Set for person-addressed events such as notifications. */
  personId: uuid.nullable(),
  /** Only on live-only events that carry details (e.g. `status.weekly_summary_outcome`). */
  payload: z.record(z.unknown()).optional(),
})
export type LiveEvent = z.infer<typeof LiveEvent>

export const RequestStatus = z.enum(['submitted', 'in_progress', 'waiting_for_you', 'done', 'cancelled'])
export type RequestStatus = z.infer<typeof RequestStatus>

export const MyRequest = z.object({
  workItemId: uuid,
  title: z.string(),
  projectName: z.string(),
  status: RequestStatus,
  currentStepName: LocalizedText.nullable(),
  updatedAt: z.string(),
  /** The step key (the portal's plain-language step wording is keyed by it); null once done or cancelled. */
  currentStepKey: z.string().nullable().default(null),
  /** The template's steps with done / current / pending, for the requester's step track. */
  steps: z.array(WorkItemStep).default([]),
  /** The expected finish date (`YYYY-MM-DD`), when the team set one. */
  targetDate: z.string().nullable().default(null),
  /** The contact person (the item's owner, proposal §8.3 "ผู้ติดต่อ"): display name only, never an id. */
  contactName: z.string().nullable().default(null),
})
export type MyRequest = z.infer<typeof MyRequest>

/**
 * One row of the requester timeline, in plain words and without staff names: the request was received, moved
 * to a step (or back), the team asked a question or handed over the delivery, the requester answered, accepted
 * or asked for changes, the expected date changed, the request ended. `byYou` when the requester did it.
 */
export const RequestEventKind = z.enum([
  'received', 'step', 'reopened', 'question', 'delivery', 'answered', 'accepted', 'changes', 'expected_date', 'done',
  'cancelled', 'shared',
])
export type RequestEventKind = z.infer<typeof RequestEventKind>

export const RequestEvent = z.object({
  kind: RequestEventKind,
  at: z.string(),
  /** `step` / `reopened`: the step moved to. */
  stepKey: z.string().nullable(),
  stepName: LocalizedText.nullable(),
  /** `expected_date`: the new date (`YYYY-MM-DD`) or null when cleared. */
  date: z.string().nullable(),
  byYou: z.boolean(),
})
export type RequestEvent = z.infer<typeof RequestEvent>

/**
 * `GET /me/requests/:id`: the caller's own request (404 for anyone else) with its requester timeline (newest
 * first, at most `REQUEST_TIMELINE_LIMIT` rows) and `delivered`: the result text the requester already sees as
 * the input of their delivery acceptance (the latest accepted attempt of its last dependency), else null.
 */
/**
 * Something staff shared with the requester from a kept runner result (D9): a file (download with
 * `GET /me/requests/:id/shared/:shareId/download`) or a summary in plain words. Never the runner's report itself.
 */
export const RequestShare = z.object({
  id: z.string().uuid(),
  kind: z.enum(['artifact', 'summary']),
  /** The file's title, or null for a summary. */
  title: z.string().nullable(),
  text: z.string().nullable(),
  file: z.object({ fileName: z.string(), contentType: z.string(), sizeBytes: z.number().int() }).nullable(),
  sharedAt: z.string(),
})
export type RequestShare = z.infer<typeof RequestShare>

export const MyRequestDetail = MyRequest.extend({
  timeline: z.array(RequestEvent),
  delivered: z.string().nullable(),
  /** What staff shared from runner results, newest first. */
  shared: z.array(RequestShare).default([]),
})
export type MyRequestDetail = z.infer<typeof MyRequestDetail>
export const REQUEST_TIMELINE_LIMIT = 50
