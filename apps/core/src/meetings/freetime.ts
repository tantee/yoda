import type { AwayPart, FreeSlot, OfficeHours } from '@yoda/shared'
import { bangkokInstant, isoWeekday, plusDays } from './recurrence.js'

/**
 * หาเวลาว่าง (§4.5, 1.69.0), pure: the earliest times in office hours when everyone required is free (meetings they
 * accepted or have not answered, their away days; public holidays are skipped), first those that suit every optional
 * person too, then those that miss only optional people (named). Only Yoda's own calendar is read.
 */

export type Interval = { start: number; end: number }

export type FreeSlotsInput = {
  /** Required people (ids). */
  required: readonly string[]
  /** Optional people, with names for the slots that miss them. */
  optional: readonly { id: string; name: string }[]
  /** Busy time per person: meetings and away periods. */
  busy: ReadonlyMap<string, readonly Interval[]>
  minutes: number
  /** Bangkok dates, inclusive. */
  from: string
  to: string
  hours: OfficeHours
  holidays: ReadonlySet<string>
  /** Nothing before this instant (ms). */
  now: number
  /** Slots of each kind returned at most. */
  limit?: number
  stepMinutes?: number
}

/** The day's working windows (lunch left out), as instants. */
export function dayWindows(date: string, hours: OfficeHours): Interval[] {
  const at = (t: string) => bangkokInstant(date, t).getTime()
  if (hours.breakStart && hours.breakEnd) {
    return [
      { start: at(hours.start), end: at(hours.breakStart) },
      { start: at(hours.breakEnd), end: at(hours.end) },
    ].filter((w) => w.end > w.start)
  }
  return [{ start: at(hours.start), end: at(hours.end) }]
}

/**
 * An away period as busy time: whole days from midnight, a morning until the lunch break (or midday), an afternoon
 * from the end of the break (or midday).
 */
export function awayIntervals(p: { startDate: string; endDate: string; part: AwayPart | string }, hours: OfficeHours): Interval[] {
  const midStart = hours.breakStart ?? '12:00'
  const midEnd = hours.breakEnd ?? '12:00'
  if (p.part === 'am') return [{ start: bangkokInstant(p.startDate, '00:00').getTime(), end: bangkokInstant(p.startDate, midStart).getTime() }]
  if (p.part === 'pm') return [{ start: bangkokInstant(p.startDate, midEnd).getTime(), end: bangkokInstant(plusDays(p.startDate, 1), '00:00').getTime() }]
  return [{ start: bangkokInstant(p.startDate, '00:00').getTime(), end: bangkokInstant(plusDays(p.endDate, 1), '00:00').getTime() }]
}

const overlaps = (list: readonly Interval[] | undefined, s: number, e: number) => !!list?.some((b) => b.start < e && b.end > s)

export function findFreeSlots(input: FreeSlotsInput): FreeSlot[] {
  const limit = input.limit ?? 8
  const step = (input.stepMinutes ?? 30) * 60_000
  const length = input.minutes * 60_000
  const full: FreeSlot[] = []
  const partial: FreeSlot[] = []
  for (let d = input.from; d <= input.to && full.length < limit; d = plusDays(d, 1)) {
    if (!input.hours.days.includes(isoWeekday(d)) || input.holidays.has(d)) continue
    for (const w of dayWindows(d, input.hours)) {
      for (let s = w.start; s + length <= w.end; s += step) {
        const e = s + length
        if (s < input.now) continue
        if (input.required.some((id) => overlaps(input.busy.get(id), s, e))) continue
        const missing = input.optional.filter((p) => overlaps(input.busy.get(p.id), s, e)).map((p) => ({ id: p.id, name: p.name }))
        const slot = { start: new Date(s).toISOString(), end: new Date(e).toISOString(), missing }
        if (!missing.length) full.push(slot)
        else if (partial.length < limit) partial.push(slot)
        if (full.length >= limit) break
      }
      if (full.length >= limit) break
    }
  }
  partial.sort((a, b) => a.missing.length - b.missing.length || (a.start < b.start ? -1 : 1))
  return [...full, ...partial.slice(0, Math.max(0, limit - full.length))]
}
