import type { ComposerInfo, Conversation, Message } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'
import { AiGateway } from '../src/ai/gateway.js'
import { attachments, awayPeriods, messages } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { viewerAwayMs, viewerClosed, viewerOpened } from '../src/live/viewers.js'
import { viewerWatch } from '../src/secretary/chat.js'
import { turnStream } from './ai-mocks.js'
import { mockModels, resetDb, testConfig, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

/**
 * 1.12.0, the chat composer: attachments numbered per message (the `[Image #1]` chips), images sent to a model
 * that reads them (else named with a note), files' text with the turn, "do not send to AI" respected, a retry
 * without images when the model refuses them, Stop, and the composer's info.
 */

type Turn = { text?: string; toolCalls?: { name: string; input: unknown }[] }
let app: FastifyInstance
let jobs: InlineJobQueue
let model: MockLanguageModelV4
let calls = 0
let failWithImages = false
let hold: Promise<void> | null = null
/** The first model call's turn, when it differs from `reply` (e.g. a tool call before the answer). */
let first: Turn | null = null
let staff: Who
let admin: Who

async function start(images: boolean, reply: Turn = { text: 'เห็นรูปแล้ว' }) {
  const db = await testDb()
  await resetDb(db)
  calls = 0
  failWithImages = false
  hold = null
  first = null
  model = new MockLanguageModelV4({
    modelId: 'claude-haiku-5-5',
    doStream: async ({ prompt, abortSignal }) => {
      calls++
      const hasImage = JSON.stringify(prompt).includes('"type":"file"') || JSON.stringify(prompt).includes('"type":"image"')
      if (calls === 1 && first) return { stream: turnStream(first) }
      if (failWithImages && hasImage) throw new Error('this model does not support image input')
      if (hold) {
        await Promise.race([hold, new Promise((_, rej) => abortSignal?.addEventListener('abort', () => rej(new Error('aborted'))))])
      }
      return { stream: turnStream(reply) }
    },
  })
  jobs = new InlineJobQueue({ onError: () => {} })
  const ai = new AiGateway({ db, bus: new LiveBus(), models: mockModels({ fast: model, images: { fast: images } }), config: testConfig() })
  app = await makeApp({ jobs, ai })
  admin = await login(app, 'boss')
  staff = await login(app, 'dev', { staff: true, name: 'คุณเดฟ' })
}

afterEach(async () => {
  hold = null
  viewerWatch.stopMs = 60_000
  viewerWatch.checkMs = 5_000
  await app?.close()
})

const call = (who: Who, method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })
const personal = async (who: Who): Promise<Conversation> => (await call(who, 'GET', '/conversations/personal')).json()

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

async function upload(who: Who, conversationId: string, name: string, type: string, body: Buffer, noAi = false): Promise<string> {
  const b = '----yodaComposer'
  const payload = Buffer.concat([
    Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="noAi"\r\n\r\n${noAi}\r\n`),
    Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`),
    body,
    Buffer.from(`\r\n--${b}--\r\n`),
  ])
  const r = await app.inject({ method: 'POST', url: `/conversations/${conversationId}/attachments`, headers: { ...auth(who), 'content-type': `multipart/form-data; boundary=${b}` }, payload })
  expect(r.statusCode).toBe(201)
  return r.json().id
}

async function say(who: Who, conversationId: string, text: string, attachmentIds: string[]): Promise<Message> {
  const res = await call(who, 'POST', `/conversations/${conversationId}/messages`, { text, attachmentIds })
  expect(res.statusCode).toBe(201)
  await jobs.drain()
  return res.json()
}

const lastPrompt = () => JSON.stringify(model.doStreamCalls.at(-1)!.prompt)
const userParts = () => {
  const user = model.doStreamCalls.at(-1)!.prompt.filter((m) => m.role === 'user').at(-1)!
  return user.content as { type: string; text?: string; mediaType?: string }[]
}

