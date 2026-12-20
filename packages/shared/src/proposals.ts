import { z } from 'zod'
import { ActorKind } from './actors.js'

const uuid = z.string().uuid()

/**
 * `record_decision`: a decision meeting minutes found for a discussion (D14); accepting records it on the discussion.
 * `create_project`: a new project someone asked for in the chat (no project matched); an admin or a PM accepts it.
 * `switch_workflow`: someone other than a PM asked to move a work item to another workflow (workflow library D9).
 */
export const ProposalKind = z.enum(['step_advance', 'create_work_item', 'priority_change', 'raise_discussion', 'record_decision', 'create_project', 'switch_workflow', 'adapt_steps', 'xp_request', 'xp_question'])
export type ProposalKind = z.infer<typeof ProposalKind>
export const ProposalState = z.enum(['pending', 'accepted', 'rejected', 'superseded'])
export type ProposalState = z.infer<typeof ProposalState>

/**
 * Why an `auto-assign` project handed a decision back to the PM: on a `step_advance` proposal's payload
 * (`guard`, `guardDetail`), and as the reason of `task.created` / `task.proposed` events for assignments.
 */
export const GuardReason = z.enum([
  'rework',
  'repeated_rework',
  'ai_low_confidence',
  'high_priority',
  'ai_budget',
  'daily_cap',
  'no_assignee',
  'requester_changes',
  // Workflow library D3: the AI's workflow choice was not applied on its own (not confident, lighter, or a floor).
  'workflow_choice',
  // Request triage phase B (§5): a request in an auto-assign project did not skip triage because it may be the same
  // as an open request or active work, its category is one the PM always reviews, or too much work waits to start.
  'possible_duplicate',
  'triage_category',
  'triage_capacity',
])
export type GuardReason = z.infer<typeof GuardReason>

export const Proposal = z.object({
  id: uuid,
  projectId: uuid.nullable(),
  workItemId: uuid.nullable(),
  kind: ProposalKind,
  summary: z.string(),
  reason: z.string(),
  /** `guard?: GuardReason` and `guardDetail?: string` when a guard rail made this a proposal. */
  payload: z.record(z.unknown()),
  state: ProposalState,
  createdByKind: ActorKind,
  onBehalfOfId: uuid.nullable(),
  decidedById: uuid.nullable(),
  decidedByName: z.string().nullable(),
  /** `create_work_item`: the display name of the requester: the one named in the payload, else the person it was proposed for. */
  requesterName: z.string().nullable().default(null),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
})
export type Proposal = z.infer<typeof Proposal>

export const ProposalDecision = z.object({
  decision: z.enum(['accept', 'reject']),
  note: z.string().max(2000).optional(),
  /** Only used when accepting a create_work_item proposal whose payload names no project. */
  projectId: uuid.optional(),
})
export type ProposalDecision = z.infer<typeof ProposalDecision>
