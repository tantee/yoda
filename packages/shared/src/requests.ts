import { z } from 'zod'
import { ProjectTriage } from './projects.js'
import { Priority } from './work.js'
import { XpInboxDetails } from './xp-base.js'

const uuid = z.string().uuid()

/**
 * Request triage (docs/design/request-triage.md, phase A, 1.90.0): a request (คำขอ) is what someone asked for; a work
 * item is what the team agreed to do. Every source files a request first; a person (or, in an auto-assign project,
 * the AI within the intake rules) triages it before any work item exists.
 *
 * `merged` and `split` belong to phase C (merge and split); they are in the enum now so the column never changes.
 */
export const RequestState = z.enum(['new', 'triaging', 'needs_info', 'ready', 'deferred', 'parked', 'merged', 'split', 'converted', 'rejected', 'withdrawn'])
export type RequestState = z.infer<typeof RequestState>

/** States a request is still waiting in (the inbox's default view). */
export const OPEN_REQUEST_STATES = ['new', 'triaging', 'needs_info', 'ready'] as const satisfies readonly RequestState[]
/** States that end the request (§4.1); a rejected one may be reopened by a PM within REQUEST_REOPEN_DAYS. */
export const CLOSED_REQUEST_STATES = ['merged', 'split', 'converted', 'rejected', 'withdrawn'] as const satisfies readonly RequestState[]

/** Where a request came from (filters and reports). `migrated`: a pending create_work_item proposal moved in by 1.90.0. */
export const RequestSource = z.enum(['chat', 'line', 'telegram', 'bot', 'tester', 'discussion', 'meeting', 'agent', 'gitlab', 'manual', 'migrated', 'project'])
export type RequestSource = z.infer<typeof RequestSource>

/** D17: a rejected request may be reopened for 30 days; a deferral is at most 6 months ahead. */
export const REQUEST_REOPEN_DAYS = 30
export const REQUEST_DEFER_MAX_DAYS = 183
/** How long a closed request (rejected, withdrawn, attached to someone else's work) stays on the requester's list. */
export const REQUEST_SHOWN_CLOSED_DAYS = 30

/** What the request carries until it becomes work (the fields of a work item, and where its pieces came from). */
export const RequestSourceRef = z.object({
  intakeSessionId: uuid.optional(),
  conversationId: uuid.optional(),
  proposalId: uuid.optional(),
  topicActionId: uuid.optional(),
  discussionId: uuid.optional(),
  agentTaskId: uuid.optional(),
  fromWorkItemId: uuid.optional(),
  /** Work across projects phase B (1.109.0): the project that asked (source `project`), its waiting phase, the relation. */
  fromProjectId: uuid.optional(),
  fromPhaseId: uuid.optional(),
  relationId: uuid.optional(),
  /** The workflow choice recorded at intake (workflow library §7.4), settled when the request is converted. */
  choiceId: uuid.optional(),
})
export type RequestSourceRef = z.infer<typeof RequestSourceRef>

export const RequestRequesterRole = z.enum(['original', 'merged', 'me_too', 'added'])
export type RequestRequesterRole = z.infer<typeof RequestRequesterRole>

export const RequestMessageKind = z.enum(['question', 'answer'])
export type RequestMessageKind = z.infer<typeof RequestMessageKind>

export const RequestMessage = z.object({
  id: uuid,
  kind: RequestMessageKind,
  text: z.string(),
  authorId: uuid.nullable(),
  authorName: z.string().nullable(),
  createdAt: z.string(),
})
export type RequestMessage = z.infer<typeof RequestMessage>

/** A request in the team's inbox (project members, triagers, PMs). */
export const InboxRequest = z.object({
  id: uuid,
  number: z.number().int(),
  projectId: uuid.nullable(),
  projectName: z.string().nullable(),
  title: z.string(),
  summary: z.string(),
  requestType: z.string().nullable(),
  priority: Priority,
  templateKey: z.string().nullable(),
  state: RequestState,
  /** To the requester (required for reject, defer and park). */
  stateReason: z.string().nullable(),
  /** To the team only. */
  stateNote: z.string().nullable(),
  deferUntil: z.string().nullable(),
  source: RequestSource,
  requesters: z.array(z.object({ id: uuid, name: z.string(), role: RequestRequesterRole })),
  filedBy: z.object({ id: uuid, name: z.string() }).nullable(),
  /** The intake summary the requester confirmed: complete (every required answer given) and the AI's confidence. */
  intake: z.object({ complete: z.boolean(), confidence: z.enum(['high', 'low']), missing: z.array(z.string()) }).nullable(),
  attachments: z.array(z.object({ id: uuid, fileName: z.string() })),
  workItem: z.object({ id: uuid, title: z.string() }).nullable(),
  /** Converted without a person (an incident, a Tester defect, the AI in an auto-assign project). */
  convertedBy: z.enum(['person', 'auto']).nullable(),
  messages: z.array(RequestMessage),
  /** Work across projects phase B (1.109.0): a request from another project (source `project`). */
  crossProject: XpInboxDetails.nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
  stateChangedAt: z.string(),
})
export type InboxRequest = z.infer<typeof InboxRequest>

/** `GET /projects/:id/requests`: the inbox and what the caller may do there. */
export const RequestInbox = z.object({
  requests: z.array(InboxRequest),
  /** May categorize, ask, mark ready (PM, admin, BA; QC for defects) — D4. */
  canTriage: z.boolean(),
  /** May convert, reject, defer, park, reopen (PM, admin) — D4. */
  canDecide: z.boolean(),
  triage: ProjectTriage,
  counts: z.record(RequestState, z.number().int()),
})
export type RequestInbox = z.infer<typeof RequestInbox>

