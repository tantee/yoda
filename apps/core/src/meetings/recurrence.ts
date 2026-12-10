import type { Recurrence } from '@yoda/shared'

/**
 * ประชุมประจำ (§4.6, 1.69.0): the series rule, pure. Dates are Bangkok calendar dates (`YYYY-MM-DD`); weekdays are ISO
 * (1 = Monday … 7 = Sunday). `daily` means every office day; `monthly` the same n-th weekday as the first meeting (a
 * 5th weekday reads as the last of the month). `count` counts the rule's dates, holidays skipped included, as an
 * RRULE's COUNT does with EXDATE.
 */

const DAY_MS = 86_400_000

const toMs = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)))
const fromMs = (ms: number) => new Date(ms).toISOString().slice(0, 10)

export const plusDays = (d: string, n: number): string => fromMs(toMs(d) + n * DAY_MS)

/** ISO weekday of a date: 1 = Monday … 7 = Sunday. */
export function isoWeekday(d: string): number {
  const w = new Date(toMs(d)).getUTCDay()
  return w === 0 ? 7 : w
}

/** Which of its weekday in the month a date is: 1–4, or -1 for a 5th (the last). */
export function nthOfMonth(d: string): number {
  const n = Math.ceil(Number(d.slice(8, 10)) / 7)
  return n >= 5 ? -1 : n
}

/** The Monday of the week a date falls in. */
const mondayOf = (d: string) => plusDays(d, 1 - isoWeekday(d))

/** Whether the date is the month's last of its weekday. */
const isLastOfMonth = (d: string) => plusDays(d, 7).slice(0, 7) !== d.slice(0, 7)

/**
 * The rule with its blanks filled from the first meeting: `daily` takes the office days, `weekly` / `biweekly` with no
 * weekdays take the first meeting's.
 */
export function normaliseRecurrence(r: Recurrence, startDate: string, officeDays: readonly number[]): Recurrence {
  if (r.freq === 'daily') return { ...r, weekdays: [...officeDays].sort() }
  if ((r.freq === 'weekly' || r.freq === 'biweekly') && !r.weekdays.length) return { ...r, weekdays: [isoWeekday(startDate)] }
  if (r.freq === 'monthly') return { ...r, weekdays: [] }
  return r
}

/** Whether `d` is one of the rule's dates (before `until` / `count` are applied). */
function matches(r: Recurrence, startDate: string, d: string): boolean {
  if (d < startDate) return false
  if (r.freq === 'monthly') {
    const n = nthOfMonth(startDate)
    if (isoWeekday(d) !== isoWeekday(startDate)) return false
    return n === -1 ? isLastOfMonth(d) : nthOfMonth(d) === n
  }
  if (!r.weekdays.includes(isoWeekday(d))) return false
  if (r.freq === 'biweekly') return ((toMs(mondayOf(d)) - toMs(mondayOf(startDate))) / DAY_MS / 7) % 2 === 0
  return true
}

/**
 * Most days walked when expanding (about twenty years): a guard. A counted rule is walked from its start and the
 * longest (200 monthly meetings) needs about 6,100 days; a rule with no count is walked from `from` (review L1).
 */
const MAX_WALK = 7400

/**
 * The rule's dates from `startDate` up to `to` (inclusive), within `until` and `count`. `skip` (holidays, deleted
 * meetings) are left out of the result but still counted. Dates before `from` are not wanted: with no count the walk
 * starts there, so a series that never ends keeps going past the walk guard; a count is still counted from the start.
 */
export function expandDates(r: Recurrence, startDate: string, to: string, skip: ReadonlySet<string> = new Set(), from?: string): string[] {
  const last = r.until && r.until < to ? r.until : to
  const out: string[] = []
  let counted = 0
  let d = r.count === null && from && from > startDate ? from : startDate
  for (let i = 0; i < MAX_WALK && d <= last; i++, d = plusDays(d, 1)) {
    if (!matches(r, startDate, d)) continue
    counted++
    if (r.count !== null && counted > r.count) break
    if (!skip.has(d) && (!from || d >= from)) out.push(d)
  }
  return out
}

/** The series' last date when it ends by `count` (null when it never ends or ends by `until`). */
export function lastDateByCount(r: Recurrence, startDate: string): string | null {
  if (r.count === null) return null
  let counted = 0
  let d = startDate
  for (let i = 0; i < MAX_WALK; i++, d = plusDays(d, 1)) {
    if (!matches(r, startDate, d)) continue
    if (++counted === r.count) return d
  }
  return null
}

const BYDAY = ['', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const

/**
 * The rule as an RFC 5545 RRULE value. `until` closes at the end of that Bangkok day (UNTIL is UTC with a TZID start).
 */
export function toRrule(r: Recurrence, startDate: string): string {
  const parts: string[] = []
  if (r.freq === 'monthly') {
    parts.push('FREQ=MONTHLY', `BYDAY=${nthOfMonth(startDate)}${BYDAY[isoWeekday(startDate)]}`)
  } else {
    parts.push('FREQ=WEEKLY')
    if (r.freq === 'biweekly') parts.push('INTERVAL=2')
    parts.push(`BYDAY=${r.weekdays.map((w) => BYDAY[w]).join(',')}`, 'WKST=MO')
  }
  if (r.until) parts.push(`UNTIL=${r.until.replace(/-/g, '')}T165959Z`)
  else if (r.count !== null) parts.push(`COUNT=${r.count}`)
  return parts.join(';')
}

/** Bangkok wall clock (`YYYY-MM-DD`, `HH:MM`) to an instant. */
export const bangkokInstant = (date: string, time: string): Date => new Date(`${date}T${time}:00+07:00`)

/** An instant's Bangkok date and HH:MM. */
export function bangkokParts(at: Date): { date: string; time: string } {
  const s = new Date(at.getTime() + 7 * 3_600_000).toISOString()
  return { date: s.slice(0, 10), time: s.slice(11, 16) }
}
