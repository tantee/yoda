import type { PersonalRepeat } from '@yoda/shared'
import { isoWeekday, plusDays } from './recurrence.js'

/**
 * นัดหมายส่วนตัว (1.71.0): a personal entry's repeat, pure. Dates are Bangkok calendar dates. `count` counts the rule's
 * dates from the first one, removed (skipped) occurrences included.
 */

const DAY_MS = 86_400_000
const toMs = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)))
const daysBetween = (a: string, b: string) => Math.round((toMs(b) - toMs(a)) / DAY_MS)
const mondayOf = (d: string) => plusDays(d, 1 - isoWeekday(d))
const monthsBetween = (a: string, b: string) => (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + (Number(b.slice(5, 7)) - Number(a.slice(5, 7)))

/** The weekdays a weekly repeat falls on (the first day's when none are given). */
export const repeatWeekdays = (r: PersonalRepeat, startDate: string): number[] => (r.weekdays.length ? r.weekdays : [isoWeekday(startDate)])

/** Whether `d` is one of the repeat's dates (before `until` and `count`). */
export function repeatMatches(r: PersonalRepeat, startDate: string, d: string): boolean {
  if (d < startDate) return false
  if (r.freq === 'daily') return daysBetween(startDate, d) % r.interval === 0
  if (r.freq === 'weekly') {
    if (!repeatWeekdays(r, startDate).includes(isoWeekday(d))) return false
    return (daysBetween(mondayOf(startDate), mondayOf(d)) / 7) % r.interval === 0
  }
  return d.slice(8, 10) === startDate.slice(8, 10) && monthsBetween(startDate, d) % r.interval === 0
}

/** A guard on any walk over days (a range is never this long: callers bound theirs). */
const MAX_WALK = 12_000

/** `d` plus `n` months, or null when that month has no such day (the 31st, 29 February). */
function plusMonths(d: string, n: number): string | null {
  const total = Number(d.slice(0, 4)) * 12 + Number(d.slice(5, 7)) - 1 + n
  const y = Math.floor(total / 12)
  const m = (total % 12) + 1
  const day = Number(d.slice(8, 10))
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return day > days ? null : `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${d.slice(8, 10)}`
}

/**
 * The date a counted repeat's `count`-th date falls on, worked out rather than walked (a repeat every 12 weeks, 366
 * times, ends 84 years on: walking it day by day would cost every read).
 */
export function countedLastDate(r: Pick<PersonalRepeat, 'freq' | 'interval' | 'weekdays'>, startDate: string, count: number): string {
  if (r.freq === 'daily') return plusDays(startDate, (count - 1) * r.interval)
  if (r.freq === 'weekly') {
    const days = [...new Set(repeatWeekdays(r as PersonalRepeat, startDate))].sort((a, b) => a - b)
    const monday = mondayOf(startDate)
    const firstWeek = days.filter((w) => w >= isoWeekday(startDate))
    if (count <= firstWeek.length) return plusDays(monday, firstWeek[count - 1]! - 1)
    const i = count - firstWeek.length - 1
    return plusDays(monday, (Math.floor(i / days.length) + 1) * r.interval * 7 + days[i % days.length]! - 1)
  }
  // Monthly on the same date: a month without that date (the 31st) does not count. At most a few skipped per hit.
  let counted = 0
  for (let k = 0; k < count * 48 + 48; k++) {
    const d = plusMonths(startDate, k * r.interval)
    if (d && ++counted === count) return d
  }
  return startDate
}

/** The repeat's last date: its `until`, or the date its `count` ends on (null: never ends). */
export function repeatLastDate(r: PersonalRepeat, startDate: string): string | null {
  if (r.until) return r.until
  if (r.count === null) return null
  return countedLastDate(r, startDate, r.count)
}

/**
 * The repeat's dates in `[from, to]` (inclusive), within `until` and `count`, without `skip`. It steps from one date of
 * the rule to the next (never day by day), from the range's start, so the cost is the dates found, however old or long
 * the repeat. `last`: the repeat's last date when already known (the row's stored `repeat_until`); worked out if not.
 */
export function repeatDates(r: PersonalRepeat, startDate: string, from: string, to: string, skip: ReadonlySet<string> = new Set(), last?: string | null): string[] {
  const end = last !== undefined ? last : repeatLastDate(r, startDate)
  const hi = end !== null && end < to ? end : to
  const lo = from > startDate ? from : startDate
  const out: string[] = []
  if (lo > hi) return out
  const keep = (d: string) => {
    if (d >= lo && d <= hi && !skip.has(d)) out.push(d)
  }
  if (r.freq === 'daily') {
    const k0 = Math.ceil(daysBetween(startDate, lo) / r.interval)
    for (let d = plusDays(startDate, k0 * r.interval), i = 0; d <= hi && i < MAX_WALK; d = plusDays(d, r.interval), i++) keep(d)
  } else if (r.freq === 'weekly') {
    const days = [...new Set(repeatWeekdays(r, startDate))].sort((a, b) => a - b)
    const monday = mondayOf(startDate)
    const w0 = Math.ceil(Math.floor(daysBetween(monday, mondayOf(lo)) / 7) / r.interval) * r.interval
    for (let w = w0, i = 0; plusDays(monday, w * 7) <= hi && i < MAX_WALK; w += r.interval, i++) {
      for (const wd of days) keep(plusDays(monday, w * 7 + wd - 1))
    }
  } else {
    const k0 = Math.max(0, Math.floor(monthsBetween(startDate, lo) / r.interval))
    for (let k = k0, i = 0; i < MAX_WALK; k++, i++) {
      const first = plusMonths(startDate.slice(0, 8) + '01', k * r.interval)!
      if (first > hi) break
      const d = plusMonths(startDate, k * r.interval)
      if (d) keep(d)
    }
  }
  return out
}

/** How many of the repeat's dates (removed ones too) fall before `date`: worked out, like where a count ends. */
export function repeatCountBefore(r: Pick<PersonalRepeat, 'freq' | 'interval' | 'weekdays'>, startDate: string, date: string): number {
  if (date <= startDate) return 0
  const last = plusDays(date, -1)
  if (r.freq === 'daily') return Math.floor(daysBetween(startDate, last) / r.interval) + 1
  if (r.freq === 'weekly') {
    const days = [...new Set(repeatWeekdays(r as PersonalRepeat, startDate))].sort((a, b) => a - b)
    const monday = mondayOf(startDate)
    const s = isoWeekday(startDate)
    const weeks = Math.floor(daysBetween(monday, mondayOf(last)) / 7)
    const lastWd = isoWeekday(last)
    if (weeks === 0) return days.filter((w) => w >= s && w <= lastWd).length
    const firstWeek = days.filter((w) => w >= s).length
    // Whole repeat weeks after the first, before the last date's week.
    const fullWeeks = Math.floor((weeks - 1) / r.interval)
    const lastWeekCounts = weeks % r.interval === 0
    return firstWeek + fullWeeks * days.length + (lastWeekCounts ? days.filter((w) => w <= lastWd).length : 0)
  }
  // Monthly: months stepped (cheap: one per interval), the dates that exist only.
  let n = 0
  for (let k = 0; k < MAX_WALK; k++) {
    const first = plusMonths(startDate.slice(0, 8) + '01', k * r.interval)!
    if (first > last) break
    const d = plusMonths(startDate, k * r.interval)
    if (d && d <= last) n++
  }
  return n
}

/** The repeat in words, Thai or English ("ทุกสัปดาห์ (จ., พ.)"). */
export function repeatText(r: PersonalRepeat, startDate: string, thai = true): string {
  const TH_DAYS = ['', 'จ.', 'อ.', 'พ.', 'พฤ.', 'ศ.', 'ส.', 'อา.']
  const EN_DAYS = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
  const n = r.interval
  let base: string
  if (r.freq === 'daily') base = thai ? (n === 1 ? 'ทุกวัน' : `ทุก ${n} วัน`) : n === 1 ? 'every day' : `every ${n} days`
  else if (r.freq === 'weekly') {
    const days = repeatWeekdays(r, startDate)
      .map((w) => (thai ? TH_DAYS[w] : EN_DAYS[w]))
      .join(', ')
    base = thai ? `${n === 1 ? 'ทุกสัปดาห์' : `ทุก ${n} สัปดาห์`} (${days})` : `${n === 1 ? 'every week' : `every ${n} weeks`} (${days})`
  } else {
    const day = Number(startDate.slice(8, 10))
    base = thai ? `${n === 1 ? 'ทุกเดือน' : `ทุก ${n} เดือน`} วันที่ ${day}` : `${n === 1 ? 'every month' : `every ${n} months`} on day ${day}`
  }
  if (r.until) return thai ? `${base} ถึง ${r.until}` : `${base} until ${r.until}`
  if (r.count !== null) return thai ? `${base} ${r.count} ครั้ง` : `${base}, ${r.count} times`
  return base
}
