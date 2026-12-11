import type { ActionCard, Conversation, Message, PersonalEntry, PersonalLogEntry } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AiGateway } from '../src/ai/gateway.js'
import { personalEntries } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { isoWeekday } from '../src/meetings/recurrence.js'
import { bangkokDate } from '../src/status/health.js'
import { addDays } from '../src/timesheet/service.js'
import { turnStream } from './ai-mocks.js'
import { mockModels, resetDb, testConfig, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

type Turn = { text?: string; toolCalls?: { name: string; input: unknown }[] }
type Card = Extract<ActionCard, { type: 'personal_entry' }>

let app: FastifyInstance
let jobs: InlineJobQueue
let model: MockLanguageModelV4
let script: (Turn | (() => Turn))[] = []
let step = 0
let admin: Who
let pm: Who
let dev: Who
let nurse: Who

function play(...turns: (Turn | (() => Turn))[]) {
  script = turns
  step = 0
}
const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })
const personal = async (who: Who): Promise<Conversation> => (await call(who, 'GET', '/conversations/personal')).json()
async function say(who: Who, conversationId: string, text: string): Promise<void> {
  const res = await call(who, 'POST', `/conversations/${conversationId}/messages`, { text, attachmentIds: [] })
  expect(res.statusCode, res.body).toBe(201)
  await jobs.drain()
}
const lastReply = async (who: Who, conversationId: string): Promise<Message> =>
  ((await call(who, 'GET', `/conversations/${conversationId}/messages`)).json() as Message[]).at(-1)!
const toolOutputs = () => JSON.stringify(model.doStreamCalls.flatMap((c) => c.prompt.filter((m) => m.role === 'tool')))
const toolNames = (i = 0) => model.doStreamCalls[i]!.tools?.map((t) => t.name) ?? []
const cardsOf = (m: Message) => m.actions.filter((a): a is Card => a.type === 'personal_entry')
const iso = (date: string, time: string) => `${date}T${time}:00+07:00`
const today = () => bangkokDate()
/** A weekday at least a week ahead (so "now" never gets in the way). */
const ahead = (weekday: number) => {
  let d = addDays(today(), 7)
  while (isoWeekday(d) !== weekday) d = addDays(d, 1)
  return d
}

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  play({ text: 'ok' })
  model = new MockLanguageModelV4({
    modelId: 'claude-haiku-5-5',
    doStream: async () => {
      const t = script[Math.min(step++, script.length - 1)]!
      return { stream: turnStream(typeof t === 'function' ? t() : t) }
    },
  })
  jobs = new InlineJobQueue({ onError: (err, name, id) => console.warn(`job ${name} ${id} failed`, err) })
  const ai = new AiGateway({ db, bus: new LiveBus(), models: mockModels({ fast: model }), config: testConfig() })
  app = await makeApp({ jobs, ai })
  admin = await login(app, 'boss')
  pm = await login(app, 'pm', { staff: true })
  dev = await login(app, 'dev', { staff: true, name: 'คุณเดฟ' })
  nurse = await login(app, 'nurse1')
})
afterEach(async () => {
  await app.close()
})

