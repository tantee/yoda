import { z } from 'zod'
import { IsoDate } from './work.js'

/**
 * Planning (docs/design/worklog-calendar-proposal.md §4.5–§4.9, phase 3, 1.69.0): recurring meetings, finding free time,
 * away periods, public holidays, the department's office hours and calendar feeds for other apps.
 */

const uuid = z.string().uuid()
const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM')

// --- Office hours -------------------------------------------------------------------------------------------------

/**
 * เวลาทำงาน of the department (admins): the days and hours the free-time finder looks in, with the lunch break left
 * out. `days` are ISO weekdays (1 = Monday … 7 = Sunday). Not the runners' `WorkingHours`.
 */
export const OfficeHours = z
  .object({
    days: z
      .array(z.number().int().min(1).max(7))
      .min(1)
      .max(7)
      .transform((a) => [...new Set(a)].sort()),
    start: HHMM,
    end: HHMM,
    breakStart: HHMM.nullable(),
    breakEnd: HHMM.nullable(),
  })
  .refine((h) => h.start < h.end, { message: 'start after end', path: ['end'] })
  .refine((h) => (h.breakStart === null) === (h.breakEnd === null), { message: 'break needs both ends', path: ['breakEnd'] })
  .refine((h) => h.breakStart === null || (h.start <= h.breakStart && h.breakStart < h.breakEnd! && h.breakEnd! <= h.end), {
    message: 'break outside the day',
    path: ['breakStart'],
  })
export type OfficeHours = z.infer<typeof OfficeHours>

export const OFFICE_HOURS_DEFAULT: OfficeHours = { days: [1, 2, 3, 4, 5], start: '08:30', end: '16:30', breakStart: '12:00', breakEnd: '13:00' }

// --- Holidays -----------------------------------------------------------------------------------------------------

export const Holiday = z.object({
  date: IsoDate,
  nameTh: z.string().trim().min(1).max(120),
  nameEn: z.string().trim().max(120).default(''),
})
export type Holiday = z.infer<typeof Holiday>

/** `PUT /admin/holidays/:year`: the year's holidays, replacing what was there (every date inside that year). */
export const HolidaysPut = z.object({ holidays: z.array(Holiday).max(60) })
export type HolidaysPut = z.infer<typeof HolidaysPut>

/** `PUT /admin/holidays/:year`: the year's list, and how many series meetings still to come were cancelled for it. */
export interface HolidaysSaved {
  holidays: Holiday[]
  cancelledMeetings: number
}

export const HolidaysQuery = z
  .object({ from: IsoDate, to: IsoDate })
  .refine((q) => q.from <= q.to, { message: 'from after to', path: ['to'] })

// --- Away ---------------------------------------------------------------------------------------------------------

/** `full` day, morning (`am`, until the lunch break) or afternoon (`pm`). */
export const AwayPart = z.enum(['full', 'am', 'pm'])
export type AwayPart = z.infer<typeof AwayPart>

/** Only the person and admins see the kind and the note; everyone else sees "ไม่อยู่" (§7). */
export const AwayKind = z.enum(['leave', 'training', 'offsite', 'other'])
export type AwayKind = z.infer<typeof AwayKind>

/** Longest single away period. */
export const AWAY_MAX_DAYS = 120

export const AwayCreate = z
  .object({
    startDate: IsoDate,
    endDate: IsoDate,
    part: AwayPart.default('full'),
    kind: AwayKind.default('leave'),
    note: z.string().trim().max(300).default(''),
  })
  .refine((a) => a.startDate <= a.endDate, { message: 'end before start', path: ['endDate'] })
  .refine((a) => a.part === 'full' || a.startDate === a.endDate, { message: 'half days are one day', path: ['part'] })
export type AwayCreate = z.infer<typeof AwayCreate>

export const AwayPeriod = z.object({
  id: uuid,
  personId: uuid,
  startDate: IsoDate,
  endDate: IsoDate,
  part: AwayPart,
  kind: AwayKind,
  note: z.string(),
  createdAt: z.string(),
})
export type AwayPeriod = z.infer<typeof AwayPeriod>

export const AwayQuery = z
  .object({ from: IsoDate, to: IsoDate })
  .refine((q) => q.from <= q.to, { message: 'from after to', path: ['to'] })

// --- Free time ----------------------------------------------------------------------------------------------------

/** Longest range the free-time finder looks over at once. */
export const FREE_TIME_MAX_DAYS = 14
/** Most people the finder checks at once. */
export const FREE_TIME_MAX_PEOPLE = 30

/** `POST /meetings/free-time`. Only Yoda's own calendar is read (meetings, away days, holidays, office hours). */
export const FreeTimeQuery = z
  .object({
    /** Required people (the caller is added). */
    personIds: z.array(uuid).max(FREE_TIME_MAX_PEOPLE).default([]),
    /** Optional people: a slot that misses only some of them is still offered, naming them. */
    optionalIds: z.array(uuid).max(FREE_TIME_MAX_PEOPLE).default([]),
    minutes: z.number().int().min(15).max(8 * 60),
    from: IsoDate,
    to: IsoDate,
    /** The meeting being moved (its own time is not busy). */
    excludeId: uuid.optional(),
  })
  .refine((q) => q.from <= q.to, { message: 'from after to', path: ['to'] })
