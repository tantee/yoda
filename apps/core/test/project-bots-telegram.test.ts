import { randomUUID } from 'node:crypto'
import type { Message, ProjectBotView } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })
import { AiGateway } from '../src/ai/gateway.js'
import { buildApp, type AppDeps } from '../src/app.js'
import { channelChatIdle } from '../src/channel-chat/service.js'
import { channelLinks, conversations, events, notificationChannelSettings, projectBotGroups, projectBotLinks, projectBots, settingsAudit } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { projectBotAad } from '../src/project-bots/service.js'
import { telegramAddressed } from '../src/project-bots/telegram.js'
import { masterKey, type MasterKeyLoad } from '../src/settings/crypto.js'
import { SettingsStore } from '../src/settings/store.js'
import { turnStream } from './ai-mocks.js'
import { FakeTelegram, startFakeTelegram } from './fake-telegram.js'
import { mockModels, resetDb, testDb, testDeps } from './helpers.js'
import { signToken } from './jwt.js'
import { auth, login, type Who } from './support.js'

// Fakes: obviously not real credentials.
const CREDS = { telegramBotToken: '1000000001:test-main-telegram-bot-token-xxxxxxxx', telegramBotUsername: 'yoda_test_bot', telegramWebhookSecret: 'test-telegram-webhook-secret' }
const OWN_TOKEN = '2000000002:test-project-telegram-bot-token-xxxxxxx'
const KEY: MasterKeyLoad = { status: 'ok', key: masterKey(Buffer.alloc(32, 0x5a)) }
const PM_TG = 7001
const DEV_TG = 7002
const OUT_TG = 7003
const GROUP_TG = -100777

let tg: FakeTelegram
let deps: AppDeps
let app: FastifyInstance
let jobs: InlineJobQueue
let model: MockLanguageModelV4
type Turn = Parameters<typeof turnStream>[0]
let script: Turn[] = []
let step = 0
let admin: Who
let pm: Who
let dev: Who
let outsider: Who
let projectId: string

const play = (...turns: Turn[]) => {
  script = turns
  step = 0
}

async function signIn(username: string, opts: { staff?: boolean; authAgoS?: number } = {}): Promise<Who> {
  const token = await signToken({
    sub: `sub-${username}`,
    preferred_username: username,
    name: username,
    groups: opts.staff ? ['/it-dev'] : [],
    auth_time: Math.floor(Date.now() / 1000) - (opts.authAgoS ?? 30),
  })
  const res = await app.inject({ url: '/me', headers: { authorization: `Bearer ${token}` } })
  return { token, id: res.json().id }
}

const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

async function start() {
  const db = await testDb()
  await resetDb(db)
  tg = await startFakeTelegram()
  tg.requireToken(null)
  play({ text: 'ok' })
  model = new MockLanguageModelV4({
    modelId: 'claude-haiku-5-5',
    doStream: async () => ({ stream: turnStream(script[Math.min(step++, script.length - 1)]!) }),
  })
  jobs = new InlineJobQueue({ onError: (err, name, id) => console.error(`job ${name} ${id} failed`, err) })
  const base = await testDeps()
  const config = {
    ...base.config,
    ...CREDS,
    telegramApiUrl: tg.url,
    telegramDeliveryMode: 'webhook' as const,
    bootstrapAdmins: ['boss'],
    telegramChatEnabled: true,
    telegramChatDebounceSeconds: 0.2,
    telegramChatMaxWaitSeconds: 3,
  }
  const ai = new AiGateway({ db, bus: new LiveBus(), models: mockModels({ fast: model }), config })
  const settings = await SettingsStore.open({ db, env: {}, masterKey: KEY, log: { warn: vi.fn(), info: vi.fn() }, channel: `settings_test_${randomUUID().slice(0, 8)}` })
  deps = await testDeps({ config, jobs, ai, settings })
  app = await buildApp(deps)
  admin = await signIn('boss', { staff: true })
  pm = await signIn('pm', { staff: true })
  dev = await login(app, 'dev', { staff: true, name: 'คุณเดฟ' })
  outsider = await login(app, 'out', { staff: true, name: 'คนนอก' })
  projectId = (await call(admin, 'POST', '/projects', { name: 'ระบบแล็บ' })).json().id
  expect((await call(admin, 'PUT', `/projects/${projectId}/members/${pm.id}`, { roles: ['PM'] })).statusCode).toBe(200)
  expect((await call(admin, 'PUT', `/projects/${projectId}/members/${dev.id}`, { roles: ['DEV'] })).statusCode).toBe(200)
  await db.update(notificationChannelSettings).set({ telegramEnabled: true }).where(eq(notificationChannelSettings.id, 1))
}

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
  await start()
})
afterEach(async () => {
  await settle()
  await app.close()
  await tg.stop()
  vi.restoreAllMocks()
})

