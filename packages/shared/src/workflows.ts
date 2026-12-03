import { z } from 'zod'
import { LocalizedText, PolicyTag } from './work.js'

const uuid = z.string().uuid()

/** How sure the AI is of a workflow choice (workflow library D4); calibrated from corrections later (phase C). */
export const WorkflowConfidence = z.enum(['high', 'medium', 'low'])
export type WorkflowConfidence = z.infer<typeof WorkflowConfidence>

/** `POST /projects/:id/workflow-suggestion`: what the create dialog has typed so far. */
export const WorkflowSuggestRequest = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(10000).default(''),
})
export type WorkflowSuggestRequest = z.infer<typeof WorkflowSuggestRequest>

/**
 * A workflow suggestion: the AI's pick, checked by code against the policy floors and the project's workflows.
 * `source: 'default'` means no AI suggestion was available (no model, "do not send to AI", or it failed): `key`
 * is the project default and the reason says why.
 */
export const WorkflowSuggestion = z.object({
  suggestionId: uuid.nullable(),
  key: z.string(),
  confidence: WorkflowConfidence,
  reason: LocalizedText,
  alternatives: z.array(z.string()).max(3),
  /** Policy tags this request needs, from the request itself (not the AI). */
  requiredTags: z.array(PolicyTag),
  source: z.enum(['ai', 'default']),
})
export type WorkflowSuggestion = z.infer<typeof WorkflowSuggestion>

/** `POST /work-items/:id/switch-workflow`: move the item to another workflow (D9). */
export const WorkItemSwitchWorkflow = z.object({
  templateKey: z.string().min(1).max(60),
  reason: z.string().trim().min(1).max(2000),
})
export type WorkItemSwitchWorkflow = z.infer<typeof WorkItemSwitchWorkflow>

/** The answer to a switch request: done at once (PM / admin), or a proposal for the PMs (anyone else). */
export const WorkflowSwitchResult = z.object({
  outcome: z.enum(['switched', 'proposed']),
  proposalId: uuid.nullable(),
  /** Accepted tasks the new workflow kept (same key, type and role; never approvals). */
  carried: z.array(z.string()),
})
export type WorkflowSwitchResult = z.infer<typeof WorkflowSwitchResult>

/** What the summary card shows about the workflow the request will use. */
export const IntakeWorkflow = z.object({
  name: LocalizedText,
  confidence: WorkflowConfidence,
  reason: LocalizedText.nullable(),
  /** Why the AI's own choice was not kept (a policy floor, or a workflow the project does not use); null when kept. */
  replaced: z.string().nullable().default(null),
  /** The key the AI chose (kept for learning, also when it was replaced); null when it chose none. */
  suggestedKey: z.string().nullable().default(null),
})
export type IntakeWorkflow = z.infer<typeof IntakeWorkflow>
