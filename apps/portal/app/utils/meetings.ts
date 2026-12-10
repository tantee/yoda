import type { CalendarEvent, MeetingResponse } from '@yoda/shared'
import { addDays, mondayOf } from '~/utils/timesheet'

/**
 * ปฏิทินและการประชุม (1.68.0): dates on the calendar are Asia/Bangkok days (`YYYY-MM-DD`), whatever the browser's
 * time zone; weeks start on Monday.
 */

export type CalendarView = 'week' | 'month' | 'list'

const BKK_MS = 7 * 3600_000

/** The Bangkok day and time of an instant. */
export function bangkokParts(iso: string): { date: string; time: string } {
  const s = new Date(Date.parse(iso) + BKK_MS).toISOString()
  return { date: s.slice(0, 10), time: s.slice(11, 16) }
}

/** The seven days of the week holding `date`. */
export function weekOf(date: string): string[] {
  const m = mondayOf(date)
  return [0, 1, 2, 3, 4, 5, 6].map(i => addDays(m, i))
}

/** Six Monday-first weeks covering the month of `date` (42 days). */
export function monthGrid(date: string): string[] {
  const first = `${date.slice(0, 7)}-01`
  const start = mondayOf(first)
  return Array.from({ length: 42 }, (_, i) => addDays(start, i))
}

/** The days a view shows (and asks the server for). */
export function rangeFor(view: CalendarView, anchor: string): { from: string; to: string } {
  if (view === 'week') {
    const d = weekOf(anchor)
    return { from: d[0]!, to: d[6]! }
  }
  if (view === 'month') {
    const g = monthGrid(anchor)
    return { from: g[0]!, to: g[41]! }
  }
  return { from: anchor, to: addDays(anchor, 27) }
}

/** The anchor one step back or forward: a week, a month (day 1), or four weeks for the list. */
export function shiftAnchor(view: CalendarView, anchor: string, dir: -1 | 1): string {
  if (view === 'week') return addDays(anchor, 7 * dir)
  if (view === 'list') return addDays(anchor, 28 * dir)
  const [y, m] = anchor.split('-').map(Number) as [number, number]
  const d = new Date(Date.UTC(y, m - 1 + dir, 1))
  return d.toISOString().slice(0, 10)
}

/** The Bangkok day an event is on (an all-day date as is). */
export const eventDay = (e: Pick<CalendarEvent, 'start' | 'allDay'>): string => (e.allDay ? e.start.slice(0, 10) : bangkokParts(e.start).date)

/** Events by day, all-day first, then by start time. */
export function byDay<T extends Pick<CalendarEvent, 'start' | 'allDay' | 'title'>>(events: readonly T[]): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const e of events) {
    const k = eventDay(e)
    out.set(k, [...(out.get(k) ?? []), e])
  }
  for (const list of out.values()) list.sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start.localeCompare(b.start) || a.title.localeCompare(b.title))
  return out
}

/** `14:00–15:30` (Bangkok) for a timed event, '' for an all-day one. */
export function timeRange(e: Pick<CalendarEvent, 'start' | 'end' | 'allDay'>): string {
  if (e.allDay) return ''
  const s = bangkokParts(e.start).time
  return e.end ? `${s}–${bangkokParts(e.end).time}` : s
}

/** The icon of each kind of calendar entry. */
export const EVENT_ICON: Record<CalendarEvent['kind'], string> = {
  meeting: 'mdi-account-group-outline',
  due: 'mdi-flag-outline',
  train_departure: 'mdi-train',
  train_cutoff: 'mdi-lock-clock',
  release: 'mdi-rocket-launch-outline',
  action: 'mdi-checkbox-marked-outline',
}

/** The chip colour of my answer. */
export const RESPONSE_COLOR: Record<MeetingResponse, string> = {
  accepted: 'success',
  tentative: 'warning',
  declined: 'error',
  pending: 'neutral',
}

/** A start and end from the dialog's day and times (Bangkok), as ISO; null when incomplete or the end is not after the start. */
export function meetingRange(day: string, start: string, end: string): { meetingAt: string; endsAt: string } | null {
  const ok = (t: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !ok(start) || !ok(end) || end <= start) return null
  return { meetingAt: new Date(`${day}T${start}:00+07:00`).toISOString(), endsAt: new Date(`${day}T${end}:00+07:00`).toISOString() }
}

/** `HH:MM` plus minutes, kept within the day (23:59 at most). */
export function plusMinutes(time: string, minutes: number): string {
  const [h, m] = time.split(':').map(Number) as [number, number]
  const total = Math.min(23 * 60 + 59, h * 60 + m + minutes)
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}
