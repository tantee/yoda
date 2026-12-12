import type { CompetencyScore, CriterionScore, DocumentScore, ScoreBand } from '@yoda/shared'
import { criteriaFor, minEvidenceOf, type CriterionRow, type LinkRow, type ReqRow, type ThresholdRow } from './coverage.js'

/**
 * The deterministic scorer (proposal §6.4, §12; D10, D12): code, never the AI. Pure functions over the submitted
 * snapshot, tested as fixture tables.
 *
 * - A criterion's points come from its `rule`: `bands` [{ minEvidence, points }] (the highest band the distinct
 *   evidence count reaches), else `minEvidence` (and `points`, default 1) for all or nothing. A manual-review criterion
 *   scores what the committee entered (with a reason), 0 until then, and stays in the denominator.
 * - One document counts once per criterion however often it is linked; stale evidence does not count.
 * - A competency the track needs at the level with no criteria in the rubric is unknown (never a pass): every
 *   required competency is in the verdict, and every criterion is in its competency's denominator.
 * - Percentages compare as exact fractions (BigInt): 2 of 3 is below a 66.67% threshold under either operator, and
 *   nothing is rounded across a threshold. Shown percentages are cut (never rounded up) to two decimals.
 */

// ---- exact numbers ----

/** A decimal string or number with up to two places as an integer count of hundredths ("66.67" → 6667n). */
export function hundredths(v: string | number): bigint {
  const s = typeof v === 'number' ? v.toFixed(2) : v.trim()
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(s)
  if (!m) throw new Error(`not a two-place decimal: ${s}`)
  const n = BigInt(m[2]!) * 100n + BigInt((m[3] ?? '').padEnd(2, '0') || '0')
  return m[1] ? -n : n
}

/** An exact non-negative fraction. */
export type Fraction = { num: bigint; den: bigint }

export const frac = (num: bigint, den: bigint): Fraction => {
  if (den <= 0n) throw new Error('denominator must be positive')
  return { num, den }
}

export const add = (a: Fraction, b: Fraction): Fraction => frac(a.num * b.den + b.num * a.den, a.den * b.den)

/** -1, 0 or 1. */
export const compare = (a: Fraction, b: Fraction): number => {
  const l = a.num * b.den
  const r = b.num * a.den
  return l < r ? -1 : l > r ? 1 : 0
}

/** Whether `value` reaches `bar` under `operator` (`>` strictly above, `>=` at or above). */
export const meets = (value: Fraction, bar: Fraction, operator: '>' | '>='): boolean => (operator === '>' ? compare(value, bar) > 0 : compare(value, bar) >= 0)

/** A fraction cut (not rounded) to two decimals, as a string ("66.66"). */
export function cut2(f: Fraction): string {
  const h = (f.num * 100n) / f.den
  const neg = h < 0n
  const a = neg ? -h : h
  return `${neg ? '-' : ''}${a / 100n}.${String(a % 100n).padStart(2, '0')}`
}

const lowest = (f: Fraction): Fraction => {
  let a = f.num < 0n ? -f.num : f.num
  let b = f.den
  while (b) [a, b] = [b, a % b]
  return a ? frac(f.num / a, f.den / a) : frac(0n, 1n)
}

/** "numerator/denominator" in lowest terms: what the published result keeps. */
export const fractionText = (f: Fraction): string => {
  const l = lowest(f)
  return `${l.num}/${l.den}`
}

// ---- the document scorer ----

/** A criterion's bands from its rule (whole numbers only; anything else is ignored), highest first. */
export function bandsOf(rule: Record<string, unknown>): ScoreBand[] | null {
  const b = rule.bands
  if (!Array.isArray(b)) return null
  const ok = b.filter(
    (x): x is ScoreBand =>
      !!x && typeof x === 'object' && Number.isInteger((x as ScoreBand).minEvidence) && (x as ScoreBand).minEvidence >= 0 && Number.isInteger((x as ScoreBand).points) && (x as ScoreBand).points >= 0,
  )
  return ok.length ? [...ok].sort((x, y) => y.minEvidence - x.minEvidence || y.points - x.points) : null
}

/** A criterion's points for `count` distinct counted pieces of evidence, and its maximum. */
export function criterionPoints(rule: Record<string, unknown>, count: number): { points: number; maxPoints: number } {
  const bands = bandsOf(rule)
  if (bands) {
    const maxPoints = Math.max(...bands.map((b) => b.points))
    return { points: bands.find((b) => count >= b.minEvidence)?.points ?? 0, maxPoints }
  }
  const p = rule.points
  const maxPoints = typeof p === 'number' && Number.isInteger(p) && p >= 1 && p <= 100 ? p : 1
  return { points: count >= minEvidenceOf(rule) ? maxPoints : 0, maxPoints }
}

