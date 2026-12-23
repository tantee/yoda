import { IntakeSummary, ME_TOO_DECLINE, ME_TOO_JOIN, type Conversation, type IntakeView, type Message } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AiGateway } from '../src/ai/gateway.js'
import { attachments, intakeSessions, notifications, projects, requestRequesters, requests, workItems } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { turnStream } from './ai-mocks.js'
import { mockModels, resetDb, testConfig, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

/**
 * 1.116.4, the owner's report on chat intake: a confirmed request waits in the inbox whoever confirms it; several
 * requests in one message are several drafts, each with its own card; a question is always shown with its buttons, and
 * what the person already said stays with the assistant while an intake is open.
 */
type Turn = { text?: string; toolCalls?: { name: string; input: unknown }[] }
let app: FastifyInstance
let jobs: InlineJobQueue
let model: MockLanguageModelV4
let script: Turn[] = []
let step = 0
let admin: Who
let pm: Who
let dev: Who
let nurse: Who

function play(...turns: Turn[]) {
  script = turns
  step = 0
}
const call = (who: Who, method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

async function project(patch: Record<string, unknown> = {}): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name: 'T-HIS' })).json() as { id: string }
  for (const [who, roles] of [[pm, ['PM']], [dev, ['DEV']]] as const) expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  if (Object.keys(patch).length) expect((await call(admin, 'PATCH', `/projects/${id}`, patch)).statusCode).toBe(200)
  return id
}
const personal = async (who: Who): Promise<Conversation> => (await call(who, 'GET', '/conversations/personal')).json()
async function say(who: Who, conversationId: string, text: string, attachmentIds: string[] = []): Promise<void> {
  expect((await call(who, 'POST', `/conversations/${conversationId}/messages`, { text, attachmentIds })).statusCode).toBe(201)
  await jobs.drain()
}
const last = async (who: Who, conversationId: string): Promise<Message> => ((await call(who, 'GET', `/conversations/${conversationId}/messages`)).json() as Message[]).at(-1)!
const intakes = async (who: Who, conversationId: string): Promise<IntakeView[]> => (await call(who, 'GET', `/conversations/${conversationId}/intake`)).json().intakes
const confirm = async (who: Who, conversationId: string, v: { id?: string; intakeId?: string; version: number }) => {
  const res = await call(who, 'POST', `/conversations/${conversationId}/intake/${v.id ?? v.intakeId}/confirm`, { version: v.version })
  await jobs.drain()
  return { status: res.statusCode, outcome: res.json().outcome as { kind: string; requestId?: string; workItemId?: string } }
}
/** The latest prompt: the system text, and the whole of it. */
const system = () => JSON.stringify(model.doStreamCalls.at(-1)!.prompt.find((m) => m.role === 'system'))
const history = () => JSON.stringify(model.doStreamCalls.at(-1)!.prompt.filter((m) => m.role === 'user' || m.role === 'assistant'))
const toolOutputs = () => JSON.stringify(model.doStreamCalls.at(-1)!.prompt.filter((m) => m.role === 'tool'))

const FEATURE = { what: 'ให้ AI ช่วยสร้าง template', why: 'สร้างเองใช้เวลานาน', where: 'T-HIS DocumentTemplate', users: 'ทั้งองค์กร', urgency: 'ปกติ' }
const FLOW = { what: 'ย้าย template จาก test ขึ้น production และคุมเวอร์ชัน', where: 'T-HIS DocumentTemplate', users: 'ทั้งองค์กร' }
const update = (projectId: string | null, answers: Record<string, string> = FEATURE, type = 'feature') => ({ name: 'intake_update', input: { type, projectId, answers } })
const summary = (title: string, extra: Record<string, unknown> = {}) => ({
  name: 'intake_summary',
  input: { title, description: 'สรุป', confidence: 'high', workflow: 'new-feature', workflowConfidence: 'high', workflowReasonTh: 'ความสามารถใหม่', workflowReasonEn: 'New capability', ...extra },
})
const INCIDENT = { problem: 'ระบบล่ม', where: 'ห้องฉุกเฉิน', affected: 'ทั้งโรงพยาบาล', urgency: 'ด่วนมาก' }

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  play({ text: 'ok' })
  model = new MockLanguageModelV4({ modelId: 'claude-haiku-5-5', doStream: async () => ({ stream: turnStream(script[Math.min(step++, script.length - 1)]!) }) })
  jobs = new InlineJobQueue({ onError: (err, name, id) => console.warn(`job ${name} ${id} failed`, err) })
  app = await makeApp({ jobs, ai: new AiGateway({ db, bus: new LiveBus(), models: mockModels({ fast: model }), config: testConfig() }) })
  admin = await login(app, 'boss')
  pm = await login(app, 'pm', { staff: true, name: 'คุณพีเอ็ม' })
  dev = await login(app, 'dev', { staff: true, name: 'คุณเดฟ' })
  nurse = await login(app, 'nurse1', { name: 'พยาบาลหนึ่ง' })
})
afterEach(async () => {
  await app.close()
})

