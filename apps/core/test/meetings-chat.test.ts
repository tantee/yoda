import type { Agenda, Conversation, Discussion, Message } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AiGateway } from '../src/ai/gateway.js'
import { agendaItems, agendas, notifications, projects } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { bangkokDate } from '../src/status/health.js'
import { addDays } from '../src/timesheet/service.js'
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
  app.inject({
    method,
    url,
    headers: auth(who),
    payload: payload as object | undefined,
  })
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

/** Meeting notifications to `personId` whose title contains `text`. */
const notesOf = async (personId: string, text: string) =>
  (await (await testDb()).select().from(notifications).where(eq(notifications.personId, personId))).filter((n) => n.kind === 'meeting' && n.title.includes(text))

async function project(name: string, members: [Who, string[]][]): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name })).json() as {
    id: string
  }
  for (const [who, roles] of members)
    expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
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
  jobs = new InlineJobQueue({
    onError: (err, name, id) => console.warn(`job ${name} ${id} failed`, err),
  })
  const ai = new AiGateway({
    db,
    bus: new LiveBus(),
    models: mockModels({ fast: model }),
    config: testConfig(),
  })
  app = await makeApp({ jobs, ai })
  admin = await login(app, 'boss')
  pm = await login(app, 'pm', { staff: true })
  dev = await login(app, 'dev', { staff: true, name: 'คุณเดฟ' })
  nurse = await login(app, 'nurse1')
})
afterEach(async () => {
  await app.close()
})

