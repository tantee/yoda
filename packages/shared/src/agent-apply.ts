import { z } from 'zod'
import { DropDraft } from './handoffs.js'

const uuid = z.string().uuid()
const Localized = z.object({ th: z.string(), en: z.string() })

/**
 * Applying a runner's result to its work item ("ใช้ผลนี้กับงาน", 1.50.0): once a "ให้ runner ช่วย" task on a work item
 * hands back its result, the AI maps it onto the item's current step: the result each open task needs, answers to
 * the item's open questions, a send-back (D14) when information is missing, and follow-up work. A person who may do
 * each part confirms, edits or discards it; nothing changes before that, except in `auto-assign` projects, where a
 * low-risk draft lands on its own after AGENT_APPLY_UNDO_MINUTES unless someone cancels it.
 *
 * Never: an approval or a review (a person decides), a gate, a task a policy floor rests on, a requester's or an
 * OWNER's task, or a task someone else is assigned (only its assignee applies it, as they would submit it).
 */

/** The result text (and files) of one open task of the current step: the task is submitted with it (accepted). */
export const ApplyTaskResult = z.object({
  kind: z.literal('task_result'),
  taskId: uuid,
  text: z.string().trim().min(1).max(50000),
  /** Files the runner handed back, attached to the task as its outputs (they stop being drafts). */
  attachmentIds: z.array(uuid).max(10).default([]),
})
/** An answer to an open question (discussion) on the work item: posted as an opinion of the person who applies. */
export const ApplyAnswer = z.object({
  kind: z.literal('answer'),
  discussionId: uuid,
  text: z.string().trim().min(1).max(10000),
})
/** Information is missing: send the item back (D14) to one of the current step's send-back steps, with the question. */
export const ApplySendBack = z.object({
  kind: z.literal('send_back'),
  toStep: z.string().min(1).max(100),
  reason: z.string().trim().min(1).max(4000),
})
/** Follow-up work the result found: a `create_work_item` proposal a PM decides. */
export const ApplyFollowUp = z.object({
  kind: z.literal('follow_up'),
  title: z.string().trim().min(1).max(200),
  description: z.string().max(10000).default(''),
})
export const ApplyAction = z.discriminatedUnion('kind', [ApplyTaskResult, ApplyAnswer, ApplySendBack, ApplyFollowUp])
export type ApplyAction = z.infer<typeof ApplyAction>
export type ApplyActionKind = ApplyAction['kind']

/** At most this many actions in one draft. */
export const APPLY_MAX_ACTIONS = 12

/** An `auto-assign` project's automatic apply waits this long for someone to cancel it (the undo). */
export const AGENT_APPLY_UNDO_MINUTES = 10

/** `draft` → applied by a person, or discarded; `scheduled` (auto-assign) → applied on its own, back to a draft (cancelled: the undo), or failed. */
export const AgentApplyState = z.enum(['draft', 'scheduled', 'applied', 'discarded', 'failed'])
export type AgentApplyState = z.infer<typeof AgentApplyState>

/**
 * Why a draft may not land on its own (`auto-assign`); null: it may. The first that holds, in this order.
 * `not_auto`: the project confirms each step (`propose`); `sensitive`: a sensitive defect; `send_back` / `answers` /
 * `follow_ups`: more than results; `no_result`: nothing to apply; `low_confidence`: the run or the mapping was unsure;
 * `missing`: information only a person has; `partial`: the run stopped early; `not_eligible`: a target is not a plain
 * person's task, or the draft was made without AI; `not_starter`: a target task is not assigned to the person who
 * asked the runner (its assignee confirms it); `cancelled`: someone cancelled the automatic apply (the undo).
 */
export const ApplyHold = z.enum(['not_auto', 'sensitive', 'send_back', 'answers', 'follow_ups', 'no_result', 'low_confidence', 'missing', 'partial', 'not_eligible', 'not_starter', 'cancelled'])
export type ApplyHold = z.infer<typeof ApplyHold>

