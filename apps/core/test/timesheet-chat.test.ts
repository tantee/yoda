import type { Conversation, Message, WorkItemDetail } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AiGateway } from '../src/ai/gateway.js'
import { agendaItems, discussions, events, timeEntries } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { bangkokDate } from '../src/status/health.js'
import { turnStream } from './ai-mocks.js'
import { mockModels, resetDb, testConfig, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

type Turn = { text?: string; toolCalls?: { name: string; input: unknown }[] }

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
const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })
const personal = async (who: Who): Promise<Conversation> => (await call(who, 'GET', '/conversations/personal')).json()
async function say(who: Who, conversationId: string, text: string): Promise<void> {
  const res = await call(who, 'POST', `/conversations/${conversationId}/messages`, { text, attachmentIds: [] })
  expect(res.statusCode, res.body).toBe(201)
  await jobs.drain()
}
const lastReply = async (who: Who, conversationId: string): Promise<Message> => ((await call(who, 'GET', `/conversations/${conversationId}/messages`)).json() as Message[]).at(-1)!
const toolOutputs = () => JSON.stringify(model.doStreamCalls.flatMap((c) => c.prompt.filter((m) => m.role === 'tool')))
const toolNames = (i = 0) => model.doStreamCalls[i]!.tools?.map((t) => t.name) ?? []

async function project(name: string, members: [Who, string[]][]): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name })).json() as { id: string }
  for (const [who, roles] of members) expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  return id
}

const today = () => bangkokDate()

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