export const RequestStateFilter = z.enum(['open', 'waiting', 'deferred', 'closed', 'all'])
export type RequestStateFilter = z.infer<typeof RequestStateFilter>

export const RequestPatch = z
  .object({
    title: z.string().trim().min(1).max(200),
    summary: z.string().max(10000),
    requestType: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/).nullable(),
    priority: Priority,
    templateKey: z.string().min(1).nullable(),
  })
  .partial()
export type RequestPatch = z.infer<typeof RequestPatch>

const reason = z.string().trim().min(1).max(2000)
const note = z.string().trim().max(2000).optional()

export const RequestAsk = z.object({ question: z.string().trim().min(1).max(4000) })
export type RequestAsk = z.infer<typeof RequestAsk>
/** A real calendar date (2027-02-30 is refused here, not by the database). */
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`)
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v
  }, 'invalid date')
export const RequestDefer = z.object({ until: isoDate, reason, note })
export type RequestDefer = z.infer<typeof RequestDefer>
export const RequestClose = z.object({
  reason,
  note,
  /** A request from another project (1.109.0): it already exists in this version ("มีอยู่แล้วในรุ่น 2.3.0"). */
  availableIn: z.string().trim().regex(/^\d{1,6}(\.\d{1,6}){0,2}(-[0-9A-Za-z.-]{1,40})?$/).optional(),
})
export type RequestClose = z.infer<typeof RequestClose>
export const RequestAnswer = z.object({ text: z.string().trim().min(1).max(8000) })
export type RequestAnswer = z.infer<typeof RequestAnswer>

/** §10: make one new work item, or add the request to an active work item. */
export const RequestConvert = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('new'),
    /** Required for an unassigned request (no project matched): the project it goes to. */
    projectId: uuid.optional(),
    title: z.string().trim().min(1).max(200).optional(),
    templateKey: z.string().min(1),
    priority: Priority.optional(),
    ownerId: uuid.optional(),
    /** D15: the workflow's intake step counts as done by this triage (default: when the summary is complete). */
    closeIntake: z.boolean().optional(),
  }),
  z.object({ mode: z.literal('attach'), workItemId: uuid, note: z.string().trim().max(4000).optional() }),
])
export type RequestConvert = z.infer<typeof RequestConvert>

export const RequestConverted = z.object({ requestId: uuid, workItemId: uuid })
export type RequestConverted = z.infer<typeof RequestConverted>

/** What a source gets back from filing: the request, and the work item when it became work at once. */
export const RequestFiled = z.object({ requestId: uuid, number: z.number().int(), workItemId: uuid.nullable() })
export type RequestFiled = z.infer<typeof RequestFiled>

/** The requester's plain state (§4.1, column "Thai (requester)"). `ready` reads as "the team is considering it". */
export const MyRequestState = z.enum(['received', 'considering', 'needs_info', 'deferred', 'parked', 'started', 'rejected', 'withdrawn'])
export type MyRequestState = z.infer<typeof MyRequestState>

export function myRequestState(s: RequestState): MyRequestState {
  switch (s) {
    case 'new':
      return 'received'
    case 'triaging':
    case 'ready':
    case 'merged':
    case 'split':
      return 'considering'
    case 'needs_info':
      return 'needs_info'
    case 'deferred':
      return 'deferred'
    case 'parked':
      return 'parked'
    case 'converted':
      return 'started'
    case 'rejected':
      return 'rejected'
    case 'withdrawn':
      return 'withdrawn'
  }
}

/** `GET /me/requests/open`: a request of mine with no work item of mine yet (never the team's notes or priority, D10). */
export const MyOpenRequest = z.object({
  id: uuid,
  number: z.number().int(),
  title: z.string(),
  projectName: z.string().nullable(),
  state: MyRequestState,
  /** The reason written for me (rejected, deferred, parked). */
  reason: z.string().nullable(),
  deferUntil: z.string().nullable(),
  /** The open question the team asked me, when the request needs information. */
  question: z.string().nullable(),
  /** Who filed it for me, when someone else did (the team member who named me as the requester). */
  filedByName: z.string().nullable(),
  /** A request I filed for someone else (not mine): whom for. Shown so I can follow and withdraw it. */
  filedForName: z.string().nullable(),
  /** The work item when I can open it on My requests (I am its requester). */
  workItemId: uuid.nullable(),
  canWithdraw: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type MyOpenRequest = z.infer<typeof MyOpenRequest>

/** `POST /projects/:id/requests`: a request filed by hand (the create dialog of a member who is not the PM, D2). */
export const RequestCreate = z.object({
  title: z.string().trim().min(1).max(200),
  summary: z.string().max(10000).default(''),
  templateKey: z.string().min(1).optional(),
  priority: Priority.default('normal'),
  requesterId: uuid.optional(),
})
export type RequestCreate = z.infer<typeof RequestCreate>

/** `GET /me/inbox-waiting`: requests waiting to be triaged, per project `me` triages (the to-do page's card). */
export const InboxWaiting = z.array(z.object({ projectId: uuid, projectName: z.string(), waiting: z.number().int(), oldest: z.string() }))
export type InboxWaiting = z.infer<typeof InboxWaiting>
