import type { CatalogueImportResult, CyclePhase, CyclePhaseKind, CycleState, HrAiBlock, SkillContent, SkillDetail, SkillLevel, SkillReleaseItem, SkillState, SkillSummary } from '@yoda/shared'
import { CYCLE_PHASES, LEVELS } from '@yoda/shared'

/**
 * บุคลากรและสมรรถนะ, phase 2 (1.74.0): pure helpers for the catalogue, skill registry and cycle pages. Who may see
 * and do what is decided by the server (docs/design/staff-management-proposal.md §7.1); these only shape its answers.
 */

/** A fiscal year as the portal shows it: Buddhist era (2027 → 2570). */
export const beYear = (fy: number): number => fy + 543

export const SKILL_STATE_COLOR: Record<SkillState, string | undefined> = {
  draft: 'warning',
  approved: 'success',
  obsolete: undefined,
  merged: undefined,
  cancelled: undefined,
}

export const CYCLE_STATE_COLOR: Record<CycleState, string | undefined> = {
  draft: 'warning',
  published: 'info',
  active: 'success',
  closed: undefined,
  archived: undefined,
}

export const RELEASE_CHANGE_COLOR: Record<SkillReleaseItem['change'], string | undefined> = { new: 'success', updated: 'info', unchanged: undefined }

const collator = new Intl.Collator('th')

export type SkillFilter = 'all' | 'waiting' | 'approved' | 'closed'

/** The registry as listed: searched by title, alias or code, filtered by state and competency, in Thai order. */
export function skillRows(list: SkillSummary[], q: string, filter: SkillFilter, fc: string | null): SkillSummary[] {
  const needle = q.trim().toLowerCase()
  return list
    .filter((s) => {
      if (filter === 'waiting') return s.draftSeq !== null
      if (filter === 'approved') return s.state === 'approved'
      if (filter === 'closed') return ['obsolete', 'merged', 'cancelled'].includes(s.state)
      return true
    })
    .filter((s) => !fc || s.fcCodes.includes(fc))
    .filter((s) => !needle || [s.title, s.code, ...s.aliases].some((x) => x.toLowerCase().includes(needle)))
    .sort((a, b) => collator.compare(a.title, b.title))
}

/** Counts for the filter chips. */
export function skillCounts(list: SkillSummary[]): Record<SkillFilter, number> {
  return {
    all: list.length,
    waiting: list.filter((s) => s.draftSeq !== null).length,
    approved: list.filter((s) => s.state === 'approved').length,
    closed: list.filter((s) => ['obsolete', 'merged', 'cancelled'].includes(s.state)).length,
  }
}

/** An empty level row for each of the four levels. */
export const emptyLevels = (): SkillLevel[] => LEVELS.map((level) => ({ level, expectation: '', evidence: [] }))

/** The editor's content: all four levels present (blank ones are dropped when saving). */
export function editableContent(c: SkillContent | null): SkillContent {
  const levels = emptyLevels().map((l) => c?.levels.find((x) => x.level === l.level) ?? l)
  return { kind: c?.kind ?? 'hard', title: c?.title ?? '', description: c?.description ?? '', fcLinks: c?.fcLinks.map((l) => ({ ...l })) ?? [], levels: levels.map((l) => ({ ...l, evidence: [...l.evidence] })) }
}

/** What is sent: trimmed text, levels with no expectation and no evidence dropped, empty evidence lines dropped. */
export function contentToSave(c: SkillContent): SkillContent {
  return {
    kind: c.kind,
    title: c.title.trim(),
    description: c.description.trim(),
    fcLinks: c.fcLinks.map((l) => ({ code: l.code, rationale: l.rationale.trim() })),
    levels: c.levels
      .map((l) => ({ level: l.level, expectation: l.expectation.trim(), evidence: l.evidence.map((e) => e.trim()).filter(Boolean) }))
      .filter((l) => l.expectation || l.evidence.length),
  }
}

/** The text a revision of this skill starts from: the waiting draft, else the current text. */
export const revisionBase = (d: SkillDetail): SkillContent | null => d.draft ?? d.current

/** Where a phase stands today (Asia/Bangkok dates, both days included). */
export function phaseStatus(p: Pick<CyclePhase, 'opensOn' | 'closesOn'>, today: string): 'upcoming' | 'open' | 'closed' {
  if (today < p.opensOn) return 'upcoming'
  if (today > p.closesOn) return 'closed'
  return 'open'
}

/** The timeline editor's rows: every phase in order, with the published dates when there are any. */
export function timelineRows(phases: CyclePhase[]): { phase: CyclePhaseKind; on: boolean; opensOn: string; closesOn: string }[] {
  return CYCLE_PHASES.map((phase) => {
    const p = phases.find((x) => x.phase === phase)
    return { phase, on: !!p, opensOn: p?.opensOn ?? '', closesOn: p?.closesOn ?? '' }
  })
}

/** The phases to publish, or the first problem: no phase, a missing date, or one that opens after it closes. */
export function timelineToPublish(rows: ReturnType<typeof timelineRows>): { phases: CyclePhase[] } | { problem: 'none' | 'missing' | 'order'; phase?: CyclePhaseKind } {
  const on = rows.filter((r) => r.on)
  if (!on.length) return { problem: 'none' }
  for (const r of on) {
    if (!r.opensOn || !r.closesOn) return { problem: 'missing', phase: r.phase }
    if (r.opensOn > r.closesOn) return { problem: 'order', phase: r.phase }
  }
  return { phases: on.map((r) => ({ phase: r.phase, opensOn: r.opensOn, closesOn: r.closesOn })) }
}

/** The i18n key explaining why an AI button is not offered. */
export const aiBlockKey = (b: HrAiBlock): string => `staff.skills.aiBlock.${b}`

/** Whether a catalogue dry run may be applied: no file error, no error row, something to write. */
export function catalogueApplicable(r: CatalogueImportResult | null): boolean {
  if (!r || !r.dryRun || r.fileError || r.errors.length) return false
  return Object.values(r.counts).some((c) => c.create + c.update > 0)
}

/** A bundle file's text as JSON, or null when it does not parse. */
export function parseBundle(text: string): unknown | null {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** The HR AI allow-list as typed (one host per line, or comma separated): trimmed, lowercased, scheme/port/path dropped, de-duplicated. */
export function parseHosts(text: string): string[] {
  const out: string[] = []
  for (const raw of text.split(/[\s,]+/)) {
    const h = raw.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '')
    if (h && !out.includes(h)) out.push(h)
  }
  return out
}
