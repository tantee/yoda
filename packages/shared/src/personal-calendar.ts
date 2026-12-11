import { z } from 'zod'
import { IsoDate } from './work.js'

/**
 * นัดหมายส่วนตัว / personal calendar entries (1.71.0, docs/design/personal-calendar.md): each member of staff keeps
 * their own appointments next to their meetings. An entry is private to its owner: everyone else (admins included)
 * sees at most "ไม่ว่าง" when finding a time with them, and its title only if the owner marked it visible. Entries
 * reach the AI only in the owner's own chat, never in project knowledge.
 */

const uuid = z.string().uuid()

/** `private`: others see only "ไม่ว่าง"; `visible`: people booking a meeting with the owner see the title too. */
export const PersonalVisibility = z.enum(['private', 'visible'])
export type PersonalVisibility = z.infer<typeof PersonalVisibility>

/** Reminder offsets an entry may carry, in minutes before it starts (an all-day entry: before 08:00 that day). */
export const PERSONAL_REMINDER_CHOICES = [5, 10, 15, 30, 60, 120, 1440] as const
/** When an all-day entry "starts" for its reminders (Asia/Bangkok). */
export const PERSONAL_ALL_DAY_REMINDER_AT = '08:00'
/** Longest timed entry (a trip is an all-day entry). */
export const PERSONAL_MAX_TIMED_MINUTES = 7 * 24 * 60
/** Longest all-day entry, in days. */
export const PERSONAL_MAX_ALL_DAY_DAYS = 60
/** Most occurrences a counted repeat has. */
export const PERSONAL_REPEAT_MAX_COUNT = 366
/** Default length of an entry with no end given. */
export const PERSONAL_MINUTES_DEFAULT = 60

export const PersonalRepeatFreq = z.enum(['daily', 'weekly', 'monthly'])
export type PersonalRepeatFreq = z.infer<typeof PersonalRepeatFreq>

/**
 * A simple repeat: every `interval` days, weeks (on `weekdays`, ISO 1 = Monday; empty = the first day's weekday) or
 * months (the same day of the month; a month without that day is skipped). Ends on `until`, after `count`
 * occurrences, or never.
 */
export const PersonalRepeat = z
  .object({
    freq: PersonalRepeatFreq,
    interval: z.number().int().min(1).max(12).default(1),
    weekdays: z
      .array(z.number().int().min(1).max(7))
      .max(7)
      .default([])
      .transform((a) => [...new Set(a)].sort()),
    until: IsoDate.nullable().default(null),
    count: z.number().int().min(1).max(PERSONAL_REPEAT_MAX_COUNT).nullable().default(null),
  })
  .refine((r) => r.until === null || r.count === null, { message: 'until or count, not both', path: ['count'] })
export type PersonalRepeat = z.infer<typeof PersonalRepeat>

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
      .refine((n) => (PERSONAL_REMINDER_CHOICES as readonly number[]).includes(n), 'not a reminder choice'),
  )
  .max(3)
  .transform((a) => [...new Set(a)].sort((x, y) => y - x))

const Instant = z.string().datetime({ offset: true })

/** The fields people edit. Timed entries give `startsAt` (and `endsAt`); all-day ones `startDate` (and `endDate`). */
const Fields = z.object({
  title: z.string().trim().min(1).max(200),
  allDay: z.boolean().default(false),
  startsAt: Instant.optional(),
  /** Default `startsAt` + 60 minutes. */
  endsAt: Instant.optional(),
  startDate: IsoDate.optional(),
  /** The last day (inclusive); default `startDate`. */
  endDate: IsoDate.optional(),
  location: z.string().trim().max(200).default(''),
  onlineUrl: Https.nullable().default(null),
  notes: z.string().trim().max(4000).default(''),
  visibility: PersonalVisibility.default('private'),
  /** Counts as busy time for meetings and free time. Default: timed entries yes, all-day ones no. */
  busy: z.boolean().optional(),
  reminderMinutes: reminderMinutes.default([]),
  repeat: PersonalRepeat.nullable().default(null),
})

const timesGiven = (e: { allDay: boolean; startsAt?: string; startDate?: string }) => (e.allDay ? !!e.startDate : !!e.startsAt)

