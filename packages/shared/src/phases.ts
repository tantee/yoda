import { z } from 'zod'
import { MergeRequestState, PipelineStatus } from './gitlab.js'
import { FEATURE_FLAG, LocalizedText, TaskState } from './work.js'

/**
 * Development phases (1.53.0, docs/design/dev-phases.md). When an approved design splits development into phases, the
 * AI proposes a phase plan; a person confirms or edits it (an auto-assign project applies it at once). The workflow's
 * "repeat per phase" step then runs once per phase, each phase as its own work item (its own branch, merge request,
 * checks and release item), and the item moves on when every phase is done.
 */

const uuid = z.string().uuid()

/** Where the plan stands: the AI is drafting it, it waits for a person, it is confirmed, or the step runs as one. */
export const PhasePlanState = z.enum(['planning', 'proposed', 'confirmed', 'single'])
export type PhasePlanState = z.infer<typeof PhasePlanState>

/**
 * How a phase that depends on another starts: `after-merge` (default) from the default branch once the earlier phase's
 * merge requests merged; `stacked` from the earlier phase's branch as soon as its code review is done (faster, the
 * merge request then shows the earlier phase's commits until those merge).
 */
export const PhaseBranchMode = z.enum(['after-merge', 'stacked'])
export type PhaseBranchMode = z.infer<typeof PhaseBranchMode>

/** Stored states; `waiting` is shown for a planned phase whose start condition does not hold yet. */
export const PhaseState = z.enum(['planned', 'running', 'held', 'done', 'cancelled'])
export type PhaseState = z.infer<typeof PhaseState>
export const PhaseShownState = z.enum(['planned', 'waiting', 'running', 'held', 'done', 'cancelled'])
export type PhaseShownState = z.infer<typeof PhaseShownState>

export const MAX_PHASES = 12

/** One phase as a person (or the AI) writes it. `dependsOn`: positions (0-based) of earlier phases in the same list. */
export const PhaseInput = z.object({
  /** An existing phase (kept, edited or moved); absent for a new one. */
  id: uuid.optional(),
  /** A new phase split from this existing one (recorded as a split in the audit). */
  splitFrom: uuid.optional(),
  title: z.string().trim().min(1).max(200),
  scope: z.string().max(8000).default(''),
  acceptance: z.string().max(8000).default(''),
  testCases: z.string().max(8000).default(''),
  dependsOn: z.array(z.number().int().min(0).max(MAX_PHASES - 1)).max(MAX_PHASES).default([]),
  shipsSeparately: z.boolean().default(false),
  featureFlag: z.string().regex(FEATURE_FLAG).nullable().default(null),
  branchMode: PhaseBranchMode.nullable().default(null),
  /**
   * 1.67.0: the repositories the phase changes (ids of the item's repositories). In a work item across several
   * repositories each phase works exactly one; empty: every repository of the item (one-repository items, as before).
   */
  repoIds: z.array(uuid).max(20).default([]),
})
export type PhaseInput = z.infer<typeof PhaseInput>

/** PUT /work-items/:id/phases: confirm (or change) the plan. A reason is required once the plan was confirmed. */
export const PhasePlanInput = z.object({
  phases: z.array(PhaseInput).min(2).max(MAX_PHASES),
  branchMode: PhaseBranchMode.default('after-merge'),
  reason: z.string().trim().max(2000).default(''),
})
export type PhasePlanInput = z.infer<typeof PhasePlanInput>

/** A reason for a change to a confirmed plan (run as one phase, cancel a phase). */
export const PhaseReasonInput = z.object({ reason: z.string().trim().min(1).max(2000) })
export type PhaseReasonInput = z.infer<typeof PhaseReasonInput>

/** Why a planned phase has not started. */
export const PhaseWait = z.enum(['plan_unconfirmed', 'step_not_reached', 'depends_on', 'merge', 'parent_away', 'upstream', 'project'])
export type PhaseWait = z.infer<typeof PhaseWait>

export const PhaseView = z.object({
  id: uuid,
  position: z.number().int(),
  title: z.string(),
  scope: z.string(),
  acceptance: z.string(),
  testCases: z.string(),
  /** Ids of the phases it waits for. */
  dependsOn: z.array(uuid),
  shipsSeparately: z.boolean(),
  featureFlag: z.string().nullable(),
  branchMode: PhaseBranchMode.nullable(),
  state: PhaseShownState,
  wait: PhaseWait.nullable(),
  cancelReason: z.string().nullable(),
  /** 1.67.0: the repositories it changes (empty: every repository of the item). */
  repos: z.array(z.object({ id: uuid, path: z.string() })).default([]),
  /** The phase's own work item, once it started. */
  child: z
    .object({
      id: uuid,
      title: z.string(),
      state: z.string(),
      currentStepKey: z.string().nullable(),
      /** Its tasks in the repeated step (implement, tests, review…), latest attempt each: the checks. */
      tasks: z.array(z.object({ key: z.string(), title: LocalizedText, state: TaskState, attempt: z.number().int() })),
    })
    .nullable(),
  mrs: z.array(
    z.object({ id: uuid, repoPath: z.string(), mrIid: z.number().int(), url: z.string(), state: MergeRequestState, pipeline: PipelineStatus, draft: z.boolean(), sourceBranch: z.string() }),
  ),
})
export type PhaseView = z.infer<typeof PhaseView>

/** GET /work-items/:id/phases. */
export const PhasePlanView = z.object({
  /** The workflow step that repeats per phase; null when the workflow has none (no plan possible). */
  stepKey: z.string().nullable(),
  stepName: LocalizedText.nullable(),
  plan: z
    .object({
      state: PhasePlanState,
      branchMode: PhaseBranchMode,
      source: z.enum(['ai', 'person']),
      /** The AI's reason for the split (or for keeping it one phase). */
      reason: LocalizedText.nullable(),
      confirmedAt: z.string().nullable(),
      confirmedByName: z.string().nullable(),
      updatedAt: z.string(),
    })
    .nullable(),
  phases: z.array(PhaseView),
  /** May this person propose, confirm and change the plan (PM, SA, stream lead or admin)? */
  canPlan: z.boolean(),
  /** The step's own tasks started without phases: a plan can no longer apply until it is reopened. */
  stepStarted: z.boolean(),
  /** 1.67.0: the item's repositories (for the phase editor's repository choice), with their scope. */
  repos: z.array(z.object({ id: uuid, path: z.string(), role: z.string().nullable(), scope: z.enum(['change', 'no_change']).nullable() })).default([]),
})
export type PhasePlanView = z.infer<typeof PhasePlanView>

/** Words in an approved design that say it is split into phases (Thai and English). */
export const PHASE_MARKERS = /(?:เฟส|ระยะที่|phase|stage|milestone)\s*(?:ที่\s*)?(?:\d|[๑-๙]|one\b|two\b|i\b|ii\b)/iu

/** Does the text read as a design split into phases? At least two distinct phase markers. */
export function mentionsPhases(text: string): boolean {
  const found = new Set<string>()
  const re = new RegExp(PHASE_MARKERS.source, 'giu')
  for (const m of text.matchAll(re)) found.add(m[0].toLowerCase().replace(/\s+/g, ''))
  return found.size >= 2
}