describe('a confirmed request waits in the inbox', () => {
  const confirmed = async (who: Who, projectId: string) => {
    const c = await personal(who)
    play({ toolCalls: [update(projectId)] }, { toolCalls: [summary('AI ช่วยสร้าง template')] }, { text: 'ตรวจสรุปนะครับ' })
    await say(who, c.id, 'อยากให้ AI ช่วยสร้าง template')
    return confirm(who, c.id, (await intakes(who, c.id))[0]!)
  }

  it.each(['propose', 'auto-assign'])('whoever confirms it (PM, admin, member, requester), in a %s project: no work item until a triager accepts it', async (autonomy) => {
    const p = await project({ autonomy })
    for (const who of [pm, admin, dev, nurse]) expect((await confirmed(who, p)).outcome.kind).toBe('request')
    const db = await testDb()
    expect(await db.select().from(workItems)).toHaveLength(0)
    const rows = await db.select().from(requests)
    expect(rows).toHaveLength(4)
    expect(rows.every((r) => r.projectId === p && r.state === 'new' && r.source === 'chat')).toBe(true)
    // The triager's decision is what makes it work.
    expect((await call(pm, 'POST', `/requests/${rows[0]!.id}/convert`, { mode: 'new', templateKey: 'new-feature' })).statusCode).toBe(200)
    expect(await db.select().from(workItems)).toHaveLength(1)
  })

  it('only the project\'s own setting lets one start at once; it is off by default and every member sees it', async () => {
    const p = await project({ autonomy: 'auto-assign' })
    const read = async () => (await call(dev, 'GET', `/projects/${p}`)).json().triage
    expect(await read()).toMatchObject({ enabled: true, autoAccept: false, incidentsAtOnce: true })
    expect((await call(dev, 'PATCH', `/projects/${p}`, { triage: { autoAccept: true } })).statusCode).toBe(403)
    expect((await call(pm, 'PATCH', `/projects/${p}`, { triage: { autoAccept: true } })).statusCode).toBe(200)
    expect(await read()).toMatchObject({ enabled: true, autoAccept: true })
    expect((await confirmed(pm, p)).outcome.kind).toBe('work_item')
  })

  it('an incident starts at once by default (D7); with the setting off it waits too', async () => {
    const p = await project()
    const report = async (who: Who) => {
      const c = await personal(who)
      const title = who === pm ? 'ห้องฉุกเฉินใช้งานไม่ได้' : 'ระบบล่ม'
      play({ toolCalls: [update(p, INCIDENT, 'incident')] }, { toolCalls: [summary(title, { workflow: 'incident' })] }, { text: 'ตรวจนะครับ' })
      await say(who, c.id, 'ระบบห้องฉุกเฉินล่ม')
      return (await confirm(who, c.id, (await intakes(who, c.id))[0]!)).outcome.kind
    }
    expect(await report(nurse)).toBe('work_item')
    const db = await testDb()
    const [item] = await db.select().from(workItems)
    expect(await db.select().from(notifications).where(eq(notifications.dedupeKey, `fast-track:${item!.id}`))).toMatchObject([{ personId: pm.id }])
    expect((await call(pm, 'PATCH', `/projects/${p}`, { triage: { incidentsAtOnce: false } })).statusCode).toBe(200)
    expect(await report(nurse)).toBe('request')
    // The separate incident switch still governs when ordinary PM requests may start at once.
    expect((await call(pm, 'PATCH', `/projects/${p}`, { triage: { autoAccept: true } })).statusCode).toBe(200)
    expect(await report(pm)).toBe('request')
    expect(await db.select().from(workItems)).toHaveLength(1)
  })
})

