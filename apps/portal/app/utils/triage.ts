import { matrixPriority, type InboxRequest, type LabelColor, type Priority, type RequestLabel } from '@yoda/shared'

/**
 * Request triage phase B (docs/design/request-triage.md §6, §7, §11): the matrix of impact × urgency, where a request
 * sits in it, and the label colours. Pure functions, so the inbox and the matrix agree and tests can check them.
 */

/** §6: the eight muted label colours (light and dark themes read the same token). */
export const LABEL_SWATCH: Record<LabelColor, { bg: string; fg: string }> = {
  slate: { bg: '#e6e9ef', fg: '#3a4352' },
  sage: { bg: '#e3ecdf', fg: '#3d5537' },
  teal: { bg: '#d9edea', fg: '#22524c' },
  sky: { bg: '#dde9f5', fg: '#2a4a6b' },
  indigo: { bg: '#e3e3f5', fg: '#3b3d72' },
  plum: { bg: '#efe0ee', fg: '#5f3559' },
  rose: { bg: '#f6e0e1', fg: '#6e3036' },
  sand: { bg: '#f2e9d8', fg: '#5e4b26' },
}

export type Level = 1 | 2 | 3

/** Where a request sits: its own levels, or the AI's unconfirmed suggestion (a dashed tile); none: the tray. */
export type Placement = { impact: Level; urgency: Level; suggested: boolean } | null

export function placement(r: Pick<InboxRequest, 'impact' | 'urgency' | 'aiSuggestion'>): Placement {
  if (r.impact && r.urgency) return { impact: r.impact as Level, urgency: r.urgency as Level, suggested: false }
  const s = r.aiSuggestion
  if (s && !s.confirmed && s.impact && s.urgency) return { impact: (r.impact ?? s.impact) as Level, urgency: (r.urgency ?? s.urgency) as Level, suggested: true }
  return null
}

/** The matrix rows (impact, high first) and columns (urgency, low first), each cell with the priority it gives. */
export function matrixCells(): { impact: Level; urgency: Level; priority: Priority }[] {
  const out: { impact: Level; urgency: Level; priority: Priority }[] = []
  for (const impact of [3, 2, 1] as Level[]) for (const urgency of [1, 2, 3] as Level[]) out.push({ impact, urgency, priority: matrixPriority(impact, urgency) })
  return out
}

/** The requests of each cell, and the tray of those not placed yet. */
export function placeAll<T extends Pick<InboxRequest, 'id' | 'impact' | 'urgency' | 'aiSuggestion'>>(rows: T[]): { cells: Map<string, { r: T; suggested: boolean }[]>; tray: T[] } {
  const cells = new Map<string, { r: T; suggested: boolean }[]>()
  const tray: T[] = []
  for (const r of rows) {
    const p = placement(r)
    if (!p) {
      tray.push(r)
      continue
    }
    const k = `${p.impact}:${p.urgency}`
    cells.set(k, [...(cells.get(k) ?? []), { r, suggested: p.suggested }])
  }
  return { cells, tray }
}

/** The labels of a request, in the inbox's order; an id that is no longer listed is skipped. */
export function labelsOf(ids: readonly string[], labels: readonly RequestLabel[]): RequestLabel[] {
  return ids.flatMap((id) => labels.filter((l) => l.id === id))
}

/** Whether the AI's suggestion still waits for a person (shown in italic, "use all" offered). */
export function suggestionOpen(r: Pick<InboxRequest, 'aiSuggestion'>): boolean {
  return !!r.aiSuggestion && !r.aiSuggestion.confirmed
}

/** The share of a similarity score, as a whole percent. */
export const scorePercent = (score: number) => `${Math.round(score * 100)}%`
