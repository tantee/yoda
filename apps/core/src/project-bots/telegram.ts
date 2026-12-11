import { and, eq } from 'drizzle-orm'
import type { AppDeps } from '../app.js'
import { answerDecision, inOrder, receive, type ChatRoute } from '../channel-chat/service.js'
import { telegramAnswerCallback, telegramSend } from '../channel-chat/platform.js'
import { background, codeIn, linkReplies, telegramFiles, type TelegramMessage, type TelegramUpdate } from '../channel-chat/telegram-inbound.js'
import { projectBotGroups, projectBotLinks } from '../db/schema.js'
import { linkOaWithCode } from '../notifications/linking.js'
import { RateLimiter } from '../settings/rate-limit.js'
import { runWork } from '../work/context.js'
import { groupCommand, groupReplies, linkedMe, runGroupCommand } from './line-groups.js'
import { activeBot, groupProject, oaPerson, unbindGroup } from './service.js'

/**
 * Telegram for project bots (1.72.0), the counterpart of LINE groups and a project's own OA:
 *
 * - groups the main Yoda Telegram bot is in bind to a project the same way as LINE groups (`/bind <project>`, a
 *   one-time `BIND-` code, `/unbind`, `/project`), and the bot leaving the group unbinds it;
 * - a project's own Telegram bot (its BotFather token) answers 1:1 and in its groups for its project only.
 *
 * In a group only messages addressed to the bot reach the AI: `/ask <question>`, a reply to the bot's message, a
 * message mentioning its @username, or one starting with "yoda" / "โยดา" (the last two only reach a bot whose
 * privacy mode is off in BotFather; `/ask` and replies always do). Files sent in groups are ignored.
 */

/** The account that received the update: the main Yoda bot, or a project's own bot (its deps answer). */
export type TelegramAccount = { kind: 'main' } | { kind: 'own'; projectId: string; deps: AppDeps; username: string }

const str = (v: unknown) => (typeof v === 'string' && v ? v : null)
const idOf = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? String(v) : null)
const isGroup = (type: unknown) => type === 'group' || type === 'supergroup'

/** An update from a group or supergroup (a message, a button pressed there, the bot added or removed). */
export function isTelegramGroupUpdate(u: TelegramUpdate): boolean {
  return isGroup(u.message?.chat?.type) || isGroup(u.my_chat_member?.chat?.type) || isGroup(u.callback_query?.message?.chat?.type)
}

/** A command addressed to this bot: `/cmd` or `/cmd@thisbot` (a command for another bot is not ours). */
function ownCommand(text: string, username: string | undefined): string | null {
  const m = text.trim().match(/^\/(\w+)(?:@(\w+))?(?:\s+([\s\S]*))?$/)
  if (!m) return null
  if (m[2] && (!username || m[2].toLowerCase() !== username.toLowerCase())) return null
  return `/${m[1]}${m[3] ? ` ${m[3]}` : ''}`
}

/**
 * The text addressed to the bot in a group, or null: `/ask <text>`, a reply to the bot, its @username mentioned
 * (taken out), or "yoda" / "โยดา" first.
 */
export function telegramAddressed(msg: TelegramMessage, username: string | undefined): string | null {
  const text = typeof msg.text === 'string' ? msg.text : ''
  if (!text.trim()) return null
  const cmd = ownCommand(text, username)
  if (cmd) {
    const ask = cmd.match(/^\/(?:ask|yoda)(?:\s+([\s\S]+))?$/i)
    return ask ? (ask[1] ?? '').trim() : null
  }
  const replyTo = msg.reply_to_message?.from
  if (replyTo?.is_bot === true && username && str(replyTo.username)?.toLowerCase() === username.toLowerCase()) return text.trim()
  if (username) {
    const at = new RegExp(`@${username.replace(/[^\w]/g, '')}\\b`, 'ig')
    if (at.test(text)) return text.replace(at, ' ').replace(/\s+/g, ' ').trim()
  }
  const word = text.match(/^\s*@?(?:yoda\b|โยดา)[\s,:：]*/i)
  return word ? text.slice(word[0].length).trim() : null
}

const noticeLimiter = new RateLimiter([{ max: 1, windowMs: 10 * 60_000 }])
const commandLimiter = new RateLimiter([{ max: 10, windowMs: 10 * 60_000 }])

