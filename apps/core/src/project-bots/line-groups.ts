import type { Me } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import type { AppDeps } from '../app.js'
import { answerDecision, inOrder, receive, type ChatRoute } from '../channel-chat/service.js'
import { background } from '../channel-chat/telegram-inbound.js'
import { lineSend } from '../notifications/channels/line.js'
import { channelLinks, projects } from '../db/schema.js'
import { personAsMe } from '../proposals/service.js'
import { canManageProject } from '../projects/access.js'
import { RateLimiter } from '../settings/rate-limit.js'
import { runWork } from '../work/context.js'
import { activeBot, bindGroup, consumeBindCode, groupProject, managedProjectsNamed, unbindGroup } from './service.js'

/**
 * LINE groups and multi-person chats (1.72.0). Yoda never answered there before: now a group the main account is in
 * can be bound to one project (a PM's `/bind <project>`, or a one-time `BIND-` code from the project page), and from
 * then on messages that mention Yoda go to the project's bot, as the person who wrote them. A project's own OA
 * answers in its groups the same way, with no binding (the OA is the project's).
 *
 * In a group only messages that mention the bot (LINE's @mention of it, or starting with "yoda" / "โยดา") are taken,
 * so ordinary talk between people never reaches the AI. Commands (`/bind`, `/unbind`, `/project`) work without one.
 */

export type LineGroupEvent = {
  type?: unknown
  replyToken?: unknown
  source?: { type?: unknown; userId?: unknown; groupId?: unknown; roomId?: unknown }
  message?: { type?: unknown; id?: unknown; text?: unknown; mention?: { mentionees?: unknown } }
  postback?: { data?: unknown }
  webhookEventId?: unknown
}

/** The account that received the event: the main Yoda account, or a project's own OA (its deps answer). */
export type LineAccount = { kind: 'main' } | { kind: 'oa'; projectId: string; deps: AppDeps }

const str = (v: unknown) => (typeof v === 'string' && v ? v : null)

/** A group's id and kind from an event's source; null for a 1:1 chat. */
export function groupOf(ev: LineGroupEvent): { id: string; kind: 'group' | 'room' } | null {
  if (ev.source?.type === 'group' && str(ev.source.groupId)) return { id: ev.source.groupId as string, kind: 'group' }
  if (ev.source?.type === 'room' && str(ev.source.roomId)) return { id: ev.source.roomId as string, kind: 'room' }
  return null
}

