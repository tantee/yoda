import { z } from 'zod'
import { RelationKind } from './relations.js'
import { MyRequestState, RequestState } from './requests.js'
import { XpCondition, XpInterfaceItem } from './xp-base.js'

export * from './xp-base.js'

const uuid = z.string().uuid()

/**
 * Work across projects, phase B (docs/design/2026-12-19-cross-project.md §5, §6, §10.2–10.4; 1.108.0): a request from
 * one project (A) to another (B) is a request in B's inbox (`source: project`), and A's work may wait on it (a
 * cross-project dependency, การรอโครงการอื่น) until a condition is met. B decides B's work: A asks, B's triagers accept,
 * reject, ask back or defer as for any request; A follows B's plain state, never B's internal notes.
 */

/** `waiting`; `met` (by Yoda, or by a person with a reason); `blocked` (B rejected it, or B's work was cancelled); `dropped` by A. */
export const XpDependencyState = z.enum(['waiting', 'met', 'blocked', 'dropped'])
export type XpDependencyState = z.infer<typeof XpDependencyState>

/** D6: the default condition per relation kind (no relation: `done`). */
export const XP_DEFAULT_CONDITION: Record<RelationKind | 'none', XpCondition> = { uses_library: 'released', calls_api: 'merged', related: 'done', none: 'done' }

/** D14: requests one project may send to other projects a day. */
export const XP_REQUESTS_PER_PROJECT_DAY = 50
/** At most this many unsent send cards (drafts from chat) per person (review M1). */
export const XP_PENDING_DRAFTS_MAX = 10

/** A version range A accepts for `released`: at least this version (`>= 2.4.0`). */
export const XP_VERSION_RANGE = /^>=\s?\d{1,6}(\.\d{1,6}){0,2}(-[0-9A-Za-z.-]{1,40})?$/

