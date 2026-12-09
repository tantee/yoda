import { z } from 'zod'
import { IsoDate } from './work.js'

/**
 * บันทึกงาน / Timesheet (docs/design/worklog-calendar-proposal.md §3): one row is one piece of work by one person on
 * one Asia/Bangkok day. Not the AI step work log ("การทำงานของ AI"), which is a different thing (D1).
 */

const uuid = z.string().uuid()
export const HhMm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM')

/** A fixed list so reports group without free text (D4). */
export const TimeCategory = z.enum(['dev', 'design', 'review', 'test', 'meeting', 'support', 'ops', 'doc', 'learning', 'admin', 'other'])
export type TimeCategory = z.infer<typeof TimeCategory>

export const TIME_CATEGORY_LABELS: Record<TimeCategory, { th: string; en: string }> = {
  dev: { th: 'พัฒนา / เขียนโค้ด', en: 'Development' },
  design: { th: 'ออกแบบ / วิเคราะห์', en: 'Design and analysis' },
  review: { th: 'ตรวจทาน', en: 'Review' },
  test: { th: 'ทดสอบ', en: 'Testing' },
  meeting: { th: 'ประชุม', en: 'Meeting' },
  support: { th: 'ดูแลผู้ใช้ / แก้ปัญหา', en: 'Support' },
  ops: { th: 'ดูแลระบบ', en: 'Operations' },
  doc: { th: 'เอกสาร', en: 'Documentation' },
  learning: { th: 'เรียนรู้', en: 'Learning' },
  admin: { th: 'งานธุรการ', en: 'Admin' },
  other: { th: 'อื่น ๆ', en: 'Other' },
}

export const TimeEntrySource = z.enum(['manual', 'chat', 'suggestion'])
export type TimeEntrySource = z.infer<typeof TimeEntrySource>

/** Most minutes one person may log on one day (a day above this is refused, the chat asks back). */
export const TIMESHEET_MAX_DAY_MINUTES = 16 * 60
/** The default edit window: entries older than this many days are read-only to their owner (admins still correct them). */
export const TIMESHEET_EDIT_WINDOW_DEFAULT = 35
/** How long the chat card's ยกเลิก (undo) works. */
export const TIMESHEET_UNDO_HOURS = 24
/** Most rows a team view or export returns. */
export const TIMESHEET_TEAM_MAX_ROWS = 5000
/** Longest range a team view or export covers (days). */
export const TIMESHEET_MAX_RANGE_DAYS = 400

export const TimeMinutes = z
  .number()
  .int()
  .min(5)
  .max(1440)
  .refine((m) => m % 5 === 0, 'minutes must be a multiple of 5')

/** One entry as the reader may see it: `privateNote` is the writer's own, null for everyone else. */
export const TimeEntry = z.object({
  id: uuid,
  personId: uuid,
  personName: z.string(),
  date: IsoDate,
  minutes: z.number().int(),
  startTime: HhMm.nullable(),
  endTime: HhMm.nullable(),
  projectId: uuid.nullable(),
  projectName: z.string().nullable(),
  workItemId: uuid.nullable(),
  workItemTitle: z.string().nullable(),
  taskId: uuid.nullable(),
  taskLabel: z.string().nullable(),
  agendaId: uuid.nullable(),
  agendaTitle: z.string().nullable(),
  category: TimeCategory,
  description: z.string(),
  privateNote: z.string().nullable(),
  source: TimeEntrySource,
  createdById: uuid.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** The reader may change or delete it (their own inside the edit window, or an admin). */
  editable: z.boolean(),
})
export type TimeEntry = z.infer<typeof TimeEntry>

const links = {
  projectId: uuid.nullable().optional(),
  workItemId: uuid.nullable().optional(),
  taskId: uuid.nullable().optional(),
  agendaId: uuid.nullable().optional(),
}

