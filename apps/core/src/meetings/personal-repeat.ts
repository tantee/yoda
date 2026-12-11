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

/** About 33 years of days: a guard for counted repeats walked from their start. */
const MAX_WALK = 12_000

/** The repeat's last date: its `until`, or the date its `count` ends on (null: never ends). */
export function repeatLastDate(r: PersonalRepeat, startDate: string): string | null {
  if (r.until) return r.until
  if (r.count === null) return null
  let counted = 0
  let d = startDate
  for (let i = 0; i < MAX_WALK; i++, d = plusDays(d, 1)) {
    if (repeatMatches(r, startDate, d) && ++counted === r.count) return d
  }
  return null
}

/**
 * The repeat's dates in `[from, to]` (inclusive), within `until` and `count`, without `skip`. A repeat that never ends
 * by count is walked from `from` only, so an old daily repeat costs no more than the range.
 */
export function repeatDates(r: PersonalRepeat, startDate: string, from: string, to: string, skip: ReadonlySet<string> = new Set()): string[] {
  const last = r.until && r.until < to ? r.until : to
  const out: string[] = []
  let counted = 0
  let d = r.count === null && from > startDate ? from : startDate
  for (let i = 0; i < MAX_WALK && d <= last; i++, d = plusDays(d, 1)) {
    if (!repeatMatches(r, startDate, d)) continue
    counted++
    if (r.count !== null && counted > r.count) break
    if (d >= from && !skip.has(d)) out.push(d)
  }
  return out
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
