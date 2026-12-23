import { ME_TOO_DECLINE, ME_TOO_JOIN, type Conversation, type Message } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The tests wait for real debounce timers.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })
import { AiGateway } from '../src/ai/gateway.js'
import { buildApp, type AppDeps } from '../src/app.js'
import { channelChatIdle, pushToChannels } from '../src/channel-chat/service.js'
import { postMessage } from '../src/chat/service.js'
import { runWork } from '../src/work/context.js'
import { splitText } from '../src/channel-chat/platform.js'
import { markerText, plainText } from '../src/channel-chat/render.js'
import { aiCalls, attachments, channelChatBatches, channelLinks, people, personalEntries, departmentSettings, intakeSessions, messages, notificationChannelSettings, projects as projectsTable, proposals, requestRequesters, requests, settingsAudit } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { ensureSharedSpace } from '../src/projects/shared-space.js'
import { LiveBus } from '../src/live/bus.js'
import { linkedMe } from '../src/project-bots/line-groups.js'
import { turnStream } from './ai-mocks.js'
import { FakeLine, lineSignature, startFakeLine } from './fake-line.js'
import { FakeTelegram, startFakeTelegram } from './fake-telegram.js'
import { mockModels, resetDb, testDb, testDeps } from './helpers.js'
import { auth, login, type Who } from './support.js'

// Fakes: obviously not real credentials.
const CREDS = {
  lineChannelAccessToken: 'test-line-access-token',
  lineChannelSecret: 'test-line-channel-secret',
  telegramBotToken: 'test-telegram-bot-token',
  telegramBotUsername: 'yoda_test_bot',
  telegramWebhookSecret: 'test-telegram-webhook-secret',
}
const LINE_USER = 'U0000000000000000000000000000chat'
const TG_CHAT = 777100

let line: FakeLine
let tg: FakeTelegram
let deps: AppDeps
let app: FastifyInstance
let jobs: InlineJobQueue
let model: MockLanguageModelV4
type Turn = Parameters<typeof turnStream>[0]
let script: Turn[] = []
let step = 0
let admin: Who
let dev: Who
let nurse: Who
let warn: ReturnType<typeof vi.spyOn>

const play = (...turns: Turn[]) => {
  script = turns
  step = 0
}
/** Everything the model was sent. */
const sent = () => JSON.stringify(model.doStreamCalls.map((c) => c.prompt))

async function start(chat: Partial<AppDeps['config']> = {}) {
  const db = await testDb()
  await resetDb(db)
  line = await startFakeLine()
  tg = await startFakeTelegram()
  line.requireToken(CREDS.lineChannelAccessToken)
  tg.requireToken(CREDS.telegramBotToken)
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
    lineApiUrl: line.url,
    telegramApiUrl: tg.url,
    bootstrapAdmins: ['boss'],
    lineChatEnabled: true,
    telegramChatEnabled: true,
    // Short windows: the tests wait for the real timers.
    lineChatDebounceSeconds: 0.3,
    lineChatMaxWaitSeconds: 3,
    telegramChatDebounceSeconds: 0.3,
    telegramChatMaxWaitSeconds: 3,
    ...chat,
  }
  const ai = new AiGateway({ db, bus: new LiveBus(), models: mockModels({ fast: model }), config })
  deps = await testDeps({ config, jobs, ai })
  app = await buildApp(deps)
  admin = await login(app, 'boss')
  dev = await login(app, 'dev', { staff: true, name: 'คุณเดฟ' })
  nurse = await login(app, 'nurse1', { name: 'พยาบาลหนึ่ง' })
  await db.update(notificationChannelSettings).set({ lineEnabled: true, telegramEnabled: true }).where(eq(notificationChannelSettings.id, 1))
}

beforeEach(async () => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
})
afterEach(async () => {
  if (app) {
    await settle()
    await app.close()
    await line.stop()
    await tg.stop()
  }
  vi.restoreAllMocks()
})

const db = () => deps.db
/** Every incoming message handled and every flush (with its debounce) run. */
async function settle() {
  for (let i = 0; i < 3; i++) {
    await channelChatIdle()
    await jobs.drain()
  }
}
/**
 * Links an account as the code flow does: `linked_at` from the app clock, a moment ago. (Postgres' own now() has
 * microseconds and its own clock, so it may sort after a webhook's millisecond timestamp from the same instant, and
 * an unfollow sent right away would then look older than the link and be ignored.)
 */
const link = (who: Who, channel: 'line' | 'telegram', externalId: string) =>
  db().insert(channelLinks).values({ personId: who.id, channel, externalId, linkedAt: new Date(Date.now() - 1000) })

function lineWebhook(events: unknown[]) {
  const body = JSON.stringify({ destination: 'Utest', events })
  return app.inject({
    method: 'POST',
    url: '/webhooks/line',
    headers: { 'content-type': 'application/json; charset=utf-8', 'x-line-signature': lineSignature(CREDS.lineChannelSecret, body) },
    payload: body,
  })
}
let seq = 0
const lineMsg = (message: Record<string, unknown>, opts: { userId?: string; replyToken?: string } = {}) => ({
  type: 'message',
  timestamp: Date.now(),
  replyToken: opts.replyToken ?? `reply-${++seq}`,
  source: { type: 'user', userId: opts.userId ?? LINE_USER },
  message: { id: String(1000 + ++seq), ...message },
})
const lineText = (text: string, opts: { userId?: string; replyToken?: string; id?: string } = {}) =>
  lineMsg({ type: 'text', text, ...(opts.id ? { id: opts.id } : {}) }, opts)

function tgWebhook(update: unknown) {
  return app.inject({ method: 'POST', url: '/webhooks/telegram', headers: { 'x-telegram-bot-api-secret-token': CREDS.telegramWebhookSecret }, payload: update as object })
}
const tgMsg = (fields: Record<string, unknown>, chatId = TG_CHAT) => ({
  update_id: ++seq,
  message: { message_id: ++seq, chat: { id: chatId, type: 'private' }, from: { id: chatId }, date: 1, ...fields },
})

const personal = async (who: Who): Promise<Conversation> => (await app.inject({ url: '/conversations/personal', headers: auth(who) })).json()
const history = async (who: Who): Promise<Message[]> => {
  const c = await personal(who)
  return (await app.inject({ url: `/conversations/${c.id}/messages`, headers: auth(who) })).json()
}

