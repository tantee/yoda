import { z } from 'zod'

const uuid = z.string().uuid()

/**
 * Project bots (บอทโครงการ, 1.72.0): a dedicated assistant per project. It works only in its project (no project
 * detection, no switching) for the project's members, with each person's own rights, on the web (a project chat),
 * in LINE and Telegram groups bound to the project through the main Yoda account of that channel, and optionally
 * through the project's own LINE Official Account or its own Telegram bot.
 */

/** The greeting and display name limits. */
export const PROJECT_BOT_NAME_MAX = 60
export const PROJECT_BOT_GREETING_MAX = 500
/** The avatar image: PNG, JPEG or WebP, at most this many bytes. */
export const PROJECT_BOT_AVATAR_MAX = 256 * 1024
export const PROJECT_BOT_AVATAR_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const

/** A LINE or Telegram group bound to the project through the main Yoda account of that channel. */
export const ProjectBotGroup = z.object({
  /** The LINE group (or multi-person chat) id, or the Telegram chat id, shown shortened only. */
  groupId: z.string(),
  channel: z.enum(['line', 'telegram']),
  kind: z.enum(['group', 'room']),
  /** The group's name when the platform told us (LINE's group summary, Telegram's chat title), else null. */
  name: z.string().nullable(),
  boundBy: z.string().nullable(),
  boundAt: z.string(),
})
export type ProjectBotGroup = z.infer<typeof ProjectBotGroup>

/** The project's own LINE Official Account, as its managers see it: never the secret or the token. */
export const ProjectBotOa = z.object({
  enabled: z.boolean(),
  secretSet: z.boolean(),
  tokenSet: z.boolean(),
  /** The webhook URL to paste in LINE Developers (null until the public URL is known). */
  webhookUrl: z.string().nullable(),
  /** From LINE's bot info, after a successful check: the OA's basic id (`@abc1234`) and name. */
  basicId: z.string().nullable(),
  displayName: z.string().nullable(),
  /** When the credentials were last checked with LINE, and the result code (`ok`, `auth_rejected`, ...). */
  checkedAt: z.string().nullable(),
  checkResult: z.string().nullable(),
  /** A stored secret the master key no longer opens (re-enter it). */
  unreadable: z.boolean(),
})
export type ProjectBotOa = z.infer<typeof ProjectBotOa>

/**
 * The project's own Telegram bot, as its managers see it: never the token. Yoda registers the webhook itself
 * (`setWebhook` with a secret token it checks on every update), so there is no URL to copy.
 */
export const ProjectBotTelegram = z.object({
  enabled: z.boolean(),
  tokenSet: z.boolean(),
  /** From `getMe`: the bot's @username (without @) and name. */
  username: z.string().nullable(),
  name: z.string().nullable(),
  /** When the token was last checked and the webhook registered, and the result (`ok`, `auth_rejected`, `webhook_failed`, ...). */
  checkedAt: z.string().nullable(),
  checkResult: z.string().nullable(),
  /** The stored token the master key no longer opens (enter it again). */
  unreadable: z.boolean(),
})
export type ProjectBotTelegram = z.infer<typeof ProjectBotTelegram>

