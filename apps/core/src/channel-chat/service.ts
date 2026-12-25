import { randomUUID } from 'node:crypto'
import { CHANNEL_AUDIO_TYPES, INTAKE_CONFIRM, INTAKE_EDIT, INTAKE_SKIP, MAX_UPLOAD_BYTES, minutesToHours, UPLOAD_ALLOWED_TYPES, type ActionCard, type CardAnswer, type ChatAudience, type ChatProgress, type Me, type MyChannelChat } from '@yoda/shared'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { AppDeps } from '../app.js'
import { extractText } from '../attachments/extract.js'
import { sanitizeFileName } from '../attachments/service.js'
import { HttpError } from '../auth/plugin.js'
import { activeConversation, createOwnConversation, listConversations, postMessage, requireOwnConversation, setActiveConversation } from '../chat/service.js'
import type { Config } from '../config.js'
import type { Db } from '../db/client.js'
import { attachments, channelChatBatches, channelChatPrefs, channelLinks, conversations, messages, people, proposals, settingsAudit } from '../db/schema.js'
import type { JobRun } from '../jobs/queue.js'
import type { Download } from '../notifications/channels/http.js'
import { ChannelError, configuredChannels } from '../notifications/channels/index.js'
import { availableChannels } from '../notifications/prefs.js'
import { decideProposal, pendingForDecider, personAsMe } from '../proposals/service.js'
import { secretaryChat } from '../secretary/chat.js'
import { confirmIntake, editIntake, intakeOfferLive, intakeOutcomeCard, intakeQuestionLive } from '../secretary/intake.js'
import { RateLimiter } from '../settings/rate-limit.js'
import { undoChatMessage } from '../timesheet/service.js'
import { runWork } from '../work/context.js'
import {
  LINE_MAX_BUTTONS,
  lineContent,
  lineLoading,
  lineReply,
  maxText,
  splitText,
  telegramEdit,
  telegramFile,
  telegramReply,
  telegramSend,
  telegramTyping,
  type ChatChannel,
  type OutgoingReply,
  type QuickReply,
} from './platform.js'
import { cardText, fixedReplies, markerText, plainText, summaryCardText, type CardLine } from './render.js'
import { activeBot, botConversation, botRow, mayTalkToBot, ownAccountConfig, oaPerson, restartBotConversation, type BotActive } from '../project-bots/service.js'
import { confirmMeetingCard, confirmMeetingResponse } from '../meetings/confirm.js'
import { entryWhenText } from '../meetings/personal.js'
import { confirmPersonalCard } from '../meetings/personal-confirm.js'
import { bangkokParts } from '../meetings/recurrence.js'
import { whenText } from '../meetings/service.js'

/**
 * Chatting with the secretary from LINE and Telegram (on top of their notifications). A linked person's messages
 * go into their own secretary conversation (personal for staff, intake for requesters), marked with the channel;
 * they are collected for a short while (debounce) and answered as one turn by the same secretary job as the web
 * chat, so the role, the thread's permissions, the AI budget and the "do not send to AI" rules are the web's.
 * The reply goes back on the channel and stays in the web chat.
 */

export type ChannelChatDeps = Pick<AppDeps, 'db' | 'ai' | 'bus' | 'jobs' | 'config' | 'storage'> & {
  /** Overrides the global fetch for LINE / Telegram calls (tests). */
  fetch?: typeof fetch
  now?: () => Date
  /** A project's own account answers: a chat gone there never unlinks the main account. */
  keepLinks?: boolean
}

export type ChatSettings = { enabled: boolean; audience: ChatAudience; debounceMs: number; maxWaitMs: number }

/** The admin's chat settings for one channel (live: read from the current snapshot). */
export function chatSettings(config: Config, channel: ChatChannel): ChatSettings {
  const s =
    channel === 'line'
      ? { enabled: config.lineChatEnabled, audience: config.lineChatAudience, debounce: config.lineChatDebounceSeconds, maxWait: config.lineChatMaxWaitSeconds }
      : { enabled: config.telegramChatEnabled, audience: config.telegramChatAudience, debounce: config.telegramChatDebounceSeconds, maxWait: config.telegramChatMaxWaitSeconds }
  const debounceMs = Math.max(0, s.debounce * 1000)
  return { enabled: s.enabled === true, audience: s.audience ?? 'both', debounceMs, maxWaitMs: Math.max(debounceMs, s.maxWait * 1000) }
}

/** Chat is on for the channel: configured, its notifications enabled by an admin, and chat enabled on top. */
export async function chatOn(db: Db, config: Config, channel: ChatChannel): Promise<boolean> {
  if (!chatSettings(config, channel).enabled) return false
  return (await availableChannels(db, configuredChannels(config))).includes(channel)
}

export const audienceAllows = (audience: ChatAudience, isStaff: boolean) =>
  audience === 'both' || (audience === 'staff' ? isStaff : !isStaff)

// --- Limits ------------------------------------------------------------------------------------------------------

/** Per person, across both channels: a person types far less than this; a script does not. */
export const CHAT_LIMITS = [
  { max: 20, windowMs: 60_000 },
  { max: 300, windowMs: 24 * 60 * 60_000 },
]
const messageLimiter = new RateLimiter(CHAT_LIMITS)
/** Fixed replies (link your account, chat off, slow down) and their audit rows: once per sender per 10 minutes. */
const noticeLimiter = new RateLimiter([{ max: 1, windowMs: 10 * 60_000 }])

/** Every chat file type: the usual upload types and audio (voice messages). */
const ALLOWED = new Set([...UPLOAD_ALLOWED_TYPES, ...CHANNEL_AUDIO_TYPES])
const EXT_TYPES: Record<string, string> = {
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
}

/** The file's type: the first allowed one of what the platform declared, what the download said, the extension. */
export function resolveFileType(fileName: string, ...given: (string | undefined)[]): string | null {
  for (const t of given) {
    const type = t?.split(';')[0]?.trim().toLowerCase()
    if (type && ALLOWED.has(type)) return type === 'audio/x-m4a' || type === 'audio/m4a' ? 'audio/mp4' : type
  }
  const ext = fileName.toLowerCase().match(/\.([a-z0-9]{1,5})$/)?.[1]
  const byExt = ext ? EXT_TYPES[ext] : undefined
  // Only when the platform gave no usable type: a declared video or archive stays refused.
  return byExt && given.every((t) => !t || /^application\/octet-stream/i.test(t)) ? byExt : null
}

// --- Sending -----------------------------------------------------------------------------------------------------

const log = (channel: string, what: string, err: unknown) =>
  console.warn(`channel-chat: ${channel} ${what} failed (${err instanceof ChannelError ? err.code : 'error'})`)

/** A reply to a sender, best effort (logged by code only). LINE uses the event's reply token when there is one. */
async function say(deps: ChannelChatDeps, channel: ChatChannel, externalId: string, text: string, replyToken?: string | null, quickReplies?: QuickReply[]): Promise<void> {
  const reply: OutgoingReply = { texts: splitText(text, maxText(channel)), quickReplies }
  try {
    if (channel === 'line') await lineReply(deps, externalId, reply, replyToken ? { replyToken, at: now(deps) } : null, now(deps))
    else await telegramReply({ ...deps }, externalId, reply)
  } catch (err) {
    log(channel, 'reply', err)
  }
}

/** Typing (Telegram) or the loading animation (LINE), best effort. */
async function indicate(deps: ChannelChatDeps, channel: ChatChannel, externalId: string, seconds: number): Promise<void> {
  try {
    if (channel === 'line') await lineLoading(deps, externalId, seconds)
    else await telegramTyping(deps, externalId)
  } catch (err) {
    log(channel, 'typing', err)
  }
}

const now = (deps: ChannelChatDeps) => deps.now?.() ?? new Date()

/** A security-relevant chat event in the settings audit log: names and codes only, never message text. */
async function audit(db: Db, me: Me | null, channel: ChatChannel, action: string, newValue: Record<string, unknown>): Promise<void> {
  await db.insert(settingsAudit).values({
    actorPerson: me?.id ?? null,
    actorLabel: me?.displayName ?? 'system',
    source: channel,
    action,
    key: null,
    newValue,
  })
}

// --- Inbound -----------------------------------------------------------------------------------------------------

/** A file in an incoming message: its name, what the platform says about it, and how to fetch it. */
export type InboundFile = { name: string; type?: string; size?: number; download: (maxBytes: number) => Promise<Download> }

/** One incoming LINE / Telegram message from a private chat. */
export type InboundMessage = {
  channel: ChatChannel
  /** The LINE user id / Telegram chat id. */
  externalId: string
  /** The platform's message id, unique per channel (a redelivery has the same one). */
  messageId: string
  text: string
  files: InboundFile[]
  /** LINE: the event's reply token. */
  replyToken?: string | null
  /** A project bot's way in (a bound group, a project's own LINE OA or Telegram bot); absent: the person's own chat with the main account. */
  route?: ChatRoute | null
  /** The card button this message answers (validated when pressed); absent for typed text. */
  answer?: CardAnswer
}