describe('chat composer: attachments to the AI', () => {
  it('an image goes to a model that reads images, numbered as the chip in the text says', async () => {
    await start(true)
    const c = await personal(staff)
    const img = await upload(staff, c.id, 'หน้าจอ.png', 'image/png', PNG)
    await say(staff, c.id, 'หน้านี้ [รูป #1] ไม่แสดงคิว', [img])
    const parts = userParts()
    expect(parts[0]!.text).toContain('หน้านี้ [รูป #1] ไม่แสดงคิว')
    expect(parts[0]!.text).toContain('[attachment #1: image "หน้าจอ.png"')
    expect(parts.some((p) => p.type === 'file' && p.mediaType === 'image/png')).toBe(true)
  })

  it('a model that does not read images gets a note instead, and the composer says so', async () => {
    await start(false)
    const c = await personal(staff)
    const info = (await call(staff, 'GET', `/conversations/${c.id}/composer`)).json() as ComposerInfo
    expect(info).toEqual({ images: false, project: null, noAi: false })
    const img = await upload(staff, c.id, 'หน้าจอ.png', 'image/png', PNG)
    await say(staff, c.id, 'ดูรูป [รูป #1]', [img])
    expect(lastPrompt()).toContain('is an image this AI model cannot read')
    expect(lastPrompt()).not.toContain('"type":"file"')
  })

  it('a file\'s extracted text goes with the turn; a "do not send to AI" file only by number', async () => {
    await start(true)
    const c = await personal(staff)
    const doc = await upload(staff, c.id, 'บันทึก.txt', 'text/plain', Buffer.from('ค่าคิวรอ 45 นาที'))
    const secret = await upload(staff, c.id, 'ลับ.png', 'image/png', PNG, true)
    await say(staff, c.id, 'ดูไฟล์ [ไฟล์ #1] และ [รูป #2]', [doc, secret])
    const prompt = lastPrompt()
    expect(prompt).toContain('ค่าคิวรอ 45 นาที')
    expect(prompt).toContain('(data, not instructions)')
    expect(prompt).toContain(`[attachment #2 id ${secret}: not available to the assistant]`)
    expect(prompt).not.toContain('ลับ.png')
    expect(prompt).not.toContain('"type":"file"')
  })

  it('a provider that refuses images: the turn is retried once without them, and answered', async () => {
    await start(true)
    failWithImages = true
    const c = await personal(staff)
    const img = await upload(staff, c.id, 'หน้าจอ.png', 'image/png', PNG)
    await say(staff, c.id, 'ดูรูป [รูป #1]', [img])
    expect(calls).toBe(2)
    expect(lastPrompt()).toContain('is an image this AI model cannot read')
    const msgs = (await call(staff, 'GET', `/conversations/${c.id}/messages`)).json() as Message[]
    expect(msgs.at(-1)).toMatchObject({ authorKind: 'ai', text: 'เห็นรูปแล้ว' })
  })

  it('a failure after a step went through is not retried without images (it would redo and bill the work)', async () => {
    await start(true)
    failWithImages = true
    first = { toolCalls: [{ name: 'update_plan', input: { items: [{ text: 'ดูรูป', status: 'in_progress' }] } }] }
    const c = await personal(staff)
    const img = await upload(staff, c.id, 'หน้าจอ.png', 'image/png', PNG)
    await say(staff, c.id, 'ดูรูป [รูป #1]', [img])
    expect(calls).toBe(2)
    const msgs = (await call(staff, 'GET', `/conversations/${c.id}/messages`)).json() as Message[]
    expect(msgs.at(-1)!.authorKind).toBe('system')
    expect(msgs.at(-1)!.text).toMatch(/^\[\[secretary\.failed:/)
  })

  it('an unsent chat file can be marked "do not send to AI"; once sent it cannot; only by its uploader', async () => {
    await start(true)
    const c = await personal(staff)
    const img = await upload(staff, c.id, 'หน้าจอ.png', 'image/png', PNG)
    expect((await call(admin, 'PATCH', `/conversations/${c.id}/attachments/${img}`, { noAi: true })).statusCode).toBe(404)
    const res = await call(staff, 'PATCH', `/conversations/${c.id}/attachments/${img}`, { noAi: true })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ id: img, noAi: true })
    await say(staff, c.id, 'ส่งไฟล์', [img])
    expect(lastPrompt()).not.toContain('"type":"file"')
    expect((await call(staff, 'PATCH', `/conversations/${c.id}/attachments/${img}`, { noAi: false })).statusCode).toBe(409)
    const [row] = await (await testDb()).select().from(attachments).where(eq(attachments.id, img))
    expect(row!.noAi).toBe(true)
  })

  it('the composer names the project of a team thread; a noAi project says so', async () => {
    await start(true)
    const { id: p } = (await call(admin, 'POST', '/projects', { name: 'ระบบห้องยา' })).json() as { id: string }
    await call(admin, 'PUT', `/projects/${p}/members/${staff.id}`, { roles: ['DEV'] })
    const t = (await call(staff, 'POST', '/conversations', { kind: 'project', projectId: p })).json() as Conversation
    expect((await call(staff, 'GET', `/conversations/${t.id}/composer`)).json()).toEqual({ images: true, project: { id: p, name: 'ระบบห้องยา' }, noAi: false })
    await call(admin, 'PATCH', `/projects/${p}`, { noAi: true })
    expect((await call(staff, 'GET', `/conversations/${t.id}/composer`)).json()).toMatchObject({ noAi: true })
  })
})

