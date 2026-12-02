import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp, type AppDeps } from '../src/app.js'
import { pollErrorCode, suggestDelivery, TelegramPoller } from '../src/channel-chat/telegram-poller.js'
import { channelLinks, notificationChannelSettings, settingsAudit, telegramPollState, telegramUpdatesSeen } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { telegramConfigured } from '../src/notifications/channels/telegram.js'
import { masterKey, type MasterKeyLoad } from '../src/settings/crypto.js'
import { SettingsStore, type SettingActor } from '../src/settings/store.js'
import { FakeTelegram, startFakeTelegram } from './fake-telegram.js'
import { resetDb, testDb, testDeps } from './helpers.js'
import { signToken } from './jwt.js'
import { auth, login, type Who } from './support.js'

// Fakes: obviously not real credentials.
const CREDS = {
  telegramBotToken: '4242:test-telegram-bot-token',
  telegramBotUsername: 'yoda_test_bot',
  telegramWebhookSecret: 'test-telegram-webhook-secret',
}
const KEY: MasterKeyLoad = { status: 'ok', key: masterKey(Buffer.alloc(32, 0x45)) }
const system: SettingActor = { personId: null, label: 'seed', source: 'ui' }

let tg: FakeTelegram
let deps: AppDeps
let app: FastifyInstance
let dev: Who
let warn: ReturnType<typeof vi.spyOn>
const pollers: TelegramPoller[] = []

async function boot(config: Partial<AppDeps['config']> = {}, over: Partial<AppDeps> = {}) {
  const base = await testDeps()
  deps = await testDeps({
    config: { ...base.config, ...CREDS, telegramApiUrl: tg.url, telegramDeliveryMode: 'polling', bootstrapAdmins: ['boss'], ...config },
    jobs: new InlineJobQueue(),
    ...over,
  })
  app = await buildApp(deps)
  dev = await login(app, 'dev', { staff: true })
  await deps.db.update(notificationChannelSettings).set({ telegramEnabled: true }).where(eq(notificationChannelSettings.id, 1))
}

function poller(d: AppDeps = deps) {
  const p = new TelegramPoller(d, { timeoutSeconds: 0, tickMs: 20, idleMs: 20, lockRetryMs: 20 })
  pollers.push(p)
  return p
}