/**
 * Where a LINE or Telegram message reached a project bot (1.72.0): a group bound to the project through the main
 * account, or the project's own LINE OA or Telegram bot (its 1:1 chats and groups). The message goes to the sender's conversation with the project's bot;
 * the reply goes back where it came from, with that account's credentials.
 */
export type ChatRoute = {
  /** The batch key: `g:<group>`, `oa:<project>` or `oa:<project>:g:<group>` (Telegram: the same with a `tg:` prefix). */
  key: string
  /** Where replies go: the group, or the sender's own chat with the OA. */
  to: string
  botProjectId: string
  /** The project whose own account (LINE OA, Telegram bot) received it (its credentials answer); null: the main account. */
  oaProjectId: string | null
  /** A group or multi-person chat: replies push there, no loading animation, answer buttons as postbacks. */
  group: boolean
}

/** The deps that answer on the route: the project's OA credentials in place of the main account's; null when they are gone. */
async function routeDeps(deps: ChannelChatDeps, route: ChatRoute | null | undefined, channel: ChatChannel): Promise<ChannelChatDeps | null> {
  if (!route?.oaProjectId) return deps
  const row = await botRow(deps.db, route.oaProjectId)
  const config = row ? ownAccountConfig(deps as Parameters<typeof ownAccountConfig>[0], row, channel) : null
  // `keepLinks`: a person blocking a project's own bot keeps their link with the main account.
  return config ? { ...deps, config, keepLinks: true } : null
}

/** The bot on the route, when it still answers there (on, the project active, the way in on). */
async function routeBot(deps: ChannelChatDeps, channel: ChatChannel, route: ChatRoute): Promise<BotActive | null> {
  const bot = await activeBot(deps.db, route.botProjectId)
  if (!bot) return null
  if (channel === 'telegram') {
    if (route.oaProjectId) return bot.telegramBot && deps.config.telegramChatEnabled === true ? bot : null
    return bot.telegramGroups && (await chatOn(deps.db, deps.config, 'telegram')) ? bot : null
  }
  if (route.oaProjectId) return bot.lineOa && deps.config.lineChatEnabled === true ? bot : null
  return bot.lineGroups && (await chatOn(deps.db, deps.config, 'line')) ? bot : null
}

/** Chat is on where the message came from: the channel's chat for the main account, the bot and its way in for a route. */
async function routeOn(deps: ChannelChatDeps, channel: ChatChannel, route: ChatRoute | null | undefined): Promise<boolean> {
  return route ? !!(await routeBot(deps, channel, route)) : chatOn(deps.db, deps.config, channel)
}

/** The Yoda person behind the sender: the OA's own links first for a project's OA. */
async function senderPerson(db: Db, channel: ChatChannel, externalId: string, route: ChatRoute | null | undefined): Promise<string | null> {
  // An account turned off from Admin → People chats as nobody (answered as an unlinked sender): both lookups skip it.
  return route?.oaProjectId ? oaPerson(db, route.oaProjectId, externalId, channel) : linkedPerson(db, channel, externalId)
}

/** The conversation a message goes to: the person's conversation with the project's bot on a route, else their active one. */
async function routeConversation(deps: ChannelChatDeps, me: Me, route: ChatRoute | null | undefined, bot: BotActive | null): Promise<string> {
  // A group's questions get their own conversation per person and group (PR #152 review), never the private one.
  return route && bot ? botConversation(deps.db, me, route.botProjectId, bot.name, route.group ? route.key : null) : activeConversation(deps.db, me)
}

/** The person who pressed a button or wrote, and how to answer them there; null when chat is off there. */
async function senderOn(
  deps: ChannelChatDeps,
  channel: ChatChannel,
  externalId: string,
  route: ChatRoute | null | undefined,
): Promise<{ d: ChannelChatDeps; to: string; me: Me | null; linked: boolean; bot: BotActive | null } | null> {
  if (!(await routeOn(deps, channel, route))) return null
  const d = await routeDeps(deps, route, channel)
  if (!d) return null
  const bot = route ? await routeBot(deps, channel, route) : null
  const personId = await senderPerson(deps.db, channel, externalId, route)
  const person = personId ? await personAsMe(deps.db, personId) : null
  // A project bot answers its project's members (and admins) only.
  const allowed = !!person && (!route || (!!bot && (await mayTalkToBot(deps.db, person, route.botProjectId))))
  return { d, to: route?.to ?? externalId, me: allowed ? person : null, linked: !!person, bot }
}

/** A LINE content download, for `InboundFile.download`. */
export const lineDownload = (deps: ChannelChatDeps, messageId: string) => (max: number) => lineContent(deps, messageId, max)
/** A Telegram file download, for `InboundFile.download`. */
export const telegramDownload = (deps: ChannelChatDeps, fileId: string) => (max: number) => telegramFile(deps, fileId, max)

/** Each sender's messages are handled one at a time, in order (an image download never overtakes the text after it). */
const chains = new Map<string, Promise<void>>()

/**
 * Handles an incoming message in the background, after the webhook has answered (its order kept per sender).
 * Errors are logged by code; the platform is never asked to redeliver.
 */
export function receive(deps: ChannelChatDeps, msg: InboundMessage): void {
  // A project bot's way in has its own order (a group's button press waits for the same person's message there).
  inOrder(msg.channel, msg.route ? `${msg.route.key}:${msg.externalId}` : msg.externalId, async () => {
    await handleInbound(deps, msg)
  })
}

/** Runs `fn` after the sender's earlier messages (a decide button pressed right after a message waits for it). */
export function inOrder(channel: ChatChannel, externalId: string, fn: () => Promise<void>): void {
  const key = `${channel}:${externalId}`
  const next = (chains.get(key) ?? Promise.resolve())
    .then(fn)
    .catch((err) => {
      console.warn(`channel-chat: ${channel} message not handled (${err instanceof ChannelError ? err.code : ((err as { code?: string })?.code ?? 'error')})`)
    })
  chains.set(key, next)
  void next.finally(() => {
    if (chains.get(key) === next) chains.delete(key)
  })
}

/** Resolves once every incoming message taken so far has been handled (tests, app close). */
export async function channelChatIdle(): Promise<void> {
  while (chains.size) await Promise.allSettled([...chains.values()])
}

async function linkedPerson(db: Db, channel: ChatChannel, externalId: string): Promise<string | null> {
  // Never a person whose account is turned off in Admin → People (1.105.0 re-review R1).
  const [row] = await db
    .select({ personId: channelLinks.personId })
    .from(channelLinks)
    .innerJoin(people, eq(people.id, channelLinks.personId))
    .where(and(eq(channelLinks.channel, channel), eq(channelLinks.externalId, externalId), isNull(people.accountDisabledAt)))
  return row?.personId ?? null
}

/** Files the person sends from LINE / Telegram are "do not send to AI" when they chose so. */
async function filesNoAi(db: Db, personId: string): Promise<boolean> {
  const [row] = await db.select({ noAi: channelChatPrefs.filesNoAi }).from(channelChatPrefs).where(eq(channelChatPrefs.personId, personId))
  return row?.noAi ?? false
}

export type InboundOutcome = 'chat_off' | 'unlinked' | 'not_allowed' | 'rate_limited' | 'duplicate' | 'empty' | 'queued' | 'command'

/**
 * One incoming message: the link gate (linked accounts only), the role gate (the admin's audience), the rate
 * limit, then the files (downloaded into storage with the upload limits) and the message itself, posted to the
 * person's secretary conversation without an immediate reply; the batch's flush job answers once they pause.
 */
