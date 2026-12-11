import { z } from 'zod'
import { AwayKind, AwayPart, Recurrence, SeriesScope } from './calendar-planning.js'
import { PersonalVisibility } from './personal-calendar.js'
import { IsoDate } from './work.js'

/**
 * การประชุม / meetings in a calendar (docs/design/worklog-calendar-proposal.md §4, phase 2, 1.68.0): an agenda grown up.
 * The `agendas` row is the meeting; `meeting_attendees` holds who is invited and how each answered.
 */

const uuid = z.string().uuid()

export const MeetingState = z.enum(['scheduled', 'cancelled', 'held'])
export type MeetingState = z.infer<typeof MeetingState>

/** `staff`: every member of staff sees the title and time (as agendas always were); `private`: attendees, the creator and admins only. */
export const MeetingVisibility = z.enum(['staff', 'private'])
export type MeetingVisibility = z.infer<typeof MeetingVisibility>

export const AttendeeRole = z.enum(['chair', 'required', 'optional'])
export type AttendeeRole = z.infer<typeof AttendeeRole>

export const MeetingResponse = z.enum(['pending', 'accepted', 'declined', 'tentative'])
export type MeetingResponse = z.infer<typeof MeetingResponse>

export const MeetingAttendee = z.object({
  id: uuid,
  name: z.string(),
  role: AttendeeRole.default('required'),
  response: MeetingResponse.default('pending'),
  comment: z.string().default(''),
})
export type MeetingAttendee = z.infer<typeof MeetingAttendee>

/** Default length of a meeting with no end given (and of every agenda before 1.68.0). */
export const MEETING_MINUTES_DEFAULT = 60
/** Longest meeting: one working day and a bit. */
export const MEETING_MAX_MINUTES = 12 * 60
/** Reminder offsets a meeting may carry, in minutes before the start. */
export const MEETING_REMINDER_CHOICES = [5, 10, 15, 30, 60, 120, 1440] as const
export const MEETING_REMINDER_DEFAULT = [15]
/** Most people on one meeting. */
export const MEETING_MAX_ATTENDEES = 100

