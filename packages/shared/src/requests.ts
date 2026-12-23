import { z } from 'zod'
import { ProjectTriage } from './projects.js'
import { LocalizedText, Priority } from './work.js'
import { XpInboxDetails } from './xp-base.js'

const uuid = z.string().uuid()

/**
 * Request triage (docs/design/request-triage.md, phase A, 1.90.0): a request (คำขอ) is what someone asked for; a work
 * item is what the team agreed to do. Every source files a request first; a person (or, in an auto-assign project,
 * the AI within the intake rules) triages it before any work item exists.
 *
 * `merged` and `split` (phase C, 1.113.0): merged into another request (`mergedInto`), or split into child requests.
 */
export const RequestState = z.enum(['new', 'triaging', 'needs_info', 'ready', 'deferred', 'parked', 'merged', 'split', 'converted', 'rejected', 'withdrawn'])
export type RequestState = z.infer<typeof RequestState>

/** States a request is still waiting in (the inbox's default view). */
export const OPEN_REQUEST_STATES = ['new', 'triaging', 'needs_info', 'ready'] as const satisfies readonly RequestState[]
/** States that end the request (§4.1); a rejected one may be reopened by a PM within REQUEST_REOPEN_DAYS. */
export const CLOSED_REQUEST_STATES = ['merged', 'split', 'converted', 'rejected', 'withdrawn'] as const satisfies readonly RequestState[]

/** Where a request came from (filters and reports). `migrated`: a pending create_work_item proposal moved in by 1.90.0. */
export const RequestSource = z.enum(['chat', 'line', 'telegram', 'bot', 'tester', 'discussion', 'meeting', 'agent', 'gitlab', 'manual', 'migrated', 'project', 'github'])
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
  /** Phase C (1.113.0, D12): the code host issue a bulk "import to the inbox" made it from. */
  issue: z.object({ repoId: uuid, number: z.number().int().positive(), url: z.string().max(2000) }).optional(),
})
export type RequestSourceRef = z.infer<typeof RequestSourceRef>

export const RequestRequesterRole = z.enum(['original', 'merged', 'me_too', 'added'])
export type RequestRequesterRole = z.infer<typeof RequestRequesterRole>

/** `me_too` (phase B): the words of a person who joined the request from the chat (§8.2). */
export const RequestMessageKind = z.enum(['question', 'answer', 'me_too'])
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

// ---------------------------------------------------------------------------------------------------------------
// Phase B (1.111.0): labels, impact × urgency, the AI's suggestions, similar requests (§6–§8)

/** §6: the eight muted theme colours a label may have. */
export const LABEL_COLORS = ['slate', 'sage', 'teal', 'sky', 'indigo', 'plum', 'rose', 'sand'] as const
export const LabelColor = z.enum(LABEL_COLORS)
export type LabelColor = z.infer<typeof LabelColor>

const labelName = z.object({ th: z.string().trim().min(1).max(40), en: z.string().trim().min(1).max(40) })

/** A request label: a department label (`projectId` null, set by admins) or a project label (set by its PM). */
export const RequestLabel = z.object({
  id: uuid,
  projectId: uuid.nullable(),
  name: LocalizedText,
  color: LabelColor,
  archived: z.boolean(),
})
export type RequestLabel = z.infer<typeof RequestLabel>

export const RequestLabelCreate = z.object({ name: labelName, color: LabelColor.default('slate') })
export type RequestLabelCreate = z.infer<typeof RequestLabelCreate>
export const RequestLabelPatch = z.object({ name: labelName, color: LabelColor, archived: z.boolean() }).partial()
export type RequestLabelPatch = z.infer<typeof RequestLabelPatch>

/** At most this many labels on one request. */
export const MAX_REQUEST_LABELS = 8

/** §7: impact and urgency, 1 (low) to 3 (high). */
export const TriageLevel = z.number().int().min(1).max(3)
export type TriageLevel = z.infer<typeof TriageLevel>