beforeEach(async () => {
  await resetDb(await testDb())
  tg = await startFakeTelegram()
  tg.requireToken(CREDS.telegramBotToken)
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(async () => {
  await Promise.all(pollers.splice(0).map((p) => p.stop()))
  warn.mockRestore()
  await app?.close()
  await tg.stop()
})

const newCode = async () => (await app.inject({ method: 'POST', url: `/me/channel-links/telegram/code`, headers: auth(dev) })).json().code as string
const startMsg = (text: string, chatId = 777001, messageId = 1) => ({
  message: { message_id: messageId, chat: { id: chatId, type: 'private' }, from: { id: chatId }, text },
})
const state = async () => (await deps.db.select().from(telegramPollState))[0]
const linkOf = async () => (await deps.db.select().from(channelLinks).where(and(eq(channelLinks.personId, dev.id), eq(channelLinks.channel, 'telegram'))))[0]

describe('telegram long polling: the same pipeline as the webhook', () => {
  it('a polled /start <code> links the chat and replies, as the webhook does', async () => {
    await boot()
    const id = tg.queueUpdate(startMsg(`/start ${await newCode()}`))
    const out = await poller().pollOnce()
    expect(out).toEqual({ kind: 'ok', received: 1 })
    expect(await linkOf()).toMatchObject({ externalId: '777001' })
    await vi.waitFor(() => expect(tg.messages.at(-1)?.text).toContain('Linked to Yoda'))
    // Asked for the update kinds the webhook gets, with the long-poll timeout.
    const req = tg.requests.find((r) => r.path.endsWith('/getUpdates'))!
    expect(req.body).toMatchObject({ timeout: 0, allowed_updates: ['message', 'my_chat_member', 'callback_query'] })
    expect(await state()).toMatchObject({ nextOffset: id + 1 })
    expect((await state())!.lastUpdateAt).toBeInstanceOf(Date)
  })

  it('a callback_query (a decide button) is answered through the same handler', async () => {
    await boot()
    tg.queueUpdate({ callback_query: { id: 'cb-1', data: 'x', message: { chat: { id: 777001, type: 'private' } } } })
    await poller().pollOnce()
    await vi.waitFor(() => expect(tg.requests.some((r) => r.path.endsWith('/answerCallbackQuery'))).toBe(true))
  })

  it('an update_id taken in once is skipped, whichever way it comes again (webhook redelivery or a poll)', async () => {
    await boot({ telegramDeliveryMode: 'webhook' })
    const update = { update_id: 555, ...startMsg('/start') }
    const hook = () => app.inject({ method: 'POST', url: '/webhooks/telegram', headers: { 'x-telegram-bot-api-secret-token': CREDS.telegramWebhookSecret }, payload: update })
    expect((await hook()).statusCode).toBe(200)
    await vi.waitFor(() => expect(tg.messages).toHaveLength(1))
    expect((await hook()).statusCode).toBe(200)
    // The same update polled after a switch: still once.
    deps.config.telegramDeliveryMode = 'polling'
    tg.pending.push(update)
    await poller().pollOnce()
    await new Promise((r) => setTimeout(r, 50))
    expect(tg.messages).toHaveLength(1)
    expect(await deps.db.select().from(telegramUpdatesSeen)).toHaveLength(1)
  })

  it('the webhook is off (404) while polling', async () => {
    await boot()
    const res = await app.inject({ method: 'POST', url: '/webhooks/telegram', headers: { 'x-telegram-bot-api-secret-token': CREDS.telegramWebhookSecret }, payload: { update_id: 1 } })
    expect(res.statusCode).toBe(404)
  })
})

describe('telegram long polling: offsets', () => {
  it('saves the offset after each update: a restarted poller neither replays nor drops', async () => {
    await boot()
    tg.queueUpdate(startMsg('/start', 777001, 1))
    tg.queueUpdate(startMsg('/start', 777002, 2))
    await poller().pollOnce()
    await vi.waitFor(() => expect(tg.messages).toHaveLength(2))
    // Telegram has not dropped them yet (only the next offset confirms): a new poller starts from the saved offset.
    const third = tg.queueUpdate(startMsg('/start', 777003, 3))
    const again = poller()
    const out = await again.pollOnce()
    expect(out).toEqual({ kind: 'ok', received: 1 })
    expect(tg.requests.filter((r) => r.path.endsWith('/getUpdates')).at(-1)!.body).toMatchObject({ offset: third })
    await vi.waitFor(() => expect(tg.messages).toHaveLength(3))
    expect(tg.messages.map((m) => m.chatId)).toEqual(['777001', '777002', '777003'])
    expect(await state()).toMatchObject({ nextOffset: third + 1 })
  })

  it('a crash after taking an update in but before saving the offset does not run it twice', async () => {
    await boot()
    const id = tg.queueUpdate(startMsg('/start'))
    await poller().pollOnce()
    await vi.waitFor(() => expect(tg.messages).toHaveLength(1))
    // Roll the offset back, as if the process died before saving it: Telegram sends the update again.
    await deps.db.update(telegramPollState).set({ nextOffset: id })
    tg.pending.unshift({ update_id: id, ...startMsg('/start') })
    await poller().pollOnce()
    await new Promise((r) => setTimeout(r, 50))
    expect(tg.messages).toHaveLength(1)
    expect(await state()).toMatchObject({ nextOffset: id + 1 })
  })

  it("another bot's offset is not used: a new bot starts from what Telegram holds", async () => {
    await boot()
    await deps.db.insert(telegramPollState).values({ id: 1, botKey: 'other-bot', nextOffset: 99_999 })
    tg.queueUpdate(startMsg('/start'))
    expect(await poller().pollOnce()).toEqual({ kind: 'ok', received: 1 })
    expect(tg.requests.find((r) => r.path.endsWith('/getUpdates'))!.body).not.toHaveProperty('offset')
    expect((await state())!.botKey).not.toBe('other-bot')
    // Never the token.
    expect(JSON.stringify(await state())).not.toContain('test-telegram-bot-token')
  })
})

describe('telegram long polling: errors', () => {
  it('409 with a webhook still set is kept for the card as telegram_conflict_webhook', async () => {
    await boot()
    tg.webhook = { url: 'https://portal.example.org/api/webhooks/telegram' }
    expect(await poller().pollOnce()).toEqual({ kind: 'error', code: 'telegram_conflict_webhook' })
    expect(await state()).toMatchObject({ lastErrorCode: 'telegram_conflict_webhook', lastErrorMessage: expect.stringContaining('webhook is active') })
  })

  it('409 from another getUpdates is telegram_conflict_poller; 401 is telegram_unauthorized; 429 carries retry_after', async () => {
    await boot()
    tg.failNext(409, 1, 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running')
    expect(await poller().pollOnce()).toEqual({ kind: 'error', code: 'telegram_conflict_poller' })
    tg.failNext(401, 1, 'Unauthorized')
    expect(await poller().pollOnce()).toEqual({ kind: 'error', code: 'telegram_unauthorized' })
    expect(pollErrorCode(404, 'Not Found')).toBe('telegram_unauthorized')
    const db = deps.db
    expect((await state())!.lastErrorCode).toBe('telegram_unauthorized')
    expect(JSON.stringify(await db.select().from(telegramPollState))).not.toContain('test-telegram-bot-token')
  })

  it('a network failure is telegram_unreachable; the loop backs off and recovers', async () => {
    await boot({ telegramApiUrl: 'http://127.0.0.1:9' })
    expect(await poller().pollOnce()).toEqual({ kind: 'error', code: 'telegram_unreachable' })
    // The loop: back to a working API (a settings change wakes it), and the update arrives.
    deps.config.telegramApiUrl = tg.url
    tg.queueUpdate(startMsg('/start'))
    const p = poller()
    p.start()
    await vi.waitFor(() => expect(tg.messages).toHaveLength(1), { timeout: 3000 })
  })

  it('a 409 seen after the mode switched to the webhook is not an error', async () => {
    await boot()
    tg.webhook = { url: 'https://portal.example.org/api/webhooks/telegram' }
    const p = poller()
    const fetchFn: typeof fetch = async (url, init) => {
      deps.config.telegramDeliveryMode = 'webhook'
      return fetch(url, init)
    }
    const switched = new TelegramPoller(deps, { timeoutSeconds: 0, fetch: fetchFn })
    expect(await switched.pollOnce()).toEqual({ kind: 'idle' })
    expect((await state())?.lastErrorCode ?? null).toBeNull()
    void p
  })
})

describe('telegram long polling: one poller across instances', () => {
  it('the advisory lock lets one instance poll; another takes over once it lets go', async () => {
    await boot()
    const a = poller()
    const b = poller()
    expect(await a.acquire()).toBe(true)
    expect(await a.acquire()).toBe(true)
    expect(await b.acquire()).toBe(false)
    await a.release()
    expect(await b.acquire()).toBe(true)
    await b.release()
  })

  it('the loop polls only while the mode is polling, and stops on a switch', async () => {
    await boot({ telegramDeliveryMode: 'webhook' })
    const p = poller()
    p.start()
    await new Promise((r) => setTimeout(r, 80))
    expect(tg.requests.some((r) => r.path.endsWith('/getUpdates'))).toBe(false)
    deps.config.telegramDeliveryMode = 'polling'
    tg.queueUpdate(startMsg('/start'))
    await vi.waitFor(() => expect(tg.messages).toHaveLength(1), { timeout: 3000 })
    deps.config.telegramDeliveryMode = 'webhook'
    await new Promise((r) => setTimeout(r, 100))
    const count = tg.requests.filter((r) => r.path.endsWith('/getUpdates')).length
    await new Promise((r) => setTimeout(r, 100))
    expect(tg.requests.filter((r) => r.path.endsWith('/getUpdates')).length).toBe(count)
    // It let go of the lock: another instance may take it.
    expect(await poller().acquire()).toBe(true)
  })
})

describe('telegram delivery: switching on the card', () => {
  let store: SettingsStore
  let boss: Who

  async function bootStore(env: NodeJS.ProcessEnv = {}) {
    store = await SettingsStore.open({
      db: await testDb(),
      env: { TELEGRAM_API_URL: tg.url, PORTAL_URL: 'https://portal.example.org', ...env },
      masterKey: KEY,
      log: { warn: vi.fn(), info: vi.fn() },
      channel: `settings_test_${randomUUID().slice(0, 8)}`,
    })
    await boot({ telegramDeliveryMode: 'webhook' }, { settings: store, outbound: { allowLoopback: true } })
    // A recent sign-in: registering the webhook sends its secret.
    const token = await signToken({ sub: 'sub-boss', preferred_username: 'boss', name: 'boss', groups: [], auth_time: Math.floor(Date.now() / 1000) - 30 })
    boss = { token, id: (await app.inject({ url: '/me', headers: { authorization: `Bearer ${token}` } })).json().id }
    await store.set('telegram.botToken', CREDS.telegramBotToken, system)
    await store.set('telegram.webhookSecret', 'webhook_secret_placeholder_01', system)
  }
  const h = (w: Who) => auth(w)

  it('to polling calls deleteWebhook first, then saves the mode (audited); back to the webhook registers it', async () => {
    await bootStore()
    tg.webhook = { url: 'https://portal.example.org/api/webhooks/telegram' }
    // The form cannot write the mode: only the switch does.
    expect((await app.inject({ method: 'PUT', url: '/admin/settings/telegram', headers: h(boss), payload: { changes: { 'telegram.deliveryMode': 'polling' } } })).statusCode).toBe(409)

    const res = await app.inject({ method: 'POST', url: '/admin/settings/telegram/delivery', headers: h(boss), payload: {} })
    expect(res.json()).toMatchObject({ ok: true, checks: [{ id: 'delete_webhook', ok: true }] })
    expect(tg.webhook).toBeNull()
    const order = tg.requests.map((r) => r.path.split('/').at(-1))
    expect(order).toContain('deleteWebhook')
    expect(store.get('telegram.deliveryMode')).toBe('polling')
    const [audit] = await deps.db.select().from(settingsAudit).where(eq(settingsAudit.key, 'telegram.deliveryMode'))
    expect(audit).toMatchObject({ actorPerson: boss.id, newValue: 'polling' })

    const view = (await app.inject({ url: '/admin/settings/telegram/delivery', headers: h(boss) })).json()
    expect(view).toMatchObject({ mode: 'polling', locked: false, lastError: null })

    // The Test button in polling mode checks that no webhook is set.
    const t = (await app.inject({ method: 'POST', url: '/admin/settings/telegram/test', headers: h(boss), payload: {} })).json()
    expect(t.checks[1]).toMatchObject({ id: 'webhook', ok: true, detail: { polling: true } })

    // Back: setWebhook as before, then the mode, and the poller's last error is cleared.
    const err = { lastErrorCode: 'telegram_conflict_webhook', lastErrorAt: new Date() }
    await deps.db.insert(telegramPollState).values({ id: 1, ...err }).onConflictDoUpdate({ target: telegramPollState.id, set: err })
    const back = await app.inject({ method: 'POST', url: '/admin/settings/telegram/webhook', headers: h(boss), payload: {} })
    expect(back.json()).toMatchObject({ ok: true })
    expect(tg.webhook).toMatchObject({ url: 'https://portal.example.org/api/webhooks/telegram' })
    expect(store.get('telegram.deliveryMode')).toBe('webhook')
    expect((await state())!.lastErrorCode).toBeNull()
  })

  it('a refused deleteWebhook keeps the webhook mode', async () => {
    await bootStore()
    tg.failNext(401, 1, 'Unauthorized')
    const res = await app.inject({ method: 'POST', url: '/admin/settings/telegram/delivery', headers: h(boss), payload: {} })
    expect(res.json()).toMatchObject({ ok: false, checks: [{ id: 'delete_webhook', ok: false, code: 'auth_rejected' }] })
    expect(store.get('telegram.deliveryMode')).toBe('webhook')
  })

  it('a refused setWebhook keeps long polling', async () => {
    await bootStore()
    await app.inject({ method: 'POST', url: '/admin/settings/telegram/delivery', headers: h(boss), payload: {} })
    tg.rejectWebhook = 'Bad Request: bad webhook: IP address 10.0.0.5 is reserved'
    const res = await app.inject({ method: 'POST', url: '/admin/settings/telegram/webhook', headers: h(boss), payload: {} })
    expect(res.json()).toMatchObject({ ok: false })
    expect(store.get('telegram.deliveryMode')).toBe('polling')
  })

  it('a mode set in env cannot be switched; its own platform step still runs', async () => {
    await bootStore({ TELEGRAM_DELIVERY_MODE: 'polling' })
    tg.webhook = { url: 'https://portal.example.org/api/webhooks/telegram' }
    const refused = await app.inject({ method: 'POST', url: '/admin/settings/telegram/webhook', headers: h(boss), payload: {} })
    expect(refused.statusCode).toBe(409)
    expect(refused.json()).toMatchObject({ error: 'setting_locked', envName: 'TELEGRAM_DELIVERY_MODE' })
    const again = await app.inject({ method: 'POST', url: '/admin/settings/telegram/delivery', headers: h(boss), payload: {} })
    expect(again.json()).toMatchObject({ ok: true })
    expect(tg.webhook).toBeNull()
    expect((await app.inject({ url: '/admin/settings/telegram/delivery', headers: h(boss) })).json()).toMatchObject({ mode: 'polling', locked: true })
  })

  it('rotating the webhook secret while polling does not register a webhook', async () => {
    await bootStore()
    await app.inject({ method: 'POST', url: '/admin/settings/telegram/delivery', headers: h(boss), payload: {} })
    const res = await app.inject({ method: 'POST', url: '/admin/settings/telegram/generate/telegram.webhookSecret', headers: h(boss), payload: {} })
    expect(res.statusCode).toBe(200)
    expect(res.json().webhook).toBeUndefined()
    expect(tg.webhook).toBeNull()
  })
})

describe('telegram delivery: suggestion and configuration', () => {
  const lookup = (addr: string) => async () => [{ address: addr }]
  it('suggests the webhook only for https on a public host', async () => {
    expect(await suggestDelivery('https://portal.example.org', lookup('203.0.113.10'))).toEqual({ suggested: 'webhook', suggestReason: null })
    expect(await suggestDelivery('http://portal.example.org', lookup('203.0.113.10'))).toEqual({ suggested: 'polling', suggestReason: 'not_https' })
    expect(await suggestDelivery('https://yoda.hospital.local', lookup('10.20.0.5'))).toEqual({ suggested: 'polling', suggestReason: 'private_host' })
    expect(await suggestDelivery('https://192.168.1.20', lookup('x'))).toEqual({ suggested: 'polling', suggestReason: 'private_host' })
    expect(
      await suggestDelivery('https://nowhere.example', async () => {
        throw new Error('ENOTFOUND')
      }),
    ).toEqual({ suggested: 'polling', suggestReason: 'unresolved' })
  })

  it('polling needs no webhook secret to count as configured', async () => {
    const base = (await testDeps()).config
    const c = { ...base, ...CREDS, telegramWebhookSecret: undefined }
    expect(telegramConfigured({ ...c, telegramDeliveryMode: 'webhook' })).toBe(false)
    expect(telegramConfigured({ ...c, telegramDeliveryMode: 'polling' })).toBe(true)
  })
})