/** Why a task of the current step is not a target (shown in the preview). */
export const ApplySkipReason = z.enum(['approval', 'review', 'gate', 'policy_floor', 'requester', 'owner', 'ai_task', 'not_open'])
export type ApplySkipReason = z.infer<typeof ApplySkipReason>

/**
 * Why a task of the current step is not a target (null: it is): approvals and reviews are people's decisions, gates
 * are Yoda's, floor tasks, requesters' and OWNERs' tasks stay with their people, AI tasks have their own runs, and
 * only an open (or started) task takes a result.
 */
export function applySkipReason(
  t: { type: string; role: string; executor: string; state: string },
  def: { key: string; gate?: string | undefined },
  floors: ReadonlySet<string>,
): ApplySkipReason | null {
  if (t.type === 'approval') return 'approval'
  if (t.type === 'review') return 'review'
  if (def.gate) return 'gate'
  if (floors.has(def.key)) return 'policy_floor'
  if (t.role === 'REQUESTER') return 'requester'
  if (t.role === 'OWNER') return 'owner'
  if (t.type !== 'human' || t.executor !== 'human') return 'ai_task'
  if (t.state !== 'open' && t.state !== 'in_progress') return 'not_open'
  return null
}

/** What is stored on the agent task (`apply` column). */
export const AgentApply = z.object({
  /** This draft's id (audit: the task.accepted and agent_task.applied events name it). */
  id: uuid.nullable().default(null),
  state: AgentApplyState,
  /** The step the draft was made for: a draft for a step the item has left is stale. */
  stepKey: z.string(),
  actions: z.array(ApplyAction).max(APPLY_MAX_ACTIONS),
  /** The mapping's own confidence and what it found missing (with the run's). */
  confidence: z.enum(['high', 'low']),
  missing: z.array(z.string().max(200)).max(10).default([]),
  /** `ai`: mapped by the AI; `fallback`: without it (no model, or it failed), the report as the one open task's result. */
  source: z.enum(['ai', 'fallback']),
  /** Who asked for the draft (null: made on its own after the run, `auto-assign`). */
  draftedById: uuid.nullable(),
  draftedAt: z.string(),
  /** The runner run (or light run) whose result it is (audit). */
  runId: uuid.nullable(),
  /** Why it did not land on its own (`auto-assign`); null when it is scheduled or nobody tried. */
  hold: ApplyHold.nullable().default(null),
  /** Scheduled: when it lands. */
  applyAt: z.string().nullable().default(null),
  /**
   * Scheduled: each target task as it was when scheduled (assignee, state, last change). The automatic apply lands
   * only on tasks still exactly so; anything else (reassigned, started, changed) fails it for people to look at.
   */
  guard: z.array(z.object({ taskId: uuid, assigneeId: uuid.nullable(), state: z.string(), updatedAt: z.string() })).max(APPLY_MAX_ACTIONS).default([]),
  appliedById: uuid.nullable().default(null),
  appliedAt: z.string().nullable().default(null),
  /** Landed without a person (`auto-assign`, after the undo window). */
  auto: z.boolean().default(false),
  /** Who discarded it or cancelled its automatic apply, and when. */
  closedById: uuid.nullable().default(null),
  closedAt: z.string().nullable().default(null),
  /** Failed: the reason code (a task taken meanwhile, the item moved on). */
  error: z.string().nullable().default(null),
})
export type AgentApply = z.infer<typeof AgentApply>

/** On the agent task's card: the state of its apply, without the actions. */
export const AgentApplySummary = z.object({
  state: AgentApplyState,
  actions: z.number().int(),
  applyAt: z.string().nullable(),
  appliedByName: z.string().nullable(),
  appliedAt: z.string().nullable(),
  auto: z.boolean(),
  hold: ApplyHold.nullable(),
  error: z.string().nullable(),
})
export type AgentApplySummary = z.infer<typeof AgentApplySummary>