export type ScoreInput = {
  reqs: readonly ReqRow[]
  criteria: readonly CriterionRow[]
  thresholds: readonly (Omit<ThresholdRow, 'minPercent'> & { minPercent: string | number })[]
  links: readonly LinkRow[]
  /** Evidence that counts (submitted, not stale). */
  counted: ReadonlySet<string>
  /** The committee's manual scores by criterion (the latest each). */
  manual: ReadonlyMap<string, number>
}

export function scoreDocument(input: ScoreInput): DocumentScore {
  const byCriterion = new Map<string, Set<string>>()
  for (const l of input.links) {
    if (!l.criterionId || !input.counted.has(l.evidenceId)) continue
    byCriterion.set(l.criterionId, (byCriterion.get(l.criterionId) ?? new Set()).add(l.evidenceId))
  }
  const sets = criteriaFor(input.reqs, input.criteria)
  let pending = 0
  const competencies: CompetencyScore[] = input.reqs.map((r) => {
    const set = sets.get(r.competencyId)!
    const criteria: CriterionScore[] = set.rows.map((c) => {
      const evidenceCount = byCriterion.get(c.id)?.size ?? 0
      const auto = criterionPoints(c.rule, evidenceCount)
      if (!c.manualReview) return { criterionId: c.id, code: c.code, title: c.title, manualReview: false, evidenceCount, points: auto.points, maxPoints: auto.maxPoints, pendingManual: false }
      const m = input.manual.get(c.id)
      if (m === undefined) pending++
      return { criterionId: c.id, code: c.code, title: c.title, manualReview: true, evidenceCount, points: m === undefined ? 0 : Math.min(m, auto.maxPoints), maxPoints: auto.maxPoints, pendingManual: m === undefined }
    })
    const points = criteria.reduce((n, c) => n + c.points, 0)
    const maxPoints = criteria.reduce((n, c) => n + c.maxPoints, 0)
    const t = input.thresholds.find((x) => x.competencyId === r.competencyId && x.variant === set.variant && x.level === r.requiredLevel)
    const share = maxPoints ? frac(BigInt(points) * 10000n, BigInt(maxPoints)) : null // in hundredths of a percent
    const reachesThreshold = t && share ? meets(share, frac(hundredths(t.minPercent), 1n), t.operator) : null
    return {
      competencyId: r.competencyId,
      code: r.code,
      title: r.title,
      requiredLevel: r.requiredLevel,
      criteria,
      points,
      maxPoints,
      percent: share ? Number(cut2(frac(share.num, share.den * 100n))) : 0,
      threshold: t ? { minPercent: Number(t.minPercent), operator: t.operator } : null,
      reaches: reachesThreshold,
    }
  })
  return { competencies, passes: competencies.length > 0 && competencies.every((c) => c.reaches === true), pendingManual: pending }
}

// ---- the exam total ----

export type ExamComponentRule = { id: string; maxScore: string | number; weight: string | number; minPercent: string | number | null }
export type PassRuleData = { minTotal: number; operator: '>' | '>=' }

/** Weights of a configuration total exactly 100 (checked in hundredths, so 33.33 + 33.33 + 33.34 is fine). */
export const weightsTotal100 = (components: readonly { weight: string | number }[]): boolean => components.reduce((n, c) => n + hundredths(c.weight), 0n) === 10000n

/**
 * The weighted total (0 to 100) of the scores, Σ score ÷ max × weight, exact; whether every component reaches its
 * minimum share; and the verdict against the pass rule of the target level. A missing score fails (it counts 0).
 */
export function examResult(components: readonly ExamComponentRule[], scores: ReadonlyMap<string, string | number>, rule: PassRuleData): { total: Fraction; minimumsMet: boolean; passes: boolean } {
  let total = frac(0n, 1n)
  let minimumsMet = true
  for (const c of components) {
    const s = scores.get(c.id)
    const score = s === undefined ? 0n : hundredths(s)
    const max = hundredths(c.maxScore)
    // score/max × weight, with weight in hundredths: (score × weight_h) / (max × 100)
    total = add(total, frac(score * hundredths(c.weight), max * 100n))
    if (c.minPercent !== null && c.minPercent !== undefined) {
      // score/max × 100 ≥ minPercent  ⇔  score × 10000 ≥ minPercent_h × max
      if (s === undefined || score * 10000n < hundredths(c.minPercent) * max) minimumsMet = false
    }
    if (s === undefined) minimumsMet = false
  }
  const passes = minimumsMet && meets(total, frac(hundredths(rule.minTotal), 100n), rule.operator)
  return { total, minimumsMet, passes }
}