export async function handleInbound(deps: ChannelChatDeps, msg: InboundMessage): Promise<InboundOutcome> {
  const { db } = deps
  const config = deps.config
  const { channel, externalId } = msg
  const route = msg.route ?? null
  // Chat off: as before chat existed, a message that is not a link code gets no answer.
  if (!(await routeOn(deps, channel, route))) return 'chat_off'
  // A project's own OA answers with its own credentials.
  const d = await routeDeps(deps, route, channel)
  if (!d) return 'chat_off'
  const to = route?.to ?? externalId
  const text = fixedReplies(config.portalUrl)
  const personId = await senderPerson(db, channel, externalId, route)
  if (!personId) {
    if (noticeLimiter.take(`unlinked:${channel}:${route?.key ?? ''}:${externalId}`).ok) await say(d, channel, to, text.link, msg.replyToken)
    return 'unlinked'
  }
  const me = await personAsMe(db, personId)
  if (!me) return 'unlinked'
  const settings = chatSettings(config, channel)
  if (!audienceAllows(settings.audience, me.isStaff)) {
    if (noticeLimiter.take(`role:${me.id}`).ok) await say(d, channel, to, text.notAllowed, msg.replyToken)
    return 'not_allowed'
  }
  const bot = route ? await routeBot(deps, channel, route) : null
  // A project bot answers its project's members (and admins) only: never more than the person's own rights.
  if (route && (!bot || !(await mayTalkToBot(db, me, route.botProjectId)))) {
    if (noticeLimiter.take(`bot-member:${me.id}:${route.botProjectId}`).ok) await say(d, channel, to, botReplies(bot?.name ?? '').notMember, msg.replyToken)
    return 'not_allowed'
  }
  // A redelivery (LINE) or retried update (Telegram) of a message already stored.
  const [dup] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.source, channel), eq(messages.externalId, msg.messageId)))
  if (dup) return 'duplicate'
  if (!messageLimiter.take(me.id).ok) {
    if (noticeLimiter.take(`rate:${me.id}`).ok) {
      await audit(db, me, channel, 'channel_chat.rate_limited', { channel })
      await say(d, channel, to, text.rateLimited, msg.replyToken)
    }
    return 'rate_limited'
  }

  // `/new` and `/chats` (and their Thai words) manage conversations; they are not messages to the secretary.
  const command = chatCommand(msg.text)
  if (command && !msg.files.length) {
    if (route && bot) await runBotCommand(d, me, channel, to, route, bot, command, msg.replyToken ?? null)
    else await runCommand(deps, me, channel, externalId, command, msg.replyToken ?? null)
    return 'command'
  }
  const conversationId = await routeConversation(deps, me, route, bot)
  const noAi = await filesNoAi(db, me.id)
  const stored: string[] = []
  let replyToken = msg.replyToken ?? null
  for (const f of msg.files) {
    const name = sanitizeFileName(f.name)
    const refuse = async (why: 'type' | 'size' | 'failed') => {
      // The event's reply token answers the refusal; the turn's reply then goes out as a push (LINE).
      await say(d, channel, to, text.fileRefused(name, why), replyToken)
      replyToken = null
    }
    if (f.type && !resolveFileType(name, f.type)) {
      await refuse('type')
      continue
    }
    if (f.size !== undefined && f.size > MAX_UPLOAD_BYTES) {
      await refuse('size')
      continue
    }
    let file: Download
    try {
      file = await f.download(MAX_UPLOAD_BYTES)
    } catch (err) {
      log(channel, 'download', err)
      await refuse(err instanceof ChannelError && err.code.endsWith('_too_large') ? 'size' : 'failed')
      continue
    }
    const type = resolveFileType(name, f.type, file.type)
    if (!type) {
      await refuse('type')
      continue
    }
    stored.push(await storeFile(deps, conversationId, me.id, name, type, file.buf, noAi))
  }
  const body = msg.text.trim().slice(0, 20000)
  if (!body && !stored.length) return 'empty'

  const at = now(deps)
  const key = route?.key ?? ''
  const { first, batchId } = await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    // One sender's batch row at a time (two channels of one person write the same row).
    await ctx.tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`channel-chat:${me.id}`}))`)
    const messageId = await postMessage(ctx, {
      conversationId,
      authorKind: 'person',
      authorId: me.id,
      text: body,
      attachmentIds: stored,
      source: channel,
      externalId: msg.messageId,
      cardAnswer: msg.answer ?? null,
      answer: false,
    })
    const [m] = await ctx.tx.select({ seq: messages.seq }).from(messages).where(eq(messages.id, messageId))
    const [open] = await ctx.tx.select().from(channelChatBatches).where(and(eq(channelChatBatches.personId, me.id), eq(channelChatBatches.route, key)))
    if (open) {
      await ctx.tx
        .update(channelChatBatches)
        .set({
          channel,
          externalId: to,
          senderExternalId: route?.group ? externalId : null,
          conversationId,
          lastMessageId: messageId,
          lastAt: at,
          // The newest unused reply token (the same channel's only: a LINE token means nothing on Telegram).
          ...(replyToken ? { replyToken, replyTokenAt: at } : open.channel !== channel ? { replyToken: null, replyTokenAt: null } : {}),
        })
        .where(and(eq(channelChatBatches.personId, me.id), eq(channelChatBatches.route, key)))
      return { first: false, batchId: open.id }
    }
    const [row] = await ctx.tx.insert(channelChatBatches).values({
      personId: me.id,
      route: key,
      channel,
      externalId: to,
      senderExternalId: route?.group ? externalId : null,
      botProjectId: route?.botProjectId ?? null,
      oaProjectId: route?.oaProjectId ?? null,
      conversationId,
      firstSeq: Number(m!.seq),
      lastMessageId: messageId,
      firstAt: at,
      lastAt: at,
      replyToken,
      replyTokenAt: replyToken ? at : null,
    }).returning({ id: channelChatBatches.id })
    return { first: true, batchId: row!.id }
  })
  // The debounce: a flush after this message's quiet period, and (for a new batch) one at its longest wait.
  await deps.jobs.send('channel-chat-flush', { id: batchId }, { startAfterSeconds: settings.debounceMs / 1000 })
  if (first) await deps.jobs.send('channel-chat-flush', { id: batchId }, { startAfterSeconds: settings.maxWaitMs / 1000 })
  // LINE shows its loading animation in a person's own chat only.
  if (!route?.group) void indicate(d, channel, externalId, settings.debounceMs / 1000 + 10)
  return 'queued'
}

/** Stores a chat file as the person's upload in their own conversation (as `POST /conversations/:id/attachments`). */
async function storeFile(deps: ChannelChatDeps, conversationId: string, personId: string, fileName: string, type: string, buf: Buffer, noAi: boolean): Promise<string> {
  const storageKey = `conversations/${conversationId}/${randomUUID()}/${fileName}`
  const extracted = await extractText(buf, type, fileName, personId)
  await deps.storage.put(storageKey, buf, type)
  try {
    const [row] = await deps.db
      .insert(attachments)
      .values({ conversationId, projectId: null, workItemId: null, storageKey, fileName, contentType: type, sizeBytes: buf.length, extractedText: extracted, noAi, uploadedBy: personId })
      .returning({ id: attachments.id })
    return row!.id
  } catch (err) {
    await deps.storage.remove(storageKey).catch(() => {})
    throw err
  }
}

// --- Flush ---------------------------------------------------------------------------------------------------------

/** Slack for timers firing a little early. */
const EARLY_MS = 200
/** Telegram's "typing…" lasts about 5 seconds: renewed this often while the secretary works. */
const TYPING_EVERY_MS = 4_500
const LINE_LOADING_EVERY_MS = 55_000

/**
 * `channel-chat-flush` job (id = person id): when the person's batch is due (quiet for the debounce window, or
 * open for the longest wait), takes it, runs the secretary on its last message (which answers everything the
 * person sent before it), and sends the reply. Not due yet: another flush job is already scheduled for then.
 */
export async function flushBatch(deps: ChannelChatDeps, run: JobRun): Promise<void> {
  const { db } = deps
  // By the batch's id; a flush queued before 1.72.0 carries the person's id (their own chat's batch).
  let [b] = await db.select().from(channelChatBatches).where(eq(channelChatBatches.id, run.id))
  if (!b) [b] = await db.select().from(channelChatBatches).where(and(eq(channelChatBatches.personId, run.id), eq(channelChatBatches.route, '')))
  if (!b) return
  const s = chatSettings(deps.config, b.channel as ChatChannel)
  const due = Math.min(b.lastAt.getTime() + s.debounceMs, b.firstAt.getTime() + s.maxWaitMs)
  if (now(deps).getTime() < due - EARLY_MS) return
  // Taken only as seen: a message that arrived meanwhile moved `last_message_id`, and its own flush follows.
  const [batch] = await db
    .delete(channelChatBatches)
    .where(and(eq(channelChatBatches.id, b.id), eq(channelChatBatches.lastMessageId, b.lastMessageId)))
    .returning()
  if (!batch) return
  const channel = batch.channel as ChatChannel
  const d = await routeDeps(deps, batchRoute(batch), channel)
  // The account may have been unlinked (LINE unfollow, a blocked bot, unlinked in the portal), chat turned off or
  // the person's role left the audience while the batch waited: then the stored messages get no AI turn and no reply.
  if (!d || !(await stillMayChat(deps, batch))) {
    console.info(`channel-chat: ${channel} turn dropped for person ${batch.personId} (no longer linked or allowed)`)
    return
  }
  const stop = batch.senderExternalId ? () => {} : keepTyping(d, channel, batch.externalId)
  const status = workStatus(d, channel, batch.externalId)
  try {
    // Final attempt: an unexpected error posts the failure marker (and it goes to the person) instead of a retry.
    await secretaryChat(
      deps,
      { id: batch.lastMessageId, attempt: 1, isFinalAttempt: true, signal: run.signal },
      // A group's batch is in that group's own conversation, answered for the group (secretaryChat sees it).
      { onProgress: status.update },
    )
  } finally {
    stop()
    await status.finish()
  }
  console.info(`channel-chat: ${channel} turn answered for person ${batch.personId}`)
  await deliverReplies(d, batch)
}

/** The route a batch came from (null: the person's own chat with the main account). */
function batchRoute(b: Batch): ChatRoute | null {
  if (!b.route || !b.botProjectId) return null
  return { key: b.route, to: b.externalId, botProjectId: b.botProjectId, oaProjectId: b.oaProjectId, group: !!b.senderExternalId }
}

/** The batch's account is still linked to its person, chat is on, and the person's role may chat there. */
async function stillMayChat(deps: ChannelChatDeps, batch: Batch): Promise<boolean> {
  const channel = batch.channel as ChatChannel
  const route = batchRoute(batch)
  if ((await senderPerson(deps.db, channel, batch.senderExternalId ?? batch.externalId, route)) !== batch.personId) return false
  if (!(await routeOn(deps, channel, route))) return false
  const me = await personAsMe(deps.db, batch.personId)
  if (!me || !audienceAllows(chatSettings(deps.config, channel).audience, me.isStaff)) return false
  return !route || mayTalkToBot(deps.db, me, route.botProjectId)
}

function keepTyping(deps: ChannelChatDeps, channel: ChatChannel, externalId: string): () => void {
  if (channel === 'line') {
    // The loading animation lasts at most 60 s: renewed while a long (multi-step) turn runs.
    void indicate(deps, channel, externalId, 60)
    const timer = setInterval(() => void indicate(deps, channel, externalId, 60), LINE_LOADING_EVERY_MS)
    timer.unref?.()
    return () => clearInterval(timer)
  }
  void indicate(deps, channel, externalId, 5)
  const timer = setInterval(() => void indicate(deps, channel, externalId, 5), TYPING_EVERY_MS)
  timer.unref?.()
  return () => clearInterval(timer)
}

type Batch = typeof channelChatBatches.$inferSelect

/** The Telegram work-status line is edited at most this often (Telegram limits edits). */
export const STATUS_EDIT_MS = 3_000

/** "กำลังทำงาน… (3 ขั้น)": the secretary's progress as one line (Telegram), from its plan and tool steps. */
export function statusLine(p: Pick<ChatProgress, 'steps' | 'plan'>, done = false): string {
  const n = p.steps.length
  if (done) return `เสร็จแล้ว (${n} ขั้น)`
  const current = [...p.steps].reverse().find((s) => s.status === 'running') ?? p.steps.at(-1)
  return `กำลังทำงาน… (${n} ขั้น)${current ? `\n${current.label}` : ''}`
}

/**
 * The secretary's progress on a chat channel while it works (1.41.0). Telegram: a status message sent at the first
 * tool step and edited in place as steps go on (throttled), then marked done. LINE cannot edit a sent message: its
 * loading animation keeps going instead (keepTyping). Best effort: a failed send or edit is logged by code only.
 */
function workStatus(deps: ChannelChatDeps, channel: ChatChannel, externalId: string): { update: (p: ChatProgress) => void; finish: () => Promise<void> } {
  if (channel !== 'telegram') return { update: () => {}, finish: async () => {} }
  let messageId: number | null = null
  let shown = ''
  let latest: ChatProgress | null = null
  let lastEdit = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  let chain: Promise<void> = Promise.resolve()
  const run = (fn: () => Promise<void>) => {
    chain = chain.then(fn).catch((err) => log(channel, 'status', err))
  }
  const flush = () => {
    timer = null
    const p = latest
    if (!p || !p.steps.length) return
    const text = statusLine(p)
    if (text === shown) return
    shown = text
    lastEdit = Date.now()
    run(async () => {
      if (messageId === null) messageId = await telegramSend(deps, externalId, text)
      else await telegramEdit(deps, externalId, messageId, text)
    })
  }
  return {
    update: (p) => {
      latest = p
      if (!p.steps.length || timer) return
      const wait = STATUS_EDIT_MS - (Date.now() - lastEdit)
      if (wait <= 0) flush()
      else {
        timer = setTimeout(flush, wait)
        timer.unref?.()
      }
    },
    finish: async () => {
      if (timer) clearTimeout(timer)
      timer = null
      const p = latest
      if (p && p.steps.length) {
        // A status message not sent yet (the steps came within the first throttle window) is never needed now.
        run(async () => {
          if (messageId !== null) await telegramEdit(deps, externalId, messageId, statusLine(p, true))
        })
      }
      await chain
    },
  }
}

/**
 * Sends the secretary's replies to the batch's messages on the channel: replies (`ai` / `system`) answering a
 * message from the batch on, not yet delivered anywhere. A delivered reply is marked with the channel. A reply that
 * cannot be delivered (LINE out of push quota, the bot blocked) stays in the web chat; it is logged by code.
 */
export async function deliverReplies(deps: ChannelChatDeps, batch: Batch): Promise<void> {
  const { db } = deps
  const channel = batch.channel as ChatChannel
  const repliedTo = alias(messages, 'replied_to')
  const rows = await db
    .select({ m: messages })
    .from(messages)
    .innerJoin(repliedTo, eq(repliedTo.id, messages.replyToId))
    .where(
      and(
        eq(messages.conversationId, batch.conversationId),
        inArray(messages.authorKind, ['ai', 'system']),
        eq(messages.source, 'web'),
        sql`${repliedTo.seq} >= ${batch.firstSeq}`,
      ),
    )
    .orderBy(asc(messages.seq))
  if (!rows.length) return
  const me = await personAsMe(db, batch.personId)
  if (!me) return
  let token = batch.replyToken && batch.replyTokenAt ? { replyToken: batch.replyToken, at: batch.replyTokenAt } : null
  for (const { m } of rows) {
    const reply = await renderReply(deps, me, channel, m.text, m.authorKind, m.actions as ActionCard[], m.attachmentIds.length, m.id)
    // In a group an answer button must come back as a postback (who pressed it), not as text anyone could have typed.
    if (batch.senderExternalId) reply.quickReplies = reply.quickReplies?.map(({ text: _t, ...q }) => q)
    try {
      if (channel === 'line') await lineReply(deps, batch.externalId, reply, token, now(deps))
      else await telegramReply({ ...deps }, batch.externalId, reply)
      token = null
      await db.update(messages).set({ source: channel }).where(eq(messages.id, m.id))
    } catch (err) {
      log(channel, 'reply', err)
      if (err instanceof ChannelError && err.code === 'line_push_quota') {
        console.warn('channel-chat: LINE monthly push quota reached; replies stay in the web chat')
        if (noticeLimiter.take('audit:line_push_quota').ok) await audit(db, null, 'line', 'channel_chat.push_quota', { channel: 'line' })
      }
      return
    }
  }
}

/** One stored reply as chat text: the plain text, its action cards as lines with links, decide buttons for staff. */
async function renderReply(deps: ChannelChatDeps, me: Me, channel: ChatChannel, text: string, authorKind: string, cards: ActionCard[], files: number, messageId: string): Promise<OutgoingReply> {
  const portal = deps.config.portalUrl
  const parts: string[] = []
  const main = authorKind === 'system' ? (markerText(text) ?? text) : plainText(text, portal)
  if (main) parts.push(main)
  const quick: QuickReply[] = []
  const th = /[\u0E00-\u0E7F]/.test(text) || authorKind === 'system'
  const ids = cards.flatMap((c) => (c.type === 'proposal' ? [c.proposalId] : []))
  const props = ids.length
    ? await deps.db.select({ id: proposals.id, kind: proposals.kind, summary: proposals.summary, payload: proposals.payload, state: proposals.state }).from(proposals).where(inArray(proposals.id, ids))
    : []
  const decidable = me.isStaff && props.some((p) => p.state === 'pending') ? new Set((await pendingForDecider(deps.db, me)).map((p) => p.id)) : new Set<string>()
  let n = 0
  // Several requests summarised in one reply (1.117.2): their buttons carry the card's number.
  const summaries = cards.filter((c) => c.type === 'intake_summary').length
  let summaryN = 0
  let answerN = 0
  let personalN = 0
  const answerGroups = cards.filter((c) => c.type === 'intake_question' || c.type === 'choice').length
  for (const [ci, c] of cards.entries()) {
    let line: CardLine | null = null
    // With several answer groups in one reply, the callback names the card so equal indexes never collide.
    const answerData = (v: string) => answerGroups > 1 ? `yoda:c:${messageId}:${ci}:${v}` : `yoda:c:${messageId}:${v}`
    if (c.type === 'intake_question') {
      const asks = [c.about ? (th ? `เรื่อง: ${c.about}` : `About: ${c.about}`) : '', c.question && !main.includes(c.question) ? c.question : ''].filter(Boolean)
      if (asks.length) parts.push(asks.join('\n'))
      // Answer buttons are postbacks on both channels: the press is bound to this card and live question.
      c.choices.forEach((choice, i) => quick.push({ label: choice, data: answerData(String(i)) }))
      const skip = th ? INTAKE_SKIP.th : INTAKE_SKIP.en
      quick.push({ label: skip, data: answerData('s') })
    } else if (c.type === 'choice') {
      c.choices.forEach((choice, i) => quick.push({ label: choice, data: answerData(String(i)) }))
    } else if (c.type === 'intake_summary') {
      const no = summaries > 1 ? ` ${++summaryN}` : ''
      parts.push(`${no ? `(${summaryN}) ` : ''}${summaryCardText(c.summary, me.isStaff, th)}`)
      quick.push({ label: `${th ? INTAKE_CONFIRM.th : INTAKE_CONFIRM.en}${no}`, data: `yoda:i:${c.intakeId}:${c.version}:c` })
      quick.push({ label: `${th ? INTAKE_EDIT.th : INTAKE_EDIT.en}${no}`, data: `yoda:i:${c.intakeId}:${c.version}:e` })
    } else if (c.type === 'work_item_created') {
      line = { th: `สร้างงานแล้ว: ${c.title}`, en: 'Work item created', url: `${portal}${me.isStaff ? `/work-items/${c.workItemId}` : `/requests/${c.workItemId}`}` }
    } else if (c.type === 'knowledge_saved') {
      line = { th: `บันทึกความรู้แล้ว: ${c.title}`, en: 'Knowledge saved' }
    } else if (c.type === 'server_targets') {
      // Server operations (1.101.0): the list lives on the web, where readiness and host keys are shown.
      line = { th: `พบเครื่อง ${c.assetIds.length} เครื่อง ดูรายการได้ในแชตบนเว็บ`, en: `${c.assetIds.length} server(s) found`, url: `${portal}/chat` }
    } else if (c.type === 'server_facts') {
      line = { th: 'เริ่มสำรวจเครื่องแล้ว (อ่านอย่างเดียว) ดูผลได้ในแชตบนเว็บ', en: 'Read-only fact run started', url: `${portal}/chat` }
    } else if (c.type === 'server_plan') {
      // Server operations phase 2 (1.103.0): plans are approved and started on the web only, never from LINE/Telegram.
      line = { th: 'แผนงานบนเครื่องพร้อมให้ตรวจ อนุมัติได้บนเว็บเท่านั้น', en: 'Server plan ready for review (approve on the web)', url: `${portal}/infra/ops/plans/${c.planId}` }
    } else if (c.type === 'server_look') {
      // 1.127.0: a look is started on the web only, and what it read is never sent to a channel.
      line = { th: 'ให้ AI ดูเครื่องได้ กดเริ่มบนเว็บเท่านั้น', en: 'The AI can look at the server (start it on the web)', url: `${portal}/infra/assets/${c.assetId}` }
    } else if (c.type === 'server_run') {
      line = { th: 'งานบนเครื่องจบแล้ว ดูสรุปและบันทึกได้บนเว็บ', en: 'Server run finished', url: `${portal}/infra/ops/runs/${c.runId}` }
    } else if (c.type === 'timesheet_logged') {
      // บันทึกงาน (1.66.0): the rows saved, the total, the sheet link and an undo button (D3).
      const rows = c.rows.map((r) => `• ${r.date} ${minutesToHours(r.minutes)} ชม. ${r.label}`)
      parts.push([`บันทึกงานแล้ว ${minutesToHours(c.totalMinutes)} ชม. / Time logged`, ...rows, `${portal}/timesheet${c.rows[0] ? `?date=${c.rows[0].date}` : ''}`].join('\n'))
      if (messageId) quick.push({ label: 'ยกเลิกที่บันทึก', data: `yoda:t:${messageId}:u` })
    } else if (c.type === 'meeting_proposal') {
      // การประชุม (1.68.0): the meeting as text; นัดเลย books it, แก้ไข is on the web.
      const d = c.draft
      const who = d.attendees.map((a) => `${a.name}${a.optional ? ' (ไม่บังคับ)' : ''}`).join(', ')
      const lines = [
        `${c.agendaId ? 'นัดประชุมแล้ว' : 'นัดประชุม (ยังไม่ได้นัด)'}: ${d.title}`,
        whenText(new Date(d.meetingAt), new Date(d.endsAt)),
        d.location || d.onlineUrl ? `ที่: ${[d.location, d.onlineUrl ? 'ออนไลน์' : ''].filter(Boolean).join(' · ')}` : '',
        who ? `ผู้เข้าร่วม: ${who}` : '',
        d.topics.length ? `หัวข้อ: ${d.topics.map((t) => t.question).join(' · ')}` : '',
        ...(d.conflicts.length ? ['ชนกับ:', ...d.conflicts.map((x) => `• ${x}`)] : []),
        c.agendaId ? `${portal}/agendas/${c.agendaId}` : `แก้ไขก่อนนัดได้ที่ ${portal}/chat`,
      ]
      parts.push(lines.filter(Boolean).join('\n'))
      if (messageId && !c.agendaId && me.isStaff) quick.push({ label: 'นัดเลย', data: `yoda:m:${messageId}:c` })
    } else if (c.type === 'meeting_response') {
      // An answer to the person's own invitation (review L6): saved only on ยืนยัน.
      const word = { accepted: 'เข้าร่วม', tentative: 'ยังไม่แน่ใจ', declined: 'ไม่เข้าร่วม' }[c.response]
      const head = c.done ? `ตอบแล้ว: ${word}` : `ตอบว่า "${word}" (ยังไม่ได้ส่ง)`
      parts.push([`${head} · ${c.title}`, whenText(new Date(c.meetingAt), new Date(c.endsAt)), c.comment ? `หมายเหตุ: ${c.comment}` : '', `${portal}/agendas/${c.agendaId}`].filter(Boolean).join('\n'))
      if (messageId && !c.done && me.isStaff) quick.push({ label: `ยืนยัน: ${word}`.slice(0, 20), data: `yoda:r:${messageId}:${answerN}` })
      answerN++
    } else if (c.type === 'personal_entry') {
      // นัดหมายส่วนตัว (1.71.0): the change to the person's own calendar; ยืนยัน applies it (only they read this chat).
      const verb = { create: 'เพิ่มนัดหมาย', update: 'เปลี่ยนนัดหมาย', delete: 'ลบนัดหมาย' }[c.action]
      const d = c.draft
      const scope = c.occurrence ? { this: ' (เฉพาะครั้งนี้)', following: ' (ครั้งนี้และครั้งต่อไป)', all: ' (ทุกครั้ง)' }[c.scope] : ''
      const lines = [
        `${c.done ? `${verb}แล้ว` : `${verb} (ยังไม่ได้บันทึก)`}${scope}: ${d.title}`,
        c.before ? `จาก ${entryWhenText(c.before)}` : '',
        `${c.before ? 'เป็น ' : ''}${entryWhenText(d)}`,
        d.location ? `ที่: ${d.location}` : '',
        c.action === 'delete' && (c.removes?.length ?? 0) > 1 ? `ลบทั้งหมด ${c.removes!.length} รายการ (ทั้งชุด รวมช่วงที่แยกออกไปและวันที่แก้แยกไว้)` : '',
        ...(c.conflicts.length ? ['ชนกับ:', ...c.conflicts.map((x) => `• ${x}`)] : []),
        `${portal}/calendar?date=${bangkokParts(new Date(d.startsAt)).date}`,
      ]
      parts.push(lines.filter(Boolean).join('\n'))
      if (messageId && !c.done && me.isStaff) quick.push({ label: `ยืนยัน${c.action === 'delete' ? 'ลบ' : ''}${personalN ? ` ${personalN + 1}` : ''}`.slice(0, 20), data: `yoda:e:${messageId}:${personalN}` })
      personalN++
    } else if (c.type === 'link') {
      const to = c.to.startsWith('/') && !c.to.startsWith('//') ? `${portal}${c.to}` : undefined
      parts.push([c.label, to].filter(Boolean).join('\n'))
    } else if (c.type === 'request_filed') {
      // Request triage (1.90.0): the request waits in the team's inbox.
      line = me.isStaff
        ? { th: `ส่งเข้ากล่องคำขอแล้ว R-${c.number}: ${c.title}`, en: 'Filed in the request inbox; the team triages it', url: `${portal}/requests` }
        : { th: `ส่งคำขอถึงทีม IT แล้ว: ${c.title}`, en: 'Request sent to the IT team', url: `${portal}/requests` }
    } else if (c.type === 'proposal') {
      const p = props.find((x) => x.id === c.proposalId)
      if (!p) continue
      const payloadTitle = (p.payload as { title?: unknown }).title
      const title = p.kind === 'create_work_item' && typeof payloadTitle === 'string' && payloadTitle.trim() ? payloadTitle : p.summary
      if (!me.isStaff) {
        line = { th: `ส่งคำขอถึงทีม IT แล้ว: ${title}`, en: 'Request sent to the IT team', url: `${portal}/requests` }
      } else if (decidable.has(p.id)) {
        n++
        const tag = ids.length > 1 ? ` ${n}` : ''
        line = { th: `ข้อเสนอรอการตัดสินใจ${tag}: ${title}`, en: 'Waiting for your decision (buttons below, or on the web)', url: `${portal}/todo` }
        quick.push({ label: `ยืนยัน${tag}`, data: `yoda:p:${p.id}:a` })
        // A rejected step advance needs a written reason: that one is decided on the web.
        if (p.kind !== 'step_advance') quick.push({ label: `ยกเลิก${tag}`, data: `yoda:p:${p.id}:r` })
      } else {
        line = { th: `ข้อเสนอ: ${title}`, en: p.state === 'pending' ? 'Waiting for a decision' : `Proposal (${p.state})`, url: `${portal}/todo` }
      }
    }
    if (line) parts.push(cardText(line))
  }
  if (files) parts.push(`ไฟล์แนบอยู่ในแชตบนเว็บ / Attached files are in the web chat:\n${portal}/chat`)
  if (channel === 'line' && summaries && quick.length > LINE_MAX_BUTTONS) {
    parts.push(th ? `ดูคำถามและยืนยันคำขอทั้งหมดได้ที่ ${portal}/chat` : `See the question and confirm all requests at ${portal}/chat`)
  }
  const body = parts.join('\n\n') || '…'
  return { texts: splitText(body, maxText(channel)), quickReplies: quick.length ? quick : undefined }
}

// --- Quick-reply decisions -----------------------------------------------------------------------------------------

/** Who pressed a button, or why there is nobody to act for: the link and role gates of the place it was pressed. */
type Presser = { d: ChannelChatDeps; to: string; me: Me; route: ChatRoute | null; bot: BotActive | null }

async function presser(
  deps: ChannelChatDeps,
  channel: ChatChannel,
  externalId: string,
  route: ChatRoute | null,
  replyToken: string | null,
  opts: { staffOnly?: boolean; quiet?: boolean } = {},
): Promise<Presser | null> {
  const on = await senderOn(deps, channel, externalId, route)
  if (!on) return null
  const text = fixedReplies(deps.config.portalUrl)
  if (!on.me) {
    if (!opts.quiet) await say(on.d, channel, on.to, on.linked ? botReplies(on.bot?.name ?? '').notMember : text.link, replyToken)
    return null
  }
  if (!audienceAllows(chatSettings(deps.config, channel).audience, on.me.isStaff) || (opts.staffOnly && !on.me.isStaff)) {
    if (!opts.quiet) await say(on.d, channel, on.to, text.notAllowed, replyToken)
    return null
  }
  return { d: on.d, to: on.to, me: on.me, route, bot: on.bot }
}

/**
 * A decide button pressed in the chat (LINE postback, Telegram callback): the linked person accepts or dismisses
 * the proposal, exactly as on the web (`decideProposal` checks they may). Returns the text to answer with, or null
 * when the data is not ours or the chat is off.
 */
export async function handleDecision(deps: ChannelChatDeps, channel: ChatChannel, externalId: string, data: string, route: ChatRoute | null = null): Promise<string | null> {
  const m = DECISION_RE.exec(data)
  if (!m) return null
  const { config } = deps
  const on = await senderOn(deps, channel, externalId, route)
  if (!on) return null
  const text = fixedReplies(config.portalUrl)
  const me = on.me
  if (!me) return on.linked ? botReplies(on.bot?.name ?? '').notMember : text.link
  if (!me.isStaff || !audienceAllows(chatSettings(config, channel).audience, me.isStaff)) return text.notAllowed
  if (!messageLimiter.take(me.id).ok) return text.rateLimited
  const accept = m[2] === 'a'
  try {
    const { superseded } = await runWork(deps, { id: me.id, kind: 'person' }, (ctx) => decideProposal(ctx, me, m[1]!, { decision: accept ? 'accept' : 'reject' }))
    return superseded ? text.decisionGone : text.decided(accept)
  } catch (err) {
    if (err instanceof HttpError) {
      const code = err.body.error
      return code === 'invalid_state' || code === 'not_found' ? text.decisionGone : text.decideOnWeb
    }
    throw err
  }
}

const DECISION_RE = /^yoda:p:([0-9a-f-]{36}):([ar])$/

/** Sends the answer to a decide button (LINE: with the postback's reply token); intake buttons go to `handleIntakeButton`. */
export async function answerDecision(
  deps: ChannelChatDeps,
  channel: ChatChannel,
  externalId: string,
  data: string,
  replyToken?: string | null,
  /** The platform's id of the button press (LINE webhook event id, Telegram callback id), for redeliveries. */
  eventId?: string | null,
  /** A project bot's way in (1.72.0): the button was pressed in a bound group or a project's own OA. */
  route: ChatRoute | null = null,
): Promise<void> {
  if (INTAKE_RE.test(data) || CHOICE_RE.test(data)) {
    await handleIntakeButton(deps, channel, externalId, data, replyToken ?? null, eventId ?? null, route)
    return
  }
  if (SWITCH_RE.test(data)) {
    // A project bot's chat stays on its project: nothing to switch to there.
    if (!route) await handleSwitch(deps, channel, externalId, data, replyToken ?? null)
    return
  }
  if (TIMESHEET_UNDO_RE.test(data)) {
    await handleTimesheetUndo(deps, channel, externalId, data, replyToken ?? null, route)
    return
  }
  if (MEETING_CONFIRM_RE.test(data)) {
    await handleMeetingConfirm(deps, channel, externalId, data, replyToken ?? null, route)
    return
  }
  if (MEETING_ANSWER_RE.test(data)) {
    await handleMeetingAnswer(deps, channel, externalId, data, replyToken ?? null, route)
    return
  }
  if (PERSONAL_CONFIRM_RE.test(data)) {
    await handlePersonalConfirm(deps, channel, externalId, data, replyToken ?? null)
    return
  }
  const answer = await handleDecision(deps, channel, externalId, data, route)
  if (answer) {
    const d = await routeDeps(deps, route, channel)
    if (d) await say(d, channel, route?.to ?? externalId, answer, replyToken)
  }
}

// --- Intake buttons --------------------------------------------------------------------------------------------

/** "Confirm and send" (`c`) or "Edit" (`e`) under a summary: the intake, the summary version shown. */
const INTAKE_RE = /^yoda:i:([0-9a-f-]{36}):(\d{1,9}):([ce])$/
/** An answer button under an intake question or choice card: message, [card index when several], choice. */
const CHOICE_RE = /^yoda:c:([0-9a-f-]{36}):(?:(\d{1,2}):)?(\d|s)$/

/**
 * An intake button pressed in the chat by the linked person. Confirm creates the request exactly as the web's
 * button does, and its outcome is sent back; edit reopens the intake and goes to the secretary as an "edit"
 * message; an answer button goes to the secretary as the person's message with the answer's text (the same batch
 * and debounce as typed messages).
 */
export async function handleIntakeButton(
  deps: ChannelChatDeps,
  channel: ChatChannel,
  externalId: string,
  data: string,
  replyToken: string | null,
  eventId: string | null,
  route: ChatRoute | null = null,
): Promise<void> {
  const { db } = deps
  const text = fixedReplies(deps.config.portalUrl)
  const p = await presser(deps, channel, externalId, route, replyToken)
  if (!p) return
  const { d, to, me } = p
  const conversationId = await routeConversation(deps, me, route, p.bot)
  // A redelivered press must not post the answer twice: its id becomes the message's external id.
  const messageId = `btn:${eventId ?? randomUUID()}`
  const choice = CHOICE_RE.exec(data)
  if (choice) {
    const [m] = await db.select({ conversationId: messages.conversationId, actions: messages.actions }).from(messages).where(eq(messages.id, choice[1]!))
    const cards = m?.conversationId === conversationId ? (m.actions as ActionCard[]) : []
    const cardIndex = choice[2] !== undefined ? Number(choice[2]) : null
    let card: ActionCard | undefined
    if (cardIndex !== null) card = cards[cardIndex]
    else {
      // Older single-card buttons carry only the message and choice index.
      const answerCards = cards.filter((c) => c.type === 'intake_question' || c.type === 'choice')
      card = answerCards.length === 1 ? answerCards[0] : undefined
    }
    if (!card) return void (await say(d, channel, to, text.intakeGone, replyToken))
    if (card.type === 'choice') {
      if (choice[3] === 's') return void (await say(d, channel, to, text.intakeGone, replyToken))
      const label = card.choices[Number(choice[3])]
      if (!label) return
      if (card.purpose === 'me_too') {
        if (!card.intakeId || !card.offerId || !(await intakeOfferLive(db, card.intakeId, me.id, card.offerId, conversationId))) {
          return void (await say(d, channel, to, text.intakeGone, replyToken))
        }
        await handleInbound(deps, {
          channel,
          externalId,
          messageId,
          text: label,
          files: [],
          replyToken,
          route,
          answer: { intakeId: card.intakeId, offerId: card.offerId },
        })
        return
      }
      // A project / timesheet / meeting choice answers like a typed message.
      await handleInbound(deps, { channel, externalId, messageId, text: label, files: [], replyToken, route })
      return
    }
    if (card.type !== 'intake_question' || !(await intakeQuestionLive(db, card.intakeId, me.id, card, conversationId))) {
      return void (await say(d, channel, to, text.intakeGone, replyToken))
    }
    const label = choice[3] === 's' ? INTAKE_SKIP.th : card.choices[Number(choice[3])]
    if (!label) return
    await handleInbound(deps, {
      channel,
      externalId,
      messageId,
      text: label,
      files: [],
      replyToken,
      route,
      answer: card.questionId ? { intakeId: card.intakeId, questionId: card.questionId } : undefined,
    })
    return
  }
  const m = INTAKE_RE.exec(data)!
  if (!messageLimiter.take(me.id).ok) return void (await say(d, channel, to, text.rateLimited, replyToken))
  const [intakeId, version, action] = [m[1]!, Number(m[2]), m[3]]
  try {
    if (action === 'e') {
      await runWork(deps, { id: me.id, kind: 'person' }, (ctx) => editIntake(ctx, me, conversationId, intakeId, version, null))
      await handleInbound(deps, { channel, externalId, messageId, text: INTAKE_EDIT.th, files: [], replyToken, route })
      return
    }
    const outcome = await runWork(deps, { id: me.id, kind: 'person' }, (ctx) => confirmIntake(ctx, me, conversationId, intakeId, version, channel))
    const { card, marker } = intakeOutcomeCard(outcome)
    const reply = await renderReply(deps, me, channel, marker, 'system', [card], 0, '')
    try {
      if (channel === 'line') await lineReply(d, to, reply, replyToken ? { replyToken, at: now(deps) } : null, now(deps))
      else await telegramReply({ ...deps }, externalId, reply)
    } catch (err) {
      log(channel, 'reply', err)
    }
  } catch (err) {
    if (err instanceof HttpError) return void (await say(d, channel, to, text.intakeGone, replyToken))
    throw err
  }
}

// --- Timesheet undo ---------------------------------------------------------------------------------------------

/** ยกเลิกที่บันทึก under a timesheet card (1.66.0): the secretary reply that saved the rows. */
const TIMESHEET_UNDO_RE = /^yoda:t:([0-9a-f-]{36}):u$/

/**
 * The linked person undoes the timesheet rows a secretary reply saved for them, as the web card's ยกเลิก does: only
 * their own chat rows, within the undo window, from a reply in one of their own conversations.
 */
async function handleTimesheetUndo(deps: ChannelChatDeps, channel: ChatChannel, externalId: string, data: string, replyToken: string | null, route: ChatRoute | null): Promise<void> {
  const p = await presser(deps, channel, externalId, route, replyToken, { staffOnly: true, quiet: false })
  if (!p || !messageLimiter.take(p.me.id).ok) return
  const messageId = TIMESHEET_UNDO_RE.exec(data)![1]!
  const n = await deps.db.transaction((tx) => undoChatMessage(tx, p.me, messageId))
  await say(
    p.d,
    channel,
    p.to,
    n ? `ยกเลิกแล้ว ${n} รายการ\nUndone: ${n} row(s).` : 'ยกเลิกไม่ได้ อาจยกเลิกไปแล้วหรือเกินเวลาที่ยกเลิกได้ แก้ไขได้ที่หน้าบันทึกงาน\nThis can no longer be undone; change it on the timesheet page.',
    replyToken,
  )
}

/** นัดเลย under a meeting card (1.68.0): the secretary reply that prepared it. */
const MEETING_CONFIRM_RE = /^yoda:m:([0-9a-f-]{36}):c$/

/** The linked person books the meeting a secretary reply in one of their own conversations prepared, as the web card does. */
async function handleMeetingConfirm(deps: ChannelChatDeps, channel: ChatChannel, externalId: string, data: string, replyToken: string | null, route: ChatRoute | null): Promise<void> {
  const { config } = deps
  const p = await presser(deps, channel, externalId, route, replyToken, { staffOnly: true })
  if (!p || !messageLimiter.take(p.me.id).ok) return
  const messageId = MEETING_CONFIRM_RE.exec(data)![1]!
  try {
    const agendaId = await runWork(deps, { id: p.me.id, kind: 'person' }, (ctx) => confirmMeetingCard(ctx, p.me, messageId))
    await say(p.d, channel, p.to, `นัดประชุมแล้ว ส่งคำเชิญถึงผู้เข้าร่วมแล้ว\nMeeting booked, invites sent.\n${config.portalUrl}/agendas/${agendaId}`, replyToken)
  } catch (err) {
    if (!(err instanceof HttpError)) throw err
    await say(p.d, channel, p.to, `นัดไม่สำเร็จ ลองนัดอีกครั้งที่หน้าปฏิทิน\nThe meeting could not be booked; book it on the calendar page.\n${config.portalUrl}/calendar`, replyToken)
  }
}

/** ยืนยัน under an answer card (review L6): the reply and the meeting it answers. */
const MEETING_ANSWER_RE = /^yoda:r:([0-9a-f-]{36}):([0-2])$/

/** The linked person saves the answer a secretary reply in one of their own conversations prepared, as the web card does. */
async function handleMeetingAnswer(deps: ChannelChatDeps, channel: ChatChannel, externalId: string, data: string, replyToken: string | null, route: ChatRoute | null): Promise<void> {
  const { config } = deps
  const p = await presser(deps, channel, externalId, route, replyToken, { staffOnly: true })
  if (!p || !messageLimiter.take(p.me.id).ok) return
  const [, messageId, n] = MEETING_ANSWER_RE.exec(data)!
  try {
    const agendaId = await runWork(deps, { id: p.me.id, kind: 'person' }, (ctx) => confirmMeetingResponse(ctx, p.me, messageId!, { n: Number(n) }))
    await say(p.d, channel, p.to, `ส่งคำตอบแล้ว\nAnswer sent.\n${config.portalUrl}/agendas/${agendaId}`, replyToken)
  } catch (err) {
    if (!(err instanceof HttpError)) throw err
    await say(p.d, channel, p.to, `ส่งคำตอบไม่สำเร็จ ตอบได้ที่หน้าปฏิทิน\nThe answer could not be sent; answer on the meeting page.\n${config.portalUrl}/calendar`, replyToken)
  }
}

/** ยืนยัน under a calendar card (นัดหมายส่วนตัว, 1.71.0): the reply and the card's place among its calendar cards. */
const PERSONAL_CONFIRM_RE = /^yoda:e:([0-9a-f-]{36}):([0-2])$/

/** The linked person applies a change to their own calendar that a reply in one of their own conversations prepared. */
async function handlePersonalConfirm(deps: ChannelChatDeps, channel: ChatChannel, externalId: string, data: string, replyToken: string | null): Promise<void> {
  const { db, config } = deps
  if (!(await chatOn(db, config, channel))) return
  const personId = await linkedPerson(db, channel, externalId)
  const me = personId ? await personAsMe(db, personId) : null
  if (!me) return void (await say(deps, channel, externalId, fixedReplies(config.portalUrl).link, replyToken))
  if (!me.isStaff || !messageLimiter.take(me.id).ok) return
  const [, messageId, n] = PERSONAL_CONFIRM_RE.exec(data)!
  try {
    const { card } = await db.transaction((tx) => confirmPersonalCard(tx, me, messageId!, Number(n)))
    const done = { create: 'เพิ่มนัดหมายแล้ว\nAdded to your calendar.', update: 'เปลี่ยนนัดหมายแล้ว\nYour calendar entry was changed.', delete: 'ลบนัดหมายแล้ว\nRemoved from your calendar.' }[card.action]
    await say(deps, channel, externalId, `${done}\n${config.portalUrl}/calendar?date=${bangkokParts(new Date(card.draft.startsAt)).date}`, replyToken)
  } catch (err) {
    if (!(err instanceof HttpError)) throw err
    await say(deps, channel, externalId, `บันทึกไม่สำเร็จ แก้ได้ที่หน้าปฏิทิน\nThis could not be saved; change it on the calendar page.\n${config.portalUrl}/calendar`, replyToken)
  }
}

// --- Conversations: /new, /chats, switching ---------------------------------------------------------------------

export type ChatCommand = 'new' | 'chats'

/** `/new` / `/chats` (Telegram may add `@botname`), or the Thai words `แชทใหม่` / `เริ่มใหม่` and `รายการแชท`; null otherwise. */
export function chatCommand(text: string): ChatCommand | null {
  const t = text.trim().toLowerCase()
  if (/^\/new(@\w+)?$/.test(t) || t === 'แชทใหม่' || t === 'แชตใหม่' || t === 'เริ่มใหม่') return 'new'
  if (/^\/chats?(@\w+)?$/.test(t) || t === 'รายการแชท' || t === 'รายการแชต') return 'chats'
  return null
}

/** Conversations listed by `/chats`. */
export const CHATS_LISTED = 8
/** A conversation button (`/chats`): switches the chat to that conversation. */
const SWITCH_RE = /^yoda:s:([0-9a-f-]{36})$/

const short = (s: string, n: number) => ([...s].length > n ? `${[...s].slice(0, n - 1).join('')}…` : s)

/** Fixed replies of a project bot (Thai, then English). */
export const botReplies = (name: string) => ({
  notMember: `${name ? `บอท ${name} ` : 'บอทโครงการนี้'}ตอบเฉพาะสมาชิกของโครงการ ขอให้ PM เพิ่มคุณเป็นสมาชิกก่อน\nThis project bot answers the project's members only; ask the PM to add you.`,
  restarted: `เริ่มบทสนทนาใหม่กับ ${name} แล้ว\nStarted over with ${name}.`,
  bound: (project: string) => `แชตนี้ใช้กับโครงการ "${project}" เท่านั้น เรื่องโครงการอื่นถามที่บอทของโครงการนั้นหรือ Yoda หลัก\nThis chat is about the project "${project}" only. For anything else, use that project's bot or the main Yoda chat. /new starts over.`,
})

