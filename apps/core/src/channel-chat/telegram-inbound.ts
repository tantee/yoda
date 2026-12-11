import { createHash } from 'node:crypto'
import { and, eq, lt, sql } from 'drizzle-orm'
import type { AppDeps } from '../app.js'
import type { Db } from '../db/client.js'
import { telegramPollState, telegramUpdatesSeen } from '../db/schema.js'
import { ChannelError } from '../notifications/channels/index.js'
import { telegramSend } from '../notifications/channels/telegram.js'
import { linkWithCode, normalizeCode, unlinkExternal } from '../notifications/linking.js'
import { telegramAnswerCallback } from './platform.js'
import { answerDecision, inOrder, receive, telegramDownload, type InboundFile } from './service.js'
import { handleTelegramGroup, isTelegramGroupUpdate } from '../project-bots/telegram.js'

/**
 * One Telegram update, however it arrived (the webhook or long polling): the same linking, secretary chat and
 * decide-button handling either way. Each `update_id` is taken in once per bot (`telegram_updates_seen`), so a
 * redelivered webhook or an update fetched again after a crash is skipped.
 */

/** Replies in the chat (th, then en). Only the portal's settings link; nothing about the person. */
export const linkReplies = (portalUrl: string) => {
  const settings = `${portalUrl}/settings/notifications`
  return {
    linked: 'เชื่อมบัญชีกับ Yoda แล้ว คุณจะได้รับการแจ้งเตือนที่นี่\nLinked to Yoda. You will get your notifications here.',
    invalid: `รหัสไม่ถูกต้องหรือหมดอายุ ขอรหัสใหม่ได้ที่ ${settings}\nThe code is invalid or expired. Get a new one at ${settings}`,
    instructions: `ขอรหัสเชื่อมบัญชี (LINK-XXXXXXXX) ได้ที่ ${settings} แล้วส่งรหัสมาในแชตนี้\nTo get notifications here, get a link code (LINK-XXXXXXXX) at ${settings} and send it in this chat.`,
  }
}

/** The code in a chat message: the whole text, or a `LINK-XXXXXXXX` inside it. */
export function codeIn(text: string): string | null {
  return normalizeCode(text) ?? normalizeCode(text.match(/LINK-[A-Z0-9]{8}/i)?.[0] ?? '')
}

/** Sends a chat reply without waiting for it; a failure is logged as its code only. */
export function background(channel: string, send: () => Promise<void>): void {
  void send().catch((err) => {
    const code = err instanceof ChannelError ? err.code : 'reply_failed'
    console.warn(`channel-webhooks: ${channel} reply failed (${code})`)
  })
}

type TelegramFileRef = { file_id?: unknown; file_name?: unknown; mime_type?: unknown; file_size?: unknown; file_unique_id?: unknown }
export type TelegramMessage = {
  message_id?: unknown
  chat?: { id?: unknown; type?: unknown; title?: unknown }
  /** The sender (groups: who wrote; private chats: the same id as the chat). */
  from?: { id?: unknown; is_bot?: unknown }
  text?: unknown
  /** `mention` / `bot_command` spans of the text. */
  entities?: { type?: unknown; offset?: unknown; length?: unknown }[]
  reply_to_message?: { from?: { id?: unknown; is_bot?: unknown; username?: unknown } }
  /** The group became a supergroup with this new chat id. */
  migrate_to_chat_id?: unknown
  caption?: unknown
  photo?: (TelegramFileRef & { width?: unknown })[]
  document?: TelegramFileRef
  voice?: TelegramFileRef
  audio?: TelegramFileRef
  video?: TelegramFileRef
}
export type TelegramUpdate = {
  update_id?: unknown
  message?: TelegramMessage
  my_chat_member?: { chat?: { id?: unknown; type?: unknown; title?: unknown }; from?: { id?: unknown }; new_chat_member?: { status?: unknown } }
  callback_query?: { id?: unknown; data?: unknown; from?: { id?: unknown }; message?: { chat?: { id?: unknown; type?: unknown } } }
}

/** The update kinds Yoda asks for, on the webhook (`setWebhook`) and when polling (`getUpdates`). */
export const TELEGRAM_ALLOWED_UPDATES = ['message', 'my_chat_member', 'callback_query'] as const

const str = (v: unknown) => (typeof v === 'string' ? v : undefined)
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

/**
 * Which bot an offset or an `update_id` belongs to: a hash of the token's bot id (the part before `:`), so a new
 * token for the same bot keeps its place and another bot starts afresh. Never the token itself.
 */
export function telegramBotKey(token: string): string {
  return createHash('sha256').update(token.split(':')[0]!).digest('hex').slice(0, 16)
}

/** The files in a Telegram message: the largest photo size, a document, a voice note, an audio file or a video. */
export function telegramFiles(deps: Parameters<typeof telegramDownload>[0], msg: TelegramMessage, key: string): InboundFile[] {
  const out: InboundFile[] = []
  const add = (f: TelegramFileRef | undefined, name: string, type?: string) => {
    const id = str(f?.file_id)
    if (f && id) out.push({ name, type: str(f.mime_type) ?? type, size: num(f.file_size), download: telegramDownload(deps, id) })
  }
  const photo = Array.isArray(msg.photo) ? msg.photo.at(-1) : undefined
  add(photo, `telegram-photo-${key}.jpg`, 'image/jpeg')
  add(msg.document, str(msg.document?.file_name) ?? `telegram-file-${key}`)
  add(msg.voice, `telegram-voice-${key}.ogg`, 'audio/ogg')
  add(msg.audio, str(msg.audio?.file_name) ?? `telegram-audio-${key}.mp3`)
  add(msg.video, str(msg.video?.file_name) ?? `telegram-video-${key}.mp4`, 'video/mp4')
  return out
}