describe('chat from LINE / Telegram: the link gate', () => {
  beforeEach(() => start())

  it('an unlinked LINE sender gets a friendly link-your-account reply, once; nothing is stored or sent to the AI', async () => {
    await lineWebhook([lineText('สวัสดีครับ', { userId: 'Ustranger' })])
    await lineWebhook([lineText('ช่วยด้วย', { userId: 'Ustranger' })])
    await settle()
    expect(line.replies).toHaveLength(1)
    expect(line.replies[0]!.text).toContain('ยังไม่ได้เชื่อมกับ Yoda')
    expect(line.replies[0]!.text).toContain('http://localhost:3000/settings/notifications')
    expect(model.doStreamCalls).toHaveLength(0)
    expect(await db().select().from(messages)).toHaveLength(0)
  })

  it('an unlinked Telegram sender gets the link reply; a link code still links', async () => {
    await tgWebhook(tgMsg({ text: 'hello' }, 555))
    await settle()
    expect(tg.messages.at(-1)!.text).toContain('not linked to Yoda')
    expect(await db().select().from(messages)).toHaveLength(0)
  })

  it('1.105.0 R1: an account turned off in Admin → People chats as nobody, and binds or unbinds no group', async () => {
    // Its own LINE id: the link reply is once per sender for a while (module-wide), and LINE_USER is the others'.
    const OFF_USER = 'U0000000000000000000000000000off1'
    await link(dev, 'line', OFF_USER)
    await link(dev, 'telegram', '777')
    await db().update(people).set({ accountDisabledAt: new Date() }).where(eq(people.id, dev.id))
    await lineWebhook([lineText('สวัสดีครับ', { userId: OFF_USER })])
    await settle()
    expect(line.replies.at(-1)!.text).toContain('ยังไม่ได้เชื่อมกับ Yoda')
    expect(await db().select().from(messages)).toHaveLength(0)
    expect(model.doStreamCalls).toHaveLength(0)
    // The group commands' person (LINE and Telegram): nobody, so no bind or unbind as them.
    expect(await linkedMe(deps, OFF_USER, 'line')).toBeNull()
    expect(await linkedMe(deps, '777', 'telegram')).toBeNull()
    await db().update(people).set({ accountDisabledAt: null }).where(eq(people.id, dev.id))
    expect((await linkedMe(deps, OFF_USER, 'line'))?.id).toBe(dev.id)
  })

  it('with chat off, messages get no answer, as before chat existed', async () => {
    await app.close()
    await line.stop()
    await tg.stop()
    await start({ lineChatEnabled: false, telegramChatEnabled: false })
    await link(dev, 'line', LINE_USER)
    await lineWebhook([lineText('สวัสดี')])
    await tgWebhook(tgMsg({ text: 'hi' }, 999))
    await settle()
    expect(line.requests.filter((r) => r.path.includes('/message/'))).toHaveLength(0)
    expect(tg.messages).toHaveLength(0)
    expect(await db().select().from(messages)).toHaveLength(0)
    // Chat on, but the channel's notifications off: chat is off too.
    expect((await app.inject({ url: '/me/channel-chat', headers: auth(dev) })).json()).toEqual({ available: { line: false, telegram: false }, filesNoAi: false })
  })

  it('an unfollow in the same millisecond as the link (app clock) still unlinks', async () => {
    const at = Date.now()
    await db().insert(channelLinks).values({ personId: dev.id, channel: 'line', externalId: LINE_USER, linkedAt: new Date(at) })
    await lineWebhook([{ type: 'unfollow', timestamp: at, source: { type: 'user', userId: LINE_USER } }])
    expect(await db().select().from(channelLinks)).toHaveLength(0)
  })

  it('messages waiting in a batch get no AI turn once the account is unlinked before the flush', async () => {
    await link(dev, 'telegram', String(TG_CHAT))
    await tgWebhook(tgMsg({ text: 'ข้อความก่อนยกเลิกการเชื่อม' }))
    await channelChatIdle()
    // Unlinked in the portal while the debounce window is still open.
    expect((await app.inject({ method: 'DELETE', url: '/me/channel-links/telegram', headers: auth(dev) })).statusCode).toBe(204)
    await settle()
    expect(model.doStreamCalls).toHaveLength(0)
    expect(tg.messages.filter((m) => m.chatId === String(TG_CHAT))).toHaveLength(0)
    // The message the person wrote stays in their conversation, without a reply.
    expect((await history(dev)).map((m) => [m.authorKind, m.text])).toEqual([['person', 'ข้อความก่อนยกเลิกการเชื่อม']])
    expect(await db().select().from(channelChatBatches)).toHaveLength(0)
  })

  it('unlinking (LINE unfollow) stops the chat: the next message gets the link reply', async () => {
    await link(dev, 'line', LINE_USER)
    await lineWebhook([{ type: 'unfollow', timestamp: Date.now(), source: { type: 'user', userId: LINE_USER } }])
    await lineWebhook([lineText('ยังอยู่ไหม')])
    await settle()
    expect(line.replies.at(-1)!.text).toContain('ยังไม่ได้เชื่อมกับ Yoda')
    expect(model.doStreamCalls).toHaveLength(0)
  })
})

describe('chat from LINE / Telegram: debounce and replies', () => {
  beforeEach(() => start())

  it('collects a burst of LINE messages into one AI turn and one reply, in the person’s secretary conversation', async () => {
    await link(dev, 'line', LINE_USER)
    play({ text: 'รับทราบครับ ช่วยดูให้แล้ว' })
    await lineWebhook([lineText('สวัสดีครับ')])
    await lineWebhook([lineText('ระบบแล็บช้ามาก')])
    await lineWebhook([lineText('ช่วยดูหน่อย', { replyToken: 'reply-last' })])
    await settle()
    expect(model.doStreamCalls).toHaveLength(1)
    const prompt = sent()
    for (const t of ['สวัสดีครับ', 'ระบบแล็บช้ามาก', 'ช่วยดูหน่อย']) expect(prompt).toContain(t)
    // One reply, with the newest (still fresh) reply token: no push quota used.
    expect(line.sent).toEqual([{ kind: 'reply', text: 'รับทราบครับ ช่วยดูให้แล้ว', quickReplies: [] }])
    expect(line.replies[0]!.replyToken).toBe('reply-last')
    expect(line.loadings.length).toBeGreaterThan(0)
    expect(line.loadings[0]!.chatId).toBe(LINE_USER)

    // The web chat shows the whole turn, marked with its source.
    const msgs = await history(dev)
    expect(msgs.map((m) => [m.authorKind, m.source, m.text])).toEqual([
      ['person', 'line', 'สวัสดีครับ'],
      ['person', 'line', 'ระบบแล็บช้ามาก'],
      ['person', 'line', 'ช่วยดูหน่อย'],
      ['ai', 'line', 'รับทราบครับ ช่วยดูให้แล้ว'],
    ])
    expect((await personal(dev)).kind).toBe('personal')
    expect(await db().select().from(channelChatBatches)).toHaveLength(0)
  })

  it('the longest wait flushes a person who keeps writing', async () => {
    await app.close()
    await line.stop()
    await tg.stop()
    await start({ telegramChatDebounceSeconds: 0.5, telegramChatMaxWaitSeconds: 0.8 })
    await link(dev, 'telegram', String(TG_CHAT))
    for (let i = 0; i < 8; i++) {
      await tgWebhook(tgMsg({ text: `ข้อความ ${i}` }))
      await channelChatIdle()
      await new Promise((r) => setTimeout(r, 200))
    }
    await settle()
    // Never quiet for 0.5 s while writing, so only the 0.8 s cap (and the final pause) answers.
    expect(model.doStreamCalls.length).toBeGreaterThanOrEqual(2)
    expect(model.doStreamCalls.length).toBeLessThan(8)
    const msgs = await history(dev)
    expect(msgs.filter((m) => m.authorKind === 'person')).toHaveLength(8)
    expect(msgs.filter((m) => m.authorKind === 'ai').length).toBe(model.doStreamCalls.length)
  })

  it('Telegram: typing while waiting, a long Thai reply split under 4096 characters, a redelivered update stored once', async () => {
    await link(dev, 'telegram', String(TG_CHAT))
    const long = 'ระบบทำงานปกติครับ '.repeat(500)
    play({ text: long })
    const update = tgMsg({ text: 'สถานะระบบเป็นอย่างไร' })
    await tgWebhook(update)
    await tgWebhook(update)
    await settle()
    expect(tg.actions.some((a) => a.action === 'typing' && a.chatId === String(TG_CHAT))).toBe(true)
    expect(tg.messages.length).toBeGreaterThan(2)
    for (const m of tg.messages) expect(m.text.length).toBeLessThanOrEqual(4096)
    expect(tg.messages.map((m) => m.text).join(' ').replace(/\s+/g, ' ')).toBe(long.trim().replace(/\s+/g, ' '))
    expect((await history(dev)).filter((m) => m.authorKind === 'person')).toHaveLength(1)
  })

  it('Telegram (1.41.0): a multi-step turn shows a work-status message edited in place, marked done, then the answer', async () => {
    await link(dev, 'telegram', String(TG_CHAT))
    play({ toolCalls: [{ name: 'search_knowledge', input: { query: 'ระบบ login' } }] }, { toolCalls: [{ name: 'my_todo', input: {} }] }, { text: 'คำตอบสุดท้าย' })
    await tgWebhook(tgMsg({ text: 'ระบบ login ทำงานอย่างไร' }))
    await settle()
    const texts = tg.messages.map((m) => m.text)
    expect(texts[0]).toMatch(/^กำลังทำงาน… \(1 ขั้น\)\nค้น knowledge: ระบบ login/)
    expect(texts.at(-1)).toBe('คำตอบสุดท้าย')
    expect(tg.edits.at(-1)?.text).toBe('เสร็จแล้ว (2 ขั้น)')
  })

  it('a one-step answer sends no work-status message', async () => {
    await link(dev, 'telegram', String(TG_CHAT))
    play({ text: 'ตอบเลย' })
    await tgWebhook(tgMsg({ text: 'สวัสดี' }))
    await settle()
    expect(tg.messages.map((m) => m.text)).toEqual(['ตอบเลย'])
    expect(tg.edits).toEqual([])
  })

  it('an expired LINE reply token falls back to push; an exhausted push quota keeps the reply on the web and is audited', async () => {
    await link(dev, 'line', LINE_USER)
    play({ text: 'คำตอบแรก' })
    await lineWebhook([lineText('ถามหนึ่ง', { replyToken: 'expired-1' })])
    await settle()
    expect(line.sent).toEqual([{ kind: 'push', text: 'คำตอบแรก', quickReplies: [] }])

    line.pushQuotaExceeded = true
    play({ text: 'คำตอบสอง' })
    await lineWebhook([lineText('ถามสอง', { replyToken: 'expired-2' })])
    await settle()
    const last = (await history(dev)).at(-1)!
    expect(last).toMatchObject({ authorKind: 'ai', text: 'คำตอบสอง', source: 'web' })
    const rows = await db().select().from(settingsAudit).where(eq(settingsAudit.action, 'channel_chat.push_quota'))
    expect(rows).toHaveLength(1)
    expect(JSON.stringify(rows)).not.toContain(CREDS.lineChannelAccessToken)
  })

  it('a web turn and a LINE turn share one conversation; the web reply is not pushed to LINE', async () => {
    await link(dev, 'line', LINE_USER)
    const c = await personal(dev)
    play({ text: 'ตอบจากเว็บ' })
    const res = await app.inject({ method: 'POST', url: `/conversations/${c.id}/messages`, headers: auth(dev), payload: { text: 'ถามจากเว็บ' } })
    expect(res.statusCode).toBe(201)
    await settle()
    expect(line.sent).toHaveLength(0)
    play({ text: 'ตอบทาง LINE' })
    await lineWebhook([lineText('ถามจาก LINE')])
    await settle()
    expect((await history(dev)).map((m) => [m.source, m.text])).toEqual([
      ['web', 'ถามจากเว็บ'],
      ['web', 'ตอบจากเว็บ'],
      ['line', 'ถามจาก LINE'],
      ['line', 'ตอบทาง LINE'],
    ])
    // The model saw the web turn too: one conversation everywhere.
    expect(JSON.stringify(model.doStreamCalls.at(-1)!.prompt)).toContain('ถามจากเว็บ')
  })

  it('the department AI budget applies as on the web: the person is told on LINE', async () => {
    await link(dev, 'line', LINE_USER)
    await db().update(departmentSettings).set({ aiBudgetUsd: '0.01' }).where(eq(departmentSettings.id, 1))
    await db().insert(aiCalls).values({ projectId: null, job: 'fast', ok: true, costUsd: '0.010000' })
    await lineWebhook([lineText('สวัสดี')])
    await settle()
    expect(model.doStreamCalls).toHaveLength(0)
    expect(line.sent[0]!.text).toContain('งบประมาณ AI ของเดือนนี้หมดแล้ว')
    expect((await history(dev)).at(-1)).toMatchObject({ authorKind: 'system', text: expect.stringMatching(/^\[\[secretary\.failed:budget_exceeded:[0-9a-f-]{36}\]\]$/), source: 'line' })
  })

  it('rate-limits a flood per person, with one notice and one audit row', async () => {
    await link(dev, 'telegram', String(TG_CHAT))
    for (let i = 0; i < 24; i++) await tgWebhook(tgMsg({ text: `spam ${i}` }))
    await settle()
    expect((await history(dev)).filter((m) => m.authorKind === 'person')).toHaveLength(20)
    expect(tg.messages.filter((m) => m.text.includes('Too many messages'))).toHaveLength(1)
    const rows = await db().select().from(settingsAudit).where(eq(settingsAudit.action, 'channel_chat.rate_limited'))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ actorPerson: dev.id, source: 'telegram' })
    expect(JSON.stringify(rows)).not.toContain('spam')
  })
})

