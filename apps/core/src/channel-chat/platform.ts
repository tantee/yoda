import { MAX_OPEN_INTAKES } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import type { Config } from '../config.js'
import type { Db } from '../db/client.js'
import { channelLinks } from '../db/schema.js'
import { getBinary, postJson, statusError, type Download } from '../notifications/channels/http.js'
import { ChannelError } from '../notifications/channels/index.js'
import { LINE_MAX_TEXT, lineConfigured } from '../notifications/channels/line.js'
import { TELEGRAM_MAX_TEXT, telegramConfigured } from '../notifications/channels/telegram.js'

/**
 * LINE Messaging API and Telegram Bot API calls for chatting with the secretary: typing indicators, file
 * downloads, and replies with several messages and quick-reply buttons. Errors are `ChannelError` codes only
 * (never a token, URL or provider text).
 */

/** `keepLinks`: a project's own account answering (its chat gone never unlinks the person's main account). */
export type PlatformDeps = { config: Config; fetch?: typeof fetch; db?: Db; keepLinks?: boolean }
export type ChatChannel = 'line' | 'telegram'

/**
 * A quick-reply button: its label, and the postback / callback data it sends back (never shown to the person).
 * With `text`, LINE sends that text as the person's own message instead of a postback (an answer button).
 */
export type QuickReply = { label: string; data: string; text?: string }
/** One reply: text pieces (each within the channel's limit), quick replies on the last one. */
export type OutgoingReply = { texts: string[]; quickReplies?: QuickReply[] }

/** LINE: reply tokens are documented as usable for about a minute; older ones go out as a push. */
export const LINE_REPLY_TOKEN_MS = 50_000
/** LINE: at most 5 messages per reply or push call. */
export const LINE_MAX_MESSAGES = 5
export const LINE_MAX_BUTTONS = 13
// A pair of buttons per summary, or five pairs and one question with six answers and skip.
const TELEGRAM_INTAKE_BUTTONS = (MAX_OPEN_INTAKES - 1) * 2 + 7
/** LINE quick-reply labels are at most 20 characters; Telegram button text is kept as short. */
const LABEL_MAX = 20

const fetchOf = (deps: PlatformDeps) => deps.fetch ?? fetch

/** LINE serves message content from a separate host (`api-data.line.me`); a fake (dev, tests) serves both. */
export function lineDataApiUrl(config: Config): string {
  return config.lineApiUrl === 'https://api.line.me' ? 'https://api-data.line.me' : config.lineApiUrl
}

function lineAuth(config: Config): Record<string, string> {
  if (!lineConfigured(config) || !config.lineChannelAccessToken) throw new ChannelError('not_configured', true)
  return { authorization: `Bearer ${config.lineChannelAccessToken}` }
}

function telegramBase(config: Config): string {
  if (!telegramConfigured(config) || !config.telegramBotToken) throw new ChannelError('not_configured', true)
  return `${config.telegramApiUrl}/bot${config.telegramBotToken}`
}

/** The longest piece of `text` that fits `max` UTF-16 units, cut at a paragraph, line or space break if one is near. */
function cut(text: string, max: number): number {
  if (text.length <= max) return text.length
  const window = text.slice(0, max)
  for (const sep of ['\n\n', '\n', ' ']) {
    const at = window.lastIndexOf(sep)
    if (at > max * 0.5) return at + sep.length
  }
  // Never split a surrogate pair (an emoji) in two.
  const code = text.charCodeAt(max - 1)
  return code >= 0xd800 && code <= 0xdbff ? max - 1 : max
}

/** `text` in pieces of at most `max` UTF-16 code units (LINE and Telegram count that way); Thai is kept whole. */
export function splitText(text: string, max: number): string[] {
  const out: string[] = []
  let rest = text.trim()
  while (rest.length) {
    const n = cut(rest, max)
    const piece = rest.slice(0, n).trim()
    if (piece) out.push(piece)
    rest = rest.slice(n).trimStart()
  }
  return out.length ? out : ['']
}

export const maxText = (channel: ChatChannel) => (channel === 'line' ? LINE_MAX_TEXT : TELEGRAM_MAX_TEXT)

const label = (s: string) => (s.length > LABEL_MAX ? `${s.slice(0, LABEL_MAX - 1)}…` : s)