/** §7: the priority the impact × urgency matrix gives (rows impact, columns urgency, both 1..3). */
const MATRIX: Priority[][] = [
  ['low', 'normal', 'normal'],
  ['normal', 'normal', 'high'],
  ['normal', 'high', 'urgent'],
]
export function matrixPriority(impact: number, urgency: number): Priority {
  return MATRIX[Math.min(3, Math.max(1, impact)) - 1]![Math.min(3, Math.max(1, urgency)) - 1]!
}

/** The fields of a request the AI suggests, whose agreement with what people chose is counted (§7). */
export const SUGGESTED_FIELDS = ['type', 'labels', 'impact', 'urgency', 'workflow', 'stream'] as const
export const SuggestedField = z.enum(SUGGESTED_FIELDS)
export type SuggestedField = z.infer<typeof SuggestedField>

/**
 * §7, §14.1 `requests.ai_suggestion`: what the AI suggested, kept apart from the request's own fields so they show as
 * suggestions until a person confirms them and so agreement can be counted per field. `confirmed`: how a person
 * settled them (used them all, changed them, or converted the request); `agreement`: per field, whether the value
 * the person kept is the AI's.
 */
export const RequestAiSuggestion = z.object({
  type: z.string().nullable().default(null),
  labelIds: z.array(uuid).default([]),
  /** A label the AI would add (not in the sets yet): shown apart; a PM creates it with one click. */
  newLabel: LocalizedText.nullable().default(null),
  impact: TriageLevel.nullable().default(null),
  urgency: TriageLevel.nullable().default(null),
  workflow: z.string().nullable().default(null),
  streamId: uuid.nullable().default(null),
  confidence: z.enum(['high', 'medium', 'low']).default('low'),
  /** One short reason per field (Thai). */
  reasons: z.record(z.string(), z.string()).default({}),
  model: z.string().nullable().default(null),
  at: z.string(),
  confirmed: z.object({ by: uuid.nullable(), at: z.string(), how: z.enum(['accepted', 'changed', 'converted']) }).nullable().default(null),
  agreement: z.record(z.string(), z.boolean()).nullable().default(null),
})
export type RequestAiSuggestion = z.infer<typeof RequestAiSuggestion>

export const RequestLinkKind = z.enum(['possible_duplicate', 'similar'])
export type RequestLinkKind = z.infer<typeof RequestLinkKind>

/** §8.1: how a pair was found: the embedding of the working summary, or the title alone (no embedding model, no AI). */
export const RequestLinkMethod = z.enum(['embedding', 'title'])
export type RequestLinkMethod = z.infer<typeof RequestLinkMethod>

/** A request or work item that may be the same as this request (§8.1). */
export const RequestLink = z.object({
  id: uuid,
  kind: RequestLinkKind,
  score: z.number(),
  method: RequestLinkMethod,
  /** The fast model's check of the pair (null when not checked). */
  aiVerdict: z.enum(['same', 'related', 'different']).nullable(),
  reason: z.string().nullable(),
  target: z.object({
    kind: z.enum(['request', 'work_item']),
    id: uuid,
    /** R-number of a request. */
    number: z.number().int().nullable(),
    title: z.string(),
    state: z.string(),
    projectId: uuid.nullable(),
  }),
})
export type RequestLink = z.infer<typeof RequestLink>

/** §8.1 defaults (department setting): a pair at or above `likely` is probably the same; from `similar` it is similar. */
export const RequestSimilarity = z
  .object({ likely: z.number().min(0.5).max(1).default(0.88), similar: z.number().min(0.5).max(1).default(0.78) })
  .refine((v) => v.similar <= v.likely, { message: 'similar must not be above likely' })
export type RequestSimilarity = z.infer<typeof RequestSimilarity>