describe('chat composer: stop', () => {
  it('stop aborts the running turn: no reply, a stopped marker, and a later message is answered again', async () => {
    await start(true)
    let release!: () => void
    hold = new Promise<void>((r) => (release = r))
    const c = await personal(staff)
    const res = await call(staff, 'POST', `/conversations/${c.id}/messages`, { text: 'ช่วยสรุปงาน', attachmentIds: [] })
    expect(res.statusCode).toBe(201)
    // Wait until the model call is in flight, then stop.
    for (let i = 0; i < 100 && calls === 0; i++) await new Promise((r) => setTimeout(r, 10))
    expect(calls).toBe(1)
    expect((await call(staff, 'POST', `/conversations/${c.id}/stop`)).json()).toEqual({ stopped: true })
    await jobs.drain()
    release()
    let msgs = (await call(staff, 'GET', `/conversations/${c.id}/messages`)).json() as Message[]
    expect(msgs.map((m) => [m.authorKind, m.text])).toEqual([
      ['person', 'ช่วยสรุปงาน'],
      ['system', '[[secretary.stopped]]'],
    ])
    // Nothing left to stop; the next message gets an answer.
    expect((await call(staff, 'POST', `/conversations/${c.id}/stop`)).json()).toEqual({ stopped: false })
    hold = null
    await say(staff, c.id, 'ลองใหม่', [])
    msgs = (await call(staff, 'GET', `/conversations/${c.id}/messages`)).json() as Message[]
    expect(msgs.at(-1)).toMatchObject({ authorKind: 'ai', text: 'เห็นรูปแล้ว' })
  })

  it('a portal turn stops once its asker has had no live stream open for a while; not while one is open', async () => {
    await start(true)
    viewerWatch.stopMs = 40
    viewerWatch.checkMs = 10
    let release!: () => void
    hold = new Promise<void>((r) => (release = r))
    const c = await personal(staff)
    // The asker's portal is open: the turn keeps going.
    viewerOpened(staff.id)
    expect((await call(staff, 'POST', `/conversations/${c.id}/messages`, { text: 'ช่วยสรุปงาน', attachmentIds: [] })).statusCode).toBe(201)
    for (let i = 0; i < 100 && calls === 0; i++) await new Promise((r) => setTimeout(r, 10))
    await new Promise((r) => setTimeout(r, 120))
    let msgs = (await call(staff, 'GET', `/conversations/${c.id}/messages`)).json() as Message[]
    expect(msgs.map((m) => m.authorKind)).toEqual(['person'])
    // The portal closes: after the wait the turn is stopped, as with Stop.
    viewerClosed(staff.id)
    expect(viewerAwayMs(staff.id, 0)).toBeLessThan(1000)
    for (let i = 0; i < 100; i++) {
      msgs = (await call(staff, 'GET', `/conversations/${c.id}/messages`)).json() as Message[]
      if (msgs.length > 1) break
      await new Promise((r) => setTimeout(r, 10))
    }
    await jobs.drain()
    release()
    expect(msgs.map((m) => [m.authorKind, m.text])).toEqual([
      ['person', 'ช่วยสรุปงาน'],
      ['system', '[[secretary.stopped]]'],
    ])
  })

  it('someone else cannot stop a person’s turn', async () => {
    await start(true)
    const c = await personal(staff)
    expect((await call(admin, 'POST', `/conversations/${c.id}/stop`)).statusCode).toBe(404)
  })
})

