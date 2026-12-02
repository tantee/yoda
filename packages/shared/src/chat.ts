import { z } from 'zod'
import { Attachment } from './knowledge.js'
import { IntakeQuestionCard, IntakeSummaryCard } from './intake.js'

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
})
export type Conversation = z.infer<typeof Conversation>

export const AuthorKind = z.enum(['person', 'ai', 'system'])
export type AuthorKind = z.infer<typeof AuthorKind>

export const ActionCard = z.discriminatedUnion('type', [
  z.object({ type: z.literal('work_item_created'), workItemId: uuid, title: z.string() }),
  z.object({ type: z.literal('proposal'), proposalId: uuid }),
  z.object({ type: z.literal('knowledge_saved'), entryId: uuid, title: z.string() }),
  z.object({ type: z.literal('link'), label: z.string(), to: z.string() }),
  /** An agent task started or proposed from the chat (its live card: confirm, progress, result). */
  z.object({ type: z.literal('agent_task'), agentTaskId: uuid }),
  IntakeQuestionCard,
  IntakeSummaryCard,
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
  createdAt: z.string(),
})
export type Message = z.infer<typeof Message>

export const MessageCreate = z.object({
  text: z.string().trim().min(1).max(20000),
  attachmentIds: z.array(uuid).max(10).default([]),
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
