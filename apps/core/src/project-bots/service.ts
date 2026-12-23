import { randomBytes, randomInt } from 'node:crypto'
import {
  PROJECT_BOT_AVATAR_MAX,
  type Me,
  type MyProjectBot,
  type ProjectBotBindCode,
  type ProjectBotGroup,
  type ProjectBotSettings,
  type ProjectBotView,
} from '@yoda/shared'
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm'
import { forbidden, HttpError, notFound } from '../auth/plugin.js'
import { isUniqueViolation } from '../defects/upload.js'
import type { Config } from '../config.js'
import type { Db, Tx } from '../db/client.js'
import { channelLinks, conversationReads, conversations, messages, people, projectBotBindCodes, projectBotGroups, projectBotLinks, projectBots, projectMembers, projects } from '../db/schema.js'
import { lineConfigured } from '../notifications/channels/line.js'
import { telegramConfigured } from '../notifications/channels/telegram.js'
import { canManageProject, lockProject } from '../projects/access.js'
import type { SettingsStore } from '../settings/store.js'
import { recordEvent, type WorkCtx } from '../work/context.js'
import { canSeeProject } from '../work/queries.js'

/**
 * Project bots (บอทโครงการ, 1.72.0, docs/guides/staff.md "Project bots"). A project's PM or an admin turns one on;
 * from then on its members can talk to an assistant that only ever works in that project:
 *
 * - on the web, in a project chat (an own conversation bound to the project for good: `conversations.bot_project_id`);
 * - in LINE groups bound to the project through the main Yoda LINE account (a `/bind` command or a one-time code);
 * - optionally through the project's own LINE Official Account (its channel secret and access token, sealed);
 * - in Telegram groups bound through the main Yoda Telegram bot, the same way as LINE groups;
 * - optionally through the project's own Telegram bot (its BotFather token, sealed; Yoda registers the webhook).
 *
 * The bot acts as the person who wrote, with their own rights: it never adds any. The project's AI rules hold
 * ("do not send to AI", its AI budget, sensitive items), and only its members (and admins) get answers.
 */

type Conn = Db | Tx
export type BotRow = typeof projectBots.$inferSelect

export const BIND_CODE_TTL_MS = 15 * 60_000
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

/** The sealed OA secrets' AAD: a blob copied onto another project or field does not open. */
export type SealedField = 'secret' | 'token' | 'tg_token' | 'tg_secret'
export const projectBotAad = (projectId: string, field: SealedField) => `project_bot:${projectId}:${field}`

export async function botRow(db: Conn, projectId: string): Promise<BotRow | null> {
  const [row] = await db.select().from(projectBots).where(eq(projectBots.projectId, projectId))
  return row ?? null
}

type ProjectInfo = { id: string; name: string; status: string; noAi: boolean }
async function projectInfo(db: Conn, projectId: string): Promise<ProjectInfo | null> {
  const [p] = await db.select({ id: projects.id, name: projects.name, status: projects.status, noAi: projects.noAi }).from(projects).where(eq(projects.id, projectId))
  return p ?? null
}

/** The name people see: the display name, else the project's. */
export const botName = (row: Pick<BotRow, 'displayName'> | null, projectName: string) => row?.displayName?.trim() || projectName

export const avatarUrl = (row: { projectId: string; avatar: unknown; avatarVersion: number } | null) =>
  row?.avatar ? `/projects/${row.projectId}/bot/avatar?v=${row.avatarVersion}` : null

/** Which of the bot's ways in are on: the bot on and the project active (each channel on top). */
export type BotActive = {
  projectId: string
  name: string
  projectName: string
  greeting: string | null
  web: boolean
  lineGroups: boolean
  lineOa: boolean
  telegramGroups: boolean
  telegramBot: boolean
}

/** The project's bot when it answers (on, the project active); null otherwise. "Do not send to AI" is the secretary's to refuse. */
export async function activeBot(db: Conn, projectId: string): Promise<BotActive | null> {
  const [r] = await db
    .select({ bot: projectBots, name: projects.name, status: projects.status })
    .from(projectBots)
    .innerJoin(projects, eq(projects.id, projectBots.projectId))
    .where(eq(projectBots.projectId, projectId))
  if (!r || !r.bot.enabled || r.status !== 'active') return null
  return {
    projectId,
    name: botName(r.bot, r.name),
    projectName: r.name,
    greeting: r.bot.greeting,
    web: r.bot.web,
    lineGroups: r.bot.lineGroups,
    lineOa: r.bot.lineOa,
    telegramGroups: r.bot.telegramGroups,
    telegramBot: r.bot.telegramBot,
  }
}

/** A member of the project (or an admin): only they talk to its bot. */
export const mayTalkToBot = (db: Conn, me: Me, projectId: string) => (me.isStaff ? canSeeProject(db, me, projectId) : Promise.resolve(false))

/** The webhook URL of a project's own OA, to paste in LINE Developers. */
export const oaWebhookUrl = (config: Config, key: string) => `${config.portalUrl}/api/webhooks/line/projects/${key}`
/** The webhook URL of a project's own Telegram bot (Yoda registers it with `setWebhook`). */
export const tgWebhookUrl = (config: Config, key: string) => `${config.portalUrl}/api/webhooks/telegram/projects/${key}`

function groupView(g: typeof projectBotGroups.$inferSelect, by: string | null): ProjectBotGroup {
  return { groupId: g.groupId, channel: g.channel as ProjectBotGroup['channel'], kind: g.kind as ProjectBotGroup['kind'], name: g.name, boundBy: by, boundAt: g.boundAt.toISOString() }
}

