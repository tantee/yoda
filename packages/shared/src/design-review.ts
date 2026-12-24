import { z } from 'zod'
import { WaitReason } from './runner-queue.js'

/**
 * The AI's deep review of a design before it is approved (docs/design/design-review-qa.md): what is clear, what is at
 * risk, and numbered questions the team answers until none is open. The conclusions go to the development step.
 */

/*
 * The limits. Normal work never meets them: they only stop a runaway, and the project's AI budget (or runner minutes) is
 * the real guard. A limit is told once `DESIGN_REVIEW_FEW_LEFT` or fewer are left.
 */
/** Reviews by the AI per task per Bangkok day: the automatic one and "review again" alike. */
export const DESIGN_REVIEW_DAILY_RUNS = 10
/** Reviews by a runner per task per Bangkok day. */
export const DESIGN_REVIEW_DAILY_RUNNER_RUNS = 10
/** New questions one review may ask. */
export const DESIGN_REVIEW_QUESTIONS_MAX = 30
/** Answers the AI checks on one question; after the last one a person writes the conclusion. */
export const DESIGN_REVIEW_ROUNDS_MAX = 10
/** Answers the AI checks on one task per Bangkok day. */
export const DESIGN_REVIEW_DAILY_ANSWERS = 300
export const DESIGN_REVIEW_FEW_LEFT = 3
/** What a person may tell the runner. */
export const DESIGN_REVIEW_NOTE_MAX = 2000
export const DESIGN_REVIEW_ANSWER_MAX = 4000
export const DESIGN_REVIEW_RESOLUTION_MAX = 1000

export const DESIGN_REVIEW_AREAS = ['goal', 'data', 'flow', 'edge_case', 'security', 'integration', 'quality', 'testing', 'rollout', 'other'] as const
export const DesignReviewArea = z.enum(DESIGN_REVIEW_AREAS)
export type DesignReviewArea = z.infer<typeof DesignReviewArea>

/** `blocker`: development cannot start without it; `important`: rework is likely; `minor`: worth settling. */
export const DesignReviewSeverity = z.enum(['blocker', 'important', 'minor'])
export type DesignReviewSeverity = z.infer<typeof DesignReviewSeverity>

/**
 * `none`: the task has no design review; `pending`: the AI reads the design; `ready`; `stopped` by a person before the
 * first one was done; `failed` and `skipped` with a `reason` (an earlier review may still be there).
 */
export const DesignReviewState = z.enum(['none', 'pending', 'ready', 'stopped', 'failed', 'skipped'])
export type DesignReviewState = z.infer<typeof DesignReviewState>

export const DESIGN_REVIEW_REASONS = ['no_deep_model', 'no_material', 'budget', 'unavailable', 'failed', 'no_ai', 'sensitive', 'restricted'] as const
export const DesignReviewReason = z.enum(DESIGN_REVIEW_REASONS)
export type DesignReviewReason = z.infer<typeof DesignReviewReason>

/** Why an answer was not checked; it stays on record and can be sent again. */
export const DesignAnswerFailure = z.enum(['budget', 'unavailable', 'failed', 'stopped'])
export type DesignAnswerFailure = z.infer<typeof DesignAnswerFailure>

export const DesignReviewRisk = z.object({
  title: z.string(),
  detail: z.string(),
  area: DesignReviewArea,
  severity: DesignReviewSeverity,
  /** Where in the material it comes from. */
  source: z.string(),
  /** Found by a runner's deeper look. */
  byRunner: z.boolean().optional(),
})
export type DesignReviewRisk = z.infer<typeof DesignReviewRisk>

/** What a review says besides its questions. */
export const DesignReviewBody = z.object({
  summary: z.string(),
  clear: z.array(z.string()),
  risks: z.array(DesignReviewRisk),
  /** Decisions the design already makes that development must follow. */
  decisions: z.array(z.string()),
  /** What the AI needed and did not have. */
  missing: z.array(z.string()),
  confidence: z.enum(['high', 'low']),
})
export type DesignReviewBody = z.infer<typeof DesignReviewBody>