/** One update from a Telegram group: the main bot's (binding, then its project's bot) or a project's own bot's. */
export async function handleTelegramGroup(deps: AppDeps, account: TelegramAccount, update: TelegramUpdate): Promise<void> {
  const d = account.kind === 'own' ? account.deps : deps
  const username = account.kind === 'own' ? account.username : deps.config.telegramBotUsername
  const text = groupReplies(deps.config.portalUrl, 'telegram')
  const say = (chatId: string, msg: string) => background('telegram', async () => void (await telegramSend(d, chatId, msg)))
  // Telegram chat turned off: no notice, command or answer in any group (leaving still unbinds; PR #152 review).
  const chatOn = deps.config.telegramChatEnabled === true

  const member = update.my_chat_member
  if (member) {
    const chatId = idOf(member.chat?.id)
    const status = member.new_chat_member?.status
    if (!chatId) return
    if (status === 'member' || status === 'administrator') {
      if (!chatOn) return
      if (account.kind === 'main') return void say(chatId, text.joined)
      const bot = await activeBot(deps.db, account.projectId)
      if (bot) say(chatId, text.bound(bot.name, bot.projectName, bot.greeting))
    } else if ((status === 'left' || status === 'kicked') && account.kind === 'main') {
      await runWork(deps, { id: null, kind: 'system' }, (ctx) => unbindGroup(ctx, chatId, 'left'))
    }
    return
  }

  if (!chatOn) return
  const callback = update.callback_query
  if (callback) {
    const chatId = idOf(callback.message?.chat?.id)
    const from = idOf(callback.from?.id)
    const cbId = str(callback.id)
    if (cbId) background('telegram', () => telegramAnswerCallback(d, cbId))
    if (!chatId || !from || typeof callback.data !== 'string') return
    const projectId = account.kind === 'own' ? account.projectId : await groupProject(deps.db, chatId)
    if (!projectId) return
    const r = groupRoute(account, projectId, chatId)
    const data = callback.data
    inOrder('telegram', `${r.key}:${from}`, () => answerDecision(deps, 'telegram', from, data, null, cbId ? `tg:${cbId}` : null, r))
    return
  }

  const msg = update.message
  const chatId = idOf(msg?.chat?.id)
  if (!msg || !chatId) return
  // A group that became a supergroup keeps its binding under the new id.
  const moved = idOf(msg.migrate_to_chat_id)
  if (moved && account.kind === 'main') {
    await migrateGroup(deps, chatId, moved)
    return
  }
  const from = idOf(msg.from?.id)
  if (!from || msg.from?.is_bot === true || typeof msg.text !== 'string') return
  const projectId = account.kind === 'own' ? account.projectId : await groupProject(deps.db, chatId)
  const reply = (m: string) => say(chatId, m)

  // Binding is the main bot's: a project's own bot is always its project's.
  const own = ownCommand(msg.text, username)
  const command = account.kind === 'main' && own ? groupCommand(own) : account.kind === 'main' ? (/^\s*BIND-/i.test(msg.text) ? groupCommand(msg.text) : null) : null
  if (command) {
    if (!commandLimiter.take(`tg-group:${chatId}`).ok) return
    const me = await linkedMe(deps, from, 'telegram')
    const title = str(msg.chat?.title)
    await runGroupCommand(deps, command, { id: chatId, kind: 'group' }, me, projectId, reply, 'telegram', async () => title?.slice(0, 100) ?? null)
    return
  }
  const addressed = telegramAddressed(msg, username)
  if (addressed === null) return
  if (!projectId) {
    if (noticeLimiter.take(`tg-not-bound:${chatId}`).ok) reply(text.notBound)
    return
  }
  const bot = await activeBot(deps.db, projectId)
  if (!bot || !(account.kind === 'own' ? bot.telegramBot : bot.telegramGroups)) {
    if (noticeLimiter.take(`tg-bot-off:${chatId}`).ok) reply(text.botOff)
    return
  }
  if (!addressed) return
  receive(deps, { channel: 'telegram', externalId: from, messageId: `${chatId}:${String(msg.message_id ?? '')}`, text: addressed, files: [], route: groupRoute(account, projectId, chatId) })
}

/**
 * A group that became a supergroup: its binding moves to the new id. The new id already bound (the supergroup was
 * bound itself meanwhile): that binding stands and the old one goes. Never throws, so Telegram does not redeliver.
 */
export async function migrateGroup(deps: AppDeps, from: string, to: string): Promise<void> {
  try {
    await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
      const [taken] = await ctx.tx.select({ groupId: projectBotGroups.groupId }).from(projectBotGroups).where(eq(projectBotGroups.groupId, to)).for('update')
      if (taken) await unbindGroup(ctx, from, 'left')
      else await ctx.tx.update(projectBotGroups).set({ groupId: to }).where(and(eq(projectBotGroups.groupId, from), eq(projectBotGroups.channel, 'telegram')))
    })
  } catch (err) {
    console.warn(`telegram: group migration not applied (${(err as { code?: string })?.code ?? 'error'})`)
  }
}

