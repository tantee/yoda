import { TIME_CATEGORY_LABELS, type TimeCategory, type TimeEntry } from '@yoda/shared'
import { errorReason } from './agentTasks'
import { errorKey } from './errors'

/** บันทึกงาน (1.66.0): pure helpers for the timesheet pages (dates are Asia/Bangkok calendar days, `YYYY-MM-DD`). */

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

/** ISO weekday: 1 Monday … 7 Sunday. */
export function isoWeekday(date: string): number {
  const w = new Date(`${date}T00:00:00Z`).getUTCDay()
  return w === 0 ? 7 : w
}

export const mondayOf = (date: string): string => addDays(date, 1 - isoWeekday(date))
export const weekDays = (monday: string): string[] => [0, 1, 2, 3, 4, 5, 6].map((i) => addDays(monday, i))
export const isIsoDate = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`))

export function monthRange(date: string): { from: string; to: string } {
  const [y, m] = date.split('-').map(Number) as [number, number]
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
  const mm = String(m).padStart(2, '0')
  return { from: `${y}-${mm}-01`, to: `${y}-${mm}-${String(last).padStart(2, '0')}` }
}

/** Minutes as hours for people: `90` → `1.5`, `0` → `–`. */
export function hoursText(m: number): string {
  if (!m) return '–'
  const h = Math.round((m / 60) * 100) / 100
  return String(h)
}

/**
 * Hours a person typed, as minutes in steps of 5: `1.5`, `1,5`, `1:30`, `90m`, `2 ชม.` → 90 / 120; null when it is not
 * a duration between 5 minutes and 24 hours.
 */
export function parseHours(input: string): number | null {
  const s = input.trim().toLowerCase().replace(',', '.').replace(/\s*(ชม\.?|ชั่วโมง|h|hr|hrs|hours?)$/, '')
  let m: number
  const hm = /^(\d{1,2}):([0-5]\d)$/.exec(s)
  const mins = /^(\d{1,4})\s*(m|min|นาที)$/.exec(s)
  if (hm) m = Number(hm[1]) * 60 + Number(hm[2])
  else if (mins) m = Number(mins[1])
  else if (/^\d+(\.\d+)?$/.test(s)) m = Number(s) * 60
  else return null
  const r = Math.round(m / 5) * 5
  return r >= 5 && r <= 1440 ? r : null
}

export const categoryLabel = (c: TimeCategory, locale: string): string => TIME_CATEGORY_LABELS[c][locale === 'th' ? 'th' : 'en']

/** What a row is about, most specific first: the task, the item, the meeting, the project. */
export function entryWhat(e: Pick<TimeEntry, 'taskLabel' | 'workItemTitle' | 'agendaTitle' | 'projectName'>, none: string): string {
  const main = e.workItemTitle ? (e.taskLabel ? `${e.workItemTitle} · ${e.taskLabel}` : e.workItemTitle) : e.agendaTitle
  return [e.projectName ?? none, main].filter(Boolean).join(' · ')
}

export type WeekRow = { key: string; label: string; minutes: number[]; total: number }

/** The week grid: one row per project / item / task / meeting, a cell per day, totals per row and per day. */
export function weekGrid(entries: TimeEntry[], monday: string, none: string): { days: string[]; rows: WeekRow[]; dayTotals: number[]; total: number } {
  const days = weekDays(monday)
  const rows = new Map<string, WeekRow>()
  for (const e of entries) {
    const i = days.indexOf(e.date)
    if (i < 0) continue
    const key = [e.projectId, e.workItemId, e.taskId, e.agendaId].join('|')
    const r = rows.get(key) ?? { key, label: entryWhat(e, none), minutes: [0, 0, 0, 0, 0, 0, 0], total: 0 }
    r.minutes[i]! += e.minutes
    r.total += e.minutes
    rows.set(key, r)
  }
  const list = [...rows.values()].sort((a, b) => a.label.localeCompare(b.label, 'th'))
  const dayTotals = days.map((_, i) => list.reduce((n, r) => n + r.minutes[i]!, 0))
  return { days, rows: list, dayTotals, total: dayTotals.reduce((n, x) => n + x, 0) }
}

export type PivotKind = 'personProject' | 'projectCategory' | 'weekPerson'
export type Pivot = { rows: string[]; cols: string[]; cell: (r: string, c: string) => number; rowTotal: (r: string) => number; colTotal: (c: string) => number; total: number }

/** Hours of the team view by two keys (§3.5): person × project, project × category, or week × person. */
export function pivot(entries: TimeEntry[], kind: PivotKind, ctx: { locale: string; none: string; week: (monday: string) => string }): Pivot {
  const keyOf = (e: TimeEntry): [string, string] => {
    const project = e.projectName ?? ctx.none
    if (kind === 'personProject') return [e.personName, project]
    if (kind === 'projectCategory') return [project, categoryLabel(e.category, ctx.locale)]
    return [ctx.week(mondayOf(e.date)), e.personName]
  }
  const cells = new Map<string, number>()
  const rowSet = new Map<string, string>()
  const colSet = new Set<string>()
  for (const e of entries) {
    const [r, c] = keyOf(e)
    // Weeks sort by date, everything else by name.
    rowSet.set(r, kind === 'weekPerson' ? mondayOf(e.date) : r)
    colSet.add(c)
    cells.set(`${r}\u0000${c}`, (cells.get(`${r}\u0000${c}`) ?? 0) + e.minutes)
  }
  const rows = [...rowSet.entries()].sort(([, a], [, b]) => a.localeCompare(b, 'th')).map(([r]) => r)
  const cols = [...colSet].sort((a, b) => a.localeCompare(b, 'th'))
  const cell = (r: string, c: string) => cells.get(`${r}\u0000${c}`) ?? 0
  return {
    rows,
    cols,
    cell,
    rowTotal: (r) => cols.reduce((n, c) => n + cell(r, c), 0),
    colTotal: (c) => rows.reduce((n, r) => n + cell(r, c), 0),
    total: entries.reduce((n, e) => n + e.minutes, 0),
  }
}

/** Minutes per project and per category, largest first (the month summary). */
export function totalsBy<K extends string>(entries: TimeEntry[], key: (e: TimeEntry) => K): [K, number][] {
  const m = new Map<K, number>()
  for (const e of entries) m.set(key(e), (m.get(key(e)) ?? 0) + e.minutes)
  return [...m.entries()].sort((a, b) => b[1] - a[1])
}

/** The export URL for a range and scope (the file is fetched with the bearer token, never a token in a URL). */
export function exportPath(format: 'csv' | 'xlsx', scope: 'me' | 'team', q: Record<string, string | undefined>): string {
  const params = new URLSearchParams({ format, scope })
  for (const [k, v] of Object.entries(q)) if (v) params.set(k, v)
  return `/timesheet/export?${params.toString()}`
}

/** Reasons the timesheet API gives (`{ error: 'invalid_state', reason }`), each with its own message. */
export const TIMESHEET_REASONS = ['day_over_limit', 'future_date', 'invalid_link', 'not_available', 'outside_edit_window', 'range_too_long', 'time_range', 'too_many_rows'] as const

/** A timesheet error in words: its reason when known, else the generic error text. */
export function timesheetError(e: unknown, t: (key: string) => string): string {
  const r = errorReason(e)
  return r && (TIMESHEET_REASONS as readonly string[]).includes(r) ? t(`timesheet.reason.${r}`) : t(errorKey(e))
}