// --- LINE ------------------------------------------------------------------------------------------------------

type LineMessage = { type: 'text'; text: string; quickReply?: { items: unknown[] } }

function lineMessages(reply: OutgoingReply): LineMessage[] {
  const msgs: LineMessage[] = reply.texts.map((text) => ({ type: 'text', text }))
  const last = msgs.at(-1)
  if (last && reply.quickReplies?.length) {
    last.quickReply = {
      items: reply.quickReplies.slice(0, LINE_MAX_BUTTONS).map((q) => ({
        type: 'action',
        action: q.text
          ? { type: 'message', label: label(q.label), text: q.text.slice(0, 300) }
          : { type: 'postback', label: label(q.label), data: q.data, displayText: q.label },
      })),
    }
  }
  return msgs
}

async function linePost(deps: PlatformDeps, path: string, body: unknown): Promise<void> {
  const res = await postJson(fetchOf(deps), 'line', `${deps.config.lineApiUrl}${path}`, body, lineAuth(deps.config))
  if (res.status < 200 || res.status >= 300) throw statusError('line', res.status)
}

/**
 * Sends a reply on LINE. A fresh reply token (free) carries the first five messages; the rest, or everything when
 * the token is too old or refused, goes out as push messages (these count against the monthly push quota: a 429
 * there is `line_429`, permanent here, since a retry within the month fails the same way).
 */
export async function lineReply(
  deps: PlatformDeps,
  to: string,
  reply: OutgoingReply,
  token: { replyToken: string; at: Date } | null,
  now: Date = new Date(),
): Promise<{ replied: number; pushed: number }> {
  let msgs = lineMessages(reply)
  let replied = 0
  if (token && now.getTime() - token.at.getTime() < LINE_REPLY_TOKEN_MS) {
    const first = msgs.slice(0, LINE_MAX_MESSAGES)
    try {
      await linePost(deps, '/v2/bot/message/reply', { replyToken: token.replyToken, messages: first })
      replied = first.length
      msgs = msgs.slice(first.length)
    } catch (err) {
      // An expired or used token is a 400: push instead. Anything else (LINE down) is the caller's to handle.
      if (!(err instanceof ChannelError && err.code === 'line_400')) throw err
    }
  }
  let pushed = 0
  for (let i = 0; i < msgs.length; i += LINE_MAX_MESSAGES) {
    const batch = msgs.slice(i, i + LINE_MAX_MESSAGES)
    try {
      await linePost(deps, '/v2/bot/message/push', { to, messages: batch })
    } catch (err) {
      if (err instanceof ChannelError && err.code === 'line_429') throw new ChannelError('line_push_quota', true)
      throw err
    }
    pushed += batch.length
  }
  return { replied, pushed }
}

/** LINE's loading animation in the chat (5 to 60 seconds, in steps of 5); it stops when a message arrives. */
export async function lineLoading(deps: PlatformDeps, userId: string, seconds: number): Promise<void> {
  const loadingSeconds = Math.min(60, Math.max(5, Math.ceil(seconds / 5) * 5))
  await linePost(deps, '/v2/bot/chat/loading/start', { chatId: userId, loadingSeconds })
}

/** The content of a LINE image, audio, video or file message. */
export async function lineContent(deps: PlatformDeps, messageId: string, maxBytes: number): Promise<Download> {
  if (!/^[0-9A-Za-z_-]{1,64}$/.test(messageId)) throw new ChannelError('line_bad_id', true)
  const res = await getBinary(fetchOf(deps), 'line', `${lineDataApiUrl(deps.config)}/v2/bot/message/${messageId}/content`, maxBytes, lineAuth(deps.config))
  if (res.status < 200 || res.status >= 300) throw statusError('line', res.status)
  return res
}

// --- Telegram --------------------------------------------------------------------------------------------------

const GONE = new Set(['telegram_blocked', 'telegram_chat_not_found'])

async function telegramCall(deps: PlatformDeps, method: string, body: unknown): Promise<unknown> {
  const res = await postJson(fetchOf(deps), 'telegram', `${telegramBase(deps.config)}/${method}`, body)
  if (res.status >= 200 && res.status < 300) return (res.body as { result?: unknown } | null)?.result ?? null
  const description = (res.body as { description?: unknown } | null)?.description
  const says = (re: RegExp) => typeof description === 'string' && re.test(description)
  if (res.status === 403 && says(/blocked|kicked|deactivated/i)) throw new ChannelError('telegram_blocked', true)
  if (res.status === 400 && says(/chat not found/i)) throw new ChannelError('telegram_chat_not_found', true)
  throw statusError('telegram', res.status)
}