/** `/new` and `/chats` with a project bot: one conversation per person and project, started over with `/new`. */
async function runBotCommand(d: ChannelChatDeps, me: Me, channel: ChatChannel, to: string, route: ChatRoute, bot: BotActive, command: ChatCommand, replyToken: string | null): Promise<void> {
  if (command === 'new') {
    await restartBotConversation(d.db, me, route.botProjectId, bot.name, route.group ? route.key : null)
    await say(d, channel, to, botReplies(bot.name).restarted, replyToken)
    return
  }
  await say(d, channel, to, botReplies(bot.name).bound(bot.projectName), replyToken)
}

async function runCommand(deps: ChannelChatDeps, me: Me, channel: ChatChannel, externalId: string, command: ChatCommand, replyToken: string | null): Promise<void> {
  const { db } = deps
  if (command === 'new') {
    const id = await createOwnConversation(db, me, {})
    await setActiveConversation(db, me, id)
    await say(deps, channel, externalId, 'เริ่มบทสนทนาใหม่แล้ว พิมพ์คำถามหรือเรื่องที่ต้องการได้เลย\nStarted a new conversation. /chats lists your conversations.', replyToken)
    return
  }
  const active = await activeConversation(db, me)
  const list = (await listConversations(db, me, { ownOnly: true })).slice(0, CHATS_LISTED)
  const lines = list.map((c, i) => `${i + 1}. ${c.id === active ? '▶ ' : ''}${short(c.title, 40)}`)
  const quick: QuickReply[] = list.filter((c) => c.id !== active).map((c) => ({ label: short(c.title, 20), data: `yoda:s:${c.id}` }))
  const body = [
    'บทสนทนาล่าสุดของคุณ (▶ คือที่กำลังคุยอยู่) / Your recent conversations (▶ is the current one):',
    ...lines,
    '',
    'กดปุ่มเพื่อสลับ หรือ /new เพื่อเริ่มใหม่ / Tap a button to switch, or /new to start a new one.',
  ].join('\n')
  try {
    const reply: OutgoingReply = { texts: splitText(body, maxText(channel)), quickReplies: quick.length ? quick : undefined }
    if (channel === 'line') await lineReply(deps, externalId, reply, replyToken ? { replyToken, at: now(deps) } : null, now(deps))
    else await telegramReply({ ...deps }, externalId, reply)
  } catch (err) {
    log(channel, 'reply', err)
  }
}