const db = () => deps.db
async function settle() {
  for (let i = 0; i < 3; i++) {
    await channelChatIdle()
    await jobs.drain()
  }
}
const link = (who: Who, id: number) => db().insert(channelLinks).values({ personId: who.id, channel: 'telegram', externalId: String(id), linkedAt: new Date(Date.now() - 1000) })
const enable = (body: Record<string, unknown> = {}) => call(pm, 'PUT', `/projects/${projectId}/bot`, { enabled: true, ...body })
const timeline = async (type: string) => db().select().from(events).where(and(eq(events.projectId, projectId), eq(events.type, type)))
/** Messages sent with a token: the main bot's or the project's own. */
const sentWith = (token: string) =>
  tg.requests.filter((r) => r.path === `/bot${token}/sendMessage`).map((r) => r.body as { chat_id: string | number; text: string; reply_markup?: unknown })
const lastSent = (token: string, contains: string) =>
  vi.waitFor(() => {
    const t = sentWith(token).at(-1)?.text ?? ''
    if (!t.includes(contains)) throw new Error(`last sent: ${t.slice(0, 60)}`)
    return t
  })

let seq = 0
const mainHook = (update: unknown) =>
  app.inject({ method: 'POST', url: '/webhooks/telegram', headers: { 'x-telegram-bot-api-secret-token': CREDS.telegramWebhookSecret }, payload: update as object })
const groupMsg = (text: string, from: number, extra: Record<string, unknown> = {}) => ({
  update_id: ++seq,
  message: { message_id: ++seq, chat: { id: GROUP_TG, type: 'supergroup', title: 'ทีมแล็บ' }, from: { id: from, is_bot: false }, date: 1, text, ...extra },
})
const privateMsg = (text: string, from: number) => ({
  update_id: ++seq,
  message: { message_id: ++seq, chat: { id: from, type: 'private' }, from: { id: from, is_bot: false }, date: 1, text },
})

describe('project bots on Telegram: helpers', () => {
  it('reads what is addressed to the bot in a group', () => {
    const m = (text: string, extra: Record<string, unknown> = {}) => ({ text, ...extra })
    expect(telegramAddressed(m('/ask งานค้างมีอะไร'), 'lab_bot')).toBe('งานค้างมีอะไร')
    expect(telegramAddressed(m('/ask@lab_bot งานค้าง'), 'lab_bot')).toBe('งานค้าง')
    expect(telegramAddressed(m('/ask@other_bot งานค้าง'), 'lab_bot')).toBeNull()
    expect(telegramAddressed(m('@lab_bot สรุปให้หน่อย'), 'lab_bot')).toBe('สรุปให้หน่อย')
    expect(telegramAddressed(m('ขอบคุณ', { reply_to_message: { from: { is_bot: true, username: 'lab_bot' } } }), 'lab_bot')).toBe('ขอบคุณ')
    expect(telegramAddressed(m('โยดา งานค้าง'), 'lab_bot')).toBe('งานค้าง')
    expect(telegramAddressed(m('กินข้าวกันไหม'), 'lab_bot')).toBeNull()
    expect(telegramAddressed(m('/start'), 'lab_bot')).toBeNull()
  })
})

