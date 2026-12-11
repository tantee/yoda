import type { CoverageCompetency, CoverageSkill } from '@yoda/shared'

/**
 * The coverage checklist and gap summary (proposal §9 "Coverage and gap": computed in code, not by the AI). The rules
 * are data (D10): which competencies the target career level needs comes from the cycle's rubric version (track
 * requirements), the criteria and their `rule` from the same version, the threshold per competency and level from its
 * thresholds, and how old evidence may be from the cycle's certification policy. Nothing here is a score (D12): a
 * criterion is covered or not, and a competency's coverage reaches the threshold or not.
 *
 * Pure functions, tested as tables; portfolio.ts reads the rows.
 */

export type ReqRow = { competencyId: string; code: string; title: string; requiredLevel: number }
export type CriterionRow = { id: string; competencyId: string; variant: string; level: number; code: string; title: string; manualReview: boolean; rule: Record<string, unknown> }
export type ThresholdRow = { competencyId: string; variant: string; level: number; minPercent: number; operator: '>' | '>=' }
export type LinkRow = { evidenceId: string; criterionId: string | null; skillId: string | null }
export type PlanSkill = { skillId: string; title: string; competencyCode: string }

/** A criterion's `rule.minEvidence` (a whole number from 1 to 20), else 1: how many distinct pieces of evidence cover it. */
export function minEvidenceOf(rule: Record<string, unknown>): number {
  const n = rule.minEvidence
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 20 ? n : 1
}

/**
 * The criteria of each required competency at its required level. A rubric may hold variants of a competency's
 * criteria: the default variant (`''`) is used, else the first variant by name, so one set is counted, never two.
 */
export function criteriaFor(reqs: readonly ReqRow[], criteria: readonly CriterionRow[]): Map<string, { variant: string; rows: CriterionRow[] }> {
  const out = new Map<string, { variant: string; rows: CriterionRow[] }>()
  for (const r of reqs) {
    const at = criteria.filter((c) => c.competencyId === r.competencyId && c.level === r.requiredLevel)
    if (!at.length) {
      out.set(r.competencyId, { variant: '', rows: [] })
      continue
    }
    const variants = [...new Set(at.map((c) => c.variant))].sort()
    const variant = variants.includes('') ? '' : variants[0]!
    out.set(r.competencyId, { variant, rows: at.filter((c) => c.variant === variant).sort((a, b) => a.code.localeCompare(b.code)) })
  }
  return out
}

/** `date` minus whole months (the day clamped to the month's end), as YYYY-MM-DD. */
export function minusMonths(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  const total = y * 12 + (m - 1) - months
  const ny = Math.floor(total / 12)
  const nm = total - ny * 12
  const last = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate()
  return `${String(ny).padStart(4, '0')}-${String(nm + 1).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`
}

/**
 * Stale evidence is shown and not counted: past its own `staleAfter` date, or, when the cycle's policy sets
 * `evidenceMaxAgeMonths`, done more than that many months before the cut-off (today when the timeline has none).
 */
export function isStale(item: { workDate: string; staleAfter: string | null }, o: { today: string; cutoff: string | null; maxAgeMonths: number | null | undefined }): boolean {
  if (item.staleAfter && item.staleAfter < o.today) return true
  if (o.maxAgeMonths) return item.workDate < minusMonths(o.cutoff ?? o.today, o.maxAgeMonths)
  return false
}

/** Whether `percent` reaches the threshold under its operator (`>` or `>=`), with no rounding. */
export function reaches(percent: number, t: { minPercent: number; operator: '>' | '>=' }): boolean {
  return t.operator === '>' ? percent > t.minPercent : percent >= t.minPercent
}

/**
 * The checklist: per required competency, each criterion with the distinct, counted (current, not removed) evidence
 * linked to it (one document counts once however often it is linked), met when it reaches the criterion's
 * `minEvidence`; the share of criteria met (every criterion in the denominator) against the threshold. Plan skills
 * show how many counted pieces of evidence each has.
 */