/** Another request named on this one (merged into it, split from it), as the team reads it. */
export const RequestRef = z.object({ id: uuid, number: z.number().int(), title: z.string(), state: RequestState })
export type RequestRef = z.infer<typeof RequestRef>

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
  /** Phase B: labels (ids of RequestInbox.labels), stream, impact and urgency (§6, §7). */
  labelIds: z.array(uuid).default([]),
  streamId: uuid.nullable().default(null),
  impact: TriageLevel.nullable().default(null),
  urgency: TriageLevel.nullable().default(null),
  /** The PM set the priority by hand (a pin in the matrix), with a note. */
  priorityOverride: z.object({ note: z.string(), byName: z.string().nullable(), at: z.string() }).nullable().default(null),
  /** The AI's suggestion; to the people who triage only (null otherwise). */
  aiSuggestion: RequestAiSuggestion.nullable().default(null),
  /** Possible duplicates and similar items not dismissed (§8.1); to the people who triage only. */
  links: z.array(RequestLink).default([]),
  /** Work across projects phase B (1.109.0): a request from another project (source `project`). */
  crossProject: XpInboxDetails.nullable().default(null),
  /** Phase C (1.113.0, §9): the request this one was merged into, and the ones merged into it. */
  mergedInto: RequestRef.nullable().default(null),
  mergedFrom: z.array(RequestRef).default([]),
  /** Phase C (§9.3): the request this one was split from, and the requests it was split into. */
  splitFrom: RequestRef.nullable().default(null),
  splitInto: z.array(RequestRef).default([]),
  /** A merge (on a merged request) or a split (on a split one) a person may still undo: its result is not work yet. */
  undoable: z.boolean().default(false),
  /** Phase C (§11): the person assigned to triage it. */
  triager: z.object({ id: uuid, name: z.string() }).nullable().default(null),
  /** Phase C: what the reader may do with this request (D4); the cross-project inbox mixes projects. */
  can: z.object({ triage: z.boolean(), decide: z.boolean() }).default({ triage: false, decide: false }),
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
  /** Phase B: the labels a request here may carry (the department's and the project's, archived ones included). */
  labels: z.array(RequestLabel).default([]),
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
    labelIds: z.array(uuid).max(MAX_REQUEST_LABELS),
    streamId: uuid.nullable(),
    impact: TriageLevel.nullable(),
    urgency: TriageLevel.nullable(),
    /**
     * Phase B (§7): the PM sets the priority by hand with a note (a pin in the matrix); null takes the pin away, and
     * the priority follows impact × urgency again. With impact and urgency set, `priority` alone is refused.
     */
    priorityOverride: z.object({ note: z.string().trim().min(1).max(500) }).nullable(),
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

/** `POST /requests/:id/suggestion/accept` ("ใช้ทั้งหมด"): the AI's values become the request's (only `fields`, when given). */
export const RequestAcceptSuggestion = z.object({ fields: z.array(SuggestedField).optional() })
export type RequestAcceptSuggestion = z.infer<typeof RequestAcceptSuggestion>

/** `GET /projects/:id/requests/agreement`: per field, how many settled suggestions people kept (§7), last 90 days. */
export const RequestAgreement = z.object({
  days: z.number().int(),
  fields: z.record(SuggestedField, z.object({ suggested: z.number().int(), agreed: z.number().int() })),
})
export type RequestAgreement = z.infer<typeof RequestAgreement>

/** `GET/PUT /admin/request-triage`: the department's similarity thresholds (§8.1). */
export const RequestTriageSettings = z.object({ similarity: RequestSimilarity })
export type RequestTriageSettings = z.infer<typeof RequestTriageSettings>

/** The closest open request or active work item the intake found (§8.2), shown to the requester by title and plain state. */
export const IntakeSimilar = z.object({
  kind: z.enum(['request', 'work_item']),
  id: uuid,
  /** The request a person joins (the work item's own request for a work item); null: nothing to join. */
  requestId: uuid.nullable(),
  title: z.string(),
  /** What the requester reads of it (a work item: started). */
  plainState: MyRequestState,
  score: z.number(),
  method: RequestLinkMethod,
  /** At or above the department's `likely` threshold. */
  likely: z.boolean(),
})
export type IntakeSimilar = z.infer<typeof IntakeSimilar>