/** A conversation button pressed (`/chats`): later messages go to that conversation (it must be the person's own). */
async function handleSwitch(deps: ChannelChatDeps, channel: ChatChannel, externalId: string, data: string, replyToken: string | null): Promise<void> {
  const { db, config } = deps
  if (!(await chatOn(db, config, channel))) return
  const text = fixedReplies(config.portalUrl)
  const personId = await linkedPerson(db, channel, externalId)
  const me = personId ? await personAsMe(db, personId) : null
  if (!me) return void (await say(deps, channel, externalId, text.link, replyToken))
  if (!audienceAllows(chatSettings(config, channel).audience, me.isStaff)) return void (await say(deps, channel, externalId, text.notAllowed, replyToken))
  const id = SWITCH_RE.exec(data)![1]!
  let title: string
  try {
    const c = await requireOwnConversation(db, me, id)
    if (c.archivedAt || c.botProjectId) throw new HttpError(404, { error: 'not_found' })
    title = c.title
  } catch (err) {
    if (err instanceof HttpError) return void (await say(deps, channel, externalId, 'ไม่พบบทสนทนานี้แล้ว ลอง /chats อีกครั้ง\nThat conversation is no longer available; try /chats again.', replyToken))
    throw err
  }
  await setActiveConversation(db, me, id)
  await say(deps, channel, externalId, `สลับไปที่: ${title}\nSwitched to: ${title}`, replyToken)
}