describe('project bots on Telegram: groups on the main Yoda bot', () => {
  it('a linked PM binds a group; /ask goes to the bot as the person who wrote; other talk is ignored; leaving unbinds', async () => {
    await enable({ displayName: 'น้องแล็บ' })
    await link(pm, PM_TG)
    await link(dev, DEV_TG)
    await mainHook({ update_id: ++seq, my_chat_member: { chat: { id: GROUP_TG, type: 'supergroup' }, from: { id: PM_TG }, new_chat_member: { status: 'member' } } })
    await lastSent(CREDS.telegramBotToken, '/bind')
    // A command for another bot is not ours; the developer is not the PM.
    await mainHook(groupMsg('/bind@other_bot ระบบแล็บ', PM_TG))
    await mainHook(groupMsg('/bind ระบบแล็บ', DEV_TG))
    await lastSent(CREDS.telegramBotToken, 'ไม่พบโครงการ "ระบบแล็บ" ที่คุณเป็น PM')
    await mainHook(groupMsg('/bind@yoda_test_bot ระบบแล็บ', PM_TG))
    expect(await lastSent(CREDS.telegramBotToken, 'ผูกกลุ่มนี้กับโครงการ "ระบบแล็บ" แล้ว')).toContain('/ask')
    const [g] = await db().select().from(projectBotGroups)
    expect(g).toMatchObject({ groupId: String(GROUP_TG), channel: 'telegram', name: 'ทีมแล็บ', projectId, boundBy: pm.id })
    const view = (await call(dev, 'GET', `/projects/${projectId}/bot`)).json() as ProjectBotView
    expect(view.groups).toEqual([expect.objectContaining({ channel: 'telegram', name: 'ทีมแล็บ' })])
    expect(view.telegramAvailable).toBe(true)

    play({ text: 'งานค้าง 2 งานครับ' })
    await mainHook(groupMsg('กินข้าวกันไหม', DEV_TG))
    await mainHook(groupMsg('/ask งานค้างมีอะไรบ้าง', DEV_TG))
    await settle()
    expect(model.doStreamCalls).toHaveLength(1)
    const prompt = JSON.stringify(model.doStreamCalls[0]!.prompt)
    expect(prompt).toContain('งานค้างมีอะไรบ้าง')
    expect(prompt).not.toContain('กินข้าว')
    expect(prompt).toContain('project bot of the project')
    const answer = sentWith(CREDS.telegramBotToken).at(-1)!
    expect([String(answer.chat_id), answer.text]).toEqual([String(GROUP_TG), 'งานค้าง 2 งานครับ'])
    const [c] = await db().select().from(conversations).where(and(eq(conversations.ownerId, dev.id), eq(conversations.botProjectId, projectId)))
    const msgs = (await call(dev, 'GET', `/conversations/${c!.id}/messages`)).json() as Message[]
    expect(msgs.map((m) => [m.authorKind, m.source, m.text])).toEqual([
      ['person', 'telegram', 'งานค้างมีอะไรบ้าง'],
      ['ai', 'telegram', 'งานค้าง 2 งานครับ'],
    ])

    // Not linked, or not a member: a short prompt, no AI turn.
    await link(outsider, OUT_TG)
    await mainHook(groupMsg('/ask ขอดูงาน', OUT_TG))
    await mainHook(groupMsg('/ask ขอดูงานด้วย', 7999))
    await settle()
    expect(model.doStreamCalls).toHaveLength(1)
    const texts = sentWith(CREDS.telegramBotToken).map((m) => m.text).join('\n')
    expect(texts).toContain('ตอบเฉพาะสมาชิกของโครงการ')
    expect(texts).toContain('ยังไม่ได้เชื่อมกับ Yoda')

    // The group became a supergroup with a new id: still bound. The bot removed: unbound.
    await mainHook(groupMsg('', PM_TG, { text: undefined, migrate_to_chat_id: -100888 }))
    expect((await db().select().from(projectBotGroups))[0]!.groupId).toBe('-100888')
    await mainHook({ update_id: ++seq, my_chat_member: { chat: { id: -100888, type: 'supergroup' }, from: { id: PM_TG }, new_chat_member: { status: 'left' } } })
    expect(await db().select().from(projectBotGroups)).toHaveLength(0)
    expect((await timeline('project.bot_group_unbound')).map((e) => (e.payload as { via: string }).via)).toEqual(['left'])
  })

  it('a supergroup migration onto an id already bound keeps that binding and drops the old one; chat off sends no notice', async () => {
    await enable()
    await db().insert(projectBotGroups).values([
      { groupId: String(GROUP_TG), projectId, channel: 'telegram', kind: 'group', name: 'old' },
      { groupId: '-100888', projectId, channel: 'telegram', kind: 'group', name: 'new' },
    ])
    // No error (Telegram would redeliver it forever), no duplicate.
    expect((await mainHook(groupMsg('', PM_TG, { text: undefined, migrate_to_chat_id: -100888 }))).statusCode).toBe(200)
    expect((await db().select().from(projectBotGroups)).map((g) => [g.groupId, g.name])).toEqual([['-100888', 'new']])

    // Telegram chat turned off: joining a group, a command or a question gets no message at all.
    deps.config.telegramChatEnabled = false
    await link(pm, PM_TG)
    const before = sentWith(CREDS.telegramBotToken).length
    await mainHook({ update_id: ++seq, my_chat_member: { chat: { id: -100999, type: 'supergroup' }, from: { id: PM_TG }, new_chat_member: { status: 'member' } } })
    await mainHook(groupMsg('/bind ระบบแล็บ', PM_TG))
    await mainHook(groupMsg('/ask สรุปงาน', PM_TG))
    await settle()
    expect(sentWith(CREDS.telegramBotToken)).toHaveLength(before)
    expect(model.doStreamCalls).toHaveLength(0)
  })

  it('binds with a one-time code; the Telegram groups switch off stops it', async () => {
    await enable()
    await link(pm, PM_TG)
    const code = (await call(pm, 'POST', `/projects/${projectId}/bot/bind-code`)).json().code as string
    await mainHook(groupMsg(code, PM_TG))
    await lastSent(CREDS.telegramBotToken, 'ผูกกลุ่มนี้กับโครงการ')
    expect((await timeline('project.bot_group_bound')).map((e) => e.payload)).toEqual([{ groupId: String(GROUP_TG), via: 'code' }])
    await enable({ telegramGroups: false })
    await link(dev, DEV_TG)
    await mainHook(groupMsg('/ask สรุปงาน', DEV_TG))
    await lastSent(CREDS.telegramBotToken, 'ไม่ได้เปิดให้ใช้ในกลุ่ม Telegram')
    await settle()
    expect(model.doStreamCalls).toHaveLength(0)
  })
})