/** `intake_sessions.triage` (phase B): the AI's triage of the summary, the closest match and the me-too answer. */
export const IntakeTriage = z.object({
  suggestion: RequestAiSuggestion.nullable().default(null),
  workingText: z.string().nullable().default(null),
  similar: IntakeSimilar.nullable().default(null),
  /** §8.2: the secretary offered to join `similar`; the person joined it or said theirs is different. */
  meToo: z.enum(['offered', 'joining', 'joined', 'declined']).nullable().default(null),
  /** A single-use offer: the answer must name this offer and its draft/match to count. */
  meTooOfferId: uuid.nullable().default(null),
  /** The newest message when the me-too buttons were shown: the person's answer comes after it. */
  offeredAfterSeq: z.number().int().nullable().default(null),
})

/** §8.2: the me-too buttons; each sends its label as the person's message. */
export const ME_TOO_JOIN = { th: 'ใช่ ร่วมคำขอนี้', en: 'Yes, join this request' } as const
export const ME_TOO_DECLINE = { th: 'ไม่ใช่ เรื่องของฉันต่างออกไป', en: 'No, mine is different' } as const
export type IntakeTriage = z.infer<typeof IntakeTriage>

// ---------------------------------------------------------------------------------------------------------------
// Phase C (1.113.0, §9–§11): merge and undo, split, move, assign, bulk actions, convert many, saved views, the
// cross-project inbox, the code host issues imported into the inbox

/** At most this many requests in one merge, one bulk action, one "convert many". */
export const MAX_MERGE = 20
export const MAX_BULK = 100
export const MAX_CONVERT_MANY = 50
/** One split makes at most this many requests. */
export const MAX_SPLIT = 10

const partTitle = z.string().trim().min(1).max(200)
const partSummary = z.string().max(10000)

/**
 * `POST /requests/merge` (§9.1): the others join the primary, which keeps its number. Their requesters become
 * co-requesters, their files and labels join it, impact and urgency become the highest; `title` and `summary` (the
 * AI's draft as edited) replace the primary's when given.
 */
export const RequestMerge = z.object({
  primaryId: uuid,
  otherIds: z.array(uuid).min(1).max(MAX_MERGE - 1),
  title: partTitle.optional(),
  summary: partSummary.optional(),
})
export type RequestMerge = z.infer<typeof RequestMerge>

/** `POST /requests/merge/draft`: the AI's consolidated title and summary for a merge (draft model, on demand). */
export const RequestMergeDraftInput = z.object({ primaryId: uuid, otherIds: z.array(uuid).min(1).max(MAX_MERGE - 1) })
export type RequestMergeDraftInput = z.infer<typeof RequestMergeDraftInput>
export const RequestMergeDraft = z.object({ title: z.string(), summary: z.string() })
export type RequestMergeDraft = z.infer<typeof RequestMergeDraft>

/** One request of a split, with its own title and summary. */
export const RequestPart = z.object({ title: partTitle, summary: partSummary.default('') })
export type RequestPart = z.infer<typeof RequestPart>

/** `POST /requests/:id/split` (§9.3): child requests with the parent's requesters, files and labels. */
export const RequestSplit = z.object({ parts: z.array(RequestPart).min(2).max(MAX_SPLIT) })
export type RequestSplit = z.infer<typeof RequestSplit>
/** `POST /requests/:id/split/draft`: the AI's proposed parts. */
export const RequestSplitDraft = z.object({ parts: z.array(RequestPart) })
export type RequestSplitDraft = z.infer<typeof RequestSplitDraft>

