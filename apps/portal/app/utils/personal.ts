import type { CalendarEvent, CalendarEventKind, PersonalEntryDraft, PersonalRepeat, PersonalRepeatFreq } from '@yoda/shared'
import { addDays } from '~/utils/timesheet'
import { bangkokParts, isoWeekdayOf } from '~/utils/meetings'

/**
 * นัดหมายส่วนตัว (1.71.0): the calendar's groups (legend and filter), and the personal entry dialog's form, as plain
 * functions so they are tested without a browser. Days and times are Asia/Bangkok.
 */

/** What the calendar's legend shows and filters by (holidays always show). */
export type CalendarGroup = 'meetings' | 'personal' | 'work' | 'releases' | 'away'
export const CALENDAR_GROUPS: CalendarGroup[] = ['meetings', 'personal', 'work', 'releases', 'away']

export const GROUP_OF: Record<CalendarEventKind, CalendarGroup | null> = {
  meeting: 'meetings',
  personal: 'personal',
  due: 'work',
  action: 'work',
  train_departure: 'releases',
  train_cutoff: 'releases',
  release: 'releases',
  away: 'away',
  holiday: null,
  hr_deadline: 'work',
}

/** The events whose group is shown. */
export function filterEvents<T extends Pick<CalendarEvent, 'kind'>>(events: readonly T[], shown: ReadonlySet<CalendarGroup>): T[] {
  return events.filter((e) => {
    const g = GROUP_OF[e.kind]
    return g === null || shown.has(g)
  })
}

const FILTER_KEY = 'yoda.calendar.groups'

/** The groups shown last time (all when nothing was kept or it cannot be read). */
export function loadGroups(storage: Pick<Storage, 'getItem'> | null): Set<CalendarGroup> {
  try {
    const raw = storage?.getItem(FILTER_KEY)
    const list = raw ? (JSON.parse(raw) as unknown) : null
    if (Array.isArray(list)) return new Set(list.filter((g): g is CalendarGroup => CALENDAR_GROUPS.includes(g as CalendarGroup)))
  } catch {
    // A broken value: show everything.
  }
  return new Set(CALENDAR_GROUPS)
}

export function saveGroups(storage: Pick<Storage, 'setItem'> | null, shown: ReadonlySet<CalendarGroup>): void {
  try {
    storage?.setItem(FILTER_KEY, JSON.stringify([...shown]))
  } catch {
    // Private mode or full: the filter just is not remembered.
  }
}

// --- The dialog's form ------------------------------------------------------------------------------------------------

export type PersonalRepeatForm = {
  freq: PersonalRepeatFreq | 'none'
  interval: number
  weekdays: number[]
  end: 'never' | 'until' | 'count'
  until: string
  count: number
}

export const PERSONAL_REPEAT_NONE: PersonalRepeatForm = { freq: 'none', interval: 1, weekdays: [], end: 'never', until: '', count: 10 }

export type PersonalForm = {
  title: string
  allDay: boolean
  day: string
  /** All-day: the last day ('' = the same day). */
  endDay: string
  start: string
  end: string
  location: string
  onlineUrl: string
  notes: string
  visible: boolean
  busy: boolean
  reminders: number[]
  repeat: PersonalRepeatForm
}

const DATE = /^\d{4}-\d{2}-\d{2}$/
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/

/** The `repeat` the API takes: null for none, undefined when an end is not filled in. */
export function personalRepeatBody(f: PersonalRepeatForm): PersonalRepeat | null | undefined {
  if (f.freq === 'none') return null
  const interval = Number(f.interval)
  if (!Number.isInteger(interval) || interval < 1 || interval > 12) return undefined
  if (f.end === 'until' && !DATE.test(f.until)) return undefined
  if (f.end === 'count' && !(Number.isInteger(Number(f.count)) && Number(f.count) >= 1 && Number(f.count) <= 366)) return undefined
  return {
    freq: f.freq,
    interval,
    weekdays: f.freq === 'weekly' ? [...new Set(f.weekdays)].sort() : [],
    until: f.end === 'until' ? f.until : null,
    count: f.end === 'count' ? Number(f.count) : null,
  }
}

