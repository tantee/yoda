import type { AnalysisSuggestion, CoverageCompetency, EvidenceItem, Portfolio, PortfolioCutoff } from '@yoda/shared'
import { MAX_UPLOAD_BYTES } from '@yoda/shared'

/**
 * บุคลากรและสมรรถนะ, phase 4 (1.76.0): pure helpers for แฟ้มผลงาน. Who may see and do what, the coverage and the stale
 * flags are decided by the server (docs/design/staff-management-proposal.md §6.4, §7.1); these only shape answers.
 */

/** The file types core accepts as evidence (core/src/staff/evidence-extract.ts). */
export const EVIDENCE_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
  'text/markdown',
  'image/png',
  'image/jpeg',
] as const
export const EVIDENCE_ACCEPT = '.pdf,.docx,.txt,.md,.png,.jpg,.jpeg'

/** Pre-send check with the limits core enforces; an i18n key or null. */
export function validateEvidence(file: { size: number; type: string }): 'errors.tooLarge' | 'errors.unsupportedType' | null {
  const type = file.type.split(';')[0]!.trim().toLowerCase()
  if (!(EVIDENCE_TYPES as readonly string[]).includes(type)) return 'errors.unsupportedType'
  if (file.size > MAX_UPLOAD_BYTES) return 'errors.tooLarge'
  return null
}

/** The countdown to the cut-off as an i18n key, its values and a colour. */
export function countdownOf(c: PortfolioCutoff): { key: string; values: Record<string, string | number>; color: string | undefined } {
  if (!c.closesOn) return { key: 'staff.portfolio.cutoff.none', values: {}, color: undefined }
  if (!c.open) return { key: 'staff.portfolio.cutoff.closed', values: { date: c.closesOn }, color: 'error' }
  const n = c.daysLeft ?? 0
  if (n === 0) return { key: 'staff.portfolio.cutoff.today', values: { date: c.closesOn }, color: 'error' }
  return { key: 'staff.portfolio.cutoff.daysLeft', values: { n, date: c.closesOn }, color: n <= 7 ? 'warning' : 'info' }
}

/** A competency's chip colour: reaches the threshold, has some, or none yet. */
export function coverageColor(c: Pick<CoverageCompetency, 'reachesThreshold' | 'met' | 'total'>): string | undefined {
  if (c.reachesThreshold === true || (c.reachesThreshold === null && c.total > 0 && c.met === c.total)) return 'success'
  return c.met > 0 ? 'warning' : undefined
}

export const CONFIDENCE_COLOR = { high: 'success', medium: 'info', low: undefined } as const

/** The AI's suggestions the person has not linked yet (a suggestion is only confirmed by the person). */
export function openSuggestions(e: Pick<EvidenceItem, 'analysis' | 'links'>): AnalysisSuggestion[] {
  if (e.analysis?.state !== 'proposed') return []
  const linked = new Set(e.links.map((l) => l.criterionId ?? l.skillId))
  return e.analysis.suggestions.filter((s) => !linked.has(s.id))
}

export type LinkTarget = { kind: 'criterion' | 'skill'; id: string; label: string; group: string }

/** What a piece of evidence may be linked to: the checklist's criteria and the plan's skills, minus what it has. */
export function linkTargets(p: Pick<Portfolio, 'coverage'>, e: Pick<EvidenceItem, 'links'>): LinkTarget[] {
  const linked = new Set(e.links.map((l) => l.criterionId ?? l.skillId))
  const criteria = p.coverage.competencies.flatMap((c) =>
    c.criteria.map((x) => ({ kind: 'criterion' as const, id: x.id, label: `${x.code} ${x.title}`, group: `${c.code} ${c.title}` })),
  )
  const skills = p.coverage.skills.map((s) => ({ kind: 'skill' as const, id: s.skillId, label: s.title, group: s.competencyCode }))
  return [...criteria, ...skills].filter((t) => !linked.has(t.id))
}

/** Current evidence first (newest work first), stale after. */
export function evidenceOrder(list: EvidenceItem[]): EvidenceItem[] {
  return [...list].sort((a, b) => Number(a.stale) - Number(b.stale) || b.workDate.localeCompare(a.workDate) || b.createdAt.localeCompare(a.createdAt))
}

/** The i18n key of why AI reading is unavailable (the portfolio's `aiBlock` or an item's). */
export function portfolioAiBlockKey(b: string): string {
  return b.startsWith('hr_ai_') ? `staff.skills.aiBlock.${b.slice(6)}` : `staff.portfolio.aiBlock.${b}`
}