describe('timesheet by chat', () => {
  it('logs two pieces from one message (one linked to the task the person moved), shows the card, and undoes them', async () => {
    const p = await project('ระบบลงทะเบียน', [[pm, ['PM']], [dev, ['DEV']]])
    const wi = (await call(pm, 'POST', `/projects/${p}/work-items`, { title: 'แก้ login ค้าง', templateKey: 'bug-fix' })).json() as WorkItemDetail
    const task = wi.tasks[0]!
    await (await testDb()).insert(events).values({ projectId: p, workItemId: wi.id, taskId: task.id, type: 'task.assigned', actorId: dev.id })
    play(
      { toolCalls: [{ name: 'timesheet_context', input: {} }] },
      () => {
        // The context the model saw lists the task the person moved today.
        expect(toolOutputs()).toContain(task.id)
        return {
          toolCalls: [
            {
              name: 'log_time',
              input: {
                entries: [
                  { date: today(), minutes: 120, taskId: task.id, category: 'dev', description: 'แก้ bug หน้า login' },
                  { date: today(), minutes: 58, category: 'meeting', description: 'ประชุมกับทีม' },
                ],
              },
            },
          ],
        }
      },
      { text: 'บันทึกให้แล้ว 3 ชม.' },
    )
    const c = await personal(dev)
    await say(dev, c.id, 'วันนี้แก้ bug หน้า login 2 ชม. แล้วประชุมกับทีม 1 ชม.')
    expect(toolNames()).toEqual(expect.arrayContaining(['timesheet_context', 'ask_timesheet_choice', 'log_time', 'edit_time', 'my_timesheet']))
    expect(JSON.stringify(model.doStreamCalls[0]!.prompt)).toContain('Timesheet (บันทึกงาน)')
    const db = await testDb()
    const rows = await db.select().from(timeEntries).where(eq(timeEntries.personId, dev.id))
    expect(rows.map((r) => [r.minutes, r.source, r.taskId, r.workItemId, r.projectId]).sort()).toEqual(
      [
        [120, 'chat', task.id, wi.id, p],
        [60, 'chat', null, null, null],
      ].sort(),
    )
    const reply = await lastReply(dev, c.id)
    const card = reply.actions.find((a) => a.type === 'timesheet_logged')!
    expect(card).toMatchObject({ type: 'timesheet_logged', totalMinutes: 180 })
    if (card.type !== 'timesheet_logged') throw new Error('card')
    expect(card.entryIds.sort()).toEqual(rows.map((r) => r.id).sort())
    expect(card.rows.some((r) => r.label.includes('ระบบลงทะเบียน'))).toBe(true)

    // The undo is tied to the reply that saved the rows: someone else cannot, another message cannot, a row changed by
    // hand since stays; the person undoes the rest, once.
    const undo = (who: Who, messageId: string) => call(who, 'POST', '/timesheet/undo', { messageId, entryIds: card.entryIds })
    expect((await undo(pm, reply.id)).json()).toEqual({ deleted: 0 })
    const mine = ((await call(dev, 'GET', `/conversations/${c.id}/messages`)).json() as Message[]).find((m) => m.authorKind !== 'ai')!
    expect((await undo(dev, mine.id)).json()).toEqual({ deleted: 0 })
    const edited = rows.find((r) => r.minutes === 60)!
    expect((await call(dev, 'PATCH', `/timesheet/entries/${edited.id}`, { description: 'ประชุมทีม (แก้เอง)' })).statusCode).toBe(200)
    expect((await undo(dev, reply.id)).json()).toEqual({ deleted: 1 })
    expect((await undo(dev, reply.id)).json()).toEqual({ deleted: 0 })
    expect((await db.select().from(timeEntries).where(eq(timeEntries.personId, dev.id))).map((r) => r.id)).toEqual([edited.id])
  })

  it('asks one question with choices (plus "not linked") per reply', async () => {
    await project('ก', [[dev, ['DEV']]])
    play(
      {
        toolCalls: [
          { name: 'ask_timesheet_choice', input: { choices: ['ก · แก้ login ค้าง', 'ก · หน้า login ใหม่'] } },
          { name: 'ask_timesheet_choice', input: { choices: ['x', 'y'] } },
        ],
      },
      { text: '"แก้ bug หน้า login" เป็นงานไหนครับ' },
    )
    const c = await personal(dev)
    await say(dev, c.id, 'วันนี้แก้ bug หน้า login 2 ชม.')
    const reply = await lastReply(dev, c.id)
    expect(reply.actions).toEqual([{ type: 'choice', purpose: 'timesheet', choices: ['ก · แก้ login ค้าง', 'ก · หน้า login ใหม่', 'ไม่ผูกกับงาน'] }])
    expect(toolOutputs()).toContain('Only one question per reply')
  })

  it('never links to or reveals a "do not send to AI" project; never edits other people\'s rows', async () => {
    const secret = await project('โครงการลับ', [[pm, ['PM']], [dev, ['DEV']]])
    const wi = (await call(pm, 'POST', `/projects/${secret}/work-items`, { title: 'งานลับมาก', templateKey: 'bug-fix' })).json() as WorkItemDetail
    expect((await call(pm, 'POST', `/tasks/${wi.tasks[0]!.id}/assign`, { personId: dev.id })).statusCode).toBe(200)
    expect((await call(admin, 'PATCH', `/projects/${secret}`, { noAi: true })).statusCode).toBe(200)
    const theirs = await call(pm, 'POST', '/timesheet/entries', { date: today(), minutes: 60, category: 'dev', description: 'ของพีเอ็ม' })
    const mineSecret = await call(dev, 'POST', '/timesheet/entries', { date: today(), minutes: 60, category: 'dev', description: 'ลับเฉพาะ', projectId: secret })
    expect(mineSecret.statusCode).toBe(201)
    play(
      {
        toolCalls: [
          { name: 'timesheet_context', input: {} },
          { name: 'my_timesheet', input: { from: today(), to: today() } },
          { name: 'log_time', input: { entries: [{ date: today(), minutes: 60, projectId: secret, category: 'dev', description: 'x' }] } },
          { name: 'edit_time', input: { entryId: (theirs.json() as { id: string }).id, minutes: 5 } },
          { name: 'edit_time', input: { entryId: (mineSecret.json() as { id: string }).id, minutes: 5 } },
        ],
      },
      { text: 'ok' },
    )
    const c = await personal(dev)
    await say(dev, c.id, 'บันทึกงาน')
    const out = toolOutputs()
    expect(out).not.toContain('โครงการลับ')
    expect(out).not.toContain('งานลับมาก')
    expect(out).not.toContain('ลับเฉพาะ')
    expect(out).toContain('do not send to AI')
    expect(out).toContain("own rows")
    const db = await testDb()
    expect((await db.select().from(timeEntries)).map((r) => r.minutes).sort()).toEqual([60, 60])
  })

  it('a meeting with a topic of a "do not send to AI" project never reaches the model and cannot be linked from chat', async () => {
    const secret = await project('โครงการลับ', [[pm, ['PM']], [dev, ['DEV']]])
    const open = await project('โครงการเปิด', [[pm, ['PM']], [dev, ['DEV']]])
    const meeting = async (title: string, projectId: string) => {
      const res = await call(pm, 'POST', '/agendas', { title, meetingAt: `${today()}T10:00:00+07:00`, attendeeIds: [dev.id] })
      expect(res.statusCode, res.body).toBe(201)
      const id = (res.json() as { id: string }).id
      const db = await testDb()
      const [d] = await db.insert(discussions).values({ projectId, question: `หัวข้อของ ${title}`, raisedBy: pm.id }).returning()
      await db.insert(agendaItems).values({ agendaId: id, discussionId: d!.id })
      return id
    }
    const hidden = await meeting('ประชุมลับสุดยอด', secret)
    const shown = await meeting('ประชุมทีมเปิด', open)
    expect((await call(admin, 'PATCH', `/projects/${secret}`, { noAi: true })).statusCode).toBe(200)
    // On the web the person still sees and links it (no AI involved).
    const web = (await call(dev, 'GET', `/timesheet/suggestions?date=${today()}`)).json() as { suggestions: { agendaId: string | null }[] }
    expect(web.suggestions.map((x) => x.agendaId)).toEqual(expect.arrayContaining([hidden, shown]))
    const linked = await call(dev, 'POST', '/timesheet/entries', { date: today(), minutes: 30, category: 'meeting', description: 'เตรียมประชุม', agendaId: hidden })
    expect(linked.statusCode).toBe(201)
    play(
      {
        toolCalls: [
          { name: 'timesheet_context', input: {} },
          { name: 'my_timesheet', input: { from: today(), to: today() } },
          { name: 'log_time', input: { entries: [{ date: today(), minutes: 60, agendaId: hidden, category: 'meeting', description: 'ประชุม' }] } },
          { name: 'edit_time', input: { entryId: (linked.json() as { id: string }).id, minutes: 5 } },
        ],
      },
      { text: 'ok' },
    )
    const c = await personal(dev)
    await say(dev, c.id, 'บันทึกงานวันนี้')
    const out = toolOutputs()
    expect(out).toContain('ประชุมทีมเปิด')
    expect(out).toContain(shown)
    expect(out).not.toContain('ประชุมลับสุดยอด')
    expect(out).not.toContain(hidden)
    expect(out).not.toContain('เตรียมประชุม')
    expect(out).toContain('do not send to AI')
    const db = await testDb()
    // Nothing was saved by the chat: the link was refused and the hand-made row was not edited.
    expect((await db.select().from(timeEntries)).map((r) => [r.source, r.minutes])).toEqual([['manual', 30]])
    expect((await lastReply(dev, c.id)).actions.some((a) => a.type === 'timesheet_logged')).toBe(false)
  })

  it('team threads and requesters get no timesheet tools', async () => {
    const p = await project('ก', [[pm, ['PM']], [dev, ['DEV']]])
    const t = (await call(dev, 'POST', '/conversations', { kind: 'project', projectId: p })).json() as Conversation
    await say(dev, t.id, '@ai วันนี้ทำอะไร')
    expect(toolNames()).not.toContain('log_time')
    const c = await personal(nurse)
    await say(nurse, c.id, 'บันทึกเวลา')
    expect(toolNames(1)).not.toContain('log_time')
    expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).not.toContain('Timesheet (บันทึกงาน)')
  })
})
