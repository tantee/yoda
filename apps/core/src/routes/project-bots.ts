import { ProjectBotAvatarInput, ProjectBotOaCredentials, ProjectBotSettings, ProjectBotTelegramToken } from '@yoda/shared'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { HttpError, notFound, requireStaff } from '../auth/plugin.js'
import type { Tx } from '../db/client.js'
import { settingsAudit } from '../db/schema.js'
import { canManageProject, requireActiveProject } from '../projects/access.js'
import {
  activeBot,
  botConversation,
  createBindCode,
  getAvatar,
  mayTalkToBot,
  myProjectBots,
  projectBotView,
  restartBotConversation,
  setAvatar,
  recheckTelegram,
  setOaCredentials,
  setTelegramToken,
  unbindGroup,
  updateBot,
} from '../project-bots/service.js'
import { RateLimiter } from '../settings/rate-limit.js'
import { runWork, type WorkCtx } from '../work/context.js'
import { canSeeProject } from '../work/queries.js'
import { actorOf, recentlyAuthenticated } from './admin-settings.js'

const IdParams = z.object({ id: z.string().uuid() })
const GroupParams = z.object({ id: z.string().uuid(), groupId: z.string().min(1).max(100) })

/** A settings audit row in the change's transaction: who, from where, what (never a credential or image bytes). */
async function audit(tx: Tx, request: FastifyRequest, action: string, projectId: string, newValue: object): Promise<void> {
  const a = actorOf(request)
  await tx.insert(settingsAudit).values({ actorPerson: a.personId ?? null, actorLabel: a.label, source: a.source, ip: a.ip ?? null, requestId: a.requestId ?? null, action, key: `project:${projectId}`, newValue, result: 'ok' })
}

/**
 * Project bots (บอทโครงการ, 1.72.0). Members (and admins) read the bot and chat with it; its PM or an admin changes
 * it. Every change goes on the project's timeline and in the settings audit. The LINE OA's credentials are
 * write-only and need a recent sign-in, as secrets do in System settings.
 */