describe('personal calendar by chat', () => {
  it('resolves the day by code, prepares a card that saves nothing; ยืนยัน adds it once, for the person only', async () => {
    const tomorrow = addDays(today(), 1)
    play(
      { toolCalls: [{ name: 'resolve_when', input: { phrase: 'พรุ่งนี้บ่ายสอง' } }] },
      () => {
        // The date came from code, not from the model.
        expect(toolOutputs()).toContain(`"date":"${tomorrow}"`)
        expect(toolOutputs()).toContain('"start":"14:00"')
        return {
          toolCalls: [
            { name: 'propose_personal_entry', input: { title: 'หมอฟัน', date: tomorrow, start: '14:00', reminderMinutes: [60] } },
            { name: 'propose_personal_entry', input: { title: 'ผิด', date: tomorrow, start: '14:00', reminderMinutes: [7] } },
          ],
        }
      },
      { text: 'เตรียมนัดหมอฟันพรุ่งนี้ 14:00 ไว้แล้ว กดยืนยันบนการ์ดได้เลยครับ' },
    )
    const c = await personal(dev)
    await say(dev, c.id, 'พรุ่งนี้บ่ายสองนัดหมอฟัน')
    expect(toolNames()).toEqual(expect.arrayContaining(['resolve_when', 'my_free_time', 'propose_personal_entry', 'propose_personal_change', 'propose_personal_cancel', 'my_calendar']))
    expect(toolOutputs()).toContain('Reminders must be among')
    expect(await (await testDb()).select().from(personalEntries)).toEqual([])
    const reply = await lastReply(dev, c.id)
    const [card] = cardsOf(reply)
    expect(cardsOf(reply)).toHaveLength(1)
    expect(card).toMatchObject({ action: 'create', entryId: null, done: false, draft: { title: 'หมอฟัน', startsAt: new Date(iso(tomorrow, '14:00')).toISOString(), endsAt: new Date(iso(tomorrow, '15:00')).toISOString(), reminderMinutes: [60], visibility: 'private', busy: true } })

    // Someone else cannot confirm it; the person confirms once.
    expect((await call(pm, 'POST', `/messages/${reply.id}/personal-entry`, { n: 0 })).statusCode).toBe(404)
    const res = await call(dev, 'POST', `/messages/${reply.id}/personal-entry`, { n: 0 })
    expect(res.statusCode, res.body).toBe(200)
    const { entryId } = res.json() as { entryId: string }
    expect((await call(dev, 'POST', `/messages/${reply.id}/personal-entry`, { n: 0 })).json()).toMatchObject({ entryId })
    const rows = await (await testDb()).select().from(personalEntries)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ personId: dev.id, title: 'หมอฟัน', source: 'chat' })
    expect(cardsOf(await lastReply(dev, c.id))[0]).toMatchObject({ done: true, entryId })
    const log = (await call(dev, 'GET', '/me/calendar-entries/log')).json() as PersonalLogEntry[]
    expect(log.map((l) => [l.action, l.via])).toEqual([['created', 'chat']])
  })

  it('"แก้ไขก่อน": the dialog\'s edits are saved as edited', async () => {
    const day = ahead(3)
    play({ toolCalls: [{ name: 'propose_personal_entry', input: { title: 'ตัดผม', date: day, start: '17:00' } }] }, { text: 'เตรียมไว้แล้ว' })
    const c = await personal(dev)
    await say(dev, c.id, 'นัดตัดผมพุธหน้าห้าโมงเย็น')
    const reply = await lastReply(dev, c.id)
    const res = await call(dev, 'POST', `/messages/${reply.id}/personal-entry`, { n: 0, entry: { title: 'ตัดผม (ร้านใหม่)', startsAt: iso(day, '18:00'), endsAt: iso(day, '18:30') } })
    expect(res.statusCode, res.body).toBe(200)
    const e = (await call(dev, 'GET', `/me/calendar-entries/${(res.json() as { entryId: string }).entryId}`)).json() as PersonalEntry
    expect(e).toMatchObject({ title: 'ตัดผม (ร้านใหม่)', startsAt: new Date(iso(day, '18:00')).toISOString() })
  })

  it('my_calendar gives the person\'s own entries (with notes); a change and a cancel are cards that apply on ยืนยัน', async () => {
    const fri = ahead(5)
    const gym = (await call(dev, 'POST', '/me/calendar-entries', { title: 'ฟิตเนส', startsAt: iso(fri, '17:00'), endsAt: iso(fri, '18:00'), repeat: { freq: 'weekly' } })).json() as PersonalEntry
    const doc = (await call(dev, 'POST', '/me/calendar-entries', { title: 'หมอฟัน', startsAt: iso(fri, '10:00'), notes: 'เอาบัตรนัดไปด้วย' })).json() as PersonalEntry
    // Someone else's entry is never reachable.
    const other = (await call(pm, 'POST', '/me/calendar-entries', { title: 'ของพีเอ็ม', startsAt: iso(fri, '09:00') })).json() as PersonalEntry
    play(
      { toolCalls: [{ name: 'my_calendar', input: { from: fri, to: fri } }] },
      () => {
        const out = toolOutputs()
        expect(out).toContain(doc.id)
        expect(out).toContain('เอาบัตรนัดไปด้วย')
        expect(out).toContain(`"occurrence":"${fri}"`)
        expect(out).not.toContain('ของพีเอ็ม')
        return {
          toolCalls: [
            { name: 'propose_personal_change', input: { entryId: doc.id, start: '16:00' } },
            { name: 'propose_personal_cancel', input: { entryId: gym.id, occurrence: fri } },
            { name: 'propose_personal_cancel', input: { entryId: other.id } },
          ],
        }
      },
      { text: 'เตรียมการเปลี่ยนแปลงไว้แล้ว กดยืนยันบนการ์ด' },
    )
    const c = await personal(dev)
    await say(dev, c.id, 'เลื่อนนัดหมอฟันวันศุกร์ไปเป็นสี่โมง แล้วศุกร์นั้นงดฟิตเนส')
    expect(toolOutputs()).toContain("Not found: use an entryId from my_calendar")
    const reply = await lastReply(dev, c.id)
    // Cards come in the order their tool calls finished; `n` counts them as stored.
    const stored = cardsOf(reply)
    const cards = [...stored].sort((a, b) => (a.action === 'update' ? -1 : b.action === 'update' ? 1 : 0))
    expect(cards.map((x) => [x.action, x.entryId, x.scope, x.occurrence])).toEqual([
      ['update', doc.id, 'all', null],
      ['delete', gym.id, 'this', fri],
    ])
    expect(cards[0]!.before).toMatchObject({ startsAt: new Date(iso(fri, '10:00')).toISOString() })
    expect(cards[0]!.draft).toMatchObject({ startsAt: new Date(iso(fri, '16:00')).toISOString(), endsAt: new Date(iso(fri, '17:00')).toISOString() })
    // Nothing changed yet.
    expect(((await call(dev, 'GET', `/me/calendar-entries/${doc.id}`)).json() as PersonalEntry).startsAt).toBe(new Date(iso(fri, '10:00')).toISOString())

    for (const n of [0, 1]) expect((await call(dev, 'POST', `/messages/${reply.id}/personal-entry`, { n })).statusCode).toBe(200)
    expect(stored).toHaveLength(2)
    expect(((await call(dev, 'GET', `/me/calendar-entries/${doc.id}`)).json() as PersonalEntry).startsAt).toBe(new Date(iso(fri, '16:00')).toISOString())
    expect(((await call(dev, 'GET', `/me/calendar-entries/${gym.id}`)).json() as PersonalEntry).skipped).toEqual([fri])
    expect(cardsOf(await lastReply(dev, c.id)).every((x) => x.done)).toBe(true)
  })

  it('an older move card changes only the time: edits made on the web since are kept', async () => {
    const fri = ahead(5)
    const doc = (await call(dev, 'POST', '/me/calendar-entries', { title: 'หมอฟัน', startsAt: iso(fri, '10:00'), visibility: 'visible', location: 'คลินิก' })).json() as PersonalEntry
    play({ toolCalls: [{ name: 'propose_personal_change', input: { entryId: doc.id, start: '16:00' } }] }, { text: 'กดยืนยันบนการ์ด' })
    const c = await personal(dev)
    await say(dev, c.id, 'เลื่อนนัดหมอฟันไปสี่โมง')
    const reply = await lastReply(dev, c.id)
    expect(cardsOf(reply)[0]!.draft).toMatchObject({ visibility: 'visible', location: 'คลินิก' })
    // Later, on the web: made private and renamed.
    expect((await call(dev, 'PATCH', `/me/calendar-entries/${doc.id}`, { visibility: 'private', title: 'ทำฟัน', location: 'โรงพยาบาล' })).statusCode).toBe(200)
    expect((await call(dev, 'POST', `/messages/${reply.id}/personal-entry`, { n: 0 })).statusCode).toBe(200)
    const after = (await call(dev, 'GET', `/me/calendar-entries/${doc.id}`)).json() as PersonalEntry
    expect(after).toMatchObject({ startsAt: new Date(iso(fri, '16:00')).toISOString(), visibility: 'private', title: 'ทำฟัน', location: 'โรงพยาบาล' })
    // "แก้ไขก่อน" with the card's (stale) form: only what the person changed in it applies.
    play({ toolCalls: [{ name: 'propose_personal_change', input: { entryId: doc.id, start: '13:00' } }] }, { text: 'ok' })
    await say(dev, c.id, 'เลื่อนเป็นบ่ายโมง')
    const again = await lastReply(dev, c.id)
    const card = cardsOf(again)[0]!
    await call(dev, 'PATCH', `/me/calendar-entries/${doc.id}`, { notes: 'จดไว้ทีหลัง' })
    const form = { title: card.draft.title, allDay: false, startsAt: card.draft.startsAt, endsAt: card.draft.endsAt, location: card.draft.location, onlineUrl: null, notes: card.draft.notes, visibility: card.draft.visibility, busy: true, reminderMinutes: [15], repeat: null }
    expect((await call(dev, 'POST', `/messages/${again.id}/personal-entry`, { n: 0, entry: form })).statusCode).toBe(200)
    expect((await call(dev, 'GET', `/me/calendar-entries/${doc.id}`)).json()).toMatchObject({ startsAt: new Date(iso(fri, '13:00')).toISOString(), notes: 'จดไว้ทีหลัง', reminderMinutes: [15], visibility: 'private' })
  })

  it('cancelling every time says how many entries go, and a card deletes only the ones it showed', async () => {
    const mon = ahead(1)
    const gym = (await call(dev, 'POST', '/me/calendar-entries', { title: 'ฟิตเนส', startsAt: iso(mon, '18:00'), repeat: { freq: 'weekly' } })).json() as PersonalEntry
    const own = (await call(dev, 'PATCH', `/me/calendar-entries/${gym.id}`, { scope: 'this', occurrence: addDays(mon, 7), title: 'ฟิตเนสพิเศษ' })).json() as PersonalEntry
    play({ toolCalls: [{ name: 'propose_personal_cancel', input: { entryId: gym.id, scope: 'all' } }] }, () => {
      expect(toolOutputs()).toContain('"removes":2')
      expect(toolOutputs()).toContain('say how many')
      return { text: 'จะลบทั้งชุด 2 รายการ กดยืนยันบนการ์ด' }
    })
    const c = await personal(dev)
    await say(dev, c.id, 'ยกเลิกฟิตเนสทุกครั้ง')
    const reply = await lastReply(dev, c.id)
    const card = cardsOf(reply)[0]!
    expect(card).toMatchObject({ action: 'delete', scope: 'all' })
    expect([...card.removes!].sort()).toEqual([gym.id, own.id].sort())
    // After the card: a part split off on the web. The card never showed it, so confirming keeps it.
    const later = (await call(dev, 'PATCH', `/me/calendar-entries/${gym.id}`, { scope: 'following', occurrence: addDays(mon, 21), title: 'ว่ายน้ำ' })).json() as PersonalEntry
    expect((await call(dev, 'POST', `/messages/${reply.id}/personal-entry`, { n: 0 })).statusCode).toBe(200)
    expect((await call(dev, 'GET', `/me/calendar-entries/${gym.id}`)).statusCode).toBe(404)
    expect((await call(dev, 'GET', `/me/calendar-entries/${own.id}`)).statusCode).toBe(404)
    expect((await call(dev, 'GET', `/me/calendar-entries/${later.id}`)).statusCode).toBe(200)
  })

  it('my_free_time answers for the person from meetings, away days and busy entries', async () => {
    const mon = ahead(1)
    await call(dev, 'POST', '/me/calendar-entries', { title: 'หมอฟัน', startsAt: iso(mon, '09:00'), endsAt: iso(mon, '12:00') })
    await call(dev, 'POST', '/me/away', { startDate: addDays(mon, 1), endDate: addDays(mon, 1) })
    play({ toolCalls: [{ name: 'my_free_time', input: { from: mon, to: addDays(mon, 1) } }] }, { text: 'จันทร์ว่างช่วงบ่าย อังคารไม่อยู่' })
    const c = await personal(dev)
    await say(dev, c.id, 'สัปดาห์หน้าว่างวันไหนบ้าง')
    const out = toolOutputs()
    expect(out).toContain('08:30–09:00')
    expect(out).toContain('13:00–16:30')
    expect(out).toContain('09:00–12:00 หมอฟัน')
    expect(out).not.toContain('09:00–12:00","')
  })

  it('team threads and requesters get no personal calendar tools, and the rules stay out of their prompt', async () => {
    const { id: p } = (await call(admin, 'POST', '/projects', { name: 'ก' })).json() as { id: string }
    await call(admin, 'PUT', `/projects/${p}/members/${dev.id}`, { roles: ['DEV'] })
    const t = (await call(dev, 'POST', '/conversations', { kind: 'project', projectId: p })).json() as Conversation
    await say(dev, t.id, '@ai พรุ่งนี้นัดหมอฟัน')
    expect(toolNames()).not.toContain('propose_personal_entry')
    expect(toolNames()).not.toContain('my_free_time')
    const c = await personal(nurse)
    await say(nurse, c.id, 'นัดหมอ')
    expect(toolNames(1)).not.toContain('propose_personal_entry')
    expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).not.toContain('Personal calendar (นัดหมายส่วนตัว)')
  })
})