/** A real calendar date (2027-02-30 is refused here, not by the database). */
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`)
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v
  }, 'invalid date')

/** What a cross-project request carries besides its title and summary (`requests.cross_project`). */
export const XpRequestDetails = z.object({
  reason: z.string(),
  acceptance: z.string().default(''),
  interface: z.array(XpInterfaceItem).default([]),
  neededBy: z.string().nullable().default(null),
  condition: XpCondition,
  versionRange: z.string().nullable().default(null),
  /** The AI's English working text (for B's AI), when the request was drafted in the chat; never from a noAi A. */
  workingText: z.string().default(''),
  /** A is "do not send to AI" (§7.3): B's AI leaves this request alone. */
  fromNoAi: z.boolean().default(false),
  /** B rejected it as already there: the version that has it (A then marks its wait met after upgrading). */
  availableIn: z.string().nullable().default(null),
})
export type XpRequestDetails = z.infer<typeof XpRequestDetails>

/** `POST /projects/:id/xp-requests` (`:id` is B): send a request from `fromProjectId` (A). */
const XpRequestSendBase = z.object({
    fromProjectId: uuid,
    title: z.string().trim().min(1).max(200),
    summary: z.string().trim().max(10000).default(''),
    /** Why A needs it, in A's words (required). */
    reason: z.string().trim().min(1).max(4000),
    acceptance: z.string().trim().max(4000).default(''),
    interface: z.array(XpInterfaceItem).max(20).default([]),
    neededBy: isoDate.optional(),
    /** The A work that waits on it: a dependency (PM, SA or DEV of A, D4). */
    blocks: z.object({ workItemId: uuid, phaseId: uuid.optional() }).optional(),
    /** Default: by the relation between the two projects (D6). */
    condition: XpCondition.optional(),
    versionRange: z.string().trim().regex(XP_VERSION_RANGE).optional(),
    workingText: z.string().max(20000).optional(),
    /** The chat's send card this form came from (its proposal is settled by the send). */
    proposalId: uuid.optional(),
  })
const rangeOnlyReleased = (v: { versionRange?: string; condition?: XpCondition }) => !v.versionRange || (v.condition ?? 'released') === 'released'
export const XpRequestSend = XpRequestSendBase.refine(rangeOnlyReleased, { message: 'a version range is for the released condition', path: ['versionRange'] })
export type XpRequestSend = z.infer<typeof XpRequestSend>

/**
 * The chat's send card (an `xp_request` proposal's payload, D8): the secretary drafts, a person sends (ส่งคำขอ), edits
 * it in the form (แก้ไข) or drops it (ยกเลิก). Nothing reaches the other project before that.
 */
export const XpSendCard = XpRequestSendBase.omit({ proposalId: true })
  .extend({ toProjectId: uuid, toProjectName: z.string(), blocksTitle: z.string().nullable().default(null), phaseTitle: z.string().nullable().default(null) })
  .refine(rangeOnlyReleased, { message: 'a version range is for the released condition', path: ['versionRange'] })
export type XpSendCard = z.infer<typeof XpSendCard>

export const XpRequestSent = z.object({ requestId: uuid, number: z.number().int(), dependencyId: uuid.nullable() })
export type XpRequestSent = z.infer<typeof XpRequestSent>

/** What A may see of B's work on the request: its number-less label, step and target dates, never its content. */
export const XpProviderWork = z.object({
  state: z.string(),
  stepName: z.object({ th: z.string(), en: z.string() }).nullable(),
  targetDate: z.string().nullable(),
  targetRelease: z.object({ version: z.string(), targetDate: z.string().nullable(), state: z.string() }).nullable(),
})
export type XpProviderWork = z.infer<typeof XpProviderWork>

/** One cross-project dependency as A sees it (the chip, the side panel and the delivered card). */
export const XpDependencyView = z.object({
  id: uuid,
  state: XpDependencyState,
  condition: XpCondition,
  versionRange: z.string().nullable(),
  neededBy: z.string().nullable(),
  /** The needed-by date passed while it waits. */
  late: z.boolean(),
  waiting: z.object({
    projectId: uuid,
    projectName: z.string(),
    workItemId: uuid,
    title: z.string(),
    phaseId: uuid.nullable(),
    phaseTitle: z.string().nullable(),
  }),
  provider: z.object({ projectId: uuid, projectName: z.string() }),
  request: z.object({
    id: uuid,
    number: z.number().int(),
    title: z.string(),
    state: MyRequestState,
    /** The reason B wrote for the requester (reject, defer, park). */
    reason: z.string().nullable(),
    deferUntil: z.string().nullable(),
    /** B's open question (ask back), when it needs information. */
    question: z.string().nullable(),
    /** B said it already exists in this version. */
    availableIn: z.string().nullable(),
  }),
  providerWork: XpProviderWork.nullable(),
  /** What met it: B's release (with its notes in A's team language) or the merge. */
  delivered: z.object({ version: z.string().nullable(), notes: z.string() }).nullable(),
  blockedReason: z.string().nullable(),
  metAt: z.string().nullable(),
  metReason: z.string().nullable(),
  /** Null when Yoda found it met. */
  metByName: z.string().nullable(),
  /** The waiting phase is still held after it was met (the coordinator is off): เริ่มเฟสต่อ resumes it. */
  held: z.boolean(),
  /** May this person mark it met, drop it, resume the phase (PM, SA or DEV of A; admin)? */
  canAct: z.boolean(),
  /** B's plain history of the request. */
  history: z.array(z.object({ at: z.string(), state: MyRequestState })),
  createdAt: z.string(),
})
export type XpDependencyView = z.infer<typeof XpDependencyView>

export const XpDependencyMet = z.object({ reason: z.string().trim().min(1).max(2000) })
export type XpDependencyMet = z.infer<typeof XpDependencyMet>
export const XpDependencyDrop = z.object({ reason: z.string().trim().max(2000).default(''), withdraw: z.boolean().default(false) })
export type XpDependencyDrop = z.infer<typeof XpDependencyDrop>

/** §10.2 incoming: a request from another project in this project's inbox. */
export const XpIncomingRow = z.object({
  requestId: uuid,
  number: z.number().int(),
  title: z.string(),
  state: RequestState,
  fromProject: z.object({ id: uuid, name: z.string() }),
  /** A's work waiting on it: title, target date and needed-by only (never its content). */
  blocks: z.array(z.object({ title: z.string(), targetDate: z.string().nullable(), neededBy: z.string().nullable() })),
  waitingProjects: z.number().int(),
  neededBy: z.string().nullable(),
  /** Every wait on it was dropped (the requester no longer needs it). */
  noLongerNeeded: z.boolean(),
  createdAt: z.string(),
})
export type XpIncomingRow = z.infer<typeof XpIncomingRow>

/** §10.2 outgoing: what this project asked of others. */
export const XpOutgoingRow = z.object({
  requestId: uuid,
  number: z.number().int(),
  title: z.string(),
  toProject: z.object({ id: uuid, name: z.string() }),
  state: MyRequestState,
  question: z.string().nullable(),
  reason: z.string().nullable(),
  providerWork: XpProviderWork.nullable(),
  waiting: z.array(z.object({ dependencyId: uuid, workItemId: uuid, title: z.string(), phaseTitle: z.string().nullable(), state: XpDependencyState })),
  neededBy: z.string().nullable(),
  /** May this person answer B's question for A (PM, SA or DEV of A; the requester)? */
  canAnswer: z.boolean(),
  createdAt: z.string(),
})
export type XpOutgoingRow = z.infer<typeof XpOutgoingRow>

/** `GET /projects/:id/xp-requests`: the incoming and outgoing panel (คำขอระหว่างโครงการ). */
export const XpPanels = z.object({ incoming: z.array(XpIncomingRow), outgoing: z.array(XpOutgoingRow) })
export type XpPanels = z.infer<typeof XpPanels>