describe('several requests in one conversation', () => {
  /** The owner's case: one open intake about everything, then "AI help apart; the flow and versions together". */
  async function split(): Promise<{ c: Conversation; p: string }> {
    const p = await project()
    const c = await personal(pm)
    play({ toolCalls: [update(p, { what: 'ปรับปรุง DocumentTemplate' })] }, { text: 'เป็นเรื่องเดียวหรือหลายเรื่องครับ' })
    await say(pm, c.id, 'มี 3 ปัญหาเรื่อง DocumentTemplate')
    play(
      {
        toolCalls: [
          {
            name: 'split_intake',
            input: { requests: [{ title: 'AI ช่วยสร้าง template', type: 'feature', answers: FEATURE }, { title: 'ย้าย test ขึ้น production และคุมเวอร์ชัน', type: 'feature', answers: FLOW }] },
          },
        ],
      },
      { toolCalls: [summary('AI ช่วยสร้าง template')] },
      { toolCalls: [{ name: 'ask_intake_question', input: { field: 'urgency', question: 'เรื่องที่ 2 เร่งแค่ไหนครับ' } }] },
      { text: 'แยกเป็น 2 คำขอแล้วครับ' },
    )
    await say(pm, c.id, 'ให้ AI ช่วยเป็นคนละเรื่อง ส่วนย้ายขึ้น production กับคุมเวอร์ชันเป็นเรื่องเดียวกัน')
    return { c, p }
  }

  it('one draft and one summary card each; both are filed, whichever is confirmed first', async () => {
    const { c, p } = await split()
    const reply = await last(pm, c.id)
    expect(reply.actions).toMatchObject([
      { type: 'intake_summary', summary: { title: 'AI ช่วยสร้าง template', projectId: p } },
      { type: 'intake_question', field: 'urgency', question: 'เรื่องที่ 2 เร่งแค่ไหนครับ', about: 'ย้าย test ขึ้น production และคุมเวอร์ชัน' },
    ])
    const first = reply.actions[0] as { intakeId: string; version: number }
    expect((await confirm(pm, c.id, first)).outcome.kind).toBe('request')
    // The second is still open, its question answered by the button's text after the first was sent.
    play({ toolCalls: [summary('ย้าย test ขึ้น production และคุมเวอร์ชัน')] }, { text: 'ตรวจนะครับ' })
    await say(pm, c.id, 'ปกติ')
    const second = (await last(pm, c.id)).actions[0]
    expect(second).toMatchObject({ type: 'intake_summary', summary: { title: 'ย้าย test ขึ้น production และคุมเวอร์ชัน', urgency: 'normal', projectId: p } })
    expect((await confirm(pm, c.id, second as never)).outcome.kind).toBe('request')
    expect((await (await testDb()).select().from(requests)).map((r) => r.title).sort()).toEqual(['AI ช่วยสร้าง template', 'ย้าย test ขึ้น production และคุมเวอร์ชัน'].sort())
    // Both cards read "sent".
    expect((await intakes(pm, c.id)).map((v) => v.state)).toEqual(['confirmed', 'confirmed'])
  })

  it('a draft the assistant forgets still gets its question or its card in the same reply', async () => {
    const p = await project()
    const c = await personal(pm)
    const parts = (second: Record<string, string>) => ({ name: 'split_intake', input: { projectId: p, requests: [{ title: 'เรื่องแรก', type: 'feature', answers: FEATURE }, { title: 'เรื่องที่สอง', type: 'feature', answers: second }] } })
    play({ toolCalls: [parts(FLOW)] }, { toolCalls: [summary('เรื่องแรก')] }, { text: 'ตรวจสรุปนะครับ' })
    await say(pm, c.id, 'มีสองเรื่อง')
    const actions = (await last(pm, c.id)).actions
    expect(actions.map((a) => a.type)).toEqual(['intake_summary', 'intake_question'])
    expect(actions[1]).toMatchObject({ field: 'why', about: 'เรื่องที่สอง', question: expect.stringContaining('ปัญหาที่ต้องการแก้') })
  })

  it('a missing answer on the first draft does not hide a complete second one, and the button finishes the first', async () => {
    const p = await project()
    const c = await personal(pm)
    const problem = 'ต้องคัดลอกขึ้นระบบจริงด้วยมือและไม่มีประวัติรุ่น'
    play(
      { toolCalls: [{ name: 'split_intake', input: { projectId: p, requests: [
        { title: 'ย้ายและคุมเวอร์ชัน', type: 'feature', answers: { ...FLOW, problem } },
        { title: 'AI ช่วยสร้าง template', type: 'feature', answers: FEATURE },
      ] } }] },
      { text: 'แยกแล้วครับ' },
    )
    await say(pm, c.id, `${problem} ส่วน AI ช่วยสร้าง template แยกอีกเรื่อง`)
    const actions = (await last(pm, c.id)).actions
    expect(actions).toHaveLength(2)
    const question = actions.find(a => a.type === 'intake_question')!
    expect(question).toMatchObject({ field: 'urgency', about: 'ย้ายและคุมเวอร์ชัน', question: expect.stringContaining('ความเร่งด่วน') })
    const ready = actions.find(a => a.type === 'intake_summary')!
    expect(ready.summary.title).toBe('AI ช่วยสร้าง template')
    expect((await confirm(pm, c.id, ready)).outcome.kind).toBe('request')
    // The model tries to ask again instead of making the remaining summary.
    play({ toolCalls: [{ name: 'ask_intake_question', input: { field: 'urgency' } }] }, { text: 'รับทราบครับ' })
    await say(pm, c.id, 'ปกติ')
    expect(toolOutputs()).toContain('already known')
    expect((await last(pm, c.id)).actions).toMatchObject([{
      type: 'intake_summary', intakeId: question.intakeId,
      summary: { title: 'ย้ายและคุมเวอร์ชัน', urgency: 'normal', fields: expect.arrayContaining([expect.objectContaining({ key: 'why', value: problem })]) },
    }])
  })

  it('nothing missing in either: two cards at once, and editing one leaves the other to confirm', async () => {
    const p = await project()
    const c = await personal(pm)
    play(
      { toolCalls: [{ name: 'split_intake', input: { projectId: p, requests: [{ title: 'เรื่องแรก', type: 'feature', answers: FEATURE }, { title: 'เรื่องที่สอง', type: 'feature', answers: FEATURE }] } }] },
      { toolCalls: [summary('เรื่องแรก')] },
      { text: 'ตรวจสรุปทั้งสองเรื่องนะครับ' },
    )
    await say(pm, c.id, 'มีสองเรื่อง')
    const cards = (await last(pm, c.id)).actions as unknown as { type: string; intakeId: string; version: number; summary: { title: string } }[]
    expect(cards.map((a) => [a.type, a.summary.title])).toEqual([['intake_summary', 'เรื่องแรก'], ['intake_summary', 'เรื่องที่สอง']])
    play({ toolCalls: [{ name: 'intake_update', input: { answers: { users: 'พยาบาล' } } }] }, { toolCalls: [summary('เรื่องแรก แก้แล้ว')] }, { text: 'แก้แล้วครับ' })
    expect((await call(pm, 'POST', `/conversations/${c.id}/intake/${cards[0]!.intakeId}/edit`, { version: cards[0]!.version, text: 'แก้เป็นพยาบาล' })).statusCode).toBe(200)
    await jobs.drain()
    const again = (await last(pm, c.id)).actions as unknown as typeof cards
    expect(again.map((a) => [a.intakeId, a.summary.title])).toEqual([[cards[0]!.intakeId, 'เรื่องแรก แก้แล้ว']])
    expect((await confirm(pm, c.id, cards[1]!)).outcome.kind).toBe('request')
    expect((await confirm(pm, c.id, again[0]!)).outcome.kind).toBe('request')
  })

  it('a summary confirmed while the assistant is still answering is not opened again', async () => {
    const { c } = await split()
    const db = await testDb()
    const [a] = await db.select().from(intakeSessions).where(eq(intakeSessions.state, 'summarised'))
    model.doStream = (async () => {
      const turn = script[Math.min(step++, script.length - 1)]!
      if (step === 1) await db.update(intakeSessions).set({ state: 'confirmed' }).where(eq(intakeSessions.id, a!.id))
      return { stream: turnStream(turn) }
    }) as never
    play({ toolCalls: [{ name: 'focus_intake', input: { intakeId: a!.id } }] }, { toolCalls: [{ name: 'intake_update', input: { answers: { users: 'แพทย์' } } }] }, { text: 'แก้แล้ว' })
    await say(pm, c.id, 'แก้เรื่องแรก')
    expect((await db.select().from(intakeSessions).where(eq(intakeSessions.id, a!.id)))[0]).toMatchObject({ state: 'confirmed', fields: a!.fields })
  })

  it('another request while a summary waits is a new draft; the first card still confirms', async () => {
    const p = await project()
    const c = await personal(pm)
    play({ toolCalls: [update(p)] }, { toolCalls: [summary('เรื่องแรก')] }, { text: 'ตรวจนะครับ' })
    await say(pm, c.id, 'เรื่องแรก')
    const card = (await last(pm, c.id)).actions[0] as unknown as { intakeId: string; version: number }
    play({ toolCalls: [{ name: 'intake_update', input: { another: true, type: 'feature', projectId: p, answers: FEATURE } }] }, { toolCalls: [summary('เรื่องใหม่')] }, { text: 'ตรวจนะครับ' })
    await say(pm, c.id, 'มีอีกเรื่อง')
    expect((await last(pm, c.id)).actions).toMatchObject([{ type: 'intake_summary', summary: { title: 'เรื่องใหม่' } }])
    expect((await confirm(pm, c.id, card)).outcome.kind).toBe('request')
  })
})