/** A task of the current step as the preview shows it. */
export const ApplyTaskView = z.object({
  id: uuid,
  title: Localized,
  type: z.enum(['ai', 'human', 'review', 'approval']),
  role: z.string(),
  state: z.string(),
  assigneeName: z.string().nullable(),
  /** Its result now (the "before" of the diff). */
  currentText: z.string(),
  /** The viewer is its assignee: may apply a result to it. */
  mine: z.boolean(),
  /** Not a target, and why. */
  skip: ApplySkipReason.nullable(),
})
export type ApplyTaskView = z.infer<typeof ApplyTaskView>

/** `GET /agent-tasks/:id/apply`: the draft with what it would change, and what the viewer may apply. */
export const AgentApplyView = z.object({
  apply: AgentApply.nullable(),
  /** The current step (null: the item is not active). */
  step: z.object({ key: z.string(), name: Localized }).nullable(),
  /** The draft was made for another step: make a new one. */
  stale: z.boolean(),
  tasks: z.array(ApplyTaskView),
  discussions: z.array(z.object({ id: uuid, question: z.string() })),
  sendBackTo: z.array(z.object({ key: z.string(), name: Localized })),
  /** The runner's files that may be attached. */
  files: z.array(z.object({ id: uuid, title: z.string(), fileName: z.string() })),
  /** The viewer may send the item back (assigned an open task of the step, or a PM). */
  canSendBack: z.boolean(),
  /** The viewer may make or discard the draft (who asked, a PM, an assignee of an open task of the step). */
  canDraft: z.boolean(),
  /** The viewer may cancel a scheduled automatic apply (the same people). */
  canCancel: z.boolean(),
})
export type AgentApplyView = z.infer<typeof AgentApplyView>

/** `POST /agent-tasks/:id/apply`: the actions the person keeps (edited or not); the rest are left out. */
export const AgentApplyInput = z
  .object({ actions: z.array(ApplyAction).min(1).max(APPLY_MAX_ACTIONS), dropDraft: DropDraft })
  .superRefine((v, ctx) => {
    const kinds = v.actions.map((a) => a.kind)
    if (kinds.includes('send_back') && kinds.includes('task_result')) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['actions'], message: 'a send-back cannot go with task results' })
    }
    if (kinds.filter((k) => k === 'send_back').length > 1) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['actions'], message: 'one send-back at most' })
    const tasks = v.actions.flatMap((a) => (a.kind === 'task_result' ? [a.taskId] : []))
    if (new Set(tasks).size !== tasks.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['actions'], message: 'one result per task' })
    const answers = v.actions.flatMap((a) => (a.kind === 'answer' ? [a.discussionId] : []))
    if (new Set(answers).size !== answers.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['actions'], message: 'one answer per question' })
  })
export type AgentApplyInput = z.input<typeof AgentApplyInput>

/**
 * Why a draft may not land on its own in an `auto-assign` project (null: it may): only results for low-risk tasks
 * (the caller checked each target) assigned to the person who asked the runner, the run and the mapping confident,
 * nothing missing, the run complete. Never a
 * send-back, an answer or a follow-up: those always wait for a person.
 */
export function applyHold(input: {
  autonomy: string
  sensitive: boolean
  actions: readonly ApplyAction[]
  runConfidence: 'high' | 'medium' | 'low'
  mapConfidence: 'high' | 'low'
  missing: readonly string[]
  partial: boolean
  /** Every task_result target is eligible for an automatic apply. */
  eligible: boolean
  /** Every task_result target is assigned to the person who asked the runner (their consent); else its assignee confirms. */
  starterIsAssignee: boolean
}): ApplyHold | null {
  if (input.autonomy !== 'auto-assign') return 'not_auto'
  if (input.sensitive) return 'sensitive'
  const kinds = new Set(input.actions.map((a) => a.kind))
  if (kinds.has('send_back')) return 'send_back'
  if (kinds.has('answer')) return 'answers'
  if (kinds.has('follow_up')) return 'follow_ups'
  if (!kinds.has('task_result')) return 'no_result'
  if (input.runConfidence !== 'high' || input.mapConfidence !== 'high') return 'low_confidence'
  if (input.missing.length) return 'missing'
  if (input.partial) return 'partial'
  if (!input.eligible) return 'not_eligible'
  if (!input.starterIsAssignee) return 'not_starter'
  return null
}
