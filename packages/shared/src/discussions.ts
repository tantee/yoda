import { z } from 'zod'
import {
  MeetingAttendee,
  MeetingCreate,
  MeetingResponse,
  MeetingState,
  MeetingVisibility,
} from './meetings.js'
import { MeetingSeriesInfo } from './calendar-planning.js'
import { Priority } from './work.js'

const uuid = z.string().uuid()

export const DiscussionState = z.enum(['open', 'scheduled', 'decided', 'withdrawn'])
export type DiscussionState = z.infer<typeof DiscussionState>

export const DiscussionOption = z.object({
  key: z.string().regex(/^[a-z0-9-]{1,40}$/),
  title: z.string().trim().min(1).max(200),
  pros: z.string().max(4000).default(''),
  cons: z.string().max(4000).default(''),
  /**
   * Who wrote the option (1.62). An AI brief keeps the options people wrote verbatim and adds its own after them,
   * marked `ai`; missing means a person (or, on an older AI brief, the brief's `source`).
   */
  by: z.enum(['person', 'ai']).optional(),
})
export type DiscussionOption = z.infer<typeof DiscussionOption>

export const DiscussionBrief = z.object({
  context: z.string().max(20000),
  options: z.array(DiscussionOption).max(8),
  recommendation: z.string().max(4000),
  recommendedKey: z.string().nullable(),
  source: z.enum(['ai', 'person']),
  status: z.enum(['pending', 'ready', 'failed']),
  failReason: z.string().nullable(),
  /**
   * A failed AI brief (1.54.1): the AI failure log's class (`timeout`, `invalid_output`, `empty_output`, …) and the
   * log row's id (the request id), so admins see the real reason and can open the entry. Missing on older rows.
   */
  failClass: z.string().max(40).nullable().optional(),
  failureId: uuid.nullable().optional(),
})
export type DiscussionBrief = z.infer<typeof DiscussionBrief>