describe('chat from LINE / Telegram: attachments', () => {
  // Text extraction (the PDF reader's first load) takes a while: a longer quiet window keeps one turn.
  beforeEach(() => start({ lineChatDebounceSeconds: 2, lineChatMaxWaitSeconds: 10, telegramChatDebounceSeconds: 2, telegramChatMaxWaitSeconds: 10 }))

  it('LINE image and file messages are downloaded into storage as chat attachments, listed and downloadable on the web', async () => {
    await link(dev, 'line', LINE_USER)
    const png = Buffer.from('89504e470d0a1a0a-fake-png', 'utf8')
    line.contents.set('9001', { type: 'image/png', body: png })
    line.contents.set('9002', { type: 'application/pdf', body: Buffer.from('%PDF-1.4 fake') })
    await lineWebhook([lineMsg({ type: 'image', id: '9001', contentProvider: { type: 'line' } })])
    await lineWebhook([lineMsg({ type: 'file', id: '9002', fileName: 'ใบเสนอราคา.pdf', fileSize: 13 })])
    await lineWebhook([lineText('ดูไฟล์ให้หน่อย')])
    await settle()
    const msgs = await history(dev)
    const files = msgs.flatMap((m) => m.attachments)
    expect(files.map((f) => [f.fileName, f.contentType, f.noAi])).toEqual([
      ['line-image-9001.jpg', 'image/png', false],
      ['ใบเสนอราคา.pdf', 'application/pdf', false],
    ])
    const c = await personal(dev)
    const dl = await app.inject({ url: `/conversations/${c.id}/attachments/${files[0]!.id}/download`, headers: auth(dev) })
    expect(dl.statusCode).toBe(200)
    expect(dl.rawPayload.equals(png)).toBe(true)
    // The AI sees the files by name (no content), in the same single turn.
    expect(model.doStreamCalls).toHaveLength(1)
    expect(sent()).toContain('ใบเสนอราคา.pdf')
  })

  it('Telegram photos, documents and voice notes are stored (audio too); videos and oversized files are refused with a notice', async () => {
    await link(dev, 'telegram', String(TG_CHAT))
    tg.files.set('photo-big', { path: 'photos/p1.jpg', type: 'image/jpeg', body: Buffer.from('jpeg-bytes') })
    tg.files.set('doc-1', { path: 'documents/d1.csv', type: 'text/csv', body: Buffer.from('a,b\n1,2') })
    tg.files.set('voice-1', { path: 'voice/v1.oga', type: 'audio/ogg', body: Buffer.from('OggS-voice') })
    await tgWebhook(tgMsg({ photo: [{ file_id: 'photo-small', width: 90 }, { file_id: 'photo-big', width: 800 }], caption: 'หน้าจอค้าง' }))
    await tgWebhook(tgMsg({ document: { file_id: 'doc-1', file_name: 'ผล.csv', mime_type: 'text/csv', file_size: 7 } }))
    await tgWebhook(tgMsg({ voice: { file_id: 'voice-1', mime_type: 'audio/ogg', file_size: 10, duration: 2 } }))
    await tgWebhook(tgMsg({ video: { file_id: 'video-1', mime_type: 'video/mp4', file_size: 100 } }))
    await tgWebhook(tgMsg({ document: { file_id: 'huge', file_name: 'big.pdf', mime_type: 'application/pdf', file_size: 30 * 1024 * 1024 } }))
    await settle()
    const msgs = await history(dev)
    const files = msgs.flatMap((m) => m.attachments.map((a) => [a.contentType, a.sizeBytes]))
    expect(files).toEqual([
      ['image/jpeg', 10],
      ['text/csv', 7],
      ['audio/ogg', 10],
    ])
    expect(msgs.find((m) => m.attachments.length && m.text === 'หน้าจอค้าง')).toBeTruthy()
    const notices = tg.messages.map((m) => m.text).filter((t) => t.includes('was not saved'))
    expect(notices).toHaveLength(2)
    expect(notices.some((t) => t.includes('not supported'))).toBe(true)
    expect(notices.some((t) => t.includes('too large'))).toBe(true)
    // The big file was never downloaded.
    expect(tg.requests.some((r) => r.path.includes('getFile') && JSON.stringify(r.body).includes('huge'))).toBe(false)
  })

  it('a person who marks LINE / Telegram files "do not send to AI" gets noAi files: the AI never sees their names', async () => {
    await link(dev, 'line', LINE_USER)
    const put = await app.inject({ method: 'PUT', url: '/me/channel-chat', headers: auth(dev), payload: { filesNoAi: true } })
    expect(put.json()).toEqual({ available: { line: true, telegram: true }, filesNoAi: true })
    line.contents.set('9100', { type: 'application/pdf', body: Buffer.from('%PDF secret') })
    await lineWebhook([lineMsg({ type: 'file', id: '9100', fileName: 'ข้อมูลผู้ป่วยลับ.pdf', fileSize: 11 })])
    await lineWebhook([lineText('เก็บไฟล์นี้ไว้')])
    await settle()
    const [row] = await db().select().from(attachments)
    expect(row!.noAi).toBe(true)
    expect(sent()).not.toContain('ข้อมูลผู้ป่วยลับ')
    expect(sent()).toContain('not available to the assistant')
  })
})