export const TimeEntryInput = z
  .object({
    date: IsoDate,
    minutes: TimeMinutes,
    startTime: HhMm.nullable().optional(),
    endTime: HhMm.nullable().optional(),
    ...links,
    category: TimeCategory,
    description: z.string().trim().min(1).max(500),
    privateNote: z.string().max(2000).optional(),
    /** Where the row came from; the sheet sends `suggestion` when a suggestion was added. */
    source: z.enum(['manual', 'suggestion']).optional(),
  })
  .strict()
export type TimeEntryInput = z.infer<typeof TimeEntryInput>

export const TimeEntryPatch = z
  .object({
    date: IsoDate.optional(),
    minutes: TimeMinutes.optional(),
    startTime: HhMm.nullable().optional(),
    endTime: HhMm.nullable().optional(),
    ...links,
    category: TimeCategory.optional(),
    description: z.string().trim().min(1).max(500).optional(),
    privateNote: z.string().max(2000).optional(),
  })
  .strict()
export type TimeEntryPatch = z.infer<typeof TimeEntryPatch>

/** `GET /timesheet/entries?from&to`: the caller's own rows. */
export const MyTimesheet = z.object({
  entries: z.array(TimeEntry),
  /** The earliest date the caller may still change (the edit window). */
  editableFrom: IsoDate,
  today: IsoDate,
})
export type MyTimesheet = z.infer<typeof MyTimesheet>

export const SuggestionKind = z.enum(['meeting', 'task', 'run', 'mr', 'discussion', 'action'])
export type SuggestionKind = z.infer<typeof SuggestionKind>

/** A candidate row built from what Yoda already knows (§3.3): no AI involved. */
export const TimesheetSuggestion = z.object({
  /** Stable per day and signal (`kind:id`): what ไม่ใช่ dismisses. */
  key: z.string(),
  kind: SuggestionKind,
  date: IsoDate,
  projectId: uuid.nullable(),
  projectName: z.string().nullable(),
  workItemId: uuid.nullable(),
  workItemTitle: z.string().nullable(),
  taskId: uuid.nullable(),
  taskLabel: z.string().nullable(),
  agendaId: uuid.nullable(),
  category: TimeCategory,
  description: z.string(),
  /** Known only for meetings (their length); else the person types the hours. */
  minutes: z.number().int().nullable(),
  /** Runner minutes of the person's runs (context, not their time). */
  runnerMinutes: z.number().int().nullable(),
})
export type TimesheetSuggestion = z.infer<typeof TimesheetSuggestion>

export const TimesheetSuggestions = z.object({ date: IsoDate, suggestions: z.array(TimesheetSuggestion) })
export type TimesheetSuggestions = z.infer<typeof TimesheetSuggestions>

export const TimesheetDismiss = z.object({ date: IsoDate, key: z.string().min(1).max(120) }).strict()
export type TimesheetDismiss = z.infer<typeof TimesheetDismiss>

/** The web card's undo: the rows of one chat message (`messageId`), as saved by that reply. */
export const TimesheetUndo = z.object({ messageId: uuid, entryIds: z.array(uuid).min(1).max(10) }).strict()
export type TimesheetUndo = z.infer<typeof TimesheetUndo>

/** `POST /timesheet/copy-week`: last week's rows into the week starting `weekStart` (a Monday). */
export const TimesheetCopyWeek = z.object({ weekStart: IsoDate }).strict()
export type TimesheetCopyWeek = z.infer<typeof TimesheetCopyWeek>

/** A person's reminder settings (§3.4); `days` are ISO weekdays (1 Monday … 7 Sunday). */
export const TimesheetPrefs = z
  .object({
    reminder: z.boolean(),
    /** At most 23:45: the reminder job runs every 15 minutes and a later time would never come round that day. */
    reminderTime: HhMm.refine((t) => t <= '23:45', 'at most 23:45'),
    weekly: z.boolean(),
    days: z.array(z.number().int().min(1).max(7)).max(7),
  })
  .strict()