export function projectBotRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  const writeLimit = new RateLimiter([{ max: 30, windowMs: 60_000 }])
  const limit = (request: FastifyRequest) => {
    const r = writeLimit.take(request.me.id)
    if (!r.ok) throw new HttpError(429, { error: 'rate_limited', retryAfter: r.retryAfter })
  }
  const view = (request: FastifyRequest, id: string) => projectBotView(app.deps, request.me, id)
  /** The project's own LINE OA and Telegram bot credentials: admins only (PR #152 review). */
  const adminOnly = (request: FastifyRequest) => {
    if (!request.me.isAdmin) throw new HttpError(403, { error: 'forbidden', reason: 'admin_only' })
  }
  const work = (request: FastifyRequest) => <T>(fn: (ctx: WorkCtx) => Promise<T>) => runWork(app.deps, { id: request.me.id, kind: 'person' }, fn)
  const manager = async (request: FastifyRequest, id: string) => {
    if (!(await canSeeProject(db(), request.me, id))) throw notFound()
    if (!(await canManageProject(db(), request.me, id))) throw new HttpError(403, { error: 'forbidden' })
    await requireActiveProject(db(), id)
  }

  app.get('/projects/:id/bot', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return view(request, id)
  })

  app.put('/projects/:id/bot', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const patch = ProjectBotSettings.parse(request.body ?? {})
    await manager(request, id)
    limit(request)
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      const changed = await updateBot(ctx, me, id, patch)
      if (changed) await audit(ctx.tx, request, 'project_bot.changed', id, changed)
    })
    return view(request, id)
  })

  app.get('/projects/:id/bot/avatar', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const img = await getAvatar(db(), request.me, id)
    if (!img) throw notFound()
    return reply
      .header('content-type', img.type)
      .header('cache-control', 'private, max-age=86400')
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'")
      .send(img.data)
  })

  app.put('/projects/:id/bot/avatar', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const input = ProjectBotAvatarInput.parse(request.body)
    await manager(request, id)
    limit(request)
    const data = Buffer.from(input.dataBase64, 'base64')
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      await setAvatar(ctx, me, id, { contentType: input.contentType, data })
      await audit(ctx.tx, request, 'project_bot.avatar', id, { avatar: 'set', bytes: data.length })
    })
    return view(request, id)
  })

  app.delete('/projects/:id/bot/avatar', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await manager(request, id)
    limit(request)
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      await setAvatar(ctx, me, id, null)
      await audit(ctx.tx, request, 'project_bot.avatar', id, { avatar: 'cleared' })
    })
    return view(request, id)
  })

  /** The OA's channel secret and access token: write-only, a recent sign-in, checked with LINE when a token comes in. */
  app.put('/projects/:id/bot/line-oa', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const input = ProjectBotOaCredentials.parse(request.body)
    await manager(request, id)
    // Admins only (PR #152 review): the channel secret signs the OA's webhook events.
    adminOnly(request)
    limit(request)
    if (!recentlyAuthenticated(request)) throw new HttpError(401, { error: 'reauth_required' })
    if (!app.deps.settings) throw new HttpError(503, { error: 'secrets_unavailable' })
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      const what = await setOaCredentials(ctx, app.deps, me, id, input)
      await audit(ctx.tx, request, 'project_bot.line_oa', id, what)
    })
    return view(request, id)
  })

  /**
   * The project's own Telegram bot token (BotFather): write-only, a recent sign-in. Checked with `getMe`, then Yoda
   * registers the webhook with a secret token of its own. Null clears it.
   */
  app.put('/projects/:id/bot/telegram', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const input = ProjectBotTelegramToken.parse(request.body)
    await manager(request, id)
    adminOnly(request)
    limit(request)
    if (!recentlyAuthenticated(request)) throw new HttpError(401, { error: 'reauth_required' })
    if (!app.deps.settings) throw new HttpError(503, { error: 'secrets_unavailable' })
    const me = request.me
    await setTelegramToken(app.deps, work(request), me, id, input.botToken, (ctx, what) => audit(ctx.tx, request, 'project_bot.telegram', id, what))
    return view(request, id)
  })

  /** Registers the own bot's webhook again with the stored token (no new secret to enter). */
  app.post('/projects/:id/bot/telegram/check', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await manager(request, id)
    limit(request)
    const me = request.me
    await recheckTelegram(app.deps, work(request), me, id, (ctx, result) => audit(ctx.tx, request, 'project_bot.telegram_check', id, { result }))
    return view(request, id)
  })

  app.post('/projects/:id/bot/bind-code', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await manager(request, id)
    limit(request)
    const me = request.me
    return runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => createBindCode(ctx, me, id))
  })

  app.delete('/projects/:id/bot/groups/:groupId', async (request) => {
    requireStaff(request)
    const { id, groupId } = GroupParams.parse(request.params)
    await manager(request, id)
    limit(request)
    const me = request.me
    const unbound = await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      const p = await unbindGroup(ctx, groupId, 'portal', id)
      if (p) await audit(ctx.tx, request, 'project_bot.group_unbound', id, { groupId })
      return p
    })
    if (!unbound) throw notFound()
    return view(request, id)
  })

  /** The person's conversation with the bot on the web (created on first use); `restart` starts it over. */
  for (const restart of [false, true]) {
    app.post(`/projects/:id/bot/conversation${restart ? '/restart' : ''}`, async (request) => {
      requireStaff(request)
      const { id } = IdParams.parse(request.params)
      const me = request.me
      if (!(await mayTalkToBot(db(), me, id))) throw notFound()
      const bot = await activeBot(db(), id)
      if (!bot || !bot.web) throw new HttpError(409, { error: 'invalid_state', reason: 'bot_off' })
      const conversationId = restart ? await restartBotConversation(db(), me, id, bot.name) : await botConversation(db(), me, id, bot.name)
      return { conversationId }
    })
  }

  app.get('/me/project-bots', async (request) => {
    requireStaff(request)
    return myProjectBots(db(), request.me)
  })
}