export const PersonalEntryCreate = Fields.refine(timesGiven, { message: 'start required', path: ['startsAt'] })
export type PersonalEntryCreate = z.infer<typeof PersonalEntryCreate>

/** Which occurrences of a repeating entry an edit or delete applies to. */
export const PersonalScope = z.enum(['this', 'following', 'all'])
export type PersonalScope = z.infer<typeof PersonalScope>

/**
 * `PATCH /me/calendar-entries/:id`: any field. On a repeating entry `occurrence` (its date) says which one was opened:
 * `this` changes that one only, `following` it and the ones after (the repeat is split), `all` every one (a new time
 * moves each occurrence by the same amount).
 */
export const PersonalEntryPatch = Fields.partial().extend({
  scope: PersonalScope.default('all'),
  occurrence: IsoDate.optional(),
})
export type PersonalEntryPatch = z.infer<typeof PersonalEntryPatch>

/** `DELETE /me/calendar-entries/:id?scope=…&occurrence=…`. */
export const PersonalEntryDeleteQuery = z.object({
  scope: PersonalScope.default('all'),
  occurrence: IsoDate.optional(),
})
export type PersonalEntryDeleteQuery = z.infer<typeof PersonalEntryDeleteQuery>

export const PersonalSource = z.enum(['web', 'chat'])
export type PersonalSource = z.infer<typeof PersonalSource>

export const PersonalEntry = z.object({
  id: uuid,
  title: z.string(),
  allDay: z.boolean(),
  /** The first occurrence's start and end (ISO). All-day: Bangkok midnight to midnight after the last day. */
  startsAt: z.string(),
  endsAt: z.string(),
  /** Bangkok dates of the first occurrence (`endDate` inclusive). */
  startDate: IsoDate,
  endDate: IsoDate,
  location: z.string(),
  onlineUrl: z.string().nullable(),
  notes: z.string(),
  visibility: PersonalVisibility,
  busy: z.boolean(),
  reminderMinutes: z.array(z.number().int()),
  repeat: PersonalRepeat.nullable(),
  /** Occurrences removed from the repeat (deleted or moved on their own). */
  skipped: z.array(IsoDate),
  source: PersonalSource,
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type PersonalEntry = z.infer<typeof PersonalEntry>

export const PersonalEntriesQuery = z
  .object({ from: IsoDate, to: IsoDate })
  .refine((q) => q.from <= q.to, { message: 'from after to', path: ['to'] })

// --- History (the owner's own audit) --------------------------------------------------------------------------------

export const PersonalLogAction = z.enum(['created', 'updated', 'deleted'])
export type PersonalLogAction = z.infer<typeof PersonalLogAction>

export const PersonalLogEntry = z.object({
  id: uuid,
  entryId: uuid,
  action: PersonalLogAction,
  scope: PersonalScope.nullable(),
  occurrence: IsoDate.nullable(),
  via: PersonalSource,
  /** The title when it happened. */
  title: z.string(),
  /** Changed fields: `{ field: { from, to } }` (updates only). */
  changes: z.record(z.string(), z.object({ from: z.unknown(), to: z.unknown() })),
  at: z.string(),
})
export type PersonalLogEntry = z.infer<typeof PersonalLogEntry>

export const PersonalLogQuery = z.object({
  entryId: uuid.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
})

// --- The chat's card -------------------------------------------------------------------------------------------------

/** What an entry looks like on a card (before and after a change). */
export const PersonalEntryDraft = z.object({
  title: z.string().min(1).max(200),
  allDay: z.boolean(),
  startsAt: z.string(),
  endsAt: z.string(),
  location: z.string().max(200),
  onlineUrl: z.string().nullable(),
  notes: z.string().max(4000),
  visibility: PersonalVisibility,
  busy: z.boolean(),
  reminderMinutes: z.array(z.number().int()).max(3),
  repeat: PersonalRepeat.nullable(),
})
export type PersonalEntryDraft = z.infer<typeof PersonalEntryDraft>

export const PersonalCardAction = z.enum(['create', 'update', 'delete'])
export type PersonalCardAction = z.infer<typeof PersonalCardAction>