describe('meetings by chat', () => {
  it('propose_meeting books nothing; นัดเลย books it once, with its topics, and invites go out then', async () => {
    const p = await project('ระบบลงทะเบียน', [
      [pm, ['PM']],
      [dev, ['DEV']],
    ])
    const d = (
      await call(dev, 'POST', '/discussions', {
        projectId: p,
        question: 'login ค้างแก้อย่างไร',
        details: 'x',
        requestBrief: false,
      })
    ).json() as Discussion
    const date = addDays(today(), 2)
    play(
      { toolCalls: [{ name: 'find_people', input: { projectId: p } }] },
      () => {
        expect(toolOutputs()).toContain(pm.id)
        return {
          toolCalls: [
            {
              name: 'propose_meeting',
              input: {
                title: 'ทีมระบบลงทะเบียน',
                date,
                start: '14:00',
                attendeeIds: [pm.id, dev.id],
                projectId: p,
                topicIds: [d.id],
              },
            },
            {
              name: 'propose_meeting',
              input: {
                title: 'ซ้ำ',
                date,
                start: '15:00',
                attendeeIds: [pm.id],
              },
            },
          ],
        }
      },
      { text: 'เตรียมนัดไว้แล้ว กดนัดเลยบนการ์ดได้เลย' },
    )
    const c = await personal(dev)
    await say(dev, c.id, 'นัดประชุมทีมระบบลงทะเบียนวันมะรืนบ่ายสอง ชั่วโมงนึง คุยเรื่อง login ค้าง')
    expect(toolNames()).toEqual(
      expect.arrayContaining(['find_people', 'my_calendar', 'propose_meeting', 'respond_meeting', 'ask_meeting_choice']),
    )
    expect(toolOutputs()).toContain('Only one question or meeting card per reply')
    const db = await testDb()
    expect(await db.select().from(agendas)).toEqual([])
    expect((await db.select().from(notifications)).filter((n) => n.kind === 'meeting')).toEqual([])
    const reply = await lastReply(dev, c.id)
    const card = reply.actions.find((a) => a.type === 'meeting_proposal')!
    if (card.type !== 'meeting_proposal') throw new Error('card')
    expect(card).toMatchObject({
      agendaId: null,
      draft: {
        title: 'ทีมระบบลงทะเบียน',
        projectId: p,
        meetingAt: new Date(`${date}T14:00:00+07:00`).toISOString(),
        topics: [{ id: d.id }],
      },
    })
    expect(card.draft.attendees.map((a) => a.id).sort()).toEqual([pm.id, dev.id].sort())

    // Someone else cannot book it; the person books it once (a second tap returns the same meeting).
    expect((await call(pm, 'POST', `/messages/${reply.id}/meeting`, {})).statusCode).toBe(404)
    const res = await call(dev, 'POST', `/messages/${reply.id}/meeting`, {})
    expect(res.statusCode, res.body).toBe(201)
    const m = res.json() as Agenda
    expect(m).toMatchObject({
      title: 'ทีมระบบลงทะเบียน',
      chairId: dev.id,
      projectId: p,
    })
    expect(m.items.map((i) => i.discussionId)).toEqual([d.id])
    expect(((await call(dev, 'POST', `/messages/${reply.id}/meeting`, {})).json() as Agenda).id).toBe(m.id)
    expect(await db.select().from(agendas)).toHaveLength(1)
    expect((await db.select().from(notifications)).filter((n) => n.kind === 'meeting' && n.personId === pm.id)).toHaveLength(1)
    const after = (await lastReply(dev, c.id)).actions.find((a) => a.type === 'meeting_proposal')
    expect(after).toMatchObject({ agendaId: m.id })
  })

  it("the dialog's edits book the meeting as edited", async () => {
    const date = addDays(today(), 3)
    play(
      {
        toolCalls: [
          {
            name: 'propose_meeting',
            input: {
              title: 'คุยงาน',
              date,
              start: '10:00',
              attendeeIds: [pm.id],
            },
          },
        ],
      },
      { text: 'เตรียมไว้แล้ว' },
    )
    const c = await personal(dev)
    await say(dev, c.id, 'นัดคุยงานกับพีเอ็ม')
    const reply = await lastReply(dev, c.id)
    const res = await call(dev, 'POST', `/messages/${reply.id}/meeting`, {
      meeting: {
        title: 'คุยงาน (แก้)',
        meetingAt: `${date}T11:00:00+07:00`,
        endsAt: `${date}T11:30:00+07:00`,
        attendeeIds: [pm.id],
        location: 'ห้อง 2',
      },
    })
    expect(res.statusCode, res.body).toBe(201)
    expect(res.json()).toMatchObject({
      title: 'คุยงาน (แก้)',
      location: 'ห้อง 2',
      meetingAt: new Date(`${date}T11:00:00+07:00`).toISOString(),
    })
  })

  it('a "do not send to AI" project is refused; its meetings show in my_calendar without a title; respond_meeting prepares an answer card the person confirms', async () => {
    const p = await project('ลับ', [
      [pm, ['PM']],
      [dev, ['DEV']],
    ])
    await (await testDb()).update(projects).set({ noAi: true }).where(eq(projects.id, p))
    const secret = (
      await call(pm, 'POST', '/agendas', {
        title: 'เรื่องลับมาก',
        meetingAt: `${addDays(today(), 1)}T09:00:00+07:00`,
        projectId: p,
        attendeeIds: [dev.id],
      })
    ).json() as Agenda
    const open = (
      await call(pm, 'POST', '/agendas', {
        title: 'ประชุมทั่วไป',
        meetingAt: `${addDays(today(), 1)}T13:00:00+07:00`,
        attendeeIds: [dev.id],
      })
    ).json() as Agenda
    play(
      {
        toolCalls: [
          { name: 'my_calendar', input: {} },
          {
            name: 'propose_meeting',
            input: {
              title: 'x',
              date: addDays(today(), 2),
              start: '10:00',
              attendeeIds: [pm.id],
              projectId: p,
            },
          },
          {
            name: 'respond_meeting',
            input: { agendaId: secret.id, response: 'declined' },
          },
          {
            name: 'respond_meeting',
            input: {
              agendaId: open.id,
              response: 'declined',
              comment: 'ติดประชุมอื่น',
            },
          },
        ],
      },
      { text: 'แจ้งไม่เข้าร่วมให้แล้ว' },
    )
    const c = await personal(dev)
    await say(dev, c.id, 'พรุ่งนี้มีประชุมอะไร ประชุมบ่ายไปไม่ได้')
    const out = toolOutputs()
    expect(out).not.toContain('เรื่องลับมาก')
    expect(out).toContain('ประชุม (ไม่ส่งให้ AI)')
    expect(out).toContain('ประชุมทั่วไป')
    expect(out).toContain('do not send to AI')
    expect(out).toContain('withheld from the assistant')
    // Nothing is answered until the person confirms the card (review L6): a meeting title cannot answer for them.
    expect(((await call(dev, 'GET', `/agendas/${open.id}`)).json() as Agenda).myResponse).toBe('pending')
    expect(((await call(dev, 'GET', `/agendas/${secret.id}`)).json() as Agenda).myResponse).toBe('pending')
    expect(await notesOf(pm.id, 'ไม่เข้าร่วม')).toHaveLength(0)
    const reply = await lastReply(dev, c.id)
    expect(reply.actions).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'meeting_response', agendaId: open.id, response: 'declined', comment: 'ติดประชุมอื่น', done: false })]),
    )
    // Only the person, only once; the chair then hears.
    expect((await call(pm, 'POST', `/messages/${reply.id}/meeting-response`, { agendaId: open.id })).statusCode).toBe(404)
    expect((await call(dev, 'POST', `/messages/${reply.id}/meeting-response`, { agendaId: open.id })).statusCode).toBe(204)
    expect((await call(dev, 'POST', `/messages/${reply.id}/meeting-response`, { agendaId: open.id })).statusCode).toBe(204)
    expect(((await call(dev, 'GET', `/agendas/${open.id}`)).json() as Agenda).myResponse).toBe('declined')
    expect(await notesOf(pm.id, 'ไม่เข้าร่วม')).toHaveLength(1)
    expect((await lastReply(dev, c.id)).actions).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'meeting_response', done: true })]))
  })

  it('team threads and requesters get no meeting tools', async () => {
    const p = await project('ก', [
      [pm, ['PM']],
      [dev, ['DEV']],
    ])
    const t = (
      await call(dev, 'POST', '/conversations', {
        kind: 'project',
        projectId: p,
      })
    ).json() as Conversation
    await say(dev, t.id, '@ai นัดประชุมพรุ่งนี้')
    expect(toolNames()).not.toContain('propose_meeting')
    const c = await personal(nurse)
    await say(nurse, c.id, 'นัดประชุม')
    expect(toolNames(1)).not.toContain('propose_meeting')
    expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).not.toContain('Meetings (การประชุม)')
    void agendaItems
    void admin
  })
})