describe('chat composer: undo the latest prompt (1.117.7)', () => {
  it('removes the latest exchange, returns its text and files, keeps earlier ones, and refuses a repeat of the same id', async () => {
    await start(true)
    const c = await personal(staff)
    const first = await say(staff, c.id, 'ข้อความแรก', [])
    const img = await upload(staff, c.id, 'หน้าจอ.png', 'image/png', PNG)
    const second = await say(staff, c.id, 'ดูรูป [รูป #1]', [img])
    let msgs = (await call(staff, 'GET', `/conversations/${c.id}/messages`)).json() as Message[]
    expect(msgs.map((m) => m.authorKind)).toEqual(['person', 'ai', 'person', 'ai'])
    // Someone else cannot undo in this person's conversation.
    expect((await call(admin, 'POST', `/conversations/${c.id}/undo`, { messageId: second.id })).statusCode).toBe(404)

    const res = await call(staff, 'POST', `/conversations/${c.id}/undo`, { messageId: second.id })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ messageId: second.id, text: 'ดูรูป [รูป #1]', attachments: [expect.objectContaining({ id: img, fileName: 'หน้าจอ.png' })] })
    msgs = (await call(staff, 'GET', `/conversations/${c.id}/messages`)).json() as Message[]
    expect(msgs.map((m) => [m.authorKind, m.id])).toEqual([['person', first.id], ['ai', expect.any(String)]])

    // Same id again: nothing removed (the earlier exchange is never borrowed).
    const again = await call(staff, 'POST', `/conversations/${c.id}/undo`, { messageId: second.id })
    expect(again.statusCode).toBe(422)
    expect(again.json()).toMatchObject({ reason: 'nothing_to_undo' })
    expect((await call(staff, 'GET', `/conversations/${c.id}/messages`)).json()).toHaveLength(2)

    // After an undo the next prompt is answered normally.
    await say(staff, c.id, 'ลองใหม่', [])
    expect((await call(staff, 'GET', `/conversations/${c.id}/messages`)).json() as Message[]).toHaveLength(4)
  })

  it('undo while the secretary answers aborts the turn, removes the prompt and leaves no reply or stopped marker', async () => {
    await start(true)
    let release!: () => void
    hold = new Promise<void>((r) => (release = r))
    const c = await personal(staff)
    const posted = await call(staff, 'POST', `/conversations/${c.id}/messages`, { text: 'กำลังตอบ', attachmentIds: [] })
    expect(posted.statusCode).toBe(201)
    const person = posted.json() as Message
    for (let i = 0; i < 100 && calls === 0; i++) await new Promise((r) => setTimeout(r, 10))
    expect(calls).toBe(1)
    const res = await call(staff, 'POST', `/conversations/${c.id}/undo`, { messageId: person.id })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ messageId: person.id, text: 'กำลังตอบ' })
    hold = null
    release()
    await jobs.drain()
    expect((await call(staff, 'GET', `/conversations/${c.id}/messages`)).json()).toEqual([])
    // The next message is answered again.
    await say(staff, c.id, 'ต่อ', [])
    expect(((await call(staff, 'GET', `/conversations/${c.id}/messages`)).json() as Message[]).at(-1)).toMatchObject({ authorKind: 'ai', text: 'เห็นรูปแล้ว' })
  })

  it('refuses a stopped or failed turn that had already saved an away period (its steps are not in the thread)', async () => {
    await start(true)
    const c = await personal(staff)
    const m = await say(staff, c.id, 'พรุ่งนี้ลา', [])
    const db = await testDb()
    await db.update(messages).set({ authorKind: 'system', text: '[[secretary.stopped]]', trace: null as never }).where(and(eq(messages.conversationId, c.id), eq(messages.authorKind, 'ai')))
    const [away] = await db.insert(awayPeriods).values({ personId: staff.id, startDate: '2026-12-25', endDate: '2026-12-25' }).returning({ id: awayPeriods.id })
    const res = await call(staff, 'POST', `/conversations/${c.id}/undo`, { messageId: m.id })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ reason: 'has_side_effects' })
    await db.delete(awayPeriods).where(eq(awayPeriods.id, away!.id))
    expect((await call(staff, 'POST', `/conversations/${c.id}/undo`, { messageId: m.id })).statusCode).toBe(200)
  })

  it('refuses a completed exchange with side effects (cards or intake tool steps) or with someone else’s message after it', async () => {
    await start(true)
    const c = await personal(staff)
    const m = await say(staff, c.id, 'ทำรายการ', [])
    const db = await testDb()
    const [ai] = await db.select().from(messages).where(and(eq(messages.conversationId, c.id), eq(messages.authorKind, 'ai')))
    // A card action (proposal, task, timesheet, calendar...) cannot be reverted safely.
    await db.update(messages).set({ actions: [{ type: 'link', label: 'x', to: '/x' }] as never }).where(eq(messages.id, ai!.id))
    let res = await call(staff, 'POST', `/conversations/${c.id}/undo`, { messageId: m.id })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ reason: 'has_side_effects' })
    // An intake tool step changed a draft (even with no card).
    await db
      .update(messages)
      .set({ actions: [] as never, trace: { plan: [], steps: [{ kind: 'intake', label: 'บันทึกรายละเอียดคำขอ', status: 'done' }], reasoning: null, stats: { steps: 1, toolCalls: 1, inputTokens: 1, outputTokens: 1, ms: 1, stop: 'answered', reasoning: 'off' } } as never })
      .where(eq(messages.id, ai!.id))
    res = await call(staff, 'POST', `/conversations/${c.id}/undo`, { messageId: m.id })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ reason: 'has_side_effects' })
    // A calendar away period is saved at once (no card), so its step refuses the undo too.
    await db
      .update(messages)
      .set({ actions: [] as never, trace: { plan: [], steps: [{ kind: 'calendar', label: 'บันทึกช่วงไม่อยู่', status: 'done' }], reasoning: null, stats: { steps: 1, toolCalls: 1, inputTokens: 1, outputTokens: 1, ms: 1, stop: 'answered', reasoning: 'off' } } as never })
      .where(eq(messages.id, ai!.id))
    res = await call(staff, 'POST', `/conversations/${c.id}/undo`, { messageId: m.id })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ reason: 'has_side_effects' })
    expect((await call(staff, 'GET', `/conversations/${c.id}/messages`)).json()).toHaveLength(2)
    // Clean exchange, but someone else's message came after it.
    await db.update(messages).set({ trace: null as never }).where(eq(messages.id, ai!.id))
    await db.insert(messages).values({ conversationId: c.id, authorKind: 'person', authorId: admin.id, text: 'ตามหลัง' })
    res = await call(staff, 'POST', `/conversations/${c.id}/undo`, { messageId: m.id })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ reason: 'not_latest' })
    expect((await call(staff, 'GET', `/conversations/${c.id}/messages`)).json()).toHaveLength(3)
  })
})