export async function boundGroups(db: Conn, projectId: string): Promise<ProjectBotGroup[]> {
  const rows = await db
    .select({ g: projectBotGroups, by: people.displayName })
    .from(projectBotGroups)
    .leftJoin(people, eq(people.id, projectBotGroups.boundBy))
    .where(eq(projectBotGroups.projectId, projectId))
    .orderBy(asc(projectBotGroups.boundAt))
  return rows.map((r) => groupView(r.g, r.by))
}

export type BotDeps = { db: Db; config: Config; settings?: SettingsStore; fetch?: typeof fetch; now?: () => Date }

/** A sealed OA field, opened; `unreadable` when the master key no longer opens it. */
function openField(deps: Pick<BotDeps, 'settings'>, projectId: string, field: SealedField, blob: Buffer | null, keyId: string | null): { value: string | null; unreadable: boolean } {
  if (!blob || !keyId) return { value: null, unreadable: false }
  const value = deps.settings?.open(projectBotAad(projectId, field), blob, keyId) ?? null
  return { value, unreadable: value === null }
}

/** The OA's credentials, opened (null without both, or when they do not open). */
export function oaCredentials(deps: Pick<BotDeps, 'settings'>, row: BotRow): { secret: string; token: string } | null {
  const secret = openField(deps, row.projectId, 'secret', row.oaSecretBlob, row.oaSecretKeyId).value
  const token = openField(deps, row.projectId, 'token', row.oaTokenBlob, row.oaTokenKeyId).value
  return secret && token ? { secret, token } : null
}

/** The main config with the project's OA credentials in place of the main LINE account's (every LINE call then uses them). */
export function oaConfig(deps: Pick<BotDeps, 'config' | 'settings'>, row: BotRow): Config | null {
  const creds = oaCredentials(deps, row)
  return creds ? { ...deps.config, lineChannelSecret: creds.secret, lineChannelAccessToken: creds.token } : null
}

/** The own Telegram bot's token and webhook secret, opened (null without both, or when they do not open). */
export function tgCredentials(deps: Pick<BotDeps, 'settings'>, row: BotRow): { token: string; secret: string } | null {
  const token = openField(deps, row.projectId, 'tg_token', row.tgTokenBlob, row.tgTokenKeyId).value
  const secret = openField(deps, row.projectId, 'tg_secret', row.tgSecretBlob, row.tgSecretKeyId).value
  return token && secret ? { token, secret } : null
}

/** The main config with the project's own Telegram bot in place of the main one (every Telegram call then uses it). */
export function tgConfig(deps: Pick<BotDeps, 'config' | 'settings'>, row: BotRow): Config | null {
  const creds = tgCredentials(deps, row)
  if (!creds || !row.tgUsername) return null
  return { ...deps.config, telegramBotToken: creds.token, telegramBotUsername: row.tgUsername, telegramWebhookSecret: creds.secret, telegramDeliveryMode: 'webhook' }
}

/** The deps of a project's own account (LINE OA or Telegram bot); null when its credentials are gone. */
export function ownAccountConfig(deps: Pick<BotDeps, 'config' | 'settings'>, row: BotRow, channel: 'line' | 'telegram'): Config | null {
  return channel === 'telegram' ? tgConfig(deps, row) : oaConfig(deps, row)
}

/** `GET /projects/:id/bot`. Members (and admins) only; the OA part only for its managers. */
export async function projectBotView(deps: BotDeps, me: Me, projectId: string): Promise<ProjectBotView> {
  const { db } = deps
  const p = await projectInfo(db, projectId)
  if (!p || !me.isStaff || !(await canSeeProject(db, me, projectId))) throw notFound()
  const row = await botRow(db, projectId)
  const canManage = (await canManageProject(db, me, projectId)) && p.status === 'active'
  const enabled = row?.enabled ?? false
  const secret = row ? openField(deps, projectId, 'secret', row.oaSecretBlob, row.oaSecretKeyId) : null
  const token = row ? openField(deps, projectId, 'token', row.oaTokenBlob, row.oaTokenKeyId) : null
  const tgToken = row ? openField(deps, projectId, 'tg_token', row.tgTokenBlob, row.tgTokenKeyId) : null
  const tgSecret = row ? openField(deps, projectId, 'tg_secret', row.tgSecretBlob, row.tgSecretKeyId) : null
  return {
    projectId,
    projectName: p.name,
    enabled,
    name: botName(row, p.name),
    displayName: row?.displayName ?? null,
    greeting: row?.greeting ?? null,
    avatarUrl: avatarUrl(row),
    channels: {
      web: row?.web ?? true,
      lineGroups: row?.lineGroups ?? true,
      lineOa: row?.lineOa ?? false,
      telegramGroups: row?.telegramGroups ?? true,
      telegramBot: row?.telegramBot ?? false,
    },
    noAi: p.noAi,
    archived: p.status !== 'active',
    canChat: enabled && (row?.web ?? true) && p.status === 'active',
    canManage,
    canSetCredentials: canManage && me.isAdmin,
    lineAvailable: lineConfigured(deps.config) && deps.config.lineChatEnabled === true,
    telegramAvailable: telegramConfigured(deps.config) && deps.config.telegramChatEnabled === true,
    telegramUsername: deps.config.telegramBotUsername ?? null,
    groups: await boundGroups(db, projectId),
    oa: canManage
      ? {
          enabled: row?.lineOa ?? false,
          secretSet: !!row?.oaSecretBlob,
          tokenSet: !!row?.oaTokenBlob,
          webhookUrl: row?.oaWebhookKey ? oaWebhookUrl(deps.config, row.oaWebhookKey) : null,
          basicId: row?.oaBasicId ?? null,
          displayName: row?.oaDisplayName ?? null,
          checkedAt: row?.oaCheckedAt?.toISOString() ?? null,
          checkResult: row?.oaCheckResult ?? null,
          unreadable: !!(secret?.unreadable || token?.unreadable),
        }
      : null,
    telegram: canManage
      ? {
          enabled: row?.telegramBot ?? false,
          tokenSet: !!row?.tgTokenBlob,
          username: row?.tgUsername ?? null,
          name: row?.tgName ?? null,
          checkedAt: row?.tgCheckedAt?.toISOString() ?? null,
          checkResult: row?.tgCheckResult ?? null,
          unreadable: !!(tgToken?.unreadable || tgSecret?.unreadable),
        }
      : null,
  }
}