describe('chat from LINE / Telegram: role and scope', () => {
  beforeEach(() => start())

  it('a requester gets the requester secretary in their intake conversation: their own requests only, no staff data', async () => {
    await link(nurse, 'telegram', String(TG_CHAT))
    const p = (await app.inject({ method: 'POST', url: '/projects', headers: auth(admin), payload: { name: 'โครงการลับของทีม' } })).json() as { id: string }
    expect(p.id).toBeTruthy()
    play({ toolCalls: [{ name: 'my_requests', input: {} }] }, { text: 'คุณยังไม่มีคำขอค่ะ' })
    await tgWebhook(tgMsg({ text: 'คำขอของฉันถึงไหนแล้ว' }))
    await settle()
    expect((await personal(nurse)).kind).toBe('intake')
    const system = model.doStreamCalls[0]!.prompt.find((m) => m.role === 'system')!
    expect(JSON.stringify(system)).not.toContain('โครงการลับของทีม')
    // The requester tool set: no knowledge search over staff projects.
    expect(JSON.stringify(model.doStreamCalls[0]!.tools)).not.toContain('search_knowledge')
    expect(tg.messages.at(-1)!.text).toBe('คุณยังไม่มีคำขอค่ะ')
  })

  it('with chat for staff only, a requester is told to use the web; staff chat as usual', async () => {
    await app.close()
    await line.stop()
    await tg.stop()
    await start({ telegramChatAudience: 'staff' })
    await link(nurse, 'telegram', '1001')
    await link(dev, 'telegram', '1002')
    await tgWebhook(tgMsg({ text: 'สวัสดี' }, 1001))
    await tgWebhook(tgMsg({ text: 'สวัสดี' }, 1002))
    await settle()
    expect(tg.messages.find((m) => m.chatId === '1001')!.text).toContain('cannot chat with the assistant here')
    expect(tg.messages.find((m) => m.chatId === '1002')!.text).toBe('ok')
    expect(await history(nurse)).toHaveLength(0)
    expect((await app.inject({ url: '/me/channel-chat', headers: auth(nurse) })).json()).toMatchObject({ available: { line: true, telegram: false } })
  })

  it('staff get confirm / dismiss buttons for a proposal; pressing one decides it as on the web', async () => {
    await link(dev, 'telegram', String(TG_CHAT))
    const p = (await app.inject({ method: 'POST', url: '/projects', headers: auth(admin), payload: { name: 'ระบบแล็บ' } })).json() as { id: string }
    await app.inject({ method: 'PUT', url: `/projects/${p.id}/members/${dev.id}`, headers: auth(admin), payload: { roles: ['PM'] } })
    const wi = (await app.inject({ method: 'POST', url: `/projects/${p.id}/work-items`, headers: auth(dev), payload: { title: 'แก้ระบบแล็บช้า', templateKey: 'bug-fix' } })).json() as { id: string }
    play(
      { toolCalls: [{ name: 'propose_priority', input: { workItemId: wi.id, priority: 'high', reason: 'ผู้ใช้รอนาน' } }] },
      { text: 'เตรียมข้อเสนอให้แล้ว กดยืนยันได้เลย' },
    )
    await tgWebhook(tgMsg({ text: 'ขอเพิ่มความสำคัญงานแก้ระบบแล็บช้า' }))
    await settle()
    const [proposal] = await db().select().from(proposals)
    expect(tg.messages.at(-1)!.text).toContain('แก้ระบบแล็บช้า')
    expect(tg.buttons.at(-1)).toEqual([
      { text: 'ยืนยัน', data: `yoda:p:${proposal!.id}:a` },
      { text: 'ยกเลิก', data: `yoda:p:${proposal!.id}:r` },
    ])
    await tgWebhook({ update_id: ++seq, callback_query: { id: 'cb-1', from: { id: TG_CHAT }, data: `yoda:p:${proposal!.id}:a`, message: { message_id: 1, chat: { id: TG_CHAT, type: 'private' } } } })
    await settle()
    const [after] = await db().select().from(proposals).where(eq(proposals.id, proposal!.id))
    expect(after!.state).toBe('accepted')
    expect(after!.decidedBy).toBe(dev.id)
    expect(tg.messages.at(-1)!.text).toContain('Confirmed')
    expect(tg.requests.some((r) => r.path.endsWith('/answerCallbackQuery'))).toBe(true)
    // A stranger's button press decides nothing.
    await tgWebhook({ update_id: ++seq, callback_query: { id: 'cb-2', from: { id: 1 }, data: `yoda:p:${proposal!.id}:r`, message: { message_id: 1, chat: { id: 4242, type: 'private' } } } })
    await settle()
    expect((await db().select().from(proposals).where(eq(proposals.id, proposal!.id)))[0]!.state).toBe('accepted')
  })

  it('a personal calendar card (1.71.0) is text with a ยืนยัน postback; pressing it adds the entry to the person\'s own calendar, once', async () => {
    await link(dev, 'line', LINE_USER)
    const day = new Date(Date.now() + 9 * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Bangkok' })
    play({ toolCalls: [{ name: 'propose_personal_entry', input: { title: 'หมอฟัน', date: day, start: '14:00', location: 'คลินิก' } }] }, { text: 'เตรียมนัดไว้แล้ว กดยืนยันได้เลย' })
    await lineWebhook([lineText('นัดหมอฟันบ่ายสอง')])
    await settle()
    expect(await db().select().from(personalEntries)).toEqual([])
    const last = line.sent.at(-1)!
    expect(last.text).toContain('เพิ่มนัดหมาย (ยังไม่ได้บันทึก): หมอฟัน')
    expect(last.text).toContain('ที่: คลินิก')
    const reply = (await history(dev)).at(-1)!
    expect(last.quickReplies).toEqual([{ label: 'ยืนยัน', data: `yoda:e:${reply.id}:0` }])
    const postback = (id: string) => ({ type: 'postback', webhookEventId: id, timestamp: Date.now(), replyToken: `reply-${++seq}`, source: { type: 'user', userId: LINE_USER }, postback: { data: `yoda:e:${reply.id}:0` } })
    await lineWebhook([postback('ev-personal')])
    await settle()
    expect(line.sent.at(-1)!.text).toContain('เพิ่มนัดหมายแล้ว')
    await lineWebhook([postback('ev-personal-2')])
    await settle()
    const rows = await db().select().from(personalEntries)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ personId: dev.id, title: 'หมอฟัน', source: 'chat' })
  })

  it('a noAi project stays out of the AI from LINE as on the web', async () => {
    await link(dev, 'line', LINE_USER)
    const p = (await app.inject({ method: 'POST', url: '/projects', headers: auth(admin), payload: { name: 'โครงการปิด' } })).json() as { id: string }
    await app.inject({ method: 'PUT', url: `/projects/${p.id}/members/${dev.id}`, headers: auth(admin), payload: { roles: ['DEV'] } })
    await app.inject({ method: 'POST', url: '/knowledge', headers: auth(dev), payload: { scope: 'project', projectId: p.id, type: 'document', title: 'บันทึกปิด', body: 'รหัส VIP-9931 ห้ามส่ง' } })
    expect((await app.inject({ method: 'PATCH', url: `/projects/${p.id}`, headers: auth(admin), payload: { noAi: true } })).statusCode).toBe(200)
    play({ toolCalls: [{ name: 'search_knowledge', input: { query: 'VIP-9931', projectId: p.id } }] }, { text: 'เข้าถึงไม่ได้ครับ' })
    await lineWebhook([lineText('VIP-9931 คืออะไร')])
    await settle()
    expect(sent()).not.toContain('ห้ามส่ง')
    expect(sent()).not.toContain('โครงการปิด')
    expect(line.sent.at(-1)!.text).toBe('เข้าถึงไม่ได้ครับ')
  })
})

