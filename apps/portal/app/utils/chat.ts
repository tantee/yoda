import { mentionsSecretary, parseChatFailure, type ActionCard, type ChatFailureReason, type ConversationKind, type IntakeView, type Message } from '@yoda/shared'

const dayFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Bangkok',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

/** Bangkok calendar day (YYYY-MM-DD) of an ISO timestamp. */
export function bangkokDay(iso: string): string {
  return dayFormat.format(new Date(iso))
}

/** Groups messages by Bangkok calendar day, preserving order. */
export function groupMessages(messages: Message[]): { day: string; items: Message[] }[] {
  const groups: { day: string; items: Message[] }[] = []
  for (const m of messages) {
    const day = bangkokDay(m.createdAt)
    const last = groups[groups.length - 1]
    if (last && last.day === day) last.items.push(m)
    else groups.push({ day, items: [m] })
  }
  return groups
}

/** Union by id, ascending by seq. */
export function mergeMessages(existing: Message[], incoming: Message[]): Message[] {
  const byId = new Map<string, Message>()
  for (const m of existing) byId.set(m.id, m)
  for (const m of incoming) byId.set(m.id, m)
  return [...byId.values()].sort((a, b) => a.seq - b.seq)
}

const TYPING_TIMEOUT_MS = 60_000

/**
 * The secretary answers every person message in personal/intake threads, and in project/work_item threads
 * those that mention it (`@ai` / `@ผู้ช่วย`): "typing" while the latest message is such a person message with
 * no later ai/system message, for at most 60 s.
 */
export function isSecretaryTyping(kind: ConversationKind, messages: Message[], now: number): boolean {
  const m = messages.at(-1)
  if (!m || m.authorKind !== 'person') return false
  if (kind !== 'personal' && kind !== 'intake' && !mentionsSecretary(m.text)) return false
  return now - Date.parse(m.createdAt) < TYPING_TIMEOUT_MS
}

/** A just-sent message joins the list only if its conversation is still the open one. */
export function applySent(openId: string | null, list: Message[], sent: Message): Message[] {
  return sent.conversationId === openId ? mergeMessages(list, [sent]) : list
}

/**
 * Merges the newest page into the list. When the list was still empty (the initial load was superseded or
 * not back yet) this page is the first one, so it also decides whether older messages exist.
 * 1.117.7: `known` are the ids listed when the page was asked for. Those the page should hold but does not were taken
 * back (undo) and leave the list; a message sent while the page was loading stays.
 */
export function mergeLatest(
  list: Message[],
  hasMore: boolean,
  page: Message[],
  limit: number,
  known: ReadonlySet<string> = new Set(),
): { messages: Message[]; hasMore: boolean } {
  const from = page.length < limit ? 0 : page[0]!.seq
  const inPage = new Set(page.map((m) => m.id))
  const kept = list.filter((m) => !known.has(m.id) || m.seq < from || inPage.has(m.id))
  return { messages: mergeMessages(kept, page), hasMore: list.length === 0 ? page.length === limit : hasMore }
}

/** Stable markers the core stores as system message text, mapped to i18n keys. */
const SYSTEM_MARKERS: Record<string, string> = {
  'secretary.not_ready': 'chat.marker.secretaryNotReady',
  'secretary.stopped': 'chat.marker.secretaryStopped',
  'request.done': 'chat.marker.requestDone',
  'intake.created': 'chat.marker.intakeCreated',
  'intake.accepted': 'chat.marker.intakeAccepted',
  'intake.sent': 'chat.marker.intakeSent',
}
/**
 * `[[secretary.failed:<reason>]]` (or `…:<reason>:<failure id>]]`, 1.40): why the secretary could not answer, and the
 * AI failure log's row an admin may open.
 */
export function chatFailureOf(m: Pick<Message, 'authorKind' | 'text'>): { reason: ChatFailureReason; failureId: string | null } | null {
  return m.authorKind === 'system' ? parseChatFailure(m.text) : null
}

/** The i18n key for a known `[[marker]]` / `[[marker:arg]]` system message, else null (show the text as is). */
export function systemMarkerKey(m: Pick<Message, 'authorKind' | 'text'>): string | null {
  if (m.authorKind !== 'system') return null
  const failed = chatFailureOf(m)
  if (failed) return `chat.marker.secretaryFailed.${failed.reason}`
  const match = /^\[\[([a-z0-9_.]+)(?::([a-z0-9_]+))?\]\]$/.exec(m.text.trim())
  if (!match) return null
  const [, name, arg] = match
  if (name === 'secretary.failed') return 'chat.marker.secretaryFailed.ai_failed'
  return arg === undefined ? (SYSTEM_MARKERS[name!] ?? null) : null
}

