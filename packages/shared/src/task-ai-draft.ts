import { z } from 'zod'
import { TaskViewData, type TaskViewKey } from './task-views.js'

/**
 * The AI's draft of a person's task (docs/design/task-ai-draft.md): made in the background once the task has an
 * assignee, shown beside their form as "AI ร่างให้", and used only when they say so. It never submits or decides.
 */

/** Drafts made per task per Bangkok day: the automatic one and "draft again" alike. */
export const TASK_AI_DRAFT_DAILY_RUNS = 3

/**
 * `none`: nothing to show; `pending`: the AI writes; `runner`: a runner reads the code first; `ready`; `failed` and
 * `skipped` with a `reason` (an earlier draft may still be there).
 */
export const TaskAiDraftState = z.enum(['none', 'pending', 'runner', 'ready', 'failed', 'skipped'])
export type TaskAiDraftState = z.infer<typeof TaskAiDraftState>

/** The reasons the page explains; any other reason (rules that keep a task from the AI) shows nothing at all. */
export const TASK_AI_DRAFT_REASONS = [
  'no_helper',
  'budget',
  'unavailable',
  'failed',
  'runner_failed',
  // 1.128.1: no deep model, and this month's runner minutes are used up.
  'runner_minutes',
  // 1.122.2, a review of code: no runner new enough to read the merge request, or why its code could not be read.
  'runner_old',
  'no_mr',
  'code_gone',
  'code_no_access',
  'code_too_big',
  'code_unreadable',
] as const
export const TaskAiDraftReason = z.enum(TASK_AI_DRAFT_REASONS)
export type TaskAiDraftReason = z.infer<typeof TaskAiDraftReason>

/**
 * 1.122.2: the code a review's draft is about, for staff. `merges`: what it read, at which commit; empty: not recorded (a
 * draft from before 1.122.2, which may have read the default branch). `outdated`: the merge requests have changed since.
 */
export const TaskAiDraftCode = z.object({
  merges: z.array(z.object({ iid: z.number().int(), url: z.string(), repo: z.string(), commit: z.string() })),
  /** Read as the diff only, without the code around it. */
  diffOnly: z.boolean(),
  outdated: z.boolean(),
})
export type TaskAiDraftCode = z.infer<typeof TaskAiDraftCode>

export const TaskAiDraft = z.object({
  /** The form's fields, without anything that is the person's to say (`suggestedViewData`); null: text only. */
  data: TaskViewData.nullable(),
  text: z.string(),
  /** Staff only: how sure the AI is and what it did not have. */
  confidence: z.enum(['high', 'low']).nullable(),
  missing: z.array(z.string()),
  /** A runner wrote it from the code. */
  byRunner: z.boolean(),
  /** A review of code: what it read; null for every other draft. */
  code: TaskAiDraftCode.nullable(),
  updatedAt: z.string(),
})
export type TaskAiDraft = z.infer<typeof TaskAiDraft>

/** GET /tasks/:id/ai-draft. `runsLeft`: how often the caller may still ask for a new draft today (0: may not). */
export const TaskAiDraftResponse = z.object({
  state: TaskAiDraftState,
  reason: TaskAiDraftReason.nullable(),
  draft: TaskAiDraft.nullable(),
  runsLeft: z.number().int(),
  /** The caller may use and discard it (the task's assignee). */
  mine: z.boolean(),
})
export type TaskAiDraftResponse = z.infer<typeof TaskAiDraftResponse>

/** The views whose fields the AI may suggest; the others (approval, acceptance, questions, text) get text only. */
export const AI_DRAFT_VIEWS = ['intake', 'requirements', 'design', 'test-cases', 'code-review', 'verify', 'deploy'] as const satisfies readonly TaskViewKey[]
export type AiDraftView = (typeof AI_DRAFT_VIEWS)[number]
export const aiDraftView = (view: TaskViewKey): AiDraftView | null => AI_DRAFT_VIEWS.find((v) => v === view) ?? null

/**
 * An AI's fields with everything only a person can say taken out: test results and their evidence, the verdict on each
 * part of a design, the reviewer's ticks, the steps done and a rollback, what was delivered, a reason not to approve.
 * What stays are words to edit: cases, notes, comments, steps to do.
 */
export function suggestedViewData(data: TaskViewData): TaskViewData {
  switch (data.view) {
    case 'verify':
      return { ...data, cases: data.cases.map((c) => ({ id: c.id, title: c.title, status: 'not-run', note: c.note })) }
    case 'design':
      return { ...data, sections: data.sections.map((s) => ({ ...s, verdict: null })) }
    case 'code-review':
      return { ...data, checks: [] }
    case 'deploy':
      return { ...data, steps: data.steps.map((s) => ({ ...s, doneAt: null })), rollback: null }
    case 'acceptance':
      return { ...data, items: data.items.map((i) => ({ ...i, ok: false })), tried: false }
    case 'approval':
      return { ...data, reason: null }
    default:
      return data
  }
}