/** Seen updates older than this are pruned (Telegram keeps an undelivered update 24 hours). */
const SEEN_KEEP_MS = 7 * 24 * 3600_000
const PRUNE_EVERY_MS = 3600_000
let lastPrune = 0

/** Records the update as taken in; false when it was already (a redelivery). Also notes the time on the card. */
async function takeIn(db: Db, botKey: string, updateId: number, now: Date, main: boolean): Promise<boolean> {
  const rows = await db.insert(telegramUpdatesSeen).values({ botKey, updateId, seenAt: now }).onConflictDoNothing().returning({ id: telegramUpdatesSeen.updateId })
  if (!rows.length) return false
  // The card's "last update" is the main bot's; a project's own bot keeps its own place only.
  if (main) await db
    .insert(telegramPollState)
    .values({ id: 1, lastUpdateAt: now })
    .onConflictDoUpdate({ target: telegramPollState.id, set: { lastUpdateAt: sql`greatest(${telegramPollState.lastUpdateAt}, excluded.last_update_at)` } })
  if (now.getTime() - lastPrune > PRUNE_EVERY_MS) {
    lastPrune = now.getTime()
    await db.delete(telegramUpdatesSeen).where(lt(telegramUpdatesSeen.seenAt, new Date(now.getTime() - SEEN_KEEP_MS)))
  }
  return true
}

/**
 * Handles one update. Returns 'duplicate' when this bot's `update_id` was taken in before. A failure while handling
 * forgets the `update_id` again, so the redelivery (webhook) or the next poll tries it once more.
 */
export async function handleTelegramUpdate(
  deps: AppDeps,
  update: TelegramUpdate,
  // A project's own bot (1.72.0) takes its updates in the same way with its own token and handler.
  own?: { token: string; handle: (update: TelegramUpdate) => Promise<void> },
): Promise<'handled' | 'duplicate'> {
  const token = own?.token ?? deps.config.telegramBotToken
  const updateId = num(update.update_id)
  const botKey = token ? telegramBotKey(token) : null
  if (botKey && updateId !== undefined && !(await takeIn(deps.db, botKey, updateId, deps.now?.() ?? new Date(), !own))) return 'duplicate'
  try {
    await (own ? own.handle(update) : dispatch(deps, update))
  } catch (err) {
    if (botKey && updateId !== undefined) {
      await deps.db.delete(telegramUpdatesSeen).where(and(eq(telegramUpdatesSeen.botKey, botKey), eq(telegramUpdatesSeen.updateId, updateId))).catch(() => {})
    }
    throw err
  }
  return 'handled'
}

async function dispatch(deps: AppDeps, update: TelegramUpdate): Promise<void> {
  const text = linkReplies(deps.config.portalUrl)
  // Groups (1.72.0): bound to a project, for its bot.
  if (isTelegramGroupUpdate(update)) return handleTelegramGroup(deps, { kind: 'main' }, update)
  const member = update.my_chat_member
  if (member?.new_chat_member?.status === 'kicked' && member.chat?.type === 'private' && member.chat?.id !== undefined) {
    await unlinkExternal(deps.db, 'telegram', String(member.chat.id))
    return
  }
  const callback = update.callback_query
  if (callback) {
    // A decide button under a secretary reply (private chats only, as messages).
    const cbChat = callback.message?.chat
    const id = str(callback.id)
    if (id) background('telegram', () => telegramAnswerCallback(deps, id))
    if (cbChat?.type === 'private' && cbChat.id !== undefined && typeof callback.data === 'string') {
      const data = callback.data
      const chatId = String(cbChat.id)
      inOrder('telegram', chatId, () => answerDecision(deps, 'telegram', chatId, data, null, id ? `tg:${id}` : null))
    }
    return
  }
  const msg = update.message
  // Private chats only: a group's chat id would send one person's notifications to everyone in it.
  if (!msg || msg.chat?.type !== 'private' || msg.chat.id === undefined) return
  const chatId = String(msg.chat.id)
  const messageKey = `${chatId}:${String(msg.message_id ?? '')}`
  if (typeof msg.text !== 'string') {
    // A photo, file, voice note or audio, with its caption: for the secretary (when chat is on).
    const files = telegramFiles(deps, msg, String(msg.message_id ?? Date.now()))
    if (files.length && msg.message_id !== undefined) receive(deps, { channel: 'telegram', externalId: chatId, messageId: messageKey, text: str(msg.caption) ?? '', files })
    return
  }
  // `/start <code>` from the deep link, or the code typed into the chat.
  const start = msg.text.trim().match(/^\/start(?:@\w+)?(?:\s+(\S+))?$/)
  if (start && !start[1]) {
    background('telegram', () => telegramSend(deps, chatId, text.instructions))
    return
  }
  const code = codeIn(start ? start[1]! : msg.text)
  if (!code) {
    if (start) background('telegram', () => telegramSend(deps, chatId, text.invalid))
    // Not a link code: a message for the secretary (when chat is on; the service checks).
    else if (msg.message_id !== undefined) receive(deps, { channel: 'telegram', externalId: chatId, messageId: messageKey, text: msg.text, files: [] })
    return
  }
  const result = await linkWithCode(deps, 'telegram', code, chatId)
  if (result !== 'throttled') background('telegram', () => telegramSend(deps, chatId, result === 'linked' ? text.linked : text.invalid))
}