/** The settings recorded on the timeline and in the audit: never a credential or the avatar's bytes. */
function settingsOf(row: BotRow | null) {
  return {
    enabled: row?.enabled ?? false,
    displayName: row?.displayName ?? null,
    greeting: row?.greeting ?? null,
    web: row?.web ?? true,
    lineGroups: row?.lineGroups ?? true,
    lineOa: row?.lineOa ?? false,
    telegramGroups: row?.telegramGroups ?? true,
    telegramBot: row?.telegramBot ?? false,
  }
}

/** The row, created with the defaults (and a webhook key) on first change. Locks the project first. */
async function ensureRow(ctx: WorkCtx, me: Me, projectId: string): Promise<BotRow> {
  await lockProject(ctx.tx, projectId)
  if (!(await canManageProject(ctx.tx, me, projectId))) throw forbidden()
  const existing = await botRow(ctx.tx, projectId)
  if (existing) return existing
  const [row] = await ctx.tx.insert(projectBots).values({ projectId, oaWebhookKey: randomBytes(18).toString('base64url'), tgWebhookKey: randomBytes(18).toString('base64url'), updatedBy: me.id }).returning()
  return row!
}

/**
 * `PUT /projects/:id/bot` (its PM or an admin): the settings; the change goes on the project's timeline (before and
 * after). Returns whether anything changed.
 */
export async function updateBot(ctx: WorkCtx, me: Me, projectId: string, patch: ProjectBotSettings): Promise<{ before: ReturnType<typeof settingsOf>; after: ReturnType<typeof settingsOf> } | null> {
  const row = await ensureRow(ctx, me, projectId)
  const before = settingsOf(row)
  const set: Partial<typeof projectBots.$inferInsert> = {}
  if (patch.enabled !== undefined) set.enabled = patch.enabled
  if (patch.displayName !== undefined) set.displayName = patch.displayName || null
  if (patch.greeting !== undefined) set.greeting = patch.greeting || null
  if (patch.web !== undefined) set.web = patch.web
  if (patch.lineGroups !== undefined) set.lineGroups = patch.lineGroups
  if (patch.lineOa !== undefined) set.lineOa = patch.lineOa
  if (patch.telegramGroups !== undefined) set.telegramGroups = patch.telegramGroups
  if (patch.telegramBot !== undefined) set.telegramBot = patch.telegramBot
  const after = { ...before, ...set }
  if (JSON.stringify(before) === JSON.stringify(after)) return null
  await ctx.tx.update(projectBots).set({ ...set, updatedAt: new Date(), updatedBy: me.id }).where(eq(projectBots.projectId, projectId))
  await recordEvent(ctx, { type: 'project.bot_changed', projectId, workItemId: null, taskId: null, payload: { before, after } })
  return { before, after }
}

const MAGIC: Record<string, (b: Buffer) => boolean> = {
  'image/png': (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/webp': (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
}

/** `PUT /projects/:id/bot/avatar` (null clears it): the image must be what it says it is, and small. */
export async function setAvatar(ctx: WorkCtx, me: Me, projectId: string, image: { contentType: string; data: Buffer } | null): Promise<void> {
  if (image) {
    if (image.data.length === 0 || image.data.length > PROJECT_BOT_AVATAR_MAX) throw new HttpError(422, { error: 'bad_request', reason: 'avatar_too_large' })
    if (!MAGIC[image.contentType]?.(image.data)) throw new HttpError(422, { error: 'bad_request', reason: 'avatar_type' })
  }
  const row = await ensureRow(ctx, me, projectId)
  await ctx.tx
    .update(projectBots)
    .set({ avatar: image?.data ?? null, avatarType: image?.contentType ?? null, avatarVersion: row.avatarVersion + 1, updatedAt: new Date(), updatedBy: me.id })
    .where(eq(projectBots.projectId, projectId))
  await recordEvent(ctx, { type: 'project.bot_changed', projectId, workItemId: null, taskId: null, payload: { avatar: image ? 'set' : 'cleared' } })
}

/** The avatar for members (and admins); null when there is none. */
export async function getAvatar(db: Conn, me: Me, projectId: string): Promise<{ type: string; data: Buffer } | null> {
  if (!me.isStaff || !(await canSeeProject(db, me, projectId))) throw notFound()
  const [r] = await db.select({ avatar: projectBots.avatar, type: projectBots.avatarType }).from(projectBots).where(eq(projectBots.projectId, projectId))
  return r?.avatar && r.type ? { type: r.type, data: r.avatar } : null
}

/** What LINE says about an OA's access token: its bot user id, basic id and name; or a short failure code. */
export async function checkOaToken(deps: Pick<BotDeps, 'config' | 'fetch'>, token: string): Promise<{ ok: true; userId: string; basicId: string | null; displayName: string | null } | { ok: false; code: string }> {
  let res: Response
  try {
    res = await (deps.fetch ?? fetch)(`${deps.config.lineApiUrl}/v2/bot/info`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) })
  } catch {
    return { ok: false, code: 'unreachable' }
  }
  if (res.status === 401 || res.status === 403) return { ok: false, code: 'auth_rejected' }
  if (!res.ok) return { ok: false, code: `line_${res.status}` }
  const info = (await res.json().catch(() => null)) as { userId?: unknown; basicId?: unknown; displayName?: unknown } | null
  if (typeof info?.userId !== 'string') return { ok: false, code: 'bad_response' }
  const s = (v: unknown) => (typeof v === 'string' ? v.slice(0, 100) : null)
  return { ok: true, userId: info.userId, basicId: s(info.basicId), displayName: s(info.displayName) }
}