export type TimesheetPrefs = z.infer<typeof TimesheetPrefs>
export const TIMESHEET_PREFS_DEFAULT: Omit<TimesheetPrefs, 'reminder'> = { reminderTime: '17:30', weekly: true, days: [1, 2, 3, 4, 5] }

/** Department settings (admins): the reminder default for people who never chose, and the edit window. */
export const TimesheetSettings = z
  .object({
    reminderDefault: z.boolean(),
    editWindowDays: z.number().int().min(1).max(365),
  })
  .strict()
export type TimesheetSettings = z.infer<typeof TimesheetSettings>
export const TIMESHEET_SETTINGS_DEFAULT: TimesheetSettings = { reminderDefault: true, editWindowDays: TIMESHEET_EDIT_WINDOW_DEFAULT }

/** `GET /timesheet/scope`: whose rows the caller may see beyond their own (§7). */
export const TimesheetScope = z.object({
  canViewTeam: z.boolean(),
  admin: z.boolean(),
  /** Projects whose rows the caller sees (PM; every project for an admin). */
  projects: z.array(z.object({ id: uuid, name: z.string() })),
  /** Streams the caller leads (their items' rows). */
  streams: z.array(z.object({ id: uuid, name: z.string(), projectId: uuid, projectName: z.string() })),
  people: z.array(z.object({ id: uuid, name: z.string() })),
})
export type TimesheetScope = z.infer<typeof TimesheetScope>

export const TimesheetTeamQuery = z.object({
  from: IsoDate,
  to: IsoDate,
  projectId: uuid.optional(),
  streamId: uuid.optional(),
  personId: uuid.optional(),
  category: TimeCategory.optional(),
})
export type TimesheetTeamQuery = z.infer<typeof TimesheetTeamQuery>

export const TimesheetTeam = z.object({
  entries: z.array(TimeEntry),
  /** More rows matched than `TIMESHEET_TEAM_MAX_ROWS`: `entries` is the earliest part only. */
  truncated: z.boolean(),
  /** Over every matching row, cut or not: the totals people can trust. */
  totalRows: z.number().int(),
  totalMinutes: z.number().int(),
})
export type TimesheetTeam = z.infer<typeof TimesheetTeam>

/** `GET /projects/:id/timesheet?month=YYYY-MM`: human hours next to the project's AI cost and runner minutes. */
export const ProjectTimesheet = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  totalMinutes: z.number().int(),
  byWorkItem: z.array(z.object({ workItemId: uuid.nullable(), title: z.string().nullable(), minutes: z.number().int() })),
  byPerson: z.array(z.object({ personId: uuid, name: z.string(), minutes: z.number().int() })),
  byCategory: z.array(z.object({ category: TimeCategory, minutes: z.number().int() })),
  aiUsd: z.number(),
  runnerMinutes: z.number().int(),
})
export type ProjectTimesheet = z.infer<typeof ProjectTimesheet>

/** `GET /work-items/:id/time`: everything spent on one item, all time. */
export const WorkItemTime = z.object({ minutes: z.number().int(), runnerMinutes: z.number().int(), aiUsd: z.number() })
export type WorkItemTime = z.infer<typeof WorkItemTime>

export const TimesheetAuditAction = z.enum(['view', 'export', 'create', 'update', 'delete'])
export type TimesheetAuditAction = z.infer<typeof TimesheetAuditAction>

/** `GET /timesheet/audit`: who else looked at or changed the caller's rows (an admin's view, an edit on their behalf). */
export const TimesheetAuditEntry = z.object({ id: uuid, actorName: z.string(), action: TimesheetAuditAction, at: z.string() })
export type TimesheetAuditEntry = z.infer<typeof TimesheetAuditEntry>

/** Minutes as hours for people: `90` → `1.5`. */
export const minutesToHours = (m: number): number => Math.round((m / 60) * 100) / 100