/** The form's times as the API wants them, or null when they do not make an entry (an end before the start). */
export function personalTimes(f: Pick<PersonalForm, 'allDay' | 'day' | 'endDay' | 'start' | 'end'>): { allDay: true; startDate: string; endDate: string } | { allDay: false; startsAt: string; endsAt: string } | null {
  if (!DATE.test(f.day)) return null
  if (f.allDay) {
    const last = f.endDay && DATE.test(f.endDay) ? f.endDay : f.day
    return last < f.day ? null : { allDay: true, startDate: f.day, endDate: last }
  }
  if (!TIME.test(f.start) || !TIME.test(f.end)) return null
  const startsAt = new Date(`${f.day}T${f.start}:00+07:00`)
  // An end earlier than the start is the next day ("22:00–01:00").
  let endsAt = new Date(`${f.day}T${f.end}:00+07:00`)
  if (f.end === f.start) return null
  if (endsAt <= startsAt) endsAt = new Date(`${addDays(f.day, 1)}T${f.end}:00+07:00`)
  return { allDay: false, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() }
}

/** The create / patch body (times, fields, repeat); null when something required is missing. */
export function personalBody(f: PersonalForm): Record<string, unknown> | null {
  const times = personalTimes(f)
  const repeat = personalRepeatBody(f.repeat)
  if (!f.title.trim() || !times || repeat === undefined) return null
  const url = f.onlineUrl.trim()
  if (url && !/^https:\/\/\S+$/i.test(url)) return null
  return {
    title: f.title.trim(),
    ...times,
    location: f.location.trim(),
    onlineUrl: url || null,
    notes: f.notes.trim(),
    visibility: f.visible ? 'visible' : 'private',
    busy: f.busy,
    reminderMinutes: [...f.reminders],
    repeat,
  }
}

/** A form filled from an entry (or a chat card's draft). */
export function formFrom(d: PersonalEntryDraft, occurrence?: { start: string; end: string } | null): PersonalForm {
  const startsAt = occurrence?.start ?? d.startsAt
  const endsAt = occurrence?.end ?? d.endsAt
  const s = bangkokParts(startsAt)
  const e = bangkokParts(endsAt)
  const lastDay = d.allDay ? bangkokParts(new Date(Date.parse(endsAt) - 1).toISOString()).date : e.date
  const r = d.repeat
  return {
    title: d.title,
    allDay: d.allDay,
    day: s.date,
    endDay: d.allDay && lastDay !== s.date ? lastDay : '',
    start: d.allDay ? '09:00' : s.time,
    end: d.allDay ? '10:00' : e.time,
    location: d.location,
    onlineUrl: d.onlineUrl ?? '',
    notes: d.notes,
    visible: d.visibility === 'visible',
    busy: d.busy,
    reminders: [...d.reminderMinutes],
    repeat: r
      ? { freq: r.freq, interval: r.interval, weekdays: [...r.weekdays], end: r.until ? 'until' : r.count !== null ? 'count' : 'never', until: r.until ?? '', count: r.count ?? 10 }
      : { ...PERSONAL_REPEAT_NONE },
  }
}

/** A new entry's form on a day (and time). */
export function blankForm(day: string, start = '09:00', end = '10:00'): PersonalForm {
  return { title: '', allDay: false, day, endDay: '', start, end, location: '', onlineUrl: '', notes: '', visible: false, busy: true, reminders: [], repeat: { ...PERSONAL_REPEAT_NONE } }
}

type Translate = (key: string, values?: Record<string, unknown>) => string

/** "ทุก 2 สัปดาห์ (จ., พ.) · 10 ครั้ง" from an entry's repeat; the start's weekday when a weekly repeat names none. */
export function personalRepeatText(r: PersonalRepeat, startDate: string, t: Translate): string {
  const days = (r.weekdays.length ? r.weekdays : [isoWeekdayOf(startDate)]).map(w => t(`meetings.weekday.${w}`)).join(', ')
  const head = t(`personal.repeat.text.${r.freq}`, { n: r.interval, days, day: Number(startDate.slice(8, 10)) })
  const end = r.until ? t('personal.repeat.text.until', { date: r.until }) : r.count !== null ? t('personal.repeat.text.count', { n: r.count }) : ''
  return [head, end].filter(Boolean).join(' · ')
}