/**
 * `PUT /projects/:id/bot/line-oa` (its PM or an admin, a recent sign-in, checked by the route): seals the OA's channel
 * secret and access token (null clears one), then checks the token with LINE when there is one. The timeline gets
 * what changed (set / cleared), never a value.
 */
export async function setOaCredentials(
  ctx: WorkCtx,
  deps: BotDeps,
  me: Me,
  projectId: string,
  input: { channelSecret?: string | null; channelAccessToken?: string | null },
): Promise<{ secret: 'set' | 'cleared' | 'kept'; token: 'set' | 'cleared' | 'kept' }> {
  // Admins only (PR #152 review): whoever holds an OA's channel secret can sign its webhook events.
  if (!me.isAdmin) throw forbidden()
  await ensureRow(ctx, me, projectId)
  const seal = (field: 'secret' | 'token', value: string) => {
    const sealed = deps.settings?.seal(projectBotAad(projectId, field), value)
    if (!sealed) throw new HttpError(503, { error: 'secrets_unavailable' })
    return sealed
  }
  const set: Partial<typeof projectBots.$inferInsert> = { updatedAt: new Date(), updatedBy: me.id }
  const what = { secret: 'kept' as 'set' | 'cleared' | 'kept', token: 'kept' as 'set' | 'cleared' | 'kept' }
  if (input.channelSecret !== undefined) {
    const s = input.channelSecret ? seal('secret', input.channelSecret) : null
    Object.assign(set, { oaSecretBlob: s?.blob ?? null, oaSecretKeyId: s?.keyId ?? null })
    what.secret = s ? 'set' : 'cleared'
  }
  if (input.channelAccessToken !== undefined) {
    const s = input.channelAccessToken ? seal('token', input.channelAccessToken) : null
    Object.assign(set, { oaTokenBlob: s?.blob ?? null, oaTokenKeyId: s?.keyId ?? null })
    what.token = s ? 'set' : 'cleared'
    if (input.channelAccessToken) {
      const check = await checkOaToken(deps, input.channelAccessToken)
      Object.assign(
        set,
        check.ok
          ? { oaBotUserId: check.userId, oaBasicId: check.basicId, oaDisplayName: check.displayName, oaCheckedAt: new Date(), oaCheckResult: 'ok' }
          : { oaCheckedAt: new Date(), oaCheckResult: check.code },
      )
    } else Object.assign(set, { oaBotUserId: null, oaBasicId: null, oaDisplayName: null, oaCheckedAt: null, oaCheckResult: null })
  }
  await ctx.tx.update(projectBots).set(set).where(eq(projectBots.projectId, projectId))
  await recordEvent(ctx, { type: 'project.bot_oa_changed', projectId, workItemId: null, taskId: null, payload: what })
  return what
}

// --- A project's own Telegram bot -------------------------------------------------------------------------------

/** The update kinds a project's own bot gets (as the main bot's). */
const TG_UPDATES = ['message', 'my_chat_member', 'callback_query']

type TgResult<T> = { ok: true; result: T } | { ok: false; code: string }