/** `POST /requests/:id/move`: to another project's inbox (triage rights in both, or an admin; §14.3). */
export const RequestMove = z.object({ projectId: uuid })
export type RequestMove = z.infer<typeof RequestMove>

/** `POST /requests/:id/assign`: the person who triages it (a triager of its inbox), or nobody. */
export const RequestAssign = z.object({ triagerId: uuid.nullable() })
export type RequestAssign = z.infer<typeof RequestAssign>

/** §11 bulk actions: each request is changed on its own (one event each); one that may not be is reported, not fatal. */
export const RequestBulkAction = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('labels'), add: z.array(uuid).max(MAX_REQUEST_LABELS).default([]), remove: z.array(uuid).max(MAX_REQUEST_LABELS).default([]) }),
  z.object({ kind: z.literal('category'), requestType: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/).nullable() }),
  z.object({ kind: z.literal('levels'), impact: TriageLevel.optional(), urgency: TriageLevel.optional() }),
  z.object({ kind: z.literal('priority'), priority: Priority }),
  z.object({ kind: z.literal('accept_suggestion') }),
  z.object({ kind: z.literal('assign'), triagerId: uuid.nullable() }),
  z.object({ kind: z.literal('ready') }),
  z.object({ kind: z.literal('ask'), question: z.string().trim().min(1).max(4000) }),
  z.object({ kind: z.literal('defer'), until: isoDate, reason, note }),
  z.object({ kind: z.literal('park'), reason, note }),
  z.object({ kind: z.literal('reject'), reason, note }),
  z.object({ kind: z.literal('move'), projectId: uuid }),
])
export type RequestBulkAction = z.infer<typeof RequestBulkAction>
export const RequestBulk = z.object({ ids: z.array(uuid).min(1).max(MAX_BULK), action: RequestBulkAction })
export type RequestBulk = z.infer<typeof RequestBulk>

/** Per request: done, or why not (the error code: `forbidden`, `not_found`, `invalid_state`, a reason). */
export const RequestBulkResult = z.object({ results: z.array(z.object({ id: uuid, ok: z.boolean(), error: z.string().nullable() })) })
export type RequestBulkResult = z.infer<typeof RequestBulkResult>

/**
 * `POST /requests/convert-many` (§10, §9.4): `each`: one new work item per request, each with its own workflow;
 * `phases`: one work item whose proposed phase plan has one phase per request (a person confirms it).
 */
export const RequestConvertMany = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('each'),
    /** For unassigned requests (no project matched): the project they go to. */
    projectId: uuid.optional(),
    items: z
      .array(z.object({ requestId: uuid, templateKey: z.string().min(1), title: partTitle.optional(), priority: Priority.optional() }))
      .min(1)
      .max(MAX_CONVERT_MANY),
  }),
  z.object({
    mode: z.literal('phases'),
    projectId: uuid.optional(),
    /** In phase order; the first is the work item's own request (its requester is the primary requester). */
    requestIds: z.array(uuid).min(2).max(12),
    title: partTitle,
    templateKey: z.string().min(1),
    priority: Priority.optional(),
  }),
])
export type RequestConvertMany = z.infer<typeof RequestConvertMany>
export const RequestConvertedMany = z.object({
  results: z.array(z.object({ requestId: uuid, workItemId: uuid.nullable(), error: z.string().nullable() })),
  /** `phases`: the one work item. */
  workItemId: uuid.nullable(),
})
export type RequestConvertedMany = z.infer<typeof RequestConvertedMany>

