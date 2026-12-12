import type { ShownApplicationState, ExamComponentInput, ResultOutcome } from '@yoda/shared'

/**
 * บุคลากรและสมรรถนะ, phase 5 (1.77.0): pure helpers for the assessment pages. Who may see and do what, the scores and
 * the outcomes are decided by the server (docs/design/staff-management-proposal.md §6.4, §7.1); these only shape them.
 */

export const APPLICATION_STATE_COLOR: Record<ShownApplicationState, string | undefined> = {
  submitted: 'info',
  returned: 'warning',
  supervisor_approved: 'info',
  document_passed: 'success',
  document_failed: 'error',
  exam: 'primary',
  published: 'success',
  withdrawn: undefined,
  in_review: 'info',
}

export const OUTCOME_COLOR: Record<ResultOutcome, string> = {
  passed: 'success',
  maintained: 'success',
  failed: 'error',
  document_failed: 'error',
  absent: 'warning',
}

/** Weights in hundredths, so 33.33 + 33.33 + 33.34 totals exactly 100 (as the server checks it). */
export function weightTotal(components: readonly Pick<ExamComponentInput, 'weight'>[]): number {
  return components.reduce((n, c) => n + Math.round(Number(c.weight || 0) * 100), 0) / 100
}

/** Why a draft exam configuration cannot be saved yet (an i18n key), or null. */
export function draftProblem(d: { components: readonly ExamComponentInput[]; passRules: Record<string, unknown> }): string | null {
  if (!d.components.length) return 'staff.assess.exam.noComponents'
  if (d.components.some((c) => !c.name.trim() || !(Number(c.maxScore) > 0) || !(Number(c.weight) > 0))) return 'staff.assess.exam.badComponent'
  if (!Object.values(d.passRules).some(Boolean)) return 'staff.assess.exam.noPassRule'
  return null
}

/** Whether every component has a score within its maximum (what finalizing asks for). */
export function scoresComplete(components: readonly { id: string; maxScore: number }[], scores: Record<string, number | null | undefined>): boolean {
  return components.every((c) => {
    const s = scores[c.id]
    return typeof s === 'number' && Number.isFinite(s) && s >= 0 && s <= c.maxScore
  })
}

/** A dashboard count: a number, or "< 5" when the server hid a small cell. */
export const cellText = (n: number | null): string => (n === null ? '< 5' : String(n))