function groupRoute(account: TelegramAccount, projectId: string, chatId: string): ChatRoute {
  return account.kind === 'own'
    ? { key: `tgb:${projectId}:g:${chatId}`, to: chatId, botProjectId: projectId, oaProjectId: projectId, group: true }
    : { key: `tg:g:${chatId}`, to: chatId, botProjectId: projectId, oaProjectId: null, group: true }
}

/**
 * One update to a project's own Telegram bot. Groups as above; in a 1:1 chat: `/start` (the greeting, and how to
 * link when the person is not linked yet), a `LINK-` code (links the account for this bot), and messages and files
 * for the project's bot. The person blocking the bot drops this bot's own link only.
 */
export async function handleOwnTelegramUpdate(deps: AppDeps, account: Extract<TelegramAccount, { kind: 'own' }>, update: TelegramUpdate): Promise<void> {
  if (isTelegramGroupUpdate(update)) return handleTelegramGroup(deps, account, update)
  const { projectId } = account
  const d = account.deps
  const bot = await activeBot(deps.db, projectId)
  // Off (the bot, its own Telegram channel, or Telegram chat): nothing is done.
  if (!bot || !bot.telegramBot || deps.config.telegramChatEnabled !== true) return
  const text = linkReplies(deps.config.portalUrl)
  const route = (chatId: string): ChatRoute => ({ key: `tgb:${projectId}`, to: chatId, botProjectId: projectId, oaProjectId: projectId, group: false })
  const say = (chatId: string, msg: string) => background('telegram', async () => void (await telegramSend(d, chatId, msg)))

  const member = update.my_chat_member
  if (member) {
    const chatId = idOf(member.chat?.id)
    if (chatId && member.new_chat_member?.status === 'kicked') {
      await deps.db.delete(projectBotLinks).where(and(eq(projectBotLinks.projectId, projectId), eq(projectBotLinks.channel, 'telegram'), eq(projectBotLinks.externalId, chatId)))
    }
    return
  }
  const callback = update.callback_query
  if (callback) {
    const chatId = idOf(callback.message?.chat?.id)
    const cbId = str(callback.id)
    if (cbId) background('telegram', () => telegramAnswerCallback(d, cbId))
    if (chatId && callback.message?.chat?.type === 'private' && typeof callback.data === 'string') {
      const data = callback.data
      inOrder('telegram', `${route(chatId).key}:${chatId}`, () => answerDecision(deps, 'telegram', chatId, data, null, cbId ? `tg:${cbId}` : null, route(chatId)))
    }
    return
  }
  const msg = update.message
  const chatId = idOf(msg?.chat?.id)
  if (!msg || !chatId || msg.chat?.type !== 'private') return
  const messageKey = `${chatId}:${String(msg.message_id ?? '')}`
  if (typeof msg.text !== 'string') {
    const files = telegramFiles(d, msg, String(msg.message_id ?? Date.now()))
    if (files.length && msg.message_id !== undefined) receive(deps, { channel: 'telegram', externalId: chatId, messageId: messageKey, text: typeof msg.caption === 'string' ? msg.caption : '', files, route: route(chatId) })
    return
  }
  const start = msg.text.trim().match(/^\/start(?:@\w+)?(?:\s+(\S+))?$/)
  const code = codeIn(start?.[1] ?? (start ? '' : msg.text))
  if (start && !code) {
    const linked = await oaPerson(deps.db, projectId, chatId, 'telegram')
    const hello = bot.greeting ?? `สวัสดีครับ ผมคือ ${bot.name} บอทของโครงการ "${bot.projectName}"\nHi, I'm ${bot.name}, the bot of the project "${bot.projectName}".`
    say(chatId, [hello, linked ? '' : text.instructions].filter(Boolean).join('\n\n'))
    return
  }
  if (code) {
    const result = await linkOaWithCode(deps, projectId, code, chatId, deps.now?.() ?? new Date(), 'telegram')
    if (result !== 'throttled') say(chatId, result === 'linked' ? text.linked : text.invalid)
    return
  }
  if (msg.message_id !== undefined) receive(deps, { channel: 'telegram', externalId: chatId, messageId: messageKey, text: msg.text, files: [], route: route(chatId) })
}