/** What the work item lacks, found by code rather than by the AI. */
export const DesignReviewGap = z.enum(['design', 'requirements'])
export type DesignReviewGap = z.infer<typeof DesignReviewGap>

/**
 * A runner's deeper look, which only a person asks for. `queued` and `running`: it works; `done`: its findings are in the
 * review; `outdated`: the design changed while it worked, so its findings wait for a person; `failed` with a `reason`;
 * `stopped` by a person.
 */
export const DesignRunnerState = z.enum(['none', 'queued', 'running', 'done', 'outdated', 'failed', 'stopped'])
export type DesignRunnerState = z.infer<typeof DesignRunnerState>

/** Why no runner can be asked now. */
export const DesignRunnerBlock = z.enum(['no_repo', 'no_runner', 'runner_offline', 'runner_minutes', 'design_runner_limit'])
export type DesignRunnerBlock = z.infer<typeof DesignRunnerBlock>

export const DesignRunnerLook = z.object({
  state: DesignRunnerState,
  /** Why it failed: `unreadable_result`, or the agent task's own reason. */
  reason: z.string().nullable(),
  /** What the person was not satisfied with. */
  note: z.string(),
  byName: z.string().nullable(),
  at: z.string().nullable(),
  /** The design version it read. */
  designN: z.number().int().nullable(),
  /** What it says in short, once it is done (or outdated). */
  summary: z.string().nullable(),
  /** Its latest progress note while it runs. */
  progress: z.string().nullable(),
  /** Why it still waits for a runner. */
  waitReasons: z.array(WaitReason),
  blocked: DesignRunnerBlock.nullable(),
  /** Runner reviews the caller may still ask for today. */
  runsLeft: z.number().int(),
})
export type DesignRunnerLook = z.infer<typeof DesignRunnerLook>

/** One answer (or a person's own conclusion, `settle`), in order: the thread and the audit trail of a question. */
export const DesignReviewTurn = z.object({
  id: z.string().uuid(),
  kind: z.enum(['answer', 'settle']),
  /** What was asked when this was written (the question, or the AI's follow-up). */
  ask: z.string(),
  text: z.string(),
  byName: z.string().nullable(),
  at: z.string(),
  verdict: z.enum(['resolved', 'follow_up']).nullable(),
  failed: DesignAnswerFailure.nullable(),
})
export type DesignReviewTurn = z.infer<typeof DesignReviewTurn>

export const DesignReviewQuestion = z.object({
  id: z.string().uuid(),
  n: z.number().int(),
  question: z.string(),
  /** What is asked now: the question, or the AI's last follow-up. */
  ask: z.string(),
  why: z.string(),
  area: DesignReviewArea,
  severity: DesignReviewSeverity,
  options: z.array(z.string()),
  source: z.string(),
  /** `checking`: an answer waits for the AI. */
  state: z.enum(['open', 'checking', 'resolved']),
  resolution: z.string().nullable(),
  /** A person wrote the conclusion themselves. */
  settledByPerson: z.boolean(),
  /** Answers the AI may still check. */
  roundsLeft: z.number().int(),
  /** Asked by a runner's deeper look. */
  byRunner: z.boolean(),
  turns: z.array(DesignReviewTurn),
})
export type DesignReviewQuestion = z.infer<typeof DesignReviewQuestion>

/** GET /tasks/:id/design-review; every change answers with the same. */
export const DesignReviewResponse = z.object({
  state: DesignReviewState,
  reason: DesignReviewReason.nullable(),
  review: DesignReviewBody.nullable(),
  gaps: z.array(DesignReviewGap),
  questions: z.array(DesignReviewQuestion),
  /** Questions without a conclusion yet. */
  openCount: z.number().int(),
  /** The design or the requirements changed after this review. */
  stale: z.boolean(),
  /** The design workspace version it read. */
  designN: z.number().int().nullable(),
  updatedAt: z.string().nullable(),
  /** The caller may answer, conclude, stop and ask for a new review. */
  canAnswer: z.boolean(),
  /** Reviews the caller may still ask for today. */
  runsLeft: z.number().int(),
  /** Answers the AI may still check today. */
  answersLeft: z.number().int(),
  /** A deep model can check answers; without one a person writes each conclusion. */
  checks: z.boolean(),
  runner: DesignRunnerLook,
})
export type DesignReviewResponse = z.infer<typeof DesignReviewResponse>