/** One Bot API call with a token not yet stored: a short failure code, never the token. */
async function tgCall<T>(deps: Pick<BotDeps, 'config' | 'fetch'>, token: string, method: string, body: unknown): Promise<TgResult<T>> {
  let res: Response
  try {
    res = await (deps.fetch ?? fetch)(`${deps.config.telegramApiUrl}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    })
  } catch {
    return { ok: false, code: 'unreachable' }
  }
  if (res.status === 401 || res.status === 404) return { ok: false, code: 'auth_rejected' }
  const b = (await res.json().catch(() => null)) as { ok?: unknown; result?: T } | null
  if (!res.ok || b?.ok !== true) return { ok: false, code: `telegram_${res.status}` }
  return { ok: true, result: b.result as T }
}

/** `getMe`: the bot's id, @username and name; or a short failure code. */
export async function checkTelegramToken(deps: Pick<BotDeps, 'config' | 'fetch'>, token: string): Promise<{ ok: true; id: string; username: string; name: string | null } | { ok: false; code: string }> {
  const r = await tgCall<{ id?: unknown; username?: unknown; first_name?: unknown; is_bot?: unknown }>(deps, token, 'getMe', {})
  if (!r.ok) return r
  if (typeof r.result?.id !== 'number' || typeof r.result.username !== 'string' || r.result.is_bot !== true) return { ok: false, code: 'bad_response' }
  return { ok: true, id: String(r.result.id), username: r.result.username, name: typeof r.result.first_name === 'string' ? r.result.first_name.slice(0, 100) : null }
}

/** `setWebhook` to the project's URL with its secret token; a short failure code when Telegram refuses (an http URL, ...). */
async function registerTgWebhook(deps: Pick<BotDeps, 'config' | 'fetch'>, token: string, key: string, secret: string): Promise<'ok' | string> {
  const r = await tgCall<boolean>(deps, token, 'setWebhook', { url: tgWebhookUrl(deps.config, key), secret_token: secret, allowed_updates: TG_UPDATES, drop_pending_updates: true })
  return r.ok ? 'ok' : r.code === 'auth_rejected' ? 'auth_rejected' : 'webhook_failed'
}

/** Two stored blobs (or none) are the same. */
const sameBlob = (a: Buffer | null, b: Buffer | null): boolean => (a === null || b === null ? a === b : a.equals(b))

/** A bot's id: the part of its token before the colon (Telegram's own format). */
const tgBotIdOf = (token: string | null | undefined): string | null => (token && /^\d+:/.test(token) ? token.slice(0, token.indexOf(':')) : null)

/** Runs `fn` in one transaction (the route's `runWork`, with its actor). */
export type InWork = <T>(fn: (ctx: WorkCtx) => Promise<T>) => Promise<T>

/**
 * `PUT /projects/:id/bot/telegram` (an admin, a recent sign-in: checked by the route): checks the token (`getMe`),
 * refuses the main Yoda bot and a bot another project already uses, registers the webhook with a new secret
 * (`setWebhook`) and seals both. Null clears it (the webhook removed, best effort). Telegram is called outside the
 * project lock (PR #152 review): the lock is held only to read the row and to write it. When the write fails after
 * `setWebhook`, the new webhook is taken down again (best effort), so Telegram never points at a secret Yoda lacks;
 * a bot replaced by another has its old webhook removed. The timeline says set / cleared, never a value.
 */
export async function setTelegramToken(
  deps: BotDeps,
  work: InWork,
  me: Me,
  projectId: string,
  token: string | null,
  onStored: (ctx: WorkCtx, what: { token: 'set' | 'cleared'; result: string | null }) => Promise<void>,
): Promise<{ token: 'set' | 'cleared'; result: string | null }> {
  // Admins only, as the LINE OA's credentials.
  if (!me.isAdmin) throw forbidden()
  const row = await work((ctx) => ensureRow(ctx, me, projectId))
  const before = tgCredentials(deps, row)
  if (!token) {
    const what = { token: 'cleared' as const, result: null }
    await work(async (ctx) => {
      await ensureRow(ctx, me, projectId)
      await ctx.tx
        .update(projectBots)
        .set({ tgTokenBlob: null, tgTokenKeyId: null, tgSecretBlob: null, tgSecretKeyId: null, tgBotId: null, tgUsername: null, tgName: null, tgCheckedAt: null, tgCheckResult: null, updatedAt: deps.now?.() ?? new Date(), updatedBy: me.id })
        .where(eq(projectBots.projectId, projectId))
      await recordEvent(ctx, { type: 'project.bot_oa_changed', projectId, workItemId: null, taskId: null, payload: { telegram: 'cleared' } })
      await onStored(ctx, what)
    })
    if (before) await tgCall(deps, before.token, 'deleteWebhook', {})
    return what
  }
  const check = await checkTelegramToken(deps, token)
  // A token Telegram does not take is not stored (nothing could use it).
  if (!check.ok) throw new HttpError(422, { error: 'bad_request', reason: `telegram_${check.code}` })
  // The main Yoda bot is never a project's own bot: its webhook (and every person's chat) would move to the project.
  if (check.id === tgBotIdOf(deps.config.telegramBotToken)) throw new HttpError(422, { error: 'bad_request', reason: 'telegram_main_bot' })
  const taken = async (db: Conn) =>
    (await db.select({ projectId: projectBots.projectId }).from(projectBots).where(eq(projectBots.tgBotId, check.id))).some((r) => r.projectId !== projectId)
  // One project per bot: a second project's setWebhook would take the first one's webhook away.
  if (await taken(deps.db)) throw new HttpError(422, { error: 'bad_request', reason: 'telegram_in_use' })
  const secret = randomBytes(24).toString('base64url')
  const t = deps.settings?.seal(projectBotAad(projectId, 'tg_token'), token)
  const s = deps.settings?.seal(projectBotAad(projectId, 'tg_secret'), secret)
  if (!t || !s) throw new HttpError(503, { error: 'secrets_unavailable' })
  const key = row.tgWebhookKey ?? randomBytes(18).toString('base64url')
  const result = await registerTgWebhook(deps, token, key, secret)
  const what = { token: 'set' as const, result }
  try {
    await work(async (ctx) => {
      const now = await ensureRow(ctx, me, projectId)
      // Changed meanwhile (another save or a clear since this one read the row): Telegram may hold the other secret.
      if (!sameBlob(now.tgSecretBlob, row.tgSecretBlob) || !sameBlob(now.tgTokenBlob, row.tgTokenBlob) || (now.tgWebhookKey && now.tgWebhookKey !== key)) {
        throw new HttpError(409, { error: 'invalid_state', reason: 'changed_meanwhile' })
      }
      if (await taken(ctx.tx)) throw new HttpError(422, { error: 'bad_request', reason: 'telegram_in_use' })
      await ctx.tx
        .update(projectBots)
        .set({
          tgWebhookKey: key,
          tgTokenBlob: t.blob,
          tgTokenKeyId: t.keyId,
          tgSecretBlob: s.blob,
          tgSecretKeyId: s.keyId,
          tgBotId: check.id,
          tgUsername: check.username,
          tgName: check.name,
          tgCheckedAt: deps.now?.() ?? new Date(),
          tgCheckResult: result,
          updatedAt: deps.now?.() ?? new Date(),
          updatedBy: me.id,
        })
        .where(eq(projectBots.projectId, projectId))
      await recordEvent(ctx, { type: 'project.bot_oa_changed', projectId, workItemId: null, taskId: null, payload: { telegram: 'set' } })
      await onStored(ctx, what)
    })
  } catch (err) {
    // Not stored: Telegram must not keep a webhook with a secret Yoda does not have. When the row as stored now holds
    // this same bot (it was there before, or another save stored it meanwhile), its webhook is registered again with
    // the stored secret; otherwise the webhook is removed.
    if (result === 'ok') {
      const cur = await botRow(deps.db, projectId)
      const stored = cur ? tgCredentials(deps, cur) : null
      if (stored && cur?.tgWebhookKey && tgBotIdOf(stored.token) === check.id) await registerTgWebhook(deps, stored.token, cur.tgWebhookKey, stored.secret)
      else await tgCall(deps, token, 'deleteWebhook', {})
    }
    if (isUniqueViolation(err, 'project_bots_tg_bot_id_unique')) throw new HttpError(422, { error: 'bad_request', reason: 'telegram_in_use' })
    throw err
  }
  // Another bot replaced: its webhook is no longer Yoda's to receive.
  if (before && tgBotIdOf(before.token) !== check.id) await tgCall(deps, before.token, 'deleteWebhook', {})
  return what
}

/**
 * `POST /projects/:id/bot/telegram/check`: registers the webhook again with the stored token (after the portal URL
 * changed, say). Telegram is called outside the project lock; the result is written (and audited by `onStored`) after.
 */
export async function recheckTelegram(deps: BotDeps, work: InWork, me: Me, projectId: string, onStored: (ctx: WorkCtx, result: string) => Promise<void>): Promise<string> {
  const row = await work((ctx) => ensureRow(ctx, me, projectId))
  const creds = tgCredentials(deps, row)
  if (!creds || !row.tgWebhookKey) throw new HttpError(422, { error: 'bad_request', reason: 'telegram_not_set' })
  const check = await checkTelegramToken(deps, creds.token)
  const result = check.ok ? await registerTgWebhook(deps, creds.token, row.tgWebhookKey, creds.secret) : check.code
  await work(async (ctx) => {
    const now = await ensureRow(ctx, me, projectId)
    // The token changed meanwhile: that save's own result stands.
    if (now.tgTokenBlob === null || !now.tgTokenBlob.equals(row.tgTokenBlob!)) return
    await ctx.tx
      .update(projectBots)
      .set({ tgCheckedAt: deps.now?.() ?? new Date(), tgCheckResult: result, ...(check.ok ? { tgUsername: check.username, tgName: check.name } : {}) })
      .where(eq(projectBots.projectId, projectId))
    await onStored(ctx, result)
  })
  return result
}

/** The project bot whose own Telegram bot this webhook key is; null otherwise. */
export async function botByTelegramKey(db: Conn, key: string): Promise<BotRow | null> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(key)) return null
  const [row] = await db.select().from(projectBots).where(eq(projectBots.tgWebhookKey, key))
  return row ?? null
}

// --- Groups (LINE and Telegram) ----------------------------------------------------------------------------------

function randomCode(): string {
  let s = ''
  for (let i = 0; i < 8; i++) s += ALPHABET[randomInt(ALPHABET.length)]
  return `BIND-${s}`
}

/** `POST /projects/:id/bot/bind-code` (its PM or an admin): a one-time code to type in the LINE group, 15 minutes. */
export async function createBindCode(ctx: WorkCtx, me: Me, projectId: string, now = new Date()): Promise<ProjectBotBindCode> {
  await ensureRow(ctx, me, projectId)
  const expiresAt = new Date(now.getTime() + BIND_CODE_TTL_MS)
  // One live code per project and person: an earlier one stops working. Used and expired codes (anyone's) go too.
  await ctx.tx.delete(projectBotBindCodes).where(and(eq(projectBotBindCodes.projectId, projectId), eq(projectBotBindCodes.createdBy, me.id)))
  await pruneBindCodes(ctx.tx, now)
  for (;;) {
    const [row] = await ctx.tx.insert(projectBotBindCodes).values({ code: randomCode(), projectId, createdBy: me.id, expiresAt }).onConflictDoNothing().returning()
    if (row) return { code: row.code, expiresAt: expiresAt.toISOString() }
  }
}

/** Deletes used and expired bind codes (PR #152 review): nothing of them is needed once they cannot bind. */
export async function pruneBindCodes(tx: Tx, now = new Date()): Promise<void> {
  await tx.delete(projectBotBindCodes).where(or(isNotNull(projectBotBindCodes.usedAt), lte(projectBotBindCodes.expiresAt, now)))
}

/** A bind code typed in a group: its project and who made it, used up (deleted); null when it is not a live code. */
export async function consumeBindCode(tx: Tx, code: string, now = new Date()): Promise<{ projectId: string; createdBy: string } | null> {
  await pruneBindCodes(tx, now)
  const [row] = await tx.delete(projectBotBindCodes).where(and(eq(projectBotBindCodes.code, code.trim().toUpperCase()), gt(projectBotBindCodes.expiresAt, now))).returning()
  return row ? { projectId: row.projectId, createdBy: row.createdBy } : null
}

/** The project a LINE group (main Yoda account) is bound to, or null. */
export async function groupProject(db: Conn, groupId: string): Promise<string | null> {
  const [r] = await db.select({ projectId: projectBotGroups.projectId }).from(projectBotGroups).where(eq(projectBotGroups.groupId, groupId))
  return r?.projectId ?? null
}

/** Binds a group to the project (a group moves when it was bound to another one: both timelines say so). */
export async function bindGroup(
  ctx: WorkCtx,
  projectId: string,
  group: { id: string; kind: 'group' | 'room'; name: string | null; channel?: 'line' | 'telegram' },
  by: Me,
  via: 'command' | 'code',
): Promise<'bound' | 'already' | 'elsewhere'> {
  const [old] = await ctx.tx.select().from(projectBotGroups).where(eq(projectBotGroups.groupId, group.id)).for('update')
  if (old?.projectId === projectId) return 'already'
  // A group bound to another project moves only for someone who also manages that one (PR #152 review); anyone else
  // has its PM /unbind it first, so a PM cannot take another project's group away.
  if (old && !(await canManageProject(ctx.tx, by, old.projectId))) return 'elsewhere'
  if (old) {
    await ctx.tx.delete(projectBotGroups).where(eq(projectBotGroups.groupId, group.id))
    await recordEvent(ctx, { type: 'project.bot_group_unbound', projectId: old.projectId, workItemId: null, taskId: null, payload: { groupId: group.id, via: 'moved' } })
  }
  await ctx.tx.insert(projectBotGroups).values({ groupId: group.id, projectId, channel: group.channel ?? 'line', kind: group.kind, name: group.name, boundBy: by.id })
  await recordEvent(ctx, { type: 'project.bot_group_bound', projectId, workItemId: null, taskId: null, payload: { groupId: group.id, via } })
  return 'bound'
}

/** Unbinds a group (`via`: who asked how); false when it was not bound. */
export async function unbindGroup(ctx: WorkCtx, groupId: string, via: 'command' | 'portal' | 'left', projectId?: string): Promise<string | null> {
  const [row] = await ctx.tx
    .delete(projectBotGroups)
    .where(and(eq(projectBotGroups.groupId, groupId), projectId ? eq(projectBotGroups.projectId, projectId) : undefined))
    .returning()
  if (!row) return null
  await recordEvent(ctx, { type: 'project.bot_group_unbound', projectId: row.projectId, workItemId: null, taskId: null, payload: { groupId, via } })
  return row.projectId
}

/** Projects whose name or alias the words match, among those `me` manages (the `/bind <project>` command). */
export async function managedProjectsNamed(db: Conn, me: Me, words: string): Promise<{ id: string; name: string }[]> {
  const q = words.trim().toLowerCase()
  if (!q) return []
  const rows = await db
    .select({ id: projects.id, name: projects.name, aliases: projects.aliases })
    .from(projects)
    .where(eq(projects.status, 'active'))
  const out: { id: string; name: string }[] = []
  for (const r of rows) {
    const names = [r.name, ...(r.aliases ?? [])].map((n) => n.trim().toLowerCase())
    if (!names.includes(q)) continue
    if (await canManageProject(db, me, r.id)) out.push({ id: r.id, name: r.name })
  }
  return out
}

// --- Conversations -------------------------------------------------------------------------------------------

/**
 * The person's open conversation with the project's bot, created on first use (titled with the bot's name). Callers
 * check the person may talk to it.
 */
export async function botConversation(db: Db, me: Me, projectId: string, title: string, group: string | null = null): Promise<string> {
  const find = async (c: Conn) =>
    (
      await c
        .select({ id: conversations.id })
        .from(conversations)
        .where(and(eq(conversations.ownerId, me.id), eq(conversations.botProjectId, projectId), groupIs(group), isNull(conversations.archivedAt)))
    )[0]?.id
  const found = await find(db)
  if (found) return found
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`bot-conversation:${me.id}:${projectId}:${group ?? ''}`}))`)
    const again = await find(tx)
    if (again) return again
    const [row] = await tx
      .insert(conversations)
      .values({ kind: 'personal', ownerId: me.id, title, titleAuto: false, focusProjectId: projectId, botProjectId: projectId, botGroup: group })
      .returning({ id: conversations.id })
    return row!.id
  })
}