export const Discussion = z.object({
  id: uuid,
  projectId: uuid.nullable(),
  projectName: z.string().nullable(),
  workItemId: uuid.nullable(),
  workItemTitle: z.string().nullable(),
  taskId: uuid.nullable(),
  stepKey: z.string().nullable(),
  question: z.string(),
  details: z.string(),
  priority: Priority,
  state: DiscussionState,
  brief: DiscussionBrief.nullable(),
  raisedById: uuid,
  raisedByName: z.string(),
  decision: z.string().nullable(),
  decidedOptionKey: z.string().nullable(),
  decidedById: uuid.nullable(),
  decidedByName: z.string().nullable(),
  decidedAt: z.string().nullable(),
  agendaId: uuid.nullable(),
  /** Finished by a person with a reason (1.58), whatever its actions. */
  closedAt: z.string().nullable().default(null),
  closeReason: z.string().nullable().default(null),
  voteCounts: z.record(z.number().int()),
  myVote: z.string().nullable(),
  responseCount: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type Discussion = z.infer<typeof Discussion>

export const DiscussionCreate = z
  .object({
    projectId: uuid.optional(),
    workItemId: uuid.optional(),
    taskId: uuid.optional(),
    question: z.string().trim().min(1).max(500),
    details: z.string().max(20000).default(''),
    priority: Priority.default('normal'),
    options: z.array(DiscussionOption).max(8).default([]),
    requestBrief: z.boolean().default(true),
  })
  .refine((v) => !v.taskId || !!v.workItemId, { message: 'taskId requires workItemId', path: ['taskId'] })
export type DiscussionCreate = z.infer<typeof DiscussionCreate>

/** `POST /tasks/:id/raise-discussion`: the task gives the project, work item, task and step. */
export const TaskDiscussionCreate = DiscussionCreate.innerType().omit({ projectId: true, workItemId: true, taskId: true })
export type TaskDiscussionCreate = z.infer<typeof TaskDiscussionCreate>

export const DiscussionResponseKind = z.enum(['opinion', 'vote'])
export type DiscussionResponseKind = z.infer<typeof DiscussionResponseKind>

export const DiscussionResponse = z.object({
  id: uuid,
  discussionId: uuid,
  authorId: uuid,
  authorName: z.string(),
  kind: DiscussionResponseKind,
  optionKey: z.string().nullable(),
  text: z.string(),
  createdAt: z.string(),
})
export type DiscussionResponse = z.infer<typeof DiscussionResponse>

export const DiscussionResponseCreate = z
  .object({
    kind: DiscussionResponseKind,
    optionKey: z.string().optional(),
    text: z.string().trim().max(10000).default(''),
  })
  .superRefine((v, ctx) => {
    if (v.kind === 'vote' && !v.optionKey) ctx.addIssue({ code: 'custom', path: ['optionKey'], message: 'a vote needs an option' })
    if (v.kind === 'opinion' && !v.text) ctx.addIssue({ code: 'custom', path: ['text'], message: 'an opinion needs text' })
  })
export type DiscussionResponseCreate = z.infer<typeof DiscussionResponseCreate>

export const DiscussionDecide = z.object({
  decision: z.string().trim().min(1).max(10000),
  optionKey: z.string().optional(),
  /** Decided in this meeting (1.58): its agenda item's outcome becomes `decided`. */
  agendaItemId: uuid.optional(),
})
export type DiscussionDecide = z.infer<typeof DiscussionDecide>

export const DiscussionWithdraw = z.object({ reason: z.string().trim().min(1).max(2000) })
export type DiscussionWithdraw = z.infer<typeof DiscussionWithdraw>

export const DiscussionBriefEdit = DiscussionBrief.pick({ context: true, options: true, recommendation: true, recommendedKey: true })
export type DiscussionBriefEdit = z.infer<typeof DiscussionBriefEdit>

export const Agenda = z.object({
  id: uuid,
  title: z.string(),
  meetingAt: z.string(),
  /** The end (1.68.0); agendas before it last `MEETING_MINUTES_DEFAULT`. */
  endsAt: z.string().default(""),
  createdById: uuid,
  createdByName: z.string().nullable().default(null),
  /** Who chairs it (1.58): the creator unless an agenda editor named another member of staff; null if they left. */
  chairId: uuid.nullable().default(null),
  chairName: z.string().nullable().default(null),
  /** Who is invited (1.58), with their role and answer (1.68.0). The chair is listed too. */
  attendees: z.array(MeetingAttendee).default([]),
  /** Meeting fields (1.68.0). */
  projectId: uuid.nullable().default(null),
  projectName: z.string().nullable().default(null),
  location: z.string().default(""),
  onlineUrl: z.string().nullable().default(null),
  description: z.string().default(""),
  extraPoints: z.array(z.string()).default([]),
  generalNotes: z.string().default(""),
  state: MeetingState.default("scheduled"),
  visibility: MeetingVisibility.default("staff"),
  reminderMinutes: z.array(z.number().int()).default([15]),
  /** The caller's own answer, null when not invited. */
  myResponse: MeetingResponse.nullable().default(null),
  /** Whether the caller may edit the meeting (creator, chair, PM of its project, admin). */
  canEdit: z.boolean().default(false),
  /**
   * Only the title, time and attendees (review M1): a project meeting seen by staff outside the project. Its place,
   * online link, description, minutes, other points, project and topics are left out.
   */
  limited: z.boolean().default(false),
  /** ประชุมประจำ (1.69.0): the series this meeting belongs to, and the date it was planned for. */
  series: MeetingSeriesInfo.nullable().default(null),
  occurrenceDate: z.string().nullable().default(null),
  items: z.array(
    z.object({
      discussionId: uuid,
      /** The agenda item (1.58): its summary, minutes and deck. */
      agendaItemId: uuid,
      position: z.number().int(),
      question: z.string(),
      projectName: z.string().nullable(),
      state: DiscussionState,
      priority: Priority,
      minutesAllowed: z.number().int(),
      outcome: z.enum(['decided', 'continued', 'deferred', 'dropped']).nullable(),
      deckState: z.enum(['none', 'pending', 'ready', 'failed']),
      /** The topic's minutes on this meeting. */
      notes: z.string().default(''),
      /** Whether the caller writes them (1.69.0): the topic's managers and the meeting's chair. */
      canWriteMinutes: z.boolean().default(false),
    }),
  ),
  createdAt: z.string(),
})
export type Agenda = z.infer<typeof Agenda>

/** A new meeting (1.68.0: any member of staff books one, D9). */
export const AgendaCreate = MeetingCreate
export type AgendaCreate = z.infer<typeof AgendaCreate>

/** `PUT /agendas/:id/chair` (1.58): names the meeting's chair (a member of staff). */
export const AgendaChairPut = z.object({ chairId: uuid })
export type AgendaChairPut = z.infer<typeof AgendaChairPut>

export const AgendaItemsPut = z.object({ discussionIds: z.array(uuid).max(50) })
export type AgendaItemsPut = z.infer<typeof AgendaItemsPut>

/**
 * `GET /agendas/permissions`: `canCreate`, whether the caller may book a meeting (any member of staff, 1.68.0)
 * `canEdit`, whether they edit meetings they did not create (admins, PMs of any project).
 */
export const AgendaPermissions = z.object({
  canEdit: z.boolean(),
  canCreate: z.boolean().default(true),
})
export type AgendaPermissions = z.infer<typeof AgendaPermissions>