/**
 * Sends one message of the person's conversation (e.g. a runner's result posted later) to their linked LINE /
 * Telegram chats where chat is on for them, as a push; marked delivered on the first channel that took it. The
 * conversation's title goes first when it is not the one the chat is on. Best effort: failures are logged by code.
 */
export async function pushToChannels(deps: ChannelChatDeps, personId: string, messageId: string): Promise<number> {
  const { db } = deps
  const me = await personAsMe(db, personId)
  if (!me) return 0
  const [m] = await db
    .select({ m: messages, title: conversations.title })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(eq(messages.id, messageId))
  if (!m) return 0
  const links = await db.select({ channel: channelLinks.channel, externalId: channelLinks.externalId }).from(channelLinks).where(eq(channelLinks.personId, personId))
  const active = await activeConversation(db, me)
  let sent = 0
  for (const link of links) {
    const channel = link.channel as ChatChannel
    if (channel !== 'line' && channel !== 'telegram') continue
    if (!(await chatOn(db, deps.config, channel)) || !audienceAllows(chatSettings(deps.config, channel).audience, me.isStaff)) continue
    const reply = await renderReply(deps, me, channel, m.m.text, m.m.authorKind, m.m.actions as ActionCard[], m.m.attachmentIds.length, m.m.id)
    if (m.m.conversationId !== active) reply.texts = splitText(`[${m.title}]\n${reply.texts.join('\n')}`, maxText(channel))
    try {
      if (channel === 'line') await lineReply(deps, link.externalId, reply, null, now(deps))
      else await telegramReply({ ...deps }, link.externalId, reply)
      if (!sent) await db.update(messages).set({ source: channel }).where(eq(messages.id, m.m.id))
      sent++
    } catch (err) {
      log(channel, 'push', err)
    }
  }
  return sent
}

// --- Per-person options -----------------------------------------------------------------------------------------

/** `GET /me/channel-chat`: where this person may chat with the secretary, and their file option. */
export async function getMyChannelChat(db: Db, config: Config, me: Me): Promise<MyChannelChat> {
  const available = { line: false, telegram: false }
  for (const channel of ['line', 'telegram'] as const) {
    available[channel] = (await chatOn(db, config, channel)) && audienceAllows(chatSettings(config, channel).audience, me.isStaff)
  }
  return { available, filesNoAi: await filesNoAi(db, me.id) }
}

export async function setMyChannelChat(db: Db, me: Me, filesNoAiOn: boolean): Promise<void> {
  await db
    .insert(channelChatPrefs)
    .values({ personId: me.id, filesNoAi: filesNoAiOn })
    .onConflictDoUpdate({ target: channelChatPrefs.personId, set: { filesNoAi: filesNoAiOn, updatedAt: sql`now()` } })
}