export const DesignReviewAnswerInput = z.object({ answer: z.string().trim().min(1).max(DESIGN_REVIEW_ANSWER_MAX) })
export type DesignReviewAnswerInput = z.infer<typeof DesignReviewAnswerInput>
export const DesignReviewSettleInput = z.object({ resolution: z.string().trim().min(1).max(DESIGN_REVIEW_RESOLUTION_MAX) })
export type DesignReviewSettleInput = z.infer<typeof DesignReviewSettleInput>
export const DesignReviewRunnerInput = z.object({ note: z.string().trim().max(DESIGN_REVIEW_NOTE_MAX).default('') })
export type DesignReviewRunnerInput = z.infer<typeof DesignReviewRunnerInput>

const same = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase()

/** The deep model's findings with the runner's added (marked, repeats left out); either may be missing. */
export function mergeReviews(own: DesignReviewBody | null, runner: DesignReviewBody | null): DesignReviewBody | null {
  if (!runner) return own
  const risks = runner.risks.map((r) => ({ ...r, byRunner: true }))
  if (!own) return { ...runner, risks }
  const add = (a: string[], b: string[]) => [...a, ...b.filter((x) => !a.some((y) => same(y) === same(x)))]
  return {
    ...own,
    clear: add(own.clear, runner.clear),
    risks: [...own.risks, ...risks.filter((r) => !own.risks.some((o) => same(o.title) === same(r.title)))],
    decisions: add(own.decisions, runner.decisions),
    missing: add(own.missing, runner.missing),
  }
}

/** The approval of a design: the workflow's `approve-design`, or any approval worked in the design workspace. */
export const isDesignApproval = (t: { key: string; type: string; role: string; workspace?: string | null }): boolean =>
  t.type === 'approval' && t.role !== 'REQUESTER' && (t.key === 'approve-design' || t.workspace === 'design')

const WORDS = {
  th: { settled: 'ข้อที่ได้ข้อสรุปแล้ว', decisions: 'การตัดสินใจในแบบที่ต้องทำตาม', open: 'ยังไม่ได้ข้อสรุป (ถามทีมก่อนลงมือ อย่าเดา)' },
  en: { settled: 'Settled questions', decisions: 'Design decisions to follow', open: 'Not settled yet (ask the team first, do not guess)' },
}
const line = (s: string) => s.replace(/\s+/g, ' ').trim()

/**
 * The agreements and conclusions of a review as Markdown: what the approval hands to development and what the review
 * card shows as it goes. Empty when there is nothing to hand on.
 */
export function designAgreements(o: { decisions: readonly string[]; questions: readonly Pick<DesignReviewQuestion, 'n' | 'question' | 'ask' | 'state' | 'resolution'>[] }, lang: 'th' | 'en'): string {
  const w = WORDS[lang]
  const settled = o.questions.filter((q) => q.state === 'resolved' && q.resolution)
  const open = o.questions.filter((q) => q.state !== 'resolved')
  const part = (title: string, rows: string[]) => (rows.length ? `### ${title}\n\n${rows.join('\n')}` : '')
  return [
    part(w.settled, settled.map((q) => `- **${line(q.question)}** → ${line(q.resolution!)}`)),
    part(w.decisions, o.decisions.map(line).filter(Boolean).map((d) => `- ${d}`)),
    part(w.open, open.map((q) => `- ${line(q.ask)}`)),
  ]
    .filter(Boolean)
    .join('\n\n')
}