describe('rendering', () => {
  it('markdown becomes plain text with absolute links; markers are Thai then English', () => {
    expect(plainText('## สรุป\n**สำคัญ** ดู [งาน](/work-items/1)\n- ข้อหนึ่ง\n```\ncode\n```', 'https://yoda.example')).toBe(
      'สรุป\nสำคัญ ดู งาน (https://yoda.example/work-items/1)\n• ข้อหนึ่ง\ncode',
    )
    expect(markerText('[[secretary.failed:no_ai]]')).toContain('do not send to AI')
    expect(markerText('ข้อความธรรมดา')).toBeNull()
  })

  it('splits at line breaks, never inside a surrogate pair, within the limit', () => {
    const parts = splitText(`${'ก'.repeat(30)}\n${'ข'.repeat(30)}`, 40)
    expect(parts).toEqual(['ก'.repeat(30), 'ข'.repeat(30)])
    const emoji = splitText('😀'.repeat(10), 5)
    for (const p of emoji) expect(p.length).toBeLessThanOrEqual(5)
    expect(emoji.join('')).toBe('😀'.repeat(10))
  })
})

describe('chat from LINE / Telegram: intake buttons', () => {
  beforeEach(() => start())

  const askWho: Turn[] = [
    { toolCalls: [{ name: 'intake_update', input: { type: 'access', answers: { system: 'ระบบห้องยา' } } }] },
    { toolCalls: [{ name: 'ask_intake_question', input: { field: 'who', question: 'สิทธิ์นี้สำหรับใครครับ', choices: ['ตัวฉันเอง', 'คนในหน่วยงาน'] } }] },
    { text: 'สิทธิ์นี้สำหรับใครครับ' },
  ]
  const summarise: Turn[] = [
    { toolCalls: [{ name: 'intake_update', input: { answers: { who: 'ตัวฉันเอง', level: 'ดูอย่างเดียว', reason: 'ดูผลยา', urgency: 'ปกติ' } } }] },
    { toolCalls: [{ name: 'intake_summary', input: { title: 'ขอสิทธิ์ดูระบบห้องยา', description: 'ขอสิทธิ์ดูอย่างเดียว', confidence: 'high' } }] },
    { text: 'ตรวจสรุปนะครับ' },
  ]

  it('LINE: an intake question gets postback answer buttons bound to the card; a pressed one is recorded', async () => {
    await link(nurse, 'line', LINE_USER)
    play(...askWho)
    await lineWebhook([lineText('ขอสิทธิ์เข้าระบบห้องยา')])
    await settle()
    const reply = (await history(nurse)).at(-1)!
    const last = line.sent.at(-1)!
    expect(last.text).toBe('สิทธิ์นี้สำหรับใครครับ')
    expect(last.quickReplies).toEqual([
      { label: 'ตัวฉันเอง', data: `yoda:c:${reply.id}:0` },
      { label: 'คนในหน่วยงาน', data: `yoda:c:${reply.id}:1` },
      { label: 'ข้าม / ไม่ทราบ', data: `yoda:c:${reply.id}:s` },
    ])
    // Pressing a button is a postback; the answer is recorded as the person's message without the AI.
    play({ text: 'ต้องการสิทธิ์ระดับไหนครับ' })
    const postback = (data: string, id: string) => ({ type: 'postback', webhookEventId: id, timestamp: Date.now(), replyToken: `reply-${++seq}`, source: { type: 'user', userId: LINE_USER }, postback: { data } })
    await lineWebhook([postback(`yoda:c:${reply.id}:0`, 'ev-answer-who')])
    await settle()
    const [s] = await db().select().from(intakeSessions)
    expect(s!.fields.who).toEqual({ value: 'ตัวฉันเอง', by: 'choice' })
    expect((await history(nurse)).filter((m) => m.authorKind === 'person').map((m) => [m.text, m.source])).toContainEqual(['ตัวฉันเอง', 'line'])
  })

  it('a question the reply leaves out is still shown above its buttons', async () => {
    await link(nurse, 'line', LINE_USER)
    play(...askWho.slice(0, 2), { text: 'รับทราบครับ' })
    await lineWebhook([lineText('ขอสิทธิ์เข้าระบบห้องยา')])
    await settle()
    expect(line.sent.at(-1)!.text).toContain('รับทราบครับ')
    expect(line.sent.at(-1)!.text).toContain('สิทธิ์นี้สำหรับใครครับ')
  })

  it('several requests: one summary and one numbered pair of buttons each', async () => {
    await link(nurse, 'line', LINE_USER)
    const access = (title: string, system: string) => ({ title, type: 'access', answers: { system, who: 'ตัวฉันเอง', level: 'ดูอย่างเดียว', reason: 'ดูผล', urgency: 'ปกติ' } })
    play({ toolCalls: [{ name: 'split_intake', input: { requests: [access('ขอสิทธิ์ห้องยา', 'ห้องยา'), access('ขอสิทธิ์ห้องแล็บ', 'ห้องแล็บ')] } }] }, { text: 'แยกเป็นสองคำขอครับ' })
    await lineWebhook([lineText('ขอสิทธิ์ห้องยา และขอสิทธิ์ห้องแล็บ แยกกันนะ')])
    await settle()
    const last = line.sent.at(-1)!
    expect(last.text).toContain('(1) สรุปคำขอ: ขอสิทธิ์ห้องยา')
    expect(last.text).toContain('(2) สรุปคำขอ: ขอสิทธิ์ห้องแล็บ')
    expect(last.quickReplies!.map((q) => q.label)).toEqual(['ยืนยันส่ง 1', 'แก้ไข 1', 'ยืนยันส่ง 2', 'แก้ไข 2'])
    expect(new Set(last.quickReplies!.map((q) => q.data)).size).toBe(4)
  })

  it('Telegram keeps the confirm and edit buttons even for the last of six requests', async () => {
    await link(nurse, 'telegram', String(TG_CHAT))
    const requests = Array.from({ length: 6 }, (_, i) => ({
      title: `ขอสิทธิ์ระบบ ${i + 1}`, type: 'access', answers: { system: `ระบบ ${i + 1}`, who: 'ตัวฉันเอง', level: 'ดูอย่างเดียว', reason: 'ดูผล', urgency: 'ปกติ' },
    }))
    play({ toolCalls: [{ name: 'split_intake', input: { requests } }] }, { text: 'แยกเป็นหกคำขอครับ' })
    await tgWebhook(tgMsg({ text: 'ขอสิทธิ์แยกกันหกระบบ' }))
    await settle()
    const buttons = tg.buttons.at(-1)!
    expect(buttons.map(b => b.text)).toEqual(requests.flatMap((_, i) => [`ยืนยันส่ง ${i + 1}`, `แก้ไข ${i + 1}`]))
    expect(new Set(buttons.map(b => b.data)).size).toBe(12)
  })

  it('Telegram: answer buttons are inline keyboard callbacks; pressing one answers like typing it', async () => {
    await link(nurse, 'telegram', String(TG_CHAT))
    play(...askWho)
    await tgWebhook(tgMsg({ text: 'ขอสิทธิ์เข้าระบบห้องยา' }))
    await settle()
    const reply = (await history(nurse)).at(-1)!
    expect(tg.buttons.at(-1)).toEqual([
      { text: 'ตัวฉันเอง', data: `yoda:c:${reply.id}:0` },
      { text: 'คนในหน่วยงาน', data: `yoda:c:${reply.id}:1` },
      { text: 'ข้าม / ไม่ทราบ', data: `yoda:c:${reply.id}:s` },
    ])
    play({ text: 'ต้องการสิทธิ์ระดับไหนครับ' })
    const press = { update_id: ++seq, callback_query: { id: 'cb-choice', from: { id: TG_CHAT }, data: `yoda:c:${reply.id}:1`, message: { message_id: 1, chat: { id: TG_CHAT, type: 'private' } } } }
    await tgWebhook(press)
    await tgWebhook(press) // a retried update: answered once
    await settle()
    const msgs = await history(nurse)
    expect(msgs.filter((m) => m.authorKind === 'person').map((m) => [m.text, m.source])).toEqual([
      ['ขอสิทธิ์เข้าระบบห้องยา', 'telegram'],
      ['คนในหน่วยงาน', 'telegram'],
    ])
    const [s] = await db().select().from(intakeSessions)
    expect(s!.fields.who).toEqual({ value: 'คนในหน่วยงาน', by: 'choice' })
    expect(tg.messages.at(-1)!.text).toBe('ต้องการสิทธิ์ระดับไหนครับ')
  })

  it('LINE: the summary is sent as text with confirm / edit postbacks; confirm files the request and says so', async () => {
    // The request has no project: it waits in the shared space's inbox (1.90), which a started install always has.
    await ensureSharedSpace(db())
    await link(nurse, 'line', LINE_USER)
    play(...askWho)
    await lineWebhook([lineText('ขอสิทธิ์เข้าระบบห้องยา')])
    await settle()
    play(...summarise)
    await lineWebhook([lineText('ตัวฉันเอง ขอดูอย่างเดียว ไว้ดูผลยา ไม่ด่วน')])
    await settle()
    const [s] = await db().select().from(intakeSessions)
    const last = line.sent.at(-1)!
    expect(last.text).toContain('สรุปคำขอ: ขอสิทธิ์ดูระบบห้องยา')
    expect(last.text).toContain('“ดูอย่างเดียว”')
    expect(last.quickReplies).toEqual([
      { label: 'ยืนยันส่ง', data: `yoda:i:${s!.id}:${s!.version}:c` },
      { label: 'แก้ไข', data: `yoda:i:${s!.id}:${s!.version}:e` },
    ])
    const postback = (data: string, id: string) => ({ type: 'postback', webhookEventId: id, timestamp: Date.now(), replyToken: `reply-${++seq}`, source: { type: 'user', userId: LINE_USER }, postback: { data } })
    await lineWebhook([postback(`yoda:i:${s!.id}:${s!.version}:c`, 'ev-confirm')])
    await settle()
    // Request triage (1.90): the request waits in the team's inbox (source line), not as a proposal.
    expect(await db().select().from(proposals)).toHaveLength(0)
    const [req] = await db().select().from(requests)
    expect(req).toMatchObject({ source: 'line', state: 'new', filedBy: null })
    expect(await db().select().from(requestRequesters)).toMatchObject([{ requestId: req!.id, personId: nurse.id }])
    expect(line.sent.at(-1)!.text).toContain('ส่งคำขอถึงทีมแล้ว')
    expect((await history(nurse)).at(-1)).toMatchObject({ authorKind: 'system', text: '[[intake.sent]]', source: 'line' })
    // Pressing it again (an old message): nothing more is created.
    await lineWebhook([postback(`yoda:i:${s!.id}:${s!.version}:c`, 'ev-confirm-2')])
    await settle()
    expect(await db().select().from(requests)).toHaveLength(1)
    expect(line.sent.at(-1)!.text).toContain('This summary was changed or already sent')
  })

  it('Telegram: edit reopens the intake and goes to the secretary as an "edit" message', async () => {
    await link(nurse, 'telegram', String(TG_CHAT))
    play(...askWho)
    await tgWebhook(tgMsg({ text: 'ขอสิทธิ์เข้าระบบห้องยา' }))
    await settle()
    play(...summarise)
    await tgWebhook(tgMsg({ text: 'ตัวฉันเอง ดูอย่างเดียว' }))
    await settle()
    const [s] = await db().select().from(intakeSessions)
    expect(tg.buttons.at(-1)).toEqual([
      { text: 'ยืนยันส่ง', data: `yoda:i:${s!.id}:${s!.version}:c` },
      { text: 'แก้ไข', data: `yoda:i:${s!.id}:${s!.version}:e` },
    ])
    play({ text: 'ต้องการแก้ส่วนไหนครับ' })
    await tgWebhook({ update_id: ++seq, callback_query: { id: 'cb-edit', from: { id: TG_CHAT }, data: `yoda:i:${s!.id}:${s!.version}:e`, message: { message_id: 1, chat: { id: TG_CHAT, type: 'private' } } } })
    await settle()
    const [after] = await db().select().from(intakeSessions)
    expect(after).toMatchObject({ state: 'collecting', version: s!.version + 1 })
    expect((await history(nurse)).slice(-2).map((m) => [m.authorKind, m.text])).toEqual([['person', 'แก้ไข'], ['ai', 'ต้องการแก้ส่วนไหนครับ']])
    expect(await db().select().from(proposals)).toHaveLength(0)
  })
})