/** Group replies (Thai, then English); Telegram names its own channel and its way to ask (`/ask`). */
export const groupReplies = (portalUrl: string, channel: 'line' | 'telegram' = 'line') => {
  const tg = channel === 'telegram'
  const name = tg ? 'Telegram' : 'LINE'
  return {
  joined: `สวัสดีครับ ผมคือ Yoda ให้ PM ของโครงการพิมพ์ /bind ตามด้วยชื่อโครงการ (หรือรหัส BIND- จากหน้าโครงการ > บอทโครงการ) เพื่อผูกกลุ่มนี้กับโครงการ\nHi, I'm Yoda. A project's PM types /bind <project name> (or a BIND- code from the project page) to bind this group to the project.`,
  notBound: 'กลุ่มนี้ยังไม่ได้ผูกกับโครงการ ให้ PM พิมพ์ /bind ตามด้วยชื่อโครงการ\nThis group is not bound to a project yet: a PM types /bind <project name>.',
  bound: (bot: string, project: string, greeting: string | null) =>
    (tg
      ? `ผูกกลุ่มนี้กับโครงการ "${project}" แล้ว พิมพ์ /ask ตามด้วยคำถาม หรือตอบกลับข้อความของบอทเพื่อถาม\nThis group is now bound to "${project}". Type /ask and your question, or reply to the bot's message, to ask.`
      : `ผูกกลุ่มนี้กับโครงการ "${project}" แล้ว เรียก @${bot} หรือขึ้นต้นข้อความด้วย yoda เพื่อถาม\nThis group is now bound to "${project}". Mention @${bot} or start with "yoda" to ask.`) + (greeting ? `\n\n${greeting}` : ''),
  boundElsewhere: 'กลุ่มนี้ผูกกับโครงการอื่นอยู่ ให้ PM ของโครงการนั้นพิมพ์ /unbind ก่อน แล้วจึงผูกใหม่\nThis group is bound to another project: its PM types /unbind first, then bind it again.',
  already: (project: string) => `กลุ่มนี้ผูกกับโครงการ "${project}" อยู่แล้ว\nThis group is already bound to "${project}".`,
  unbound: (project: string) => `ยกเลิกการผูกกลุ่มนี้กับโครงการ "${project}" แล้ว\nThis group is no longer bound to "${project}".`,
  where: (project: string | null) => (project ? `กลุ่มนี้ผูกกับโครงการ "${project}"\nThis group is bound to "${project}".` : 'กลุ่มนี้ยังไม่ได้ผูกกับโครงการ\nThis group is not bound to a project.'),
  pmOnly: `เฉพาะ PM ของโครงการหรือผู้ดูแลระบบที่เชื่อมบัญชี ${name} กับ Yoda แล้วเท่านั้นที่ผูกหรือยกเลิกได้\nOnly the project's PM or an administrator, with ${name} linked to Yoda, can bind or unbind.`,
  noMatch: (words: string) => `ไม่พบโครงการ "${words}" ที่คุณเป็น PM ลองพิมพ์ชื่อให้ตรง หรือใช้รหัส BIND- จากหน้าโครงการ\nNo project named "${words}" that you manage. Use its exact name, or a BIND- code from the project page.`,
  several: 'มีหลายโครงการที่ชื่อนี้ ใช้รหัส BIND- จากหน้าโครงการแทน\nSeveral projects have that name: use a BIND- code from the project page.',
  badCode: 'รหัสไม่ถูกต้องหรือหมดอายุ ขอรหัสใหม่ได้ที่หน้าโครงการ > บอทโครงการ\nThe code is invalid or expired: get a new one on the project page.',
  botOff: `บอทของโครงการนี้ปิดอยู่หรือไม่ได้เปิดให้ใช้ในกลุ่ม ${name}\nThis project's bot is off, or not turned on for ${name} groups.`,
  link: `บัญชี ${name} ของคุณยังไม่ได้เชื่อมกับ Yoda เชื่อมได้ที่ ${portalUrl}/settings/notifications แล้วส่งรหัสในแชตส่วนตัวกับบอท\nYour ${name} is not linked to Yoda: link it at ${portalUrl}/settings/notifications and send the code to the bot in a 1:1 chat.`,
  }
}

export type GroupCommand = { kind: 'bind'; words: string } | { kind: 'code'; code: string } | { kind: 'unbind' } | { kind: 'where' }

/** A group command: `/bind <project>` (ผูกโครงการ), a `BIND-` code, `/unbind` (ยกเลิกผูกโครงการ), `/project` (โครงการอะไร). */
export function groupCommand(text: string): GroupCommand | null {
  const t = text.trim()
  const code = t.toUpperCase().match(/^BIND-[A-HJ-NP-Z2-9]{8}$/)
  if (code) return { kind: 'code', code: code[0] }
  const bind = t.match(/^(?:\/bind|ผูกโครงการ)(?:\s+(.+))?$/i)
  if (bind) return { kind: 'bind', words: (bind[1] ?? '').trim() }
  if (/^(?:\/unbind|ยกเลิกผูกโครงการ|เลิกผูกโครงการ)$/i.test(t)) return { kind: 'unbind' }
  if (/^(?:\/project|\/where|โครงการอะไร)$/i.test(t)) return { kind: 'where' }
  return null
}

/**
 * The text addressed to the bot, or null when the message does not address it: the bot @mentioned (LINE marks its
 * own mention `isSelf`), or the text starts with "yoda" / "โยดา". The mention or the word is taken out.
 */
export function addressedText(text: string, mentionees: unknown): string | null {
  const self = Array.isArray(mentionees)
    ? (mentionees as { index?: unknown; length?: unknown; isSelf?: unknown; type?: unknown }[]).filter((m) => m.isSelf === true && typeof m.index === 'number' && typeof m.length === 'number')
    : []
  if (self.length) {
    let out = text
    for (const m of [...self].sort((a, b) => (b.index as number) - (a.index as number))) out = out.slice(0, m.index as number) + out.slice((m.index as number) + (m.length as number))
    return out.trim()
  }
  const word = text.match(/^\s*@?(?:yoda|โยดา)\b[\s,:：]*/i) ?? text.match(/^\s*@?โยดา[\s,:：]*/)
  return word ? text.slice(word[0].length).trim() : null
}