/** Starts the person's conversation with the bot afresh (`/new` there, or "start over" on the web): the old one is archived. */
export async function restartBotConversation(db: Db, me: Me, projectId: string, title: string, group: string | null = null): Promise<string> {
  await db
    .update(conversations)
    .set({ archivedAt: new Date() })
    .where(and(eq(conversations.ownerId, me.id), eq(conversations.botProjectId, projectId), groupIs(group), isNull(conversations.archivedAt)))
  return botConversation(db, me, projectId, title, group)
}

/** The private bot conversation (null), or the one for that group's route key. */
const groupIs = (group: string | null) => (group ? eq(conversations.botGroup, group) : isNull(conversations.botGroup))

/** `GET /me/project-bots`: the bots of the person's projects that are on for the web, with their conversation. */
export async function myProjectBots(db: Db, me: Me): Promise<MyProjectBot[]> {
  if (!me.isStaff) return []
  const visible = me.isAdmin
    ? undefined
    : inArray(projectBots.projectId, db.select({ id: projectMembers.projectId }).from(projectMembers).where(eq(projectMembers.personId, me.id)))
  const rows = await db
    .select({ bot: projectBots, name: projects.name })
    .from(projectBots)
    .innerJoin(projects, eq(projects.id, projectBots.projectId))
    .where(and(eq(projectBots.enabled, true), eq(projectBots.web, true), eq(projects.status, 'active'), visible))
    .orderBy(asc(projects.name))
  if (!rows.length) return []
  // Admins see every bot, but only list those of projects they belong to or already talk to (not every project).
  const convs = await db
    .select({ id: conversations.id, projectId: conversations.botProjectId, lastMessageAt: conversations.lastMessageAt, lastRead: conversationReads.lastReadSeq })
    .from(conversations)
    .leftJoin(conversationReads, and(eq(conversationReads.conversationId, conversations.id), eq(conversationReads.personId, me.id)))
    .where(and(eq(conversations.ownerId, me.id), isNull(conversations.archivedAt), isNull(conversations.botGroup), inArray(conversations.botProjectId, rows.map((r) => r.bot.projectId))))
    .orderBy(desc(conversations.createdAt))
  const byProject = new Map(convs.map((c) => [c.projectId!, c]))
  const memberOf = me.isAdmin
    ? new Set((await db.select({ id: projectMembers.projectId }).from(projectMembers).where(eq(projectMembers.personId, me.id))).map((r) => r.id))
    : null
  const out: MyProjectBot[] = []
  for (const r of rows) {
    const c = byProject.get(r.bot.projectId)
    if (memberOf && !memberOf.has(r.bot.projectId) && !c) continue
    let unread = 0
    if (c) {
      const [u] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(messages)
        .where(and(eq(messages.conversationId, c.id), sql`${messages.seq} > ${c.lastRead ?? 0}`, sql`${messages.authorId} is distinct from ${me.id}`))
      unread = u?.n ?? 0
    }
    out.push({
      projectId: r.bot.projectId,
      projectName: r.name,
      name: botName(r.bot, r.name),
      avatarUrl: avatarUrl(r.bot),
      greeting: r.bot.greeting,
      conversationId: c?.id ?? null,
      lastMessageAt: c?.lastMessageAt?.toISOString() ?? null,
      unread,
    })
  }
  return out
}