describe('chat from LINE / Telegram: several conversations', () => {
  beforeEach(() => start())

  const convs = async (who: Who): Promise<Conversation[]> => (await app.inject({ url: '/conversations', headers: auth(who) })).json()
  const msgsOf = async (who: Who, id: string): Promise<Message[]> => (await app.inject({ url: `/conversations/${id}/messages`, headers: auth(who) })).json()

  it('/new starts a conversation the next messages go to; /chats lists them with buttons that switch', async () => {
    await link(dev, 'telegram', String(TG_CHAT))
    play({ text: 'ตอบในห้องแรก' })
    await tgWebhook(tgMsg({ text: 'เรื่องแรก' }))
    await settle()
    const [first] = await convs(dev)
    expect((await msgsOf(dev, first!.id)).map((m) => m.text)).toContain('เรื่องแรก')

    await tgWebhook(tgMsg({ text: '/new' }))
    await settle()
    expect(tg.messages.at(-1)!.text).toContain('เริ่มบทสนทนาใหม่แล้ว')
    // The command itself is not a message, and costs no AI call.
    const calls = model.doStreamCalls.length
    play({ text: 'ตอบในห้องใหม่' })
    await tgWebhook(tgMsg({ text: 'เรื่องที่สอง' }))
    await settle()
    expect(model.doStreamCalls.length).toBe(calls + 1)
    const list = await convs(dev)
    expect(list).toHaveLength(2)
    const second = list.find((c) => c.id !== first!.id)!
    expect((await msgsOf(dev, second.id)).map((m) => m.text)).toEqual(['เรื่องที่สอง', 'ตอบในห้องใหม่'])
    expect((await msgsOf(dev, first!.id)).map((m) => m.text)).not.toContain('เรื่องที่สอง')

    await tgWebhook(tgMsg({ text: '/chats@yoda_test_bot' }))
    await settle()
    expect(tg.messages.at(-1)!.text).toContain('▶')
    const buttons = tg.buttons.at(-1)!
    expect(buttons).toEqual([{ text: expect.any(String), data: `yoda:s:${first!.id}` }])
    await tgWebhook({ update_id: ++seq, callback_query: { id: 'cb-s', from: { id: TG_CHAT }, data: `yoda:s:${first!.id}`, message: { message_id: 1, chat: { id: TG_CHAT, type: 'private' } } } })
    await settle()
    expect(tg.messages.at(-1)!.text).toContain('สลับไปที่')
    play({ text: 'กลับมาห้องแรก' })
    await tgWebhook(tgMsg({ text: 'ต่อเรื่องแรก' }))
    await settle()
    expect((await msgsOf(dev, first!.id)).map((m) => m.text)).toEqual(expect.arrayContaining(['ต่อเรื่องแรก', 'กลับมาห้องแรก']))
  })

  it('a switch button cannot reach someone else’s conversation', async () => {
    await link(dev, 'telegram', String(TG_CHAT))
    const other = (await app.inject({ method: 'POST', url: '/conversations/own', headers: auth(nurse), payload: {} })).json() as Conversation
    await tgWebhook({ update_id: ++seq, callback_query: { id: 'cb-x', from: { id: TG_CHAT }, data: `yoda:s:${other.id}`, message: { message_id: 1, chat: { id: TG_CHAT, type: 'private' } } } })
    await settle()
    expect(tg.messages.at(-1)!.text).toContain('ไม่พบบทสนทนานี้แล้ว')
    play({ text: 'ok' })
    await tgWebhook(tgMsg({ text: 'สวัสดี' }))
    await settle()
    expect(await msgsOf(nurse, other.id)).toHaveLength(0)
  })

  it('a message posted later (a runner result) is pushed to the person’s chat, with the conversation title when it is not the active one', async () => {
    await link(dev, 'telegram', String(TG_CHAT))
    const c = (await app.inject({ method: 'POST', url: '/conversations/own', headers: auth(dev), payload: { title: 'งานคิวห้องยา' } })).json() as Conversation
    await app.inject({ method: 'POST', url: '/conversations/own', headers: auth(dev), payload: {} })
    await tgWebhook(tgMsg({ text: '/new' }))
    await settle()
    const id = await runWork(deps, { id: null, kind: 'ai' }, (ctx) => postMessage(ctx, { conversationId: c.id, authorKind: 'ai', authorId: null, text: 'ผลจาก runner: เสร็จแล้ว' }))
    expect(await pushToChannels(deps, dev.id, id)).toBe(1)
    expect(tg.messages.at(-1)!.text).toContain('[งานคิวห้องยา]')
    expect(tg.messages.at(-1)!.text).toContain('ผลจาก runner: เสร็จแล้ว')
  })

  it('a project choice card becomes buttons that answer like typed text', async () => {
    await link(nurse, 'telegram', String(TG_CHAT))
    for (const name of ['Lab report', 'Lab web']) await app.inject({ method: 'POST', url: '/projects', headers: auth(admin), payload: { name } })
    const ids = (await db().select().from(projectsTable)).map((p) => p.id)
    play({ toolCalls: [{ name: 'ask_project_choice', input: { projectIds: ids } }] }, { text: 'หมายถึงระบบไหนครับ' })
    await tgWebhook(tgMsg({ text: 'ระบบแล็บเข้าไม่ได้' }))
    await settle()
    const buttons = tg.buttons.at(-1)!
    expect(buttons.map((b) => b.text)).toEqual(['Lab report', 'Lab web', 'ไม่ใช่ทั้งหมดนี้'])
    play({ text: 'รับทราบ Lab web' })
    await tgWebhook({ update_id: ++seq, callback_query: { id: 'cb-c', from: { id: TG_CHAT }, data: buttons[1]!.data, message: { message_id: 1, chat: { id: TG_CHAT, type: 'private' } } } })
    await settle()
    expect((await history(nurse)).map((m) => m.text)).toEqual(expect.arrayContaining(['Lab web', 'รับทราบ Lab web']))
  })
})