describe("project bots on Telegram: the project's own bot", () => {
  async function setUpOwn(): Promise<{ url: string; secret: string }> {
    await enable({ telegramBot: true, greeting: 'สวัสดีครับ บอทระบบแล็บ' })
    tg.username = 'lab_project_bot'
    const res = await call(admin, 'PUT', `/projects/${projectId}/bot/telegram`, { botToken: OWN_TOKEN })
    expect(res.statusCode).toBe(200)
    const hook = tg.requests.filter((r) => r.path === `/bot${OWN_TOKEN}/setWebhook`).at(-1)!.body as { url: string; secret_token: string }
    return { url: new URL(hook.url).pathname.replace(/^\/api/, ''), secret: hook.secret_token }
  }
  const ownHook = (own: { url: string; secret: string }, update: unknown, secret = own.secret) =>
    app.inject({ method: 'POST', url: own.url, headers: { 'x-telegram-bot-api-secret-token': secret }, payload: update as object })

  it('takes the token from an admin with a recent sign-in, seals it, registers the webhook itself and never returns it', async () => {
    await enable()
    const stale = await signIn('boss', { staff: true, authAgoS: 3600 })
    expect((await call(stale, 'PUT', `/projects/${projectId}/bot/telegram`, { botToken: OWN_TOKEN })).json().error).toBe('reauth_required')
    expect((await call(dev, 'PUT', `/projects/${projectId}/bot/telegram`, { botToken: OWN_TOKEN })).statusCode).toBe(403)
    // Its PM manages the bot but not its credentials (PR #152 review).
    expect((await call(pm, 'PUT', `/projects/${projectId}/bot/telegram`, { botToken: OWN_TOKEN })).json()).toEqual({ error: 'forbidden', reason: 'admin_only' })
    expect((await call(admin, 'PUT', `/projects/${projectId}/bot/telegram`, { botToken: 'not-a-token' })).statusCode).toBe(400)
    tg.failNext(401, 1, 'Unauthorized')
    expect((await call(admin, 'PUT', `/projects/${projectId}/bot/telegram`, { botToken: OWN_TOKEN })).json().reason).toBe('telegram_auth_rejected')
    // The main Yoda bot is never a project's own: its webhook is left alone.
    expect((await call(admin, 'PUT', `/projects/${projectId}/bot/telegram`, { botToken: CREDS.telegramBotToken })).json().reason).toBe('telegram_main_bot')
    expect(tg.requests.some((r) => r.path.endsWith('/setWebhook'))).toBe(false)

    tg.username = 'lab_project_bot'
    const res = await call(admin, 'PUT', `/projects/${projectId}/bot/telegram`, { botToken: OWN_TOKEN })
    expect(res.statusCode).toBe(200)
    expect(res.body).not.toContain(OWN_TOKEN)
    const view = res.json() as ProjectBotView
    expect(view.telegram).toMatchObject({ tokenSet: true, username: 'lab_project_bot', checkResult: 'ok', unreadable: false })
    const hook = tg.webhook!
    expect(hook.url).toMatch(/\/api\/webhooks\/telegram\/projects\/[A-Za-z0-9_-]{20,}$/)
    expect(hook.secret_token).toMatch(/^[A-Za-z0-9_-]{30,}$/)
    const [row] = await db().select().from(projectBots)
    expect(row!.tgTokenBlob!.toString('latin1')).not.toContain(OWN_TOKEN)
    expect(row!.tgSecretBlob!.toString('latin1')).not.toContain(hook.secret_token)
    expect((await timeline('project.bot_oa_changed')).map((e) => e.payload)).toEqual([{ telegram: 'set' }])
    const audits = await db().select().from(settingsAudit).where(eq(settingsAudit.action, 'project_bot.telegram'))
    expect(JSON.stringify(audits)).not.toContain(OWN_TOKEN)
    // Members other than its managers never see the Telegram part.
    expect((await call(dev, 'GET', `/projects/${projectId}/bot`)).json().telegram).toBeNull()

    // Telegram refusing the address (an http portal URL, say) is shown as such; registering again works.
    tg.rejectWebhook = 'Bad Request: bad webhook: An HTTPS URL must be provided for webhook'
    expect((await call(pm, 'POST', `/projects/${projectId}/bot/telegram/check`)).json().telegram.checkResult).toBe('webhook_failed')
    tg.rejectWebhook = null
    expect((await call(pm, 'POST', `/projects/${projectId}/bot/telegram/check`)).json().telegram.checkResult).toBe('ok')
    expect((await db().select().from(settingsAudit).where(eq(settingsAudit.action, 'project_bot.telegram_check'))).map((a) => a.newValue)).toEqual([{ result: 'webhook_failed' }, { result: 'ok' }])

    // One project per bot: another project cannot take this bot (its setWebhook would take the webhook away).
    const other = (await call(admin, 'POST', '/projects', { name: 'ระบบยา' })).json().id as string
    expect((await call(admin, 'PUT', `/projects/${other}/bot`, { enabled: true, telegramBot: true })).statusCode).toBe(200)
    const setHooks = tg.requests.filter((r) => r.path.endsWith('/setWebhook')).length
    expect((await call(admin, 'PUT', `/projects/${other}/bot/telegram`, { botToken: OWN_TOKEN })).json().reason).toBe('telegram_in_use')
    expect(tg.requests.filter((r) => r.path.endsWith('/setWebhook')).length).toBe(setHooks)
    expect(tg.webhook!.url).toBe(hook.url)

    // The main Yoda bot's token cannot be set to a bot a project uses as its own.
    const main = await app.inject({ method: 'PUT', url: '/admin/settings/telegram', headers: auth(admin), payload: { changes: { 'telegram.botToken': OWN_TOKEN } } })
    expect(main.statusCode).toBe(422)
    expect(JSON.stringify(main.json())).toContain('telegram_bot_in_use_by_project')

    // Saved again while another save of the same bot lands meanwhile: refused (409), and Telegram is left with the
    // secret that was stored (registered again), not this save's.
    tg.onSetWebhook = async () => {
      const t = deps.settings!.seal(projectBotAad(projectId, 'tg_token'), OWN_TOKEN)!
      const w = deps.settings!.seal(projectBotAad(projectId, 'tg_secret'), 'placeholder-concurrent-webhook-secret')!
      await db().update(projectBots).set({ tgTokenBlob: t.blob, tgTokenKeyId: t.keyId, tgSecretBlob: w.blob, tgSecretKeyId: w.keyId }).where(eq(projectBots.projectId, projectId))
    }
    const raced = await call(admin, 'PUT', `/projects/${projectId}/bot/telegram`, { botToken: OWN_TOKEN })
    expect(raced.json()).toEqual({ error: 'invalid_state', reason: 'changed_meanwhile' })
    expect(tg.webhook!.secret_token).toBe('placeholder-concurrent-webhook-secret')
    // Cleared meanwhile instead: the stored row no longer points to this bot, so its webhook is removed.
    tg.onSetWebhook = async () => {
      await db().update(projectBots).set({ tgTokenBlob: null, tgTokenKeyId: null, tgSecretBlob: null, tgSecretKeyId: null, tgBotId: null }).where(eq(projectBots.projectId, projectId))
    }
    expect((await call(admin, 'PUT', `/projects/${projectId}/bot/telegram`, { botToken: OWN_TOKEN })).json()).toMatchObject({ reason: 'changed_meanwhile' })
    expect(tg.webhook).toBeNull()
    // A normal save puts it back.
    expect((await call(admin, 'PUT', `/projects/${projectId}/bot/telegram`, { botToken: OWN_TOKEN })).json().telegram.checkResult).toBe('ok')

    // Cleared: the webhook goes too.
    const cleared = (await call(admin, 'PUT', `/projects/${projectId}/bot/telegram`, { botToken: null })).json() as ProjectBotView
    expect(cleared.telegram).toMatchObject({ tokenSet: false, username: null })
    expect(tg.webhook).toBeNull()
  })

  it('checks the secret; answers linked members 1:1 with its own token; others link with the usual code', async () => {
    const own = await setUpOwn()
    expect((await ownHook(own, privateMsg('สวัสดี', DEV_TG), 'wrong-secret')).statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url: '/webhooks/telegram/projects/unknown-key-xxxxxxxxxxxx', headers: { 'x-telegram-bot-api-secret-token': own.secret }, payload: {} })).statusCode).toBe(404)

    // Linked to the main Yoda bot: the same Telegram user id works here.
    await link(dev, DEV_TG)
    play({ text: 'ระบบแล็บปกติครับ' })
    expect((await ownHook(own, privateMsg('ระบบเป็นยังไงบ้าง', DEV_TG))).statusCode).toBe(200)
    await settle()
    expect(model.doStreamCalls).toHaveLength(1)
    expect(JSON.stringify(model.doStreamCalls[0]!.prompt)).toContain('project bot of the project')
    expect(sentWith(OWN_TOKEN).at(-1)).toMatchObject({ chat_id: String(DEV_TG), text: 'ระบบแล็บปกติครับ' })
    expect(sentWith(CREDS.telegramBotToken)).toHaveLength(0)
    // A redelivered update is taken once.
    const again = privateMsg('ซ้ำ', DEV_TG)
    await ownHook(own, again)
    await ownHook(own, again)
    await settle()
    expect(model.doStreamCalls).toHaveLength(2)

    // Someone who never linked: /start gives the greeting and how to link; a LINK code links them for this bot only.
    await ownHook(own, privateMsg('/start', PM_TG))
    expect(await lastSent(OWN_TOKEN, 'สวัสดีครับ บอทระบบแล็บ')).toContain('LINK-')
    const code = (await call(pm, 'POST', '/me/channel-links/telegram/code')).json().code as string
    await ownHook(own, privateMsg(code, PM_TG))
    await lastSent(OWN_TOKEN, 'เชื่อมบัญชีกับ Yoda แล้ว')
    expect(await db().select().from(projectBotLinks)).toEqual([expect.objectContaining({ projectId, channel: 'telegram', externalId: String(PM_TG), personId: pm.id })])
    expect(await db().select().from(channelLinks).where(eq(channelLinks.personId, pm.id))).toHaveLength(0)
    play({ text: 'ได้ครับ' })
    await ownHook(own, privateMsg('ขอสรุปงาน', PM_TG))
    await settle()
    expect(model.doStreamCalls).toHaveLength(3)
    // Blocking the bot drops this bot's link only.
    await ownHook(own, { update_id: ++seq, my_chat_member: { chat: { id: PM_TG, type: 'private' }, from: { id: PM_TG }, new_chat_member: { status: 'kicked' } } })
    expect(await db().select().from(projectBotLinks)).toHaveLength(0)
  })

  it('answers in its own groups without binding; turned off, it does nothing', async () => {
    const own = await setUpOwn()
    await link(dev, DEV_TG)
    play({ text: 'มี 1 งานครับ' })
    await ownHook(own, groupMsg('@lab_project_bot งานค้าง', DEV_TG))
    await settle()
    expect(model.doStreamCalls).toHaveLength(1)
    expect(sentWith(OWN_TOKEN).at(-1)).toMatchObject({ chat_id: String(GROUP_TG), text: 'มี 1 งานครับ' })
    expect(await db().select().from(projectBotGroups)).toHaveLength(0)

    await enable({ telegramBot: false })
    await ownHook(own, privateMsg('สวัสดี', DEV_TG))
    await settle()
    expect(model.doStreamCalls).toHaveLength(1)
  })
})