/** §11 filters (the portal applies them to the loaded inbox; a saved view stores them). */
export const InboxLayout = z.enum(['list', 'board', 'matrix'])
export type InboxLayout = z.infer<typeof InboxLayout>
export const InboxFilters = z.object({
  state: RequestStateFilter.default('open'),
  layout: InboxLayout.default('list'),
  q: z.string().max(200).default(''),
  projectIds: z.array(uuid).max(50).default([]),
  requestTypes: z.array(z.string().max(40)).max(30).default([]),
  labelIds: z.array(uuid).max(20).default([]),
  sources: z.array(RequestSource).max(20).default([]),
  priorities: z.array(Priority).max(4).default([]),
  impact: z.array(TriageLevel).max(3).default([]),
  urgency: z.array(TriageLevel).max(3).default([]),
  /** `me`: assigned to me; `none`: nobody assigned; a person's id. */
  triager: z.union([z.enum(['any', 'me', 'none']), uuid]).default('any'),
  duplicate: z.boolean().default(false),
  unconfirmed: z.boolean().default(false),
  /** Waiting longer than this many days. */
  olderThanDays: z.number().int().min(1).max(365).nullable().default(null),
})
export type InboxFilters = z.infer<typeof InboxFilters>

/**
 * A saved view (§11): its owner's, or shared with a project by its PM. `projectId` null: a view of the cross-project
 * inbox (`/inbox`), never shared.
 */
export const SavedView = z.object({
  id: uuid,
  name: z.string(),
  projectId: uuid.nullable(),
  shared: z.boolean(),
  mine: z.boolean(),
  ownerName: z.string().nullable(),
  filters: InboxFilters,
  createdAt: z.string(),
})
export type SavedView = z.infer<typeof SavedView>
export const MAX_SAVED_VIEWS = 30
export const SavedViewCreate = z.object({ name: z.string().trim().min(1).max(60), projectId: uuid.nullable().default(null), shared: z.boolean().default(false), filters: InboxFilters })
export type SavedViewCreate = z.infer<typeof SavedViewCreate>
export const SavedViewPatch = z.object({ name: z.string().trim().min(1).max(60), shared: z.boolean(), filters: InboxFilters }).partial()
export type SavedViewPatch = z.infer<typeof SavedViewPatch>

/** `GET /inbox` (§4.2): the requests of every inbox the caller may read, and what they may do in each. */
export const CrossInbox = z.object({
  requests: z.array(InboxRequest),
  projects: z.array(z.object({ id: uuid, name: z.string(), shared: z.boolean(), canTriage: z.boolean(), canDecide: z.boolean() })),
  counts: z.record(RequestState, z.number().int()),
  labels: z.array(RequestLabel).default([]),
  /** More requests matched than were returned (the newest are shown). */
  truncated: z.boolean().default(false),
})
export type CrossInbox = z.infer<typeof CrossInbox>

/** `GET /projects/:id/repos/:repoId/issues`: open issues of a linked repository, for the bulk import (D12). */
export const RepoIssue = z.object({
  number: z.number().int(),
  title: z.string(),
  url: z.string(),
  /** Already in Yoda: the request it was imported as, or the work item that has it. */
  imported: z.object({ requestNumber: z.number().int().nullable(), workItemId: uuid.nullable() }).nullable(),
})
export type RepoIssue = z.infer<typeof RepoIssue>
export const RepoIssuePage = z.object({ items: z.array(RepoIssue), more: z.boolean() })
export type RepoIssuePage = z.infer<typeof RepoIssuePage>
export const IssueInboxImport = z.object({ repoId: uuid, numbers: z.array(z.number().int().positive()).min(1).max(50) })
export type IssueInboxImport = z.infer<typeof IssueInboxImport>
export const IssueInboxImported = z.object({
  results: z.array(z.object({ number: z.number().int(), requestId: uuid.nullable(), requestNumber: z.number().int().nullable(), skipped: z.enum(['imported', 'not_found']).nullable(), maskedIds: z.number().int().min(0).default(0) })),
})
export type IssueInboxImported = z.infer<typeof IssueInboxImported>

/** `POST /me/requests/:id/feedback` (§12.3): a co-requester tells the team it is not yet what they need (a note to the PMs). */
export const RequesterFeedback = z.object({ text: z.string().trim().min(1).max(4000) })
export type RequesterFeedback = z.infer<typeof RequesterFeedback>
