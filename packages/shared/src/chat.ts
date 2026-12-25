import { z } from 'zod'
import { Attachment } from './knowledge.js'
import { IntakeQuestionCard, IntakeSummaryCard } from './intake.js'
import { ChatTrace } from './chat-agent.js'
import { MeetingDraft } from './meetings.js'
import { PersonalCardAction, PersonalEntryDraft, PersonalScope } from './personal-calendar.js'

const uuid = z.string().uuid()

export const ConversationKind = z.enum(['personal', 'project', 'work_item', 'intake'])
export type ConversationKind = z.infer<typeof ConversationKind>

export const Conversation = z.object({
  id: uuid,
  kind: ConversationKind,
  ownerId: uuid,
  /** Null when a requester views a thread someone else (staff) owns. */
  ownerName: z.string().nullable(),
  projectId: uuid.nullable(),
  workItemId: uuid.nullable(),
  title: z.string(),
  lastMessageAt: z.string().nullable(),
  unread: z.number().int(),
  /** Own conversations: kept at the top of the list. */
  pinned: z.boolean().default(false),
  /** Own conversations: archived (out of the list unless asked for). */
  archived: z.boolean().default(false),
  /** Own conversations: the project it is about (null when none, or when the person cannot see that project). */
  focusProject: z.object({ id: uuid, name: z.string() }).nullable().default(null),
  /** Own conversations: older messages are kept as an AI summary ("สรุปก่อนหน้า"). */
  hasSummary: z.boolean().default(false),
  /**
   * A conversation with a project bot (บอทโครงการ, 1.72.0): bound to that project for good (no focus change, no
   * project detection). Null for the main assistant.
   */
  bot: z.object({ projectId: uuid, name: z.string(), avatarUrl: z.string().nullable() }).nullable().default(null),
})
export type Conversation = z.infer<typeof Conversation>

/** The default title of a new own conversation until the AI (or the person) names it. */
export const NEW_CONVERSATION_TITLE = 'บทสนทนาใหม่'

/** `POST /conversations/own`: a new conversation with the assistant (the person's own). */
export const OwnConversationCreate = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  focusProjectId: uuid.nullable().optional(),
})
export type OwnConversationCreate = z.infer<typeof OwnConversationCreate>