/** Other project bots the person can use (the bot points there when asked about another project). */
export async function otherBots(db: Conn, me: Me, projectId: string): Promise<string[]> {
  const rows = await db
    .select({ bot: projectBots, name: projects.name })
    .from(projectBots)
    .innerJoin(projects, eq(projects.id, projectBots.projectId))
    .innerJoin(projectMembers, and(eq(projectMembers.projectId, projectBots.projectId), eq(projectMembers.personId, me.id)))
    .where(and(eq(projectBots.enabled, true), eq(projects.status, 'active'), eq(projects.noAi, false)))
    .orderBy(asc(projects.name))
  return rows.filter((r) => r.bot.projectId !== projectId).map((r) => `${botName(r.bot, r.name)} (project ${r.name})`)
}

// --- A project's own LINE OA -------------------------------------------------------------------------------------

/** The project bot whose OA webhook key this is, with its OA on; null otherwise. */
export async function botByWebhookKey(db: Conn, key: string): Promise<BotRow | null> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(key)) return null
  const [row] = await db.select().from(projectBots).where(eq(projectBots.oaWebhookKey, key))
  return row ?? null
}

/**
 * The person behind an account as the project's own LINE OA or Telegram bot sees it (PR #152 review, the trust model):
 * - LINE: only a link made through that OA (a LINK code typed to it). The main account's links never count: whoever
 *   holds the OA's channel secret can sign events for any user id, so a user id seen on the OA proves nothing until
 *   that person linked it there.
 * - Telegram: the OA's own link, else the main bot's. Telegram user ids are the same for every bot, and an update
 *   only reaches Yoda with the `secret_token` Yoda generated itself (never shown to anyone), so a bot token's holder
 *   cannot forge one.
 */
export async function oaPerson(db: Conn, projectId: string, externalId: string, channel: 'line' | 'telegram' = 'line'): Promise<string | null> {
  const [own] = await db
    .select({ personId: projectBotLinks.personId })
    .from(projectBotLinks)
    .where(and(eq(projectBotLinks.projectId, projectId), eq(projectBotLinks.channel, channel), eq(projectBotLinks.externalId, externalId)))
  const id = own ? own.personId : channel === 'line' ? null : ((await db
    .select({ personId: channelLinks.personId })
    .from(channelLinks)
    .where(and(eq(channelLinks.channel, channel), eq(channelLinks.externalId, externalId))))[0]?.personId ?? null)
  if (!id) return null
  // Never a person whose account is turned off in Admin → People (1.105.0 re-review R1).
  const [p] = await db.select({ off: people.accountDisabledAt }).from(people).where(eq(people.id, id))
  return p && !p.off ? id : null
}