/** Fixed replies are sent at most once per group per 10 minutes (a busy group never gets a stream of them). */
const noticeLimiter = new RateLimiter([{ max: 1, windowMs: 10 * 60_000 }])
/** Bind commands per group: a typo or two, not a script. */
const commandLimiter = new RateLimiter([{ max: 10, windowMs: 10 * 60_000 }])

/**
 * One event from a group or multi-person chat. Main account: join (how to bind), leave (unbinds), commands,
 * and messages to a bound group's bot. A project's own OA: join (its greeting), and messages to its bot.
 */
export async function handleGroupEvent(deps: AppDeps, account: LineAccount, ev: LineGroupEvent): Promise<void> {
  const group = groupOf(ev)
  if (!group) return
  const d = account.kind === 'oa' ? account.deps : deps
  const { db } = deps
  const text = groupReplies(deps.config.portalUrl)
  const replyToken = str(ev.replyToken)
  const reply = (msg: string) => replyToken && background('line', () => lineSend(d, '/v2/bot/message/reply', { replyToken }, msg))
  const userId = str(ev.source?.userId)

  if (ev.type === 'join') {
    if (account.kind === 'main') return void reply(text.joined)
    const bot = await activeBot(db, account.projectId)
    if (bot) reply(text.bound(bot.name, bot.projectName, bot.greeting))
    return
  }
  if (ev.type === 'leave') {
    if (account.kind === 'main') await runWork(deps, { id: null, kind: 'system' }, (ctx) => unbindGroup(ctx, group.id, 'left'))
    return
  }

  const projectId = account.kind === 'oa' ? account.projectId : await groupProject(db, group.id)
  const route = (pid: string): ChatRoute =>
    account.kind === 'oa'
      ? { key: `oa:${pid}:g:${group.id}`, to: group.id, botProjectId: pid, oaProjectId: pid, group: true }
      : { key: `g:${group.id}`, to: group.id, botProjectId: pid, oaProjectId: null, group: true }

  if (ev.type === 'postback' && typeof ev.postback?.data === 'string' && userId && projectId) {
    const data = ev.postback.data
    const r = route(projectId)
    inOrder('line', `${r.key}:${userId}`, () => answerDecision(deps, 'line', userId, data, replyToken, str(ev.webhookEventId), r))
    return
  }
  if (ev.type !== 'message' || ev.message?.type !== 'text' || typeof ev.message.text !== 'string' || !userId) return
  const body = ev.message.text

  // Binding is the main account's: a project's own OA is always its project's.
  const command = account.kind === 'main' ? groupCommand(body) : null
  if (command) {
    if (!commandLimiter.take(`group:${group.id}`).ok) return
    const me = await linkedMe(deps, userId)
    await runGroupCommand(deps, command, group, me, projectId, reply)
    return
  }
  const addressed = addressedText(body, ev.message.mention?.mentionees)
  if (addressed === null) return
  if (!projectId) {
    if (noticeLimiter.take(`not-bound:${group.id}`).ok) reply(text.notBound)
    return
  }
  const bot = await activeBot(db, projectId)
  if (!bot || !(account.kind === 'oa' ? bot.lineOa : bot.lineGroups)) {
    if (noticeLimiter.take(`bot-off:${group.id}`).ok) reply(text.botOff)
    return
  }
  // Unlinked people get the usual link prompt (the service's), members only (the service checks).
  const id = str(ev.message.id)
  if (!id) return
  receive(deps, { channel: 'line', externalId: userId, messageId: id, text: addressed || body, files: [], replyToken, route: route(projectId) })
}