/** `PATCH /conversations/:id` (own conversations): rename, pin, archive, or set the focus project. */
export const ConversationPatch = z
  .object({
    title: z.string().trim().min(1).max(120),
    pinned: z.boolean(),
    archived: z.boolean(),
    focusProjectId: uuid.nullable(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'at least one field is required' })
export type ConversationPatch = z.infer<typeof ConversationPatch>

/** `GET /conversations` query: own conversations matching `q` (title or message text), archived ones with `archived`. */
export const ConversationQuery = z.object({
  q: z.string().trim().max(200).optional(),
  archived: z.enum(['true', 'false']).optional(),
})

/** `GET /conversations/:id/summary`: the rolling summary of messages older than the AI's history window. */
export const ConversationSummary = z.object({
  summary: z.string().nullable(),
  /** The newest message the summary covers. */
  uptoSeq: z.number().int(),
  at: z.string().nullable(),
})
export type ConversationSummary = z.infer<typeof ConversationSummary>

export const AuthorKind = z.enum(['person', 'ai', 'system'])
export type AuthorKind = z.infer<typeof AuthorKind>

export const ActionCard = z.discriminatedUnion('type', [
  z.object({ type: z.literal('work_item_created'), workItemId: uuid, title: z.string() }),
  z.object({ type: z.literal('proposal'), proposalId: uuid }),
  /** Request triage (1.90.0): a request filed into a team's inbox (R-<number>); the team triages it before any work. */
  z.object({ type: z.literal('request_filed'), requestId: uuid, number: z.number().int(), title: z.string() }),
  z.object({ type: z.literal('knowledge_saved'), entryId: uuid, title: z.string() }),
  z.object({ type: z.literal('link'), label: z.string(), to: z.string() }),
  /** 1.101.0: servers the chat found (target card, §13.4): each with whether Yoda can reach it. */
  z.object({ type: z.literal('server_targets'), assetIds: z.array(uuid).min(1).max(50), label: z.string().max(120) }),
  /** 1.101.0: a read-only fact run the chat started (fact card): progress per host, then the findings. */
  z.object({ type: z.literal('server_facts'), jobIds: z.array(uuid).min(1).max(10) }),
  /** Phase 2: a plan of typed steps the chat proposed (plan card: steps, risk, dry run, approvals, then its run). */
  z.object({ type: z.literal('server_plan'), planId: uuid }),
  /** 1.127.0: the start card of a looking session: nothing runs until the person presses start on it. `question`: their words. */
  z.object({ type: z.literal('server_look'), offerId: uuid, assetId: uuid, question: z.string().max(1000) }),
  /** Phase 2: a run that ended, with the AI's summary (summary card). */
  z.object({ type: z.literal('server_run'), runId: uuid }),
  /** An agent task started or proposed from the chat (its live card: confirm, progress, result). */
  z.object({ type: z.literal('agent_task'), agentTaskId: uuid }),
  /**
   * Choices the secretary asks the person to pick from (e.g. which project a request is about). Each button sends its
   * label as the person's message, as if typed.
   */
  z.object({
    type: z.literal('choice'),
    /** `me_too` (request triage phase B, §8.2): join an open request that looks the same, or go on. */
    purpose: z.enum(['project', 'timesheet', 'meeting', 'me_too']),
    choices: z.array(z.string().min(1).max(80)).min(1).max(7),
    /** `me_too`: the draft and single-use offer this button answers (bound when pressed). */
    intakeId: uuid.optional(),
    offerId: uuid.optional(),
  }),
  IntakeQuestionCard,
  IntakeSummaryCard,
  /**
   * Timesheet rows the secretary saved for the person (บันทึกงาน, 1.66.0): saved at once (D3), with ยกเลิก for
   * `TIMESHEET_UNDO_HOURS` and แก้ไข opening the sheet on that day.
   */
  z.object({
    type: z.literal('timesheet_logged'),
    entryIds: z.array(uuid).min(1).max(10),
    rows: z.array(z.object({ date: z.string(), label: z.string().max(200), minutes: z.number().int() })).max(10),
    totalMinutes: z.number().int(),
  }),
  /**
   * A meeting the secretary prepared (การประชุม, 1.68.0): nothing is created or sent until the person taps นัดเลย
   * (a meeting notifies other people). `agendaId` is set once it is booked.
   */
  z.object({
    type: z.literal('meeting_proposal'),
    draft: MeetingDraft,
    agendaId: uuid.nullable(),
  }),
  /**
   * An answer to the person's own invitation the secretary prepared (1.68.0, review L6): saved only when the person
   * taps ยืนยัน, so text in a meeting title cannot answer for them. `done` once saved.
   */
  z.object({
    type: z.literal('meeting_response'),
    agendaId: uuid,
    title: z.string().max(300),
    meetingAt: z.string(),
    endsAt: z.string(),
    response: z.enum(['accepted', 'declined', 'tentative']),
    comment: z.string().max(500),
    done: z.boolean(),
  }),
  /**
   * A change to the person's own calendar the secretary prepared (นัดหมายส่วนตัว, 1.71.0): create, move or change, or
   * delete an entry. Nothing is saved until the person taps ยืนยัน; `done` once saved, `entryId` then names the entry
   * (the new one for a create or a split).
   */
  z.object({
    type: z.literal('personal_entry'),
    action: PersonalCardAction,
    entryId: uuid.nullable(),
    /** The occurrence's date on a repeating entry. */
    occurrence: z.string().nullable(),
    scope: PersonalScope,
    /** The entry as it will be (create, update) or as it is (delete). */
    draft: PersonalEntryDraft,
    /** The entry before a change (update only). */
    before: PersonalEntryDraft.nullable(),
    /** One line per clash found when the card was made. */
    conflicts: z.array(z.string()).max(20),
    /**
     * A delete of a repeat "every time" (1.71.0): the entries it removes, as they were when the card was made (the
     * repeat, its parts split off and days made their own). Confirming deletes only these.
     */
    removes: z.array(uuid).max(1000).optional(),
    done: z.boolean(),
  }),
  /**
   * Work across projects (1.109.0): another project delivered what this person's project waited on. The card reads
   * the wait live (`GET /xp-dependencies/:id`): what was delivered, the release notes, and เริ่มเฟสต่อ when held.
   */
  z.object({ type: z.literal('xp_delivered'), dependencyId: uuid }),
  /** Work across projects phase C (1.112.0): another project answered this person's question; the card reads it live (`GET /xp-questions/:id`). */
  z.object({ type: z.literal('xp_answer'), questionId: uuid }),
])
export type ActionCard = z.infer<typeof ActionCard>

/** Where a message was written (person messages) or delivered to as well (secretary replies): the web chat, LINE or Telegram. */
export const MessageSource = z.enum(['web', 'line', 'telegram'])
export type MessageSource = z.infer<typeof MessageSource>

export const Message = z.object({
  id: uuid,
  conversationId: uuid,
  seq: z.number().int(),
  authorKind: AuthorKind,
  authorId: uuid.nullable(),
  authorName: z.string().nullable(),
  text: z.string(),
  attachments: z.array(Attachment),
  actions: z.array(ActionCard),
  source: MessageSource.default('web'),
  /** Secretary replies (1.41.0): the plan and steps it took ("ขั้นตอน"); null otherwise. */
  trace: ChatTrace.nullable().default(null),
  createdAt: z.string(),
})
export type Message = z.infer<typeof Message>

/** The card button a person message answers (a stale card carries its own old identity and is refused). */
export const CardAnswer = z.object({
  intakeId: uuid,
  offerId: uuid.optional(),
  questionId: uuid.optional(),
})
export type CardAnswer = z.infer<typeof CardAnswer>

export const ChatUndoInput = z.object({ messageId: uuid.optional() })
export type ChatUndoInput = z.infer<typeof ChatUndoInput>

/** `POST /conversations/:id/undo`: the removed prompt (with its files, for the composer's chips) to edit again. */
export const ChatUndoResult = z.object({
  messageId: uuid,
  text: z.string(),
  attachments: z.array(Attachment),
})
export type ChatUndoResult = z.infer<typeof ChatUndoResult>

export const MessageCreate = z.object({
  text: z.string().trim().min(1).max(20000),
  attachmentIds: z.array(uuid).max(10).default([]),
  /** The action card button this message answers, when it was not typed. */
  answer: CardAnswer.optional(),
})
export type MessageCreate = z.infer<typeof MessageCreate>

export const ConversationCreate = z
  .object({
    kind: z.enum(['project', 'work_item']),
    projectId: uuid.optional(),
    workItemId: uuid.optional(),
    title: z.string().trim().min(1).max(200).optional(),
  })
  .superRefine((v, ctx) => {
    const bad = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message })
    if (v.kind === 'project' && !v.projectId) bad('project conversation requires projectId')
    if (v.kind === 'work_item' && !v.workItemId) bad('work_item conversation requires workItemId')
  })
export type ConversationCreate = z.infer<typeof ConversationCreate>

/**
 * True when a message calls the secretary into a team (project / work_item) thread: `@ai` or `@ผู้ช่วย`,
 * case-insensitive, as its own mention (not part of an email address or a longer name like `@aiden`).
 */
export function mentionsSecretary(text: string): boolean {
  return /(?:^|[^\p{L}\p{N}_@.])@(?:ai(?![\p{L}\p{N}_])|ผู้ช่วย)/iu.test(text)
}

/**
 * `GET /conversations/:id/composer`: what the chat input needs to know. `images`: the secretary's model reads
 * images (else attached images are only named to it); `project`: the thread's project, shown as a context chip;
 * `noAi`: the project is "do not send to AI" (the secretary does not answer there).
 */
export const ComposerInfo = z.object({
  images: z.boolean(),
  project: z.object({ id: uuid, name: z.string() }).nullable(),
  noAi: z.boolean(),
})
export type ComposerInfo = z.infer<typeof ComposerInfo>

/** `PATCH /conversations/:id/attachments/:attachmentId`: a chat file not yet sent, marked (or not) "do not send to AI". */
export const ChatAttachmentPatch = z.object({ noAi: z.boolean() })