/** `GET /projects/:id/bot`: the project bot as a member sees it; `settings` only for its PMs and admins. */
export const ProjectBotView = z.object({
  projectId: uuid,
  projectName: z.string(),
  enabled: z.boolean(),
  /** The name people see: the display name, else the project's name. */
  name: z.string(),
  displayName: z.string().nullable(),
  greeting: z.string().nullable(),
  /** `/projects/:id/bot/avatar?v=…` when an avatar is set, else null (the portal shows the name's initials). */
  avatarUrl: z.string().nullable(),
  channels: z.object({ web: z.boolean(), lineGroups: z.boolean(), lineOa: z.boolean(), telegramGroups: z.boolean(), telegramBot: z.boolean() }),
  /** The project is marked "do not send to AI": the bot cannot answer anything. */
  noAi: z.boolean(),
  /** The project is archived: the bot does not answer. */
  archived: z.boolean(),
  /** The viewer may chat with it (a member or an admin, the bot on, the web channel on). */
  canChat: z.boolean(),
  /** The viewer may change the settings (the project's PM or an admin). */
  canManage: z.boolean(),
  /**
   * The viewer may set the project's own LINE OA and Telegram bot credentials: administrators only (PR #152 review;
   * a PM sees their status).
   */
  canSetCredentials: z.boolean(),
  /** LINE is set up for chat on the main Yoda account (groups can be bound). */
  lineAvailable: z.boolean(),
  /** Telegram is set up for chat on the main Yoda bot (groups can be bound), and that bot's @username. */
  telegramAvailable: z.boolean(),
  telegramUsername: z.string().nullable(),
  groups: z.array(ProjectBotGroup),
  oa: ProjectBotOa.nullable(),
  telegram: ProjectBotTelegram.nullable(),
})
export type ProjectBotView = z.infer<typeof ProjectBotView>

/** `PUT /projects/:id/bot` (PM or admin): the bot's settings (the avatar and the OA's credentials have their own calls). */
export const ProjectBotSettings = z
  .object({
    enabled: z.boolean(),
    displayName: z.string().trim().max(PROJECT_BOT_NAME_MAX).nullable(),
    greeting: z.string().trim().max(PROJECT_BOT_GREETING_MAX).nullable(),
    web: z.boolean(),
    lineGroups: z.boolean(),
    lineOa: z.boolean(),
    telegramGroups: z.boolean(),
    telegramBot: z.boolean(),
  })
  .partial()
  .strict()
export type ProjectBotSettings = z.infer<typeof ProjectBotSettings>

/** `PUT /projects/:id/bot/avatar`: the image, base64. */
export const ProjectBotAvatarInput = z.object({
  contentType: z.enum(PROJECT_BOT_AVATAR_TYPES),
  dataBase64: z.string().min(1).max(Math.ceil((PROJECT_BOT_AVATAR_MAX * 4) / 3) + 8),
})
export type ProjectBotAvatarInput = z.infer<typeof ProjectBotAvatarInput>

/**
 * `PUT /projects/:id/bot/line-oa` (PM or admin, a recent sign-in): the OA's channel secret and channel access
 * token. Write-only: never returned. `null` clears one.
 */
export const ProjectBotOaCredentials = z
  .object({
    channelSecret: z.string().trim().min(16).max(200).nullable(),
    channelAccessToken: z.string().trim().min(20).max(1000).nullable(),
  })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'at least one field is required' })
export type ProjectBotOaCredentials = z.infer<typeof ProjectBotOaCredentials>

/**
 * `PUT /projects/:id/bot/telegram` (PM or admin, a recent sign-in): the project's own bot's token from BotFather.
 * Write-only: never returned. `null` clears it (and removes the webhook).
 */
export const ProjectBotTelegramToken = z
  .object({ botToken: z.string().trim().regex(/^\d{3,20}:[A-Za-z0-9_-]{30,100}$/).nullable() })
  .strict()
export type ProjectBotTelegramToken = z.infer<typeof ProjectBotTelegramToken>

/** `POST /projects/:id/bot/bind-code`: a one-time code to type in a LINE or Telegram group with the Yoda account (15 minutes). */
export const ProjectBotBindCode = z.object({ code: z.string(), expiresAt: z.string() })
export type ProjectBotBindCode = z.infer<typeof ProjectBotBindCode>

/** `GET /me/project-bots`: the project bots this person can chat with on the web, and their conversation there. */
export const MyProjectBot = z.object({
  projectId: uuid,
  projectName: z.string(),
  name: z.string(),
  avatarUrl: z.string().nullable(),
  greeting: z.string().nullable(),
  conversationId: uuid.nullable(),
  lastMessageAt: z.string().nullable(),
  unread: z.number().int(),
})
export type MyProjectBot = z.infer<typeof MyProjectBot>

/** A bind code as typed in a LINE group: `BIND-XXXXXXXX`. */
export const BIND_CODE_RE = /^BIND-[A-HJ-NP-Z2-9]{8}$/