/** The linked person as `Me`; null for nobody linked, or an account turned off in Admin → People (`personAsMe`, R1). */
export async function linkedMe(deps: AppDeps, userId: string, channel: 'line' | 'telegram' = 'line'): Promise<Me | null> {
  const [row] = await deps.db.select({ personId: channelLinks.personId }).from(channelLinks).where(and(eq(channelLinks.channel, channel), eq(channelLinks.externalId, userId)))
  const personId = row?.personId
  return personId ? personAsMe(deps.db, personId) : null
}

/**
 * A bind command in a group of the main account (LINE or Telegram): `/project` for anyone; binding and unbinding for
 * a linked PM of the project (or an admin). `groupName` asks the platform for the group's name.
 */
export async function runGroupCommand(
  deps: AppDeps,
  command: GroupCommand,
  group: { id: string; kind: 'group' | 'room' },
  me: Me | null,
  boundTo: string | null,
  reply: (msg: string) => unknown,
  channel: 'line' | 'telegram' = 'line',
  groupName: () => Promise<string | null> = () => lineGroupName(deps, group),
): Promise<void> {
  const { db } = deps
  const text = groupReplies(deps.config.portalUrl, channel)
  if (command.kind === 'where') {
    const bot = boundTo ? await activeBot(db, boundTo) : null
    return void reply(text.where(bot?.projectName ?? null))
  }
  if (!me || !me.isStaff) return void reply(me ? text.pmOnly : text.link)
  if (command.kind === 'unbind') {
    if (!boundTo) return void reply(text.where(null))
    if (!(await canManageProject(db, me, boundTo))) return void reply(text.pmOnly)
    const name = await projectName(deps, boundTo)
    await runWork(deps, { id: me.id, kind: 'person' }, (ctx) => unbindGroup(ctx, group.id, 'command'))
    return void reply(text.unbound(name))
  }
  // Bound to a project the person does not manage: its PM unbinds first (checked again when binding, under the lock);
  // a code is not used up on it.
  if (boundTo && !(await canManageProject(db, me, boundTo))) return void reply(text.boundElsewhere)
  let projectId: string
  let via: 'command' | 'code'
  if (command.kind === 'code') {
    const found = await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
      const c = await consumeBindCode(ctx.tx, command.code)
      return c && (await canManageProject(ctx.tx, me, c.projectId)) ? c : null
    })
    if (!found) return void reply(text.badCode)
    projectId = found.projectId
    via = 'code'
  } else {
    if (!command.words) return void reply(text.noMatch(''))
    const matches = await managedProjectsNamed(db, me, command.words)
    if (!matches.length) return void reply(text.noMatch(command.words))
    if (matches.length > 1) return void reply(text.several)
    projectId = matches[0]!.id
    via = 'command'
  }
  const bot = await activeBot(db, projectId)
  if (!bot || !(channel === 'telegram' ? bot.telegramGroups : bot.lineGroups)) return void reply(text.botOff)
  const name = await groupName()
  const result = await runWork(deps, { id: me.id, kind: 'person' }, (ctx) => bindGroup(ctx, projectId, { ...group, name, channel }, me, via))
  reply(result === 'already' ? text.already(bot.projectName) : result === 'elsewhere' ? text.boundElsewhere : text.bound(bot.name, bot.projectName, bot.greeting))
}

async function projectName(deps: AppDeps, projectId: string): Promise<string> {
  const [p] = await deps.db.select({ name: projects.name }).from(projects).where(eq(projects.id, projectId))
  return p?.name ?? ''
}

/** The group's name from LINE (`/v2/bot/group/:id/summary`), best effort; rooms have none. */
async function lineGroupName(deps: AppDeps, group: { id: string; kind: 'group' | 'room' }): Promise<string | null> {
  if (group.kind !== 'group' || !/^[0-9A-Za-z]{10,64}$/.test(group.id) || !deps.config.lineChannelAccessToken) return null
  try {
    const res = await fetch(`${deps.config.lineApiUrl}/v2/bot/group/${group.id}/summary`, {
      headers: { authorization: `Bearer ${deps.config.lineChannelAccessToken}` },
      signal: AbortSignal.timeout(5_000),
    })
    if (!res.ok) return null
    const b = (await res.json().catch(() => null)) as { groupName?: unknown } | null
    return typeof b?.groupName === 'string' ? b.groupName.slice(0, 100) : null
  } catch {
    return null
  }
}