describe('questions', () => {
  it('removes a question answered later in the same reply and lets the next missing field have the buttons', async () => {
    const c = await personal(dev)
    play({ toolCalls: [
      update(null, FLOW),
      { name: 'ask_intake_question', input: { field: 'why' } },
      { name: 'intake_update', input: { answers: { why: 'ต้องคัดลอกด้วยมือ' } } },
      { name: 'ask_intake_question', input: { field: 'urgency', question: 'เร่งแค่ไหนครับ' } },
    ] }, { text: 'ครับ' })
    await say(dev, c.id, 'ต้องคัดลอกด้วยมือ ขอระบบคุมเวอร์ชัน')
    expect((await last(dev, c.id)).actions).toMatchObject([{ type: 'intake_question', field: 'urgency', question: 'เร่งแค่ไหนครับ' }])
    expect((await intakes(dev, c.id))[0]!.questionsAsked).toBe(1)
  })

  it('the question text is on the card and in the next turn\'s prompt; with none open the assistant is told so', async () => {
    const p = await project()
    const c = await personal(dev)
    play({ toolCalls: [update(p, FLOW)] }, { toolCalls: [{ name: 'ask_intake_question', input: { field: 'urgency' } }] }, { text: 'รับทราบครับ' })
    await say(dev, c.id, 'อยากคุมเวอร์ชัน template')
    // The assistant gave no question: core writes one, so buttons never stand alone.
    expect((await last(dev, c.id)).actions).toMatchObject([{ type: 'intake_question', field: 'urgency', question: expect.stringContaining('ความเร่งด่วน'), about: null }])
    play({ text: 'ครับ' })
    await say(dev, c.id, 'ปกติ')
    expect(history()).toContain('ความเร่งด่วน')
    expect(system()).toContain('No question of yours is open')
  })

  it('an open intake keeps the whole of it in the prompt: neither a long answer nor older messages are dropped', async () => {
    const p = await project()
    const c = await personal(dev)
    const story = 'template ทำบน test แล้วต้องคัดลอกขึ้น production ด้วยมือ และไม่มีการคุมเวอร์ชัน'
    play({ toolCalls: [update(p, { what: 'x' })] }, { text: 'ครับ' })
    await say(dev, c.id, story)
    play({ text: 'ครับ' })
    for (let i = 0; i < 6; i++) await say(dev, c.id, `ข้อมูลเสริม ${i}`)
    await say(dev, c.id, 'Everyone in the hospital benefits: nurses, physicians, pharmacists, registrars, cashiers, laboratory staff and administrators alike')
    expect(history()).toContain('คัดลอกขึ้น production ด้วยมือ')
  })

  it('one answer that cannot be recorded does not cost the person the others', async () => {
    const c = await personal(dev)
    play({ toolCalls: [update(null, { problem: 'ปุ่มพิมพ์ไม่ทำงาน', urgency: 'ด่วน' }, 'bug')] }, { text: 'ครับ' })
    await say(dev, c.id, 'ปุ่มพิมพ์ไม่ทำงาน ด่วน')
    expect(toolOutputs()).toContain('Urgency must be one of')
    const [s] = await (await testDb()).select().from(intakeSessions)
    expect(s!.fields).toEqual({ problem: { value: 'ปุ่มพิมพ์ไม่ทำงาน', by: 'person' } })
  })

  it('changing the type hands back the answers it has no field for, so they are not asked again', async () => {
    const c = await personal(dev)
    play({ toolCalls: [update(null, { problem: 'คัดลอกด้วยมือ', since: 'เมื่อวาน', urgency: 'ปกติ' }, 'bug')] }, { text: 'ครับ' })
    await say(dev, c.id, 'คัดลอก template ด้วยมือ')
    play({ toolCalls: [{ name: 'intake_update', input: { type: 'feature' } }, { name: 'ask_intake_question', input: { field: 'why' } }] }, { text: 'ครับ' })
    await say(dev, c.id, 'เป็นความสามารถใหม่')
    expect(toolOutputs()).toContain('answersOfTheOldType')
    expect(toolOutputs()).toContain('เมื่อวาน')
    expect(toolOutputs()).toContain('already known')
    const [s] = await (await testDb()).select().from(intakeSessions)
    expect(s!.fields).toMatchObject({ why: { value: 'คัดลอกด้วยมือ' }, urgency: { value: 'normal' } })
    expect((await last(dev, c.id)).actions).toEqual([])
  })
})