export function coverageOf(input: {
  reqs: readonly ReqRow[]
  criteria: readonly CriterionRow[]
  thresholds: readonly ThresholdRow[]
  links: readonly LinkRow[]
  counted: ReadonlySet<string>
  skills: readonly PlanSkill[]
}): { competencies: CoverageCompetency[]; skills: CoverageSkill[]; criteriaMet: number; criteria: number } {
  const byCriterion = new Map<string, Set<string>>()
  const bySkill = new Map<string, Set<string>>()
  for (const l of input.links) {
    if (!input.counted.has(l.evidenceId)) continue
    if (l.criterionId) byCriterion.set(l.criterionId, (byCriterion.get(l.criterionId) ?? new Set()).add(l.evidenceId))
    if (l.skillId) bySkill.set(l.skillId, (bySkill.get(l.skillId) ?? new Set()).add(l.evidenceId))
  }
  const sets = criteriaFor(input.reqs, input.criteria)
  const competencies: CoverageCompetency[] = input.reqs.map((r) => {
    const set = sets.get(r.competencyId)!
    const criteria = set.rows.map((c) => {
      const minEvidence = minEvidenceOf(c.rule)
      const evidenceCount = byCriterion.get(c.id)?.size ?? 0
      return { id: c.id, code: c.code, title: c.title, manualReview: c.manualReview, minEvidence, evidenceCount, met: evidenceCount >= minEvidence }
    })
    const met = criteria.filter((c) => c.met).length
    const total = criteria.length
    const percent = total ? (met * 100) / total : 0
    const t = input.thresholds.find((x) => x.competencyId === r.competencyId && x.variant === set.variant && x.level === r.requiredLevel)
    const threshold = t ? { minPercent: t.minPercent, operator: t.operator } : null
    return { competencyId: r.competencyId, code: r.code, title: r.title, requiredLevel: r.requiredLevel, variant: set.variant, criteria, met, total, percent, threshold, reachesThreshold: threshold && total ? reaches(percent, threshold) : null }
  })
  return {
    competencies,
    skills: input.skills.map((s) => ({ skillId: s.skillId, title: s.title, competencyCode: s.competencyCode, evidenceCount: bySkill.get(s.skillId)?.size ?? 0 })),
    criteriaMet: competencies.reduce((n, c) => n + c.met, 0),
    criteria: competencies.reduce((n, c) => n + c.total, 0),
  }
}

const pct = (n: number) => `${Math.floor(n)}%`

/** What is missing, in plain Thai, by rules: per competency below its threshold or with uncovered criteria, then skills and stale evidence. */
export function gapsOf(c: { competencies: readonly CoverageCompetency[]; skills: readonly CoverageSkill[] }, staleCount: number): string[] {
  const out: string[] = []
  for (const k of c.competencies) {
    if (!k.total) {
      out.push(`${k.code} ${k.title}: เกณฑ์ของรอบนี้ยังไม่มีข้อกำหนดเอกสารสำหรับระดับ ${k.requiredLevel}`)
      continue
    }
    const open = k.criteria.filter((x) => !x.met)
    if (!open.length) continue
    const list = open.map((x) => (x.minEvidence > 1 ? `${x.code} (ต้องมี ${x.minEvidence} ชิ้น มี ${x.evidenceCount})` : x.code)).join(', ')
    const bar = k.threshold ? `; ครบ ${k.met} จาก ${k.total} (${pct(k.percent)}) ${k.reachesThreshold ? 'ถึง' : 'ยังไม่ถึง'}เกณฑ์ ${k.threshold.minPercent}%` : ''
    out.push(`${k.code} ${k.title}: ยังขาดหลักฐานตามเกณฑ์ ${list}${bar}`)
  }
  const bare = c.skills.filter((s) => !s.evidenceCount)
  if (bare.length) out.push(`ทักษะที่หัวหน้าเลือกให้แต่ยังไม่มีหลักฐาน: ${bare.map((s) => s.title).join(', ')}`)
  if (staleCount) out.push(`หลักฐาน ${staleCount} ชิ้นเก่าเกินช่วงที่นับ ควรแนบผลงานที่ใหม่กว่า`)
  return out
}