const Https = z
  .string()
  .trim()
  .max(1000)
  .url()
  .refine((s) => /^https:\/\//i.test(s), 'https only')

const reminderMinutes = z
  .array(
    z
      .number()
      .int()
      .refine((n) => (MEETING_REMINDER_CHOICES as readonly number[]).includes(n), 'not a reminder choice'),
  )
  .max(3)
  .transform((a) => [...new Set(a)].sort((x, y) => y - x))

/** The meeting fields people edit (create and patch share them). */
const MeetingFields = z.object({
  title: z.string().trim().min(1).max(200),
  meetingAt: z.string().datetime({ offset: true }),
  /** The end; `meetingAt` + 60 minutes when left out. */
  endsAt: z.string().datetime({ offset: true }).optional(),
  /** A project meeting shows on the project's calendar; null is a department meeting. */
  projectId: uuid.nullable().optional(),
  location: z.string().trim().max(200).default(''),
  onlineUrl: Https.nullable().optional(),
  description: z.string().trim().max(4000).default(''),
  /** Points on the agenda that are not decision topics ("อัปเดตความคืบหน้า", "อื่น ๆ"). */
  extraPoints: z.array(z.string().trim().min(1).max(300)).max(20).default([]),
  visibility: MeetingVisibility.default('staff'),
  reminderMinutes: reminderMinutes.default(MEETING_REMINDER_DEFAULT),
  /** Required attendees. */
  attendeeIds: z.array(uuid).max(MEETING_MAX_ATTENDEES).default([]),
  /** Optional attendees (shown, invited, never counted for conflicts that matter). */
  optionalIds: z.array(uuid).max(MEETING_MAX_ATTENDEES).default([]),
  /** The chair; the creator when left out. */
  chairId: uuid.optional(),
})

export const MeetingCreate = MeetingFields.extend({
  /** ประชุมประจำ (1.69.0): this meeting is the first of a series. */
  recurrence: Recurrence.nullable().optional(),
})
export type MeetingCreate = z.infer<typeof MeetingCreate>

/** `PATCH /agendas/:id`: any field; a change of time or place sends attendees an update (.ics SEQUENCE + 1). */
export const MeetingPatch = z
  .object({
    title: z.string().trim().min(1).max(200),
    meetingAt: z.string().datetime({ offset: true }),
    endsAt: z.string().datetime({ offset: true }),
    projectId: uuid.nullable(),
    location: z.string().trim().max(200),
    onlineUrl: Https.nullable(),
    description: z.string().trim().max(4000),
    extraPoints: z.array(z.string().trim().min(1).max(300)).max(20),
    visibility: MeetingVisibility,
    reminderMinutes,
    attendeeIds: z.array(uuid).max(MEETING_MAX_ATTENDEES),
    optionalIds: z.array(uuid).max(MEETING_MAX_ATTENDEES),
    /** บันทึกการประชุม: minutes for the meeting as a whole; saving them marks the meeting held. */
    generalNotes: z.string().max(50000),
    /** A meeting of a series (1.69.0): change this one only (the default), or this one and the ones after it. */
    scope: SeriesScope,
  })
  .partial()
export type MeetingPatch = z.infer<typeof MeetingPatch>

/** `POST /agendas/:id/response`: the caller's own answer. */
export const MeetingRespond = z.object({
  response: z.enum(['accepted', 'declined', 'tentative']),
  comment: z.string().trim().max(500).default(''),
  /** A meeting of a series (1.69.0): answer this one, or this one and the ones after it. */
  scope: SeriesScope.default('this'),
})
export type MeetingRespond = z.infer<typeof MeetingRespond>

/** `POST /agendas/:id/cancel`. */
export const MeetingCancel = z.object({
  reason: z.string().trim().max(500).default(''),
  /** A meeting of a series (1.69.0): cancel this one, or this one and the ones after it (the series ends). */
  scope: SeriesScope.default('this'),
})
export type MeetingCancel = z.infer<typeof MeetingCancel>

/** `POST /meetings/conflicts`: who is busy at that time (warn, never block). */
export const MeetingConflictQuery = z.object({
  personIds: z.array(uuid).max(MEETING_MAX_ATTENDEES),
  meetingAt: z.string().datetime({ offset: true }),
  endsAt: z.string().datetime({ offset: true }),
  /** The meeting being edited (not a conflict with itself). */
  excludeId: uuid.optional(),
  /** The personal entry being edited (1.71.0): not a conflict with itself. */
  excludeEntryId: uuid.optional(),
})
export type MeetingConflictQuery = z.infer<typeof MeetingConflictQuery>

export const MeetingConflict = z.object({
  personId: uuid,
  name: z.string(),
  /** Null when the other meeting is private and the caller may not see it (shown as "ไม่ว่าง"). */
  agendaId: uuid.nullable(),
  title: z.string().nullable(),
  meetingAt: z.string(),
  endsAt: z.string(),
  /** Null on a meeting the caller may not see. */
  response: MeetingResponse.nullable(),
  /** Away then (1.69.0): no meeting, shown as "ไม่อยู่". */
  away: z.boolean().default(false),
  /**
   * A personal entry then (1.71.0): `title` only for the owner, or when the owner made it visible; otherwise "ไม่ว่าง".
   * `entryId` only for the owner.
   */
  personal: z.boolean().default(false),
  entryId: uuid.nullable().default(null),
})
export type MeetingConflict = z.infer<typeof MeetingConflict>

/** `GET /me/meeting-prefs`, `PUT /me/meeting-prefs`: the 08:00 "ประชุมวันนี้" digest (off unless turned on). */
export const MeetingPrefs = z.object({ digest: z.boolean() })
export type MeetingPrefs = z.infer<typeof MeetingPrefs>

// --- Calendar ---------------------------------------------------------------------------------------------------

export const CalendarEventKind = z.enum(['meeting', 'due', 'train_departure', 'train_cutoff', 'release', 'action', 'away', 'holiday', 'personal', 'hr_deadline'])
export type CalendarEventKind = z.infer<typeof CalendarEventKind>

/** Longest range one calendar request covers (a month view with its edge weeks fits). */
export const CALENDAR_MAX_DAYS = 62

export const CalendarQuery = z
  .object({
    from: IsoDate,
    to: IsoDate,
    scope: z.enum(['me', 'project']).default('me'),
    projectId: uuid.optional(),
  })
  .refine((q) => q.scope !== 'project' || !!q.projectId, {
    message: 'projectId required',
    path: ['projectId'],
  })
  .refine((q) => q.from <= q.to, { message: 'from after to', path: ['to'] })
export type CalendarQuery = z.infer<typeof CalendarQuery>

/**
 * One thing on a calendar: a meeting (timed) or a date (all-day): a work item's target date, a release train's
 * departure and cutoff, a release's target date, an open topic action's due date.
 */
export const CalendarEvent = z.object({
  /** Stable within a response: `<kind>:<id>` (a train gives one per departure). */
  key: z.string(),
  kind: CalendarEventKind,
  title: z.string(),
  /** ISO timestamp (timed) or YYYY-MM-DD (all-day). */
  start: z.string(),
  end: z.string().nullable(),
  allDay: z.boolean(),
  /** Portal path to open, or null (a private meeting the caller may not see). */
  link: z.string().nullable(),
  projectId: uuid.nullable(),
  projectName: z.string().nullable(),
  /** Meetings: the caller's answer (null when not invited). */
  response: MeetingResponse.nullable().default(null),
  state: MeetingState.nullable().default(null),
  /** A private meeting shown only as busy time. */
  busy: z.boolean().default(false),
  /**
   * Away (1.69.0): which part of the day, and the kind for the person themself and admins only (null: "ไม่อยู่").
   * `title` is the person's name; `end` the last day.
   */
  away: z.object({ personId: uuid, part: AwayPart, kind: AwayKind.nullable() }).nullable().default(null),
  /** A public holiday's English name (`title` is the Thai one). */
  titleEn: z.string().nullable().default(null),
  /**
   * นัดหมายส่วนตัว (1.71.0): one occurrence of the caller's own entry (only ever on their own calendar). `occurrence`
   * is its date when the entry repeats.
   */
  personal: z
    .object({
      entryId: uuid,
      occurrence: IsoDate.nullable(),
      repeating: z.boolean(),
      location: z.string(),
      onlineUrl: z.string().nullable(),
      visibility: PersonalVisibility,
      busy: z.boolean(),
    })
    .nullable()
    .default(null),
  /**
   * บุคลากรและสมรรถนะ (1.74.0): a cycle phase opening or closing, on the calendar of everyone in the staff directory.
   * `phase` is a `CyclePhaseKind` (the portal names it).
   */
  hr: z.object({ cycleId: uuid, cycleLabel: z.string(), phase: z.string(), edge: z.enum(['opens', 'closes']) }).nullable().default(null),
})
export type CalendarEvent = z.infer<typeof CalendarEvent>

/** The chat's meeting card (propose_meeting): nothing is created until the person taps นัดเลย. */
export const MeetingDraft = z.object({
  title: z.string().min(1).max(200),
  meetingAt: z.string(),
  endsAt: z.string(),
  projectId: uuid.nullable(),
  projectName: z.string().nullable(),
  location: z.string().max(200),
  onlineUrl: z.string().nullable(),
  description: z.string().max(4000),
  attendees: z
    .array(
      z.object({
        id: uuid,
        name: z.string(),
        optional: z.boolean().default(false),
      }),
    )
    .max(MEETING_MAX_ATTENDEES),
  topics: z.array(z.object({ id: uuid, question: z.string() })).max(10),
  /** One line per conflict found when the card was made ("สมชาย: ไม่ว่าง 14:00–15:00"). */
  conflicts: z.array(z.string()).max(20),
})
export type MeetingDraft = z.infer<typeof MeetingDraft>