export type FreeTimeQuery = z.infer<typeof FreeTimeQuery>

export const FreeSlot = z.object({
  start: z.string(),
  end: z.string(),
  /** Optional people busy then (empty: everyone is free). */
  missing: z.array(z.object({ id: uuid, name: z.string() })),
})
export type FreeSlot = z.infer<typeof FreeSlot>

// --- Recurring meetings -------------------------------------------------------------------------------------------

/**
 * ประชุมประจำ (§4.6): every working day, weekly on chosen weekdays, every two weeks, or monthly on the same n-th weekday
 * as the first meeting (the 2nd Tuesday; a 5th weekday reads as the last). Ends on a date, after a number of
 * meetings, or never. Stored as an RRULE too, for other calendars.
 */
export const RecurrenceFreq = z.enum(['daily', 'weekly', 'biweekly', 'monthly'])
export type RecurrenceFreq = z.infer<typeof RecurrenceFreq>

/** Most meetings one series makes. */
export const SERIES_MAX_COUNT = 200
/** How far ahead a series' meetings exist as rows (topped up daily). */
export const SERIES_AHEAD_DAYS = 84

export const Recurrence = z
  .object({
    freq: RecurrenceFreq,
    /** `weekly` / `biweekly`: ISO weekdays (1 = Monday); empty = the first meeting's weekday. */
    weekdays: z
      .array(z.number().int().min(1).max(7))
      .max(7)
      .default([])
      .transform((a) => [...new Set(a)].sort()),
    until: IsoDate.nullable().default(null),
    count: z.number().int().min(1).max(SERIES_MAX_COUNT).nullable().default(null),
    /** No meeting on a public holiday (the day is skipped, not moved). */
    skipHolidays: z.boolean().default(true),
  })
  .refine((r) => r.until === null || r.count === null, { message: 'until or count, not both', path: ['count'] })
export type Recurrence = z.infer<typeof Recurrence>

/** Edits and cancellations on a meeting of a series: this one, or this one and the ones after it. */
export const SeriesScope = z.enum(['this', 'following'])
export type SeriesScope = z.infer<typeof SeriesScope>

/** What the meeting page shows about a meeting's series. */
export const MeetingSeriesInfo = z.object({
  id: uuid,
  recurrence: Recurrence,
  /** The first meeting's date. */
  startDate: IsoDate,
})
export type MeetingSeriesInfo = z.infer<typeof MeetingSeriesInfo>

// --- Calendar feeds -----------------------------------------------------------------------------------------------

/** `me`: the person's own meetings, dates and away days; `project`: a project's meetings and dates (members). */
export const CalendarFeedScope = z.enum(['me', 'project'])
export type CalendarFeedScope = z.infer<typeof CalendarFeedScope>

/** Most feeds one person keeps. */
export const CALENDAR_FEEDS_MAX = 10

export const CalendarFeedCreate = z
  .object({
    scope: CalendarFeedScope,
    projectId: uuid.optional(),
    /** Titles shown as "ไม่ว่าง" only. */
    busyOnly: z.boolean().default(false),
    /** A `me` feed (1.71.0): the person's own personal entries too (titles and times, never notes or places). */
    includePersonal: z.boolean().default(false),
    /** A `me` feed (1.74.0): the staff and competency cycle dates too. Off unless asked for. */
    includeHr: z.boolean().default(false),
  })
  .refine((f) => f.scope === 'me' || !f.includeHr, { message: 'cycle dates in a me feed only', path: ['includeHr'] })
  .refine((f) => f.scope === 'me' || !f.includePersonal, { message: 'personal entries in a me feed only', path: ['includePersonal'] })
  .refine((f) => (f.scope === 'project') === !!f.projectId, { message: 'projectId with project scope only', path: ['projectId'] })
export type CalendarFeedCreate = z.infer<typeof CalendarFeedCreate>

export const CalendarFeed = z.object({
  id: uuid,
  personId: uuid,
  personName: z.string().nullable().default(null),
  scope: CalendarFeedScope,
  projectId: uuid.nullable(),
  projectName: z.string().nullable(),
  busyOnly: z.boolean(),
  includePersonal: z.boolean().default(false),
  includeHr: z.boolean().default(false),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
})
export type CalendarFeed = z.infer<typeof CalendarFeed>

/** `POST /me/calendar-feeds`: the address is shown once (only its hash is kept). */
export const CalendarFeedCreated = z.object({ feed: CalendarFeed, url: z.string() })
export type CalendarFeedCreated = z.infer<typeof CalendarFeedCreated>