describe('chat from LINE / Telegram: review findings of PR #239', () => {
  beforeEach(() => start())

  /** A project with dev as PM and one open, triaged request of the nurse's exact duplicate title. */
  async function duplicateProject(): Promise<{ p: string; requestId: string }> {
    const p = (await app.inject({ method: 'POST', url: '/projects', headers: auth(admin), payload: { name: 'ระบบห้องยา' } })).json().id as string
    expect((await app.inject({ method: 'PUT', url: `/projects/${p}/members/${dev.id}`, headers: auth(admin), payload: { roles: ['PM'] } })).statusCode).toBe(200)
    expect((await app.inject({ method: 'POST', url: `/projects/${p}/work-items`, headers: auth(dev), payload: { title: 'คำขอเดิม', templateKey: 'bug-fix', requesterId: nurse.id } })).statusCode).toBe(201)
    const req = await app.inject({ method: 'POST', url: `/projects/${p}/requests`, headers: auth(dev), payload: { title: 'พิมพ์ใบสั่งยาไม่ได้', summary: 'หน้าพิมพ์ใบสั่งยาขาว' } })
    expect(req.statusCode, req.body).toBe(201)
    const requestId = req.json().requestId as string
    expect((await app.inject({ method: 'PATCH', url: `/requests/${requestId}`, headers: auth(dev), payload: { impact: 1 } })).statusCode).toBe(200)
    return { p, requestId }
  }
  const ANSWERS = { problem: 'กดพิมพ์ใบสั่งยาแล้วขึ้นหน้าขาว', where: 'ระบบห้องยา หน้าพิมพ์ใบสั่งยา', steps: 'เปิดใบสั่งยา แล้วกดพิมพ์', expected: 'พิมพ์ใบสั่งยาออกมา', affected: 'ทั้งหน่วยงาน', since: 'วันนี้', urgency: 'ปกติ' }
  const summaryInput = (title: string) => ({ title, description: 'กดพิมพ์ใบสั่งยาแล้วหน้าจอขาว', confidence: 'high', workflow: 'bug-fix', workflowConfidence: 'high', workflowReasonTh: 'ระบบผิดพลาด', workflowReasonEn: 'Broken' })
  const tgCallback = (data: string, id: string) => ({
    update_id: ++seq,
    callback_query: { id, from: { id: TG_CHAT }, data, message: { message_id: 1, chat: { id: TG_CHAT, type: 'private' } } },
  })
  const requesters = async (requestId: string) =>
    (await db().select().from(requestRequesters)).filter((r) => r.requestId === requestId)

  it('F3: an old Telegram Join on draft A never joins draft B; B\'s own live offer joins once', async () => {
    const { p, requestId } = await duplicateProject()
    await link(nurse, 'telegram', String(TG_CHAT))
    // Draft A matches the open request: the join / decline offer appears instead of a summary.
    play(
      { toolCalls: [
        { name: 'intake_update', input: { type: 'bug', projectId: p, answers: ANSWERS } },
        { name: 'intake_summary', input: summaryInput('พิมพ์ใบสั่งยาไม่ได้') },
      ] },
      { text: 'มีคำขอคล้ายกันอยู่แล้วครับ' },
    )
    await tgWebhook(tgMsg({ text: 'พิมพ์ใบสั่งยาไม่ได้' })); await settle()
    const replyA = (await history(nurse)).at(-1)!
    const buttonsA = tg.buttons.at(-1)!
    expect(buttonsA?.map((b) => b.text)).toEqual([ME_TOO_JOIN.th, `${ME_TOO_DECLINE.th.slice(0, 19)}…`])
    const joinA = buttonsA![0]!.data
    const declineA = buttonsA![1]!.data
    expect(joinA).toBe(`yoda:c:${replyA.id}:0`)

    // Decline A; it becomes a summary card.
    play({ toolCalls: [{ name: 'intake_summary', input: summaryInput('พิมพ์ใบสั่งยาไม่ได้') }] }, { text: 'สรุป A แล้วครับ' })
    await tgWebhook(tgCallback(declineA, 'cb-decline-a')); await settle()
    const [aAfter] = await db().select().from(intakeSessions).where(eq(intakeSessions.conversationId, (await personal(nurse)).id))
    expect(aAfter!.triage).toMatchObject({ meToo: 'declined' })
    expect(aAfter!.state).toBe('summarised')

    // Draft B matches too: a second offer. Capture its buttons for the positive path.
    play(
      { toolCalls: [{ name: 'intake_update', input: { another: true, type: 'bug', projectId: p, answers: ANSWERS } }] },
      { toolCalls: [{ name: 'intake_summary', input: summaryInput('พิมพ์ใบสั่งยาไม่ได้') }] },
      { text: 'มีคำขอคล้ายกันอีกใบครับ' },
    )
    await tgWebhook(tgMsg({ text: 'อีกเรื่อง พิมพ์ใบสั่งยาไม่ได้' })); await settle()
    const buttonsB = tg.buttons.at(-1)!
    expect(buttonsB?.map((b) => b.text)).toEqual([ME_TOO_JOIN.th, `${ME_TOO_DECLINE.th.slice(0, 19)}…`])
    const joinB = buttonsB![0]!.data
    const msgsBefore = (await history(nurse)).length

    // Press A's stale Join button: it must not post an answer or join B.
    await tgWebhook(tgCallback(joinA, 'cb-stale-join')); await settle()
    expect(await requesters(requestId)).toEqual([expect.objectContaining({ personId: dev.id, role: 'original' })])
    expect((await history(nurse)).length).toBe(msgsBefore)
    const sessions = await db().select().from(intakeSessions).where(eq(intakeSessions.conversationId, (await personal(nurse)).id))
    const b = sessions.find((s) => s.id !== aAfter!.id)!
    expect(b.state).toBe('collecting')
    expect(b.triage).toMatchObject({ meToo: 'offered' })

    // B's own live button joins B (single use: pressing it again does nothing more).
    play({ toolCalls: [{ name: 'join_request', input: {} }] }, { text: 'ร่วมคำขอให้แล้วครับ' })
    await tgWebhook(tgCallback(joinB, 'cb-join-b')); await settle()
    expect(await requesters(requestId)).toEqual(expect.arrayContaining([expect.objectContaining({ personId: nurse.id, role: 'me_too' })]))
    const joined = (await db().select().from(requestRequesters)).filter((r) => r.requestId === requestId)
    await tgWebhook(tgCallback(joinB, 'cb-join-b-again')); await settle()
    expect((await db().select().from(requestRequesters)).filter((r) => r.requestId === requestId)).toHaveLength(joined.length)
  })

  it('F3 (LINE): a stale LINE Join postback on A never reaches B either', async () => {
    const { p, requestId } = await duplicateProject()
    await link(nurse, 'line', LINE_USER)
    play(
      { toolCalls: [
        { name: 'intake_update', input: { type: 'bug', projectId: p, answers: ANSWERS } },
        { name: 'intake_summary', input: summaryInput('พิมพ์ใบสั่งยาไม่ได้') },
      ] },
      { text: 'มีคำขอคล้ายกันอยู่แล้วครับ' },
    )
    await lineWebhook([lineText('พิมพ์ใบสั่งยาไม่ได้')]); await settle()
    const buttonsA = line.sent.findLast((m) => m.quickReplies.length)!.quickReplies
    expect(buttonsA.map((b) => b.label)).toEqual([ME_TOO_JOIN.th, `${ME_TOO_DECLINE.th.slice(0, 19)}…`])
    const joinA = buttonsA[0]!.data
    const postback = (data: string, id: string) => ({ type: 'postback', webhookEventId: id, timestamp: Date.now(), replyToken: `reply-${++seq}`, source: { type: 'user', userId: LINE_USER }, postback: { data } })
    play({ toolCalls: [{ name: 'intake_summary', input: summaryInput('พิมพ์ใบสั่งยาไม่ได้') }] }, { text: 'สรุป A แล้วครับ' })
    await lineWebhook([postback(buttonsA[1]!.data, 'ev-line-decline')]); await settle()
    const [a] = await db().select().from(intakeSessions)
    expect(a!.triage).toMatchObject({ meToo: 'declined' })
    expect(a!.state).toBe('summarised')
    // Draft B.
    play(
      { toolCalls: [{ name: 'intake_update', input: { another: true, type: 'bug', projectId: p, answers: ANSWERS } }] },
      { toolCalls: [{ name: 'intake_summary', input: summaryInput('พิมพ์ใบสั่งยาไม่ได้') }] },
      { text: 'มีคำขอคล้ายกันอีกใบครับ' },
    )
    await lineWebhook([lineText('อีกเรื่อง พิมพ์ใบสั่งยาไม่ได้')]); await settle()
    const before = (await history(nurse)).length
    await lineWebhook([postback(joinA, 'ev-line-stale-join')]); await settle()
    expect((await db().select().from(requestRequesters)).filter((r) => r.requestId === requestId && r.personId === nurse.id && r.role === 'me_too')).toHaveLength(0)
    expect((await history(nurse)).length).toBe(before)
    const sessions = await db().select().from(intakeSessions)
    expect(sessions.some((s) => s.state === 'collecting' && (s.triage as { meToo?: string } | null)?.meToo === 'offered')).toBe(true)
  })

  it('F5: an old Telegram Skip for "who" does not skip the newer "level" question', async () => {
    await link(nurse, 'telegram', String(TG_CHAT))
    play(
      { toolCalls: [
        { name: 'intake_update', input: { type: 'access', answers: { system: 'ระบบห้องยา' } } },
        { name: 'ask_intake_question', input: { field: 'who', question: 'สิทธิ์นี้สำหรับใครครับ', choices: ['ตัวฉันเอง', 'คนในหน่วยงาน'] } },
      ] },
      { text: 'สิทธิ์นี้สำหรับใครครับ' },
    )
    await tgWebhook(tgMsg({ text: 'ขอสิทธิ์เข้าระบบห้องยา' })); await settle()
    const replyWho = (await history(nurse)).at(-1)!
    const oldSkip = `yoda:c:${replyWho.id}:s`
    const whoChoice = tg.buttons.at(-1)![0]!.data

    play({ toolCalls: [{ name: 'ask_intake_question', input: { field: 'level', question: 'ระดับไหนครับ', choices: ['ดูอย่างเดียว', 'แก้ไข'] } }] }, { text: 'ระดับไหนครับ' })
    await tgWebhook(tgCallback(whoChoice, 'cb-who')); await settle()
    let [s] = await db().select().from(intakeSessions)
    expect(s!.fields.who).toEqual({ value: 'ตัวฉันเอง', by: 'choice' })
    expect(s!.lastQuestion).toMatchObject({ field: 'level' })

    await tgWebhook(tgCallback(oldSkip, 'cb-old-skip')); await settle()
    ;[s] = await db().select().from(intakeSessions)
    expect(s!.fields.level).toBeUndefined()
    expect(s!.lastQuestion).toMatchObject({ field: 'level' })
    expect((await history(nurse)).filter((m) => m.authorKind === 'person').map((m) => m.text)).toEqual(['ขอสิทธิ์เข้าระบบห้องยา', 'ตัวฉันเอง'])
  })

  it('F5: a picker and an automatic question in one reply get distinct callbacks and the right button answers the question', async () => {
    await link(nurse, 'telegram', String(TG_CHAT))
    const names = ['Lab report', 'Lab web']
    const ids: string[] = []
    for (const name of names) ids.push((await app.inject({ method: 'POST', url: '/projects', headers: auth(admin), payload: { name } })).json().id)
    const NO_URGENCY = { what: 'ย้าย template จาก test ขึ้น production และคุมเวอร์ชัน', why: 'ต้องคัดลอกด้วยมือ', where: 'Lab report', users: 'ทั้งองค์กร' }
    play(
      { toolCalls: [{ name: 'ask_project_choice', input: { projectIds: ids } }] },
      { toolCalls: [{ name: 'split_intake', input: { requests: [
        { title: 'เรื่องแรก', type: 'feature', answers: NO_URGENCY },
        { title: 'เรื่องที่สอง', type: 'feature', answers: NO_URGENCY },
      ] } }] },
      { text: 'เลือกโครงการและตอบความเร่งด่วนครับ' },
    )
    await tgWebhook(tgMsg({ text: 'สองเรื่องนี้ขอแยกกันนะ' })); await settle()
    const buttons = tg.buttons.at(-1)!
    // 3 picker choices + 5 urgency choices (4 + skip) = 8 buttons; every callback names its card.
    expect(buttons).toHaveLength(8)
    expect(new Set(buttons.map((b) => b.data)).size).toBe(8)
    const normal = buttons.find((b) => b.text === 'ปกติ')!
    expect(normal).toBeDefined()
    expect(normal.data).toMatch(/^yoda:c:[0-9a-f-]{36}:1:\d+$/)

    // Pressing "ปกติ" answers the urgency question, not the project picker.
    play({ text: 'บันทึกความเร่งด่วนแล้วครับ' })
    await tgWebhook(tgCallback(normal.data, 'cb-question-normal')); await settle()
    let s = (await db().select().from(intakeSessions)).find((x) => x.title === 'เรื่องแรก')!
    expect(s.fields.urgency).toEqual({ value: 'normal', by: 'choice' })
    expect((await history(nurse)).filter((m) => m.authorKind === 'person').at(-1)!.text).toBe('ปกติ')

    // Pressing a project choice still sends the project's name as the person's message.
    const lab = buttons.find((b) => b.text === 'Lab report')!
    play({ text: 'รับทราบโครงการครับ' })
    await tgWebhook(tgCallback(lab.data, 'cb-project-lab')); await settle()
    expect((await history(nurse)).filter((m) => m.authorKind === 'person').at(-1)!.text).toBe('Lab report')
  })
})