async function uploadPng(who: Who, conversationId: string, name = 'หน้าจอ.png'): Promise<string> {
  const b = '----yodaIntakeReview'
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  const payload = Buffer.concat([
    Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: image/png\r\n\r\n`),
    png,
    Buffer.from(`\r\n--${b}--\r\n`),
  ])
  const r = await app.inject({ method: 'POST', url: `/conversations/${conversationId}/attachments`, headers: { ...auth(who), 'content-type': `multipart/form-data; boundary=${b}` }, payload })
  expect(r.statusCode, r.body).toBe(201)
  return r.json().id
}

describe('review findings of PR #239: intake isolation, privacy, stale writes and duplicates', () => {
  it('F1: a file uploaded for one draft belongs only to that draft across split, edit and conversion', async () => {
    const pA = await project()
    const pB = await project()
    const c = await personal(pm)
    play({ toolCalls: [update(pA)] }, { text: 'เป็นเรื่องเดียวหรือหลายเรื่องครับ' })
    await say(pm, c.id, 'มี 2 เรื่อง')
    play(
      { toolCalls: [{ name: 'split_intake', input: { requests: [
        { title: 'เรื่อง A', type: 'feature', projectId: pA, answers: FEATURE },
        { title: 'เรื่อง B', type: 'feature', projectId: pB, answers: FLOW },
      ] } }] },
      { toolCalls: [summary('เรื่อง A')] },
      { toolCalls: [{ name: 'ask_intake_question', input: { field: 'urgency', question: 'เรื่อง B เร่งแค่ไหนครับ' } }] },
      { text: 'แยกเป็นสองเรื่องแล้วครับ' },
    )
    await say(pm, c.id, 'แยกเป็นสองเรื่อง')
    const upload = await uploadPng(pm, c.id)
    // The focused draft (B) gets the file; the urgency answer arrives with it.
    play({ toolCalls: [summary('เรื่อง B')] }, { text: 'สรุป B แล้วครับ' })
    await say(pm, c.id, 'ปกติ', [upload])
    const db = await testDb()
    const rows = await db.select().from(intakeSessions).where(eq(intakeSessions.conversationId, c.id))
    const a = rows.find((r) => r.title === 'เรื่อง A')!
    const b = rows.find((r) => r.title === 'เรื่อง B')!
    expect(a.attachmentIds).toEqual([])
    expect(b.attachmentIds).toEqual([upload])
    expect((a.summary!.attachments as { id: string }[])).toEqual([])
    expect(b.summary!.attachments).toMatchObject([{ id: upload, fileName: 'หน้าจอ.png' }])

    // Confirming B files it with only its file.
    expect((await call(pm, 'POST', `/conversations/${c.id}/intake/${b.id}/confirm`, { version: b.version })).statusCode).toBe(200)
    // Editing A and summarising again still attaches no file to A.
    play(
      { toolCalls: [{ name: 'intake_update', input: { answers: { users: 'พยาบาล' } } }] },
      { toolCalls: [summary('เรื่อง A แก้แล้ว')] },
      { text: 'แก้ A แล้วครับ' },
    )
    expect((await call(pm, 'POST', `/conversations/${c.id}/intake/${a.id}/edit`, { version: a.version, text: 'แก้ A' })).statusCode).toBe(200)
    await jobs.drain()
    const [a2] = await db.select().from(intakeSessions).where(eq(intakeSessions.id, a.id))
    expect(a2!.attachmentIds).toEqual([])
    expect(a2!.summary!.attachments).toEqual([])
    expect((await call(pm, 'POST', `/conversations/${c.id}/intake/${a2!.id}/confirm`, { version: a2!.version })).statusCode).toBe(200)

    const filed = await db.select().from(requests).where(eq(requests.source, 'chat'))
    const reqA = filed.find((r) => r.projectId === pA && r.title === 'เรื่อง A แก้แล้ว')!
    const reqB = filed.find((r) => r.projectId === pB && r.title === 'เรื่อง B')!
    expect(reqA.attachmentIds).toEqual([])
    expect(reqB.attachmentIds).toEqual([upload])
    // Converting A first never links B's file to A's work item.
    const convA = await call(pm, 'POST', `/requests/${reqA.id}/convert`, { mode: 'new', templateKey: 'new-feature' })
    expect(convA.statusCode, convA.body).toBe(200)
    let [file] = await db.select().from(attachments).where(eq(attachments.id, upload))
    expect(file!.workItemId).toBeNull()
    const convB = await call(pm, 'POST', `/requests/${reqB.id}/convert`, { mode: 'new', templateKey: 'new-feature' })
    expect(convB.statusCode, convB.body).toBe(200)
    ;[file] = await db.select().from(attachments).where(eq(attachments.id, upload))
    expect(file!.workItemId).toBe(convB.json().workItemId)
    expect(file!.projectId).toBe(pB)
  })

  it('F2: a draft whose project turns "do not send to AI" leaves prompts/cards and cannot confirm into the shared inbox', async () => {
    const pA = await project()
    const pB = await project()
    const c = await personal(pm)
    const db = await testDb()
    const original = model.doStream.bind(model)
    let calls = 0
    model.doStream = (async (...args: Parameters<typeof original>) => {
      calls++
      // Turn the second project private before automatic sibling summaries/cards are built.
      if (calls === 2) await db.update(projects).set({ noAi: true }).where(eq(projects.id, pB))
      return original(...args)
    }) as never
    const SECRET = 'ข้อมูลลับของคำขอ B'
    play(
      { toolCalls: [{ name: 'split_intake', input: { requests: [
        { title: 'เรื่อง A', type: 'feature', projectId: pA, answers: { what: 'A เท่านั้น' } },
        { title: 'เรื่องลับ B', type: 'feature', projectId: pB, answers: { ...FEATURE, what: SECRET, where: 'หน้าเฉพาะ B' } },
      ] } }] },
      { text: 'แยกเป็นสองเรื่องแล้วครับ' },
    )
    await say(pm, c.id, 'แยกเป็นสองเรื่อง')
    const rows = await db.select().from(intakeSessions).where(eq(intakeSessions.conversationId, c.id))
    const b = rows.find((r) => r.title === 'เรื่องลับ B')!
    expect(b).toMatchObject({ projectId: pB, state: 'waiting', summary: null })
    expect((await last(pm, c.id)).actions.some((card) => card.type === 'intake_summary')).toBe(false)
    expect((await intakes(pm, c.id)).some((v) => v.id === b.id)).toBe(false)
    // A later turn never sends B's words to the model.
    play({ text: 'ครับ' })
    await say(pm, c.id, 'ขอบคุณครับ')
    const sent = JSON.stringify(model.doStreamCalls.at(-1)!.prompt)
    expect(sent).not.toContain('เรื่องลับ B')
    expect(sent).not.toContain(SECRET)
    // A summary that lost its destination (projectId null while the session keeps B's project) is refused.
    const base = {
      title: 'เรื่องลับ B',
      type: 'feature' as const,
      typeLabel: { th: 'ความสามารถใหม่', en: 'New feature' },
      templateKey: 'new-feature',
      projectName: null,
      description: '',
      fields: [],
      urgency: 'normal' as const,
      attachments: [],
      complete: true,
      confidence: 'high' as const,
      missing: [],
      workflow: null,
    }
    await db.update(intakeSessions).set({ state: 'summarised', version: 1, summary: IntakeSummary.parse({ ...base, projectId: null }) }).where(eq(intakeSessions.id, b.id))
    expect((await call(pm, 'POST', `/conversations/${c.id}/intake/${b.id}/confirm`, { version: 1 })).statusCode).toBe(409)
    // A summary still naming the now-noAi project is refused too: never silently rerouted to the shared inbox.
    await db.update(intakeSessions).set({ version: 2, summary: IntakeSummary.parse({ ...base, projectId: pB }) }).where(eq(intakeSessions.id, b.id))
    expect((await call(pm, 'POST', `/conversations/${c.id}/intake/${b.id}/confirm`, { version: 2 })).statusCode).toBe(409)
    expect(await db.select().from(requests)).toHaveLength(0)
  })


  it('F3: a web answer must carry the live draft/offer token, so an old Join label or token never joins B', async () => {
    const p = await project()
    const open = await call(dev, 'POST', `/projects/${p}/requests`, { title: 'AI ช่วยสร้าง template', summary: 'มีคำขอนี้แล้ว' })
    expect(open.statusCode).toBe(201)
    const requestId = open.json().requestId as string
    expect((await call(pm, 'PATCH', `/requests/${requestId}`, { impact: 1 })).statusCode).toBe(200)
    expect((await call(pm, 'POST', `/projects/${p}/work-items`, { title: 'คำขอเดิม', templateKey: 'new-feature', requesterId: nurse.id })).statusCode).toBe(201)
    const c = await personal(nurse)
    play(
      { toolCalls: [update(p)] },
      { toolCalls: [summary('AI ช่วยสร้าง template')] },
      { text: 'มีคำขอคล้ายกันอยู่แล้วครับ' },
    )
    await say(nurse, c.id, 'อยากให้ AI ช่วยสร้าง template')
    // Decline A by its first offer (legacy typed label counts for the conversation's first offer).
    play({ toolCalls: [summary('AI ช่วยสร้าง template')] }, { text: 'สรุป A แล้วครับ' })
    await say(nurse, c.id, ME_TOO_DECLINE.th)
    // Draft B matches too and gets a second offer.
    play(
      { toolCalls: [{ name: 'intake_update', input: { another: true, type: 'feature', projectId: p, answers: FEATURE } }] },
      { toolCalls: [summary('AI ช่วยสร้าง template')] },
      { text: 'มีคำขอคล้ายกันอีกใบครับ' },
    )
    await say(nurse, c.id, 'อีกเรื่อง AI ช่วยสร้าง template')
    const db = await testDb()
    const rows = await db.select().from(intakeSessions).where(eq(intakeSessions.conversationId, c.id))
    const b = rows.find((r) => r.state === 'collecting')!
    expect(b.triage).toMatchObject({ meToo: 'offered' })
    const offerId = (b.triage as { meTooOfferId: string }).meTooOfferId
    // A bare Join label after another offer was shown is not consent for B.
    play({ text: 'ครับ' })
    await say(nurse, c.id, ME_TOO_JOIN.th)
    expect((await db.select().from(intakeSessions).where(eq(intakeSessions.id, b.id)))[0]!.triage).toMatchObject({ meToo: 'offered' })
    expect((await db.select().from(requestRequesters)).filter((r) => r.requestId === requestId && r.personId === nurse.id && r.role === 'me_too')).toHaveLength(0)
    // A stale token from another draft is refused too; the live card's token joins once.
    play({ toolCalls: [{ name: 'join_request', input: {} }] }, { text: 'ร่วมคำขอให้แล้วครับ' })
    expect((await call(nurse, 'POST', `/conversations/${c.id}/messages`, { text: ME_TOO_JOIN.th, attachmentIds: [], answer: { intakeId: b.id, offerId } })).statusCode).toBe(201)
    await jobs.drain()
    expect((await db.select().from(requestRequesters)).filter((r) => r.requestId === requestId && r.personId === nurse.id && r.role === 'me_too')).toHaveLength(1)
    expect((await db.select().from(intakeSessions).where(eq(intakeSessions.id, b.id)))[0]!.state).toBe('cancelled')
  })

  it('F4: two replies that both loaded version 1 cannot both write version 2; a stale card never files the wrong summary', async () => {
    const p = await project()
    const c = await personal(pm)
    play({ toolCalls: [update(p)] }, { toolCalls: [summary('old title')] }, { text: 'ตรวจ old' })
    await say(pm, c.id, 'เรื่องเดิม')
    const db = await testDb()
    const [start] = await db.select().from(intakeSessions).where(eq(intakeSessions.conversationId, c.id))
    expect(start).toMatchObject({ version: 1, state: 'summarised' })
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    model.doStream = (async ({ prompt }: { prompt: unknown[] }) => {
      const idx = ++calls
      if (idx <= 2) {
        if (idx === 2) release()
        await gate
        const title = idx === 1 ? 'release 1' : 'release 2'
        return { stream: turnStream({ toolCalls: [{ name: 'intake_summary', input: summary(title).input }] }) }
      }
      const lastAssistant = [...prompt].reverse().find((m) => (m as { role?: string }).role === 'assistant')
      if (!JSON.stringify(lastAssistant).includes('release 1')) await new Promise((r) => setTimeout(r, 60))
      return { stream: turnStream({ text: 'ตรวจสรุปแล้วครับ' }) }
    }) as never
    await Promise.all([
      call(pm, 'POST', `/conversations/${c.id}/messages`, { text: 'เปลี่ยนเป็น release 1' }),
      call(pm, 'POST', `/conversations/${c.id}/messages`, { text: 'เปลี่ยนเป็น release 2' }),
    ])
    await jobs.drain()
    const [stored] = await db.select().from(intakeSessions).where(eq(intakeSessions.id, start!.id))
    expect(stored).toMatchObject({ version: 2 })
    expect(stored!.summary!.title).toBe('release 1')
    const msgs = (await call(pm, 'GET', `/conversations/${c.id}/messages`)).json() as Message[]
    const cards = msgs.flatMap((m) => m.actions).filter((a): a is Extract<typeof a, { type: 'intake_summary' }> => a.type === 'intake_summary' && a.intakeId === start!.id && a.version === 2)
    expect(cards.map((card) => card.summary.title)).toEqual(['release 1'])
    const res = await call(pm, 'POST', `/conversations/${c.id}/intake/${start!.id}/confirm`, { version: 2 })
    await jobs.drain()
    expect(res.statusCode).toBe(200)
    const [req] = await db.select().from(requests)
    expect(req!.title).toBe('release 1')
  })

  it('F6: a nonmember admin starts an opted-in feature and an incident under a member owner, and falls back to the inbox without one', async () => {
    const p = await project({ triage: { autoAccept: true } })
    const c = await personal(admin)
    play({ toolCalls: [update(p)] }, { toolCalls: [summary('ฟีเจอร์ของแอดมิน')] }, { text: 'ตรวจครับ' })
    await say(admin, c.id, 'อยากได้ฟีเจอร์นี้')
    const first = await confirm(admin, c.id, (await intakes(admin, c.id))[0]!)
    expect(first.status).toBe(200)
    expect(first.outcome.kind).toBe('work_item')
    const db = await testDb()
    const [feature] = await db.select().from(workItems).where(eq(workItems.id, first.outcome.workItemId!))
    expect(feature).toMatchObject({ projectId: p, ownerId: pm.id, createdBy: admin.id })

    const c2 = await personal(admin)
    play({ toolCalls: [update(p, INCIDENT, 'incident')] }, { toolCalls: [summary('ห้องฉุกเฉินล่ม', { workflow: 'incident' })] }, { text: 'ตรวจครับ' })
    await say(admin, c2.id, 'ห้องฉุกเฉินล่ม')
    const incidentOut = await confirm(admin, c2.id, (await intakes(admin, c2.id))[0]!)
    expect(incidentOut.status).toBe(200)
    expect(incidentOut.outcome.kind).toBe('work_item')
    const [incident] = await db.select().from(workItems).where(eq(workItems.id, incidentOut.outcome.workItemId!))
    expect(incident).toMatchObject({ projectId: p, ownerId: pm.id })
    expect(await db.select().from(notifications).where(and(eq(notifications.dedupeKey, `fast-track:${incident!.id}`), eq(notifications.personId, pm.id)))).toHaveLength(1)

    // No member exists to own the work: the admin's confirmation falls back to the inbox, never 422 not_member.
    const empty = (await call(admin, 'POST', '/projects', { name: 'ยังไม่มีสมาชิก' })).json() as { id: string }
    expect((await call(admin, 'PATCH', `/projects/${empty.id}`, { triage: { autoAccept: true } })).statusCode).toBe(200)
    const c3 = await personal(admin)
    play({ toolCalls: [update(empty.id)] }, { toolCalls: [summary('ฟีเจอร์ในโครงการว่าง')] }, { text: 'ตรวจครับ' })
    await say(admin, c3.id, 'อยากได้ฟีเจอร์')
    const fallback = await confirm(admin, c3.id, (await intakes(admin, c3.id))[0]!)
    expect(fallback.status).toBe(200)
    expect(fallback.outcome.kind).toBe('request')
    const [r] = await db.select().from(requests).where(eq(requests.id, fallback.outcome.requestId!))
    expect(r).toMatchObject({ projectId: empty.id, state: 'new' })
  })

  it('F7: an automatic sibling summary with a likely duplicate queues a labelled join offer before filing', async () => {
    const p = await project()
    const existing = await call(dev, 'POST', `/projects/${p}/requests`, { title: 'AI ช่วยสร้าง template', summary: 'มีคำขอนี้แล้ว' })
    expect(existing.statusCode).toBe(201)
    expect((await call(pm, 'PATCH', `/requests/${existing.json().requestId}`, { impact: 1 })).statusCode).toBe(200)
    const c = await personal(pm)
    play(
      { toolCalls: [{ name: 'split_intake', input: { projectId: p, requests: [
        { title: 'เรื่องอื่น', type: 'feature', answers: FEATURE },
        { title: 'AI ช่วยสร้าง template', type: 'feature', answers: FEATURE },
      ] } }] },
      { text: 'แยกเป็นสองเรื่องครับ' },
    )
    await say(pm, c.id, 'สองเรื่องนี้แยกกัน')
    const reply = await last(pm, c.id)
    expect(reply.actions.map((a) => a.type)).toEqual(['intake_summary', 'choice'])
    expect(reply.actions[0]).toMatchObject({ type: 'intake_summary', summary: { title: 'เรื่องอื่น' } })
    const offer = reply.actions[1] as Extract<Message['actions'][number], { type: 'choice' }>
    expect(offer).toMatchObject({ type: 'choice', purpose: 'me_too', choices: ['ใช่ ร่วมคำขอนี้', 'ไม่ใช่ เรื่องของฉันต่างออกไป'] })
    expect(offer.intakeId).toEqual(expect.any(String))
    expect(offer.offerId).toEqual(expect.any(String))
    expect(reply.actions.some((a) => a.type === 'intake_summary' && a.summary.title === 'AI ช่วยสร้าง template')).toBe(false)
    const db = await testDb()
    const rows = await db.select().from(intakeSessions).where(eq(intakeSessions.conversationId, c.id))
    const matched = rows.find((r) => r.title === 'AI ช่วยสร้าง template')!
    expect(matched.state).not.toBe('summarised')
    expect(matched.summary).toBeNull()
    expect(matched.triage).toMatchObject({ meToo: 'offered', meTooOfferId: offer.offerId, similar: { likely: true } })
  })
})
