import type { CertStatus, CutoverResult, PlanState, SkillSummary, TeamPlan } from '@yoda/shared'
import { CUTOVER_SECTIONS } from '@yoda/shared'

/**
 * บุคลากรและสมรรถนะ, phase 3 (1.75.0): pure helpers for team plans, สมรรถนะของฉัน and the cut-over import. Who may
 * see and do what is decided by the server (docs/design/staff-management-proposal.md §7.1); these only shape answers.
 */

export const PLAN_STATE_COLOR: Record<PlanState, string | undefined> = { draft: 'warning', submitted: 'info', approved: 'success' }

export const CERT_STATUS_COLOR: Record<CertStatus, string | undefined> = {
  current: 'success',
  continuing: 'success',
  renewal_due: 'warning',
  expired: 'error',
  conditional: 'warning',
  pending_verification: 'info',
  needs_reverification: 'warning',
  not_certified: undefined,
}

/** A problem the server names (`no_expectation:<staffId>`, `skills:<track>:<fc>`, `no_rubric`) as an i18n key and its values. */
export function problemOf(p: string, plan: Pick<TeamPlan, 'members'>): { key: string; values: Record<string, string> } {
  const [kind, a = '', b = ''] = p.split(':')
  if (kind === 'no_expectation') return { key: 'staff.plan.problem.noExpectation', values: { name: plan.members.find((m) => m.staffId === a)?.name ?? '' } }
  if (kind === 'skills') return { key: 'staff.plan.problem.skills', values: { track: a, fc: b } }
  return { key: 'staff.plan.problem.noRubric', values: {} }
}

/** Approved skills that may be chosen for a competency (linked to it), in Thai order. */
export function skillsFor(list: SkillSummary[], fc: string | null): SkillSummary[] {
  const collator = new Intl.Collator('th')
  return list.filter((s) => s.state === 'approved' && (!fc || s.fcCodes.includes(fc))).sort((a, b) => collator.compare(a.title, b.title))
}

/** Levels 1 to `max`, for a level picker. */
export const levelsUpTo = (max: number): number[] => Array.from({ length: Math.max(0, max) }, (_, i) => i + 1)

/** Whether a cut-over dry run may be applied: readable, no error, something to write. */
export function cutoverApplicable(r: CutoverResult | null): boolean {
  if (!r || !r.dryRun || r.fileError || r.errors.length) return false
  return CUTOVER_SECTIONS.some((s) => r.counts[s].create > 0)
}