/** The person message a failure answers, to send again ("ลองใหม่"): the viewer's latest message before it. */
export function retryTextFor(list: Pick<Message, 'id' | 'authorKind' | 'authorId' | 'text'>[], failureMessageId: string, meId: string | null | undefined): string | null {
  const at = list.findIndex((m) => m.id === failureMessageId)
  for (let i = at - 1; i >= 0; i--) {
    const m = list[i]!
    if (m.authorKind !== 'person') continue
    return m.authorId === meId && m.text.trim() ? m.text : null
  }
  return null
}

/** Within `threshold` px of the end of a scroll container. */
export function isNearBottom(el: { scrollHeight: number; scrollTop: number; clientHeight: number }, threshold = 80): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < threshold
}

/**
 * What the message list does after its content changed: jump to the bottom (thread switched, own message, or
 * already near the bottom), hold the position (older messages prepended), offer the "new messages" pill
 * (someone else posted while the reader scrolled up), or nothing.
 */
export function scrollPlan(s: {
  switched: boolean
  prepended: boolean
  appended: boolean
  nearBottom: boolean
  lastMine: boolean
}): 'bottom' | 'hold' | 'pill' | 'none' {
  if (s.switched) return 'bottom'
  if (s.prepended) return 'hold'
  if (s.nearBottom || (s.appended && s.lastMine)) return 'bottom'
  return s.appended ? 'pill' : 'none'
}

/** Where a "work item created" card opens: staff go to the work item, the requester to their own request. */
export function workItemCardLink(workItemId: string, staff: boolean): string {
  return staff ? `/work-items/${workItemId}` : `/requests/${workItemId}`
}

export function threadIcon(kind: ConversationKind): string {
  if (kind === 'personal' || kind === 'intake') return 'mdi-robot-outline'
  return kind === 'project' ? 'mdi-folder-outline' : 'mdi-clipboard-text-outline'
}

/**
 * The newest message carrying an intake question or a choice, when it is also the newest message: only its buttons are
 * live. The note that a request was sent does not count (1.117.2): the question may be about the person's next request.
 */
export function liveQuestionId(messages: Message[]): string | null {
  const last = messages.findLast(m => !(m.authorKind === 'system' && m.text.startsWith('[[intake.')))
  return last && last.actions.some(a => a.type === 'intake_question' || a.type === 'choice') ? last.id : null
}

/** Own conversations (the person's own chats with the assistant). */
export function isOwnKind(kind: ConversationKind): boolean {
  return kind === 'personal' || kind === 'intake'
}

/**
 * The thread list's order: own conversations first (pinned, then latest activity), then team threads by activity.
 * Archived ones only appear when the list was asked for them (search or the archive view).
 */
export function orderConversations<T extends { kind: ConversationKind; pinned?: boolean; lastMessageAt: string | null }>(list: T[]): T[] {
  return [...list].sort((a, b) =>
    Number(isOwnKind(b.kind)) - Number(isOwnKind(a.kind))
    || Number(!!b.pinned) - Number(!!a.pinned)
    || (b.lastMessageAt ?? '').localeCompare(a.lastMessageAt ?? ''))
}

/** Answer buttons count while the card's intake still collects and the question is the live one. */
export function questionLive(card: ActionCard, intake: IntakeView | null | undefined, live: boolean): boolean {
  return card.type === 'intake_question' && live && intake?.id === card.intakeId && intake.state === 'collecting'
}

/**
 * A summary card: `live` (confirm / edit) while it is the intake's current version waiting for the person, `sent`
 * once that version was confirmed, `outdated` when a newer summary (or another intake) replaced it.
 */
export function summaryState(card: ActionCard, intake: IntakeView | null | undefined): 'live' | 'sent' | 'outdated' | null {
  if (card.type !== 'intake_summary') return null
  if (!intake || intake.id !== card.intakeId || intake.version !== card.version) return 'outdated'
  if (intake.state === 'summarised') return 'live'
  return intake.state === 'confirmed' ? 'sent' : 'outdated'
}