/**
 * Sends a reply on Telegram, one `sendMessage` per piece (plain text: no parse mode, so nothing the AI wrote is
 * read as markup). Quick replies ride on the last piece as inline buttons. A chat that is gone for good (the bot
 * was blocked) unlinks the account, as notifications do.
 */
export async function telegramReply(deps: PlatformDeps, chatId: string, reply: OutgoingReply): Promise<void> {
  try {
    const limit = reply.quickReplies?.some(q => q.data.startsWith('yoda:i:')) ? TELEGRAM_INTAKE_BUTTONS : 8
    for (const [i, text] of reply.texts.entries()) {
      const last = i === reply.texts.length - 1
      await telegramCall(deps, 'sendMessage', {
        chat_id: chatId,
        text,
        link_preview_options: { is_disabled: true },
        ...(last && reply.quickReplies?.length
          ? { reply_markup: { inline_keyboard: keyboard(reply.quickReplies.slice(0, limit).map((q) => ({ text: label(q.label), callback_data: q.data }))) } }
          : {}),
      })
    }
  } catch (err) {
    if (err instanceof ChannelError && GONE.has(err.code) && deps.db && !deps.keepLinks) {
      await deps.db.delete(channelLinks).where(and(eq(channelLinks.channel, 'telegram'), eq(channelLinks.externalId, chatId)))
    }
    throw err
  }
}

/** Up to three buttons share one row; more go two per row (answer choices stay readable on a phone). */
function keyboard<T>(buttons: T[]): T[][] {
  if (buttons.length <= 3) return [buttons]
  const rows: T[][] = []
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2))
  return rows
}

/** Sends one plain message and returns its id (the work-status line that is edited in place, 1.41.0). */
export async function telegramSend(deps: PlatformDeps, chatId: string, text: string): Promise<number | null> {
  const r = (await telegramCall(deps, 'sendMessage', { chat_id: chatId, text, link_preview_options: { is_disabled: true } })) as { message_id?: unknown } | null
  return typeof r?.message_id === 'number' ? r.message_id : null
}

/** Replaces the text of a message the bot sent. */
export async function telegramEdit(deps: PlatformDeps, chatId: string, messageId: number, text: string): Promise<void> {
  await telegramCall(deps, 'editMessageText', { chat_id: chatId, message_id: messageId, text, link_preview_options: { is_disabled: true } })
}

/** "typing…" in the Telegram chat; it shows for about five seconds (or until the next message). */
export async function telegramTyping(deps: PlatformDeps, chatId: string): Promise<void> {
  await telegramCall(deps, 'sendChatAction', { chat_id: chatId, action: 'typing' })
}

/** Stops the spinner on a pressed inline button, with a short note. */
export async function telegramAnswerCallback(deps: PlatformDeps, callbackQueryId: string, text?: string): Promise<void> {
  await telegramCall(deps, 'answerCallbackQuery', { callback_query_id: callbackQueryId, ...(text ? { text } : {}) })
}

/** A file the person sent: `getFile`, then the download (the Bot API serves files up to 20 MB). */
export async function telegramFile(deps: PlatformDeps, fileId: string, maxBytes: number): Promise<Download> {
  const file = (await telegramCall(deps, 'getFile', { file_id: fileId })) as { file_path?: unknown; file_size?: unknown } | null
  if (typeof file?.file_path !== 'string' || !/^[\w./-]{1,256}$/.test(file.file_path) || file.file_path.includes('..')) {
    throw new ChannelError('telegram_no_file', true)
  }
  if (typeof file.file_size === 'number' && file.file_size > maxBytes) throw new ChannelError('telegram_too_large', true)
  const res = await getBinary(fetchOf(deps), 'telegram', `${deps.config.telegramApiUrl}/file/bot${deps.config.telegramBotToken}/${file.file_path}`, maxBytes)
  if (res.status < 200 || res.status >= 300) throw statusError('telegram', res.status)
  return res
}
