import { ME_TOO_DECLINE, ME_TOO_JOIN, type Conversation, type IntakeView, type Message, type MyOpenRequest } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AiGateway } from '../src/ai/gateway.js'
import { aiCalls, intakeSessions, requestMessages, requestRequesters, requests, workItems } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { sharedSpaceId } from '../src/projects/shared-space.js'
import { LiveBus } from '../src/live/bus.js'
import { turnStream } from './ai-mocks.js'
import { mockModels, resetDb, testConfig, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

/**
 * Request triage phase B in the chat (1.111.0, §5, §8.2, §14.5): the intake's summary call carries the AI's triage, the
 * me-too question, and the rules a request in an auto-assign project must pass to skip triage. No embedding model is
 * configured, so the duplicate search matches titles (no model call).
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

async function autoProject(triage: Record<string, unknown> = {}): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name: 'ระบบห้องยา' })).json() as { id: string }
  for (const [who, roles] of [[pm, ['PM']], [dev, ['DEV']]] as [Who, string[]][]) expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  expect((await call(admin, 'PATCH', `/projects/${id}`, { autonomy: 'auto-assign', triage: { enabled: true, autoAccept: true, ...triage } })).statusCode).toBe(200)
  // An earlier request of the nurse: the project is one her requests may go to.
  expect((await call(pm, 'POST', `/projects/${id}/work-items`, { title: 'คำขอเดิม', templateKey: 'bug-fix', requesterId: nurse.id })).statusCode).toBe(201)
  return id
}

const personal = async (who: Who): Promise<Conversation> => (await call(who, 'GET', '/conversations/personal')).json()
async function say(who: Who, conversationId: string, text: string): Promise<void> {
  expect((await call(who, 'POST', `/conversations/${conversationId}/messages`, { text })).statusCode).toBe(201)
  await jobs.drain()
}
const thread = async (who: Who, conversationId: string): Promise<Message[]> => (await call(who, 'GET', `/conversations/${conversationId}/messages`)).json()
const intake = async (who: Who, conversationId: string): Promise<IntakeView | null> => (await call(who, 'GET', `/conversations/${conversationId}/intake`)).json().intake

const ANSWERS = { problem: 'กดพิมพ์ใบสั่งยาแล้วขึ้นหน้าขาว', where: 'ระบบห้องยา หน้าพิมพ์ใบสั่งยา', steps: 'เปิดใบสั่งยา แล้วกดพิมพ์', expected: 'พิมพ์ใบสั่งยาออกมา', affected: 'ทั้งหน่วยงาน', since: 'วันนี้', urgency: 'ปกติ' }
const update = (projectId: string): Turn => ({ toolCalls: [{ name: 'intake_update', input: { type: 'bug', projectId, answers: ANSWERS } }] })
const summary = (extra: Record<string, unknown> = {}): Turn => ({
  toolCalls: [
    {
      name: 'intake_summary',
      input: { title: 'พิมพ์ใบสั่งยาไม่ได้', description: 'กดพิมพ์ใบสั่งยาแล้วหน้าจอขาว', confidence: 'high', workflow: 'bug-fix', workflowConfidence: 'high', workflowReasonTh: 'ระบบผิดพลาด', workflowReasonEn: 'Broken', ...extra },
    },
  ],
})

async function confirm(who: Who, conversationId: string) {
  const view = (await intake(who, conversationId))!
  const res = await call(who, 'POST', `/conversations/${conversationId}/intake/${view.id}/confirm`, { version: view.version })
  await jobs.drain()
  expect(res.statusCode, res.body).toBe(200)
  return res.json().outcome as { kind: string; requestId?: string; workItemId?: string }
}

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  play({ text: 'ok' })
  model = new MockLanguageModelV4({ modelId: 'claude-haiku-5-5', doStream: async () => ({ stream: turnStream(script[Math.min(step++, script.length - 1)]!) }) })
  jobs = new InlineJobQueue({ onError: (err, name, id) => console.warn(`job ${name} ${id} failed`, err) })
  const ai = new AiGateway({ db, bus: new LiveBus(), models: mockModels({ fast: model }), config: testConfig() })
  app = await makeApp({ jobs, ai })
  admin = await login(app, 'boss')
  pm = await login(app, 'pm', { staff: true, name: 'คุณพีเอ็ม' })
  dev = await login(app, 'dev', { staff: true, name: 'คุณเดฟ' })
  nurse = await login(app, 'nurse1', { name: 'พยาบาลหนึ่ง' })
})

afterEach(async () => {
  await app.close()
})

describe('phase B: the intake carries the AI\'s triage (§14.5)', () => {
  it('the summary call\'s triage is stored on the request (no extra call), never on the card the requester sees', async () => {
    const p = await autoProject({ alwaysReview: ['bug'] })
    const { id: labelId } = (await call(pm, 'POST', `/projects/${p}/request-labels`, { name: { th: 'ห้องยา', en: 'Pharmacy' } })).json() as { id: string }
    const c = await personal(nurse)
    play(update(p), summary({ impact: 2, urgencyLevel: 3, labelIds: [labelId, 'nope'], reasonImpact: 'ทั้งหน่วยงาน', workingSummary: 'Printing a prescription shows a blank page.' }), { text: 'สรุปแล้วครับ' })
    await say(nurse, c.id, 'พิมพ์ใบสั่งยาไม่ได้')
    const view = (await intake(nurse, c.id))!
    expect(JSON.stringify(view)).not.toContain('Printing a prescription')
    expect(JSON.stringify(await thread(nurse, c.id))).not.toContain(labelId)
    const before = (await (await testDb()).select().from(aiCalls)).length
    // A category the PM always reviews (§5 rule 4): the inbox, with why.
    expect((await confirm(nurse, c.id)).kind).toBe('request')
    const db = await testDb()
    const [r] = await db.select().from(requests).where(eq(requests.source, 'chat'))
    expect(r).toMatchObject({ state: 'new', stateNote: 'คำขอประเภทนี้ PM ขอพิจารณาเองทุกครั้ง (bug)', workingText: 'Printing a prescription shows a blank page.' })
    expect(r!.aiSuggestion).toMatchObject({ type: 'bug', labelIds: [labelId], impact: 2, urgency: 3, workflow: 'bug-fix', model: 'secretary' })
    // No fast-model call was made to file it (the suggestion job only embeds a chat request; not run in this suite).
    expect((await db.select().from(aiCalls)).length).toBe(before)
  })

  it('a request that passes every rule skips triage; the AI\'s labels go on the work item and its levels on the request', async () => {
    const p = await autoProject()
    const { id: labelId } = (await call(pm, 'POST', `/projects/${p}/request-labels`, { name: { th: 'ห้องยา', en: 'Pharmacy' } })).json() as { id: string }
    const c = await personal(nurse)
    play(update(p), summary({ impact: 1, urgencyLevel: 2, labelIds: [labelId] }), { text: 'สรุปแล้วครับ' })
    await say(nurse, c.id, 'พิมพ์ใบสั่งยาไม่ได้')
    const out = await confirm(nurse, c.id)
    expect(out.kind).toBe('work_item')
    const db = await testDb()
    const [wi] = await db.select().from(workItems).where(eq(workItems.id, out.workItemId!))
    expect(wi!.labels).toEqual([labelId])
    const [r] = await db.select().from(requests).where(eq(requests.workItemId, out.workItemId!))
    expect(r).toMatchObject({ state: 'converted', convertedBy: 'auto', impact: 1, urgency: 2, labelIds: [labelId] })
  })

  it('§5 rule 5: with more work waiting in its first step than the PM allows, the request waits in the inbox', async () => {
    const p = await autoProject({ maxWaiting: 0 })
    const c = await personal(nurse)
    play(update(p), summary(), { text: 'สรุปแล้วครับ' })
    await say(nurse, c.id, 'พิมพ์ใบสั่งยาไม่ได้')
    expect((await confirm(nurse, c.id)).kind).toBe('request')
    const [r] = await (await testDb()).select().from(requests).where(eq(requests.source, 'chat'))
    expect(r!.stateNote).toBe('มีงานรอเริ่มในโครงการเกินจำนวนที่ PM กำหนด (0)')
  })

  it('the PM sets the rules in the project\'s triage settings; enabled alone keeps them', async () => {
    const p = await autoProject({ alwaysReview: ['bug'], maxWaiting: 3 })
    expect((await call(dev, 'PATCH', `/projects/${p}`, { triage: { maxWaiting: 1 } })).statusCode).toBe(403)
    expect((await call(pm, 'PATCH', `/projects/${p}`, { triage: { enabled: true } })).statusCode).toBe(200)
    const got = (await call(pm, 'GET', `/projects/${p}`)).json() as { triage: unknown }
    expect(got.triage).toEqual({ enabled: true, alwaysReview: ['bug'], maxWaiting: 3, autoAccept: true, incidentsAtOnce: true })
  })
})

describe('phase B: me-too in the chat (§8.2)', () => {
  async function withOpenRequest(): Promise<{ p: string; requestId: string }> {
    const p = await autoProject()
    const res = await call(dev, 'POST', `/projects/${p}/requests`, { title: 'พิมพ์ใบสั่งยาไม่ได้', summary: 'หน้าพิมพ์ขาว' })
    expect(res.statusCode).toBe(201)
    await jobs.drain()
    // Taken up by the team (B1: a request still new carries its requester's own words and is never offered).
    expect((await call(pm, 'PATCH', `/requests/${res.json().requestId}`, { impact: 1 })).statusCode).toBe(200)
    return { p, requestId: res.json().requestId }
  }

  it('a likely-same open request: buttons ask first; "not the same" goes on, and the request waits as a possible duplicate', async () => {
    const { p } = await withOpenRequest()
    const c = await personal(nurse)
    play(update(p), summary(), { text: 'มีคำขอคล้ายกันอยู่แล้วครับ' })
    await say(nurse, c.id, 'พิมพ์ใบสั่งยาไม่ได้')
    const last = (await thread(nurse, c.id)).at(-1)!
    expect(last.actions).toEqual([{ type: 'choice', purpose: 'me_too', choices: [ME_TOO_JOIN.th, ME_TOO_DECLINE.th], intakeId: expect.any(String), offerId: expect.any(String) }])
    expect((await intake(nurse, c.id))!).toMatchObject({ state: 'collecting', summary: null })

    // The button is recorded without the AI; the model then shows the summary.
    play(summary(), { text: 'สรุปแล้วครับ' })
    await say(nurse, c.id, ME_TOO_DECLINE.th)
    const db = await testDb()
    const [s] = await db.select().from(intakeSessions).where(eq(intakeSessions.conversationId, c.id))
    expect(s!.triage).toMatchObject({ meToo: 'declined', similar: { title: 'พิมพ์ใบสั่งยาไม่ได้', method: 'title', likely: true } })
    expect((await intake(nurse, c.id))!.state).toBe('summarised')
    expect((await confirm(nurse, c.id)).kind).toBe('request')
    const [r] = await db.select().from(requests).where(eq(requests.source, 'chat'))
    expect(r!.stateNote).toBe('อาจซ้ำกับคำขอหรืองานที่มีอยู่แล้ว (คล้ายกับ: พิมพ์ใบสั่งยาไม่ได้)')
  })

  it('"join": the person becomes a co-requester with their words, the intake closes, and My requests shows it', async () => {
    const { p, requestId } = await withOpenRequest()
    const c = await personal(nurse)
    play(update(p), summary(), { text: 'มีคำขอคล้ายกันอยู่แล้วครับ' })
    await say(nurse, c.id, 'พิมพ์ใบสั่งยาไม่ได้')
    play({ toolCalls: [{ name: 'join_request', input: {} }] }, { text: 'ร่วมคำขอให้แล้วครับ' })
    await say(nurse, c.id, ME_TOO_JOIN.th)
    const db = await testDb()
    expect(await db.select().from(requestRequesters).where(and(eq(requestRequesters.requestId, requestId), eq(requestRequesters.personId, nurse.id)))).toEqual([expect.objectContaining({ role: 'me_too' })])
    const [m] = await db.select().from(requestMessages).where(eq(requestMessages.requestId, requestId))
    expect(m).toMatchObject({ kind: 'me_too', authorId: nurse.id })
    expect(m!.text).toContain('กดพิมพ์ใบสั่งยาแล้วขึ้นหน้าขาว')
    expect((await intake(nurse, c.id))!.state).toBe('cancelled')
    expect((await thread(nurse, c.id)).at(-1)!.actions).toEqual([{ type: 'link', label: 'ร่วมคำขอแล้ว: พิมพ์ใบสั่งยาไม่ได้', to: '/requests' }])
    // Only the team's title and the plain state; no second request was filed.
    const mine = (await call(nurse, 'GET', '/me/requests/open')).json() as MyOpenRequest[]
    expect(mine).toEqual([expect.objectContaining({ id: requestId, title: 'พิมพ์ใบสั่งยาไม่ได้', state: 'considering', canWithdraw: true })])
    expect(await db.select().from(requests).where(eq(requests.source, 'chat'))).toHaveLength(0)
  })

  it('B1: never a request still new, an unassigned one or the shared space\'s; a title reaches the model only when likely the same', async () => {
    const p = await autoProject()
    expect((await call(dev, 'POST', `/projects/${p}/requests`, { title: 'พิมพ์ใบสั่งยาไม่ได้', summary: 'ของคุณเดฟ' })).statusCode).toBe(201)
    await jobs.drain()
    const db = await testDb()
    const shared = await sharedSpaceId(db)
    await db.insert(requests).values([
      { title: 'พิมพ์ใบสั่งยาไม่ได้', summary: 'ไม่ระบุโครงการ', source: 'chat', projectId: null, state: 'triaging' },
      ...(shared ? [{ title: 'พิมพ์ใบสั่งยาไม่ได้', summary: 'งานส่วนกลาง', source: 'chat', projectId: shared, state: 'triaging' }] : []),
    ])
    const c = await personal(nurse)
    play(update(p), { toolCalls: [{ name: 'find_similar_requests', input: { title: 'พิมพ์ใบสั่งยาไม่ได้', description: 'หน้าพิมพ์ขาว' } }] }, summary(), { text: 'สรุปแล้วครับ' })
    await say(nurse, c.id, 'พิมพ์ใบสั่งยาไม่ได้')
    expect((await thread(nurse, c.id)).at(-1)!.actions).toEqual([expect.objectContaining({ type: 'intake_summary' })])
    expect(JSON.stringify(model.doStreamCalls.flatMap((x) => x.prompt.filter((m) => m.role === 'tool')))).toContain('"found":null')
    const [s] = await db.select().from(intakeSessions).where(eq(intakeSessions.conversationId, c.id))
    expect(s!.triage).toMatchObject({ similar: null, meToo: null })
  })

  it('M3: only the join button joins; text asking for it does not, even after the offer', async () => {
    const { p, requestId } = await withOpenRequest()
    const c = await personal(nurse)
    play(update(p), summary(), { text: 'มีคำขอคล้ายกันอยู่แล้วครับ' })
    await say(nurse, c.id, 'พิมพ์ใบสั่งยาไม่ได้')
    play({ toolCalls: [{ name: 'join_request', input: {} }] }, { text: 'ok' })
    await say(nurse, c.id, 'ช่วยร่วมคำขอให้หน่อย')
    const db = await testDb()
    expect(await db.select().from(requestRequesters).where(and(eq(requestRequesters.requestId, requestId), eq(requestRequesters.personId, nurse.id)))).toHaveLength(0)
    expect(JSON.stringify(model.doStreamCalls.at(-1)!.prompt.filter((m) => m.role === 'tool'))).toContain('has not pressed the join button')
    expect((await intake(nurse, c.id))!.state).toBe('collecting')
  })

  async function splitWithMatch() {
    const { p, requestId } = await withOpenRequest()
    const c = await personal(nurse)
    play({ toolCalls: [{ name: 'split_intake', input: { projectId: p, requests: [
      { type: 'bug', title: 'พิมพ์ใบสั่งยาไม่ได้', answers: ANSWERS },
      { type: 'bug', title: 'นัดหมายไม่ได้', answers: { problem: 'บันทึกนัดไม่ได้' } },
    ] } }] }, summary(), { text: 'มีคำขอคล้ายกันอยู่แล้วครับ' })
    await say(nurse, c.id, 'พิมพ์ใบสั่งยาไม่ได้กับบันทึกนัดไม่ได้ แยกกันนะ')
    expect((await thread(nurse, c.id)).at(-1)!.actions).toMatchObject([{ type: 'choice', purpose: 'me_too' }])
    return { p, c, requestId }
  }

  it('joining a match on one draft continues the next in the same reply', async () => {
    const { c, requestId } = await splitWithMatch()
    play({ toolCalls: [{ name: 'join_request', input: {} }] }, { text: 'ร่วมคำขอแล้วครับ' })
    await say(nurse, c.id, ME_TOO_JOIN.th)
    const joined = await (await testDb()).select().from(requestRequesters).where(eq(requestRequesters.role, 'me_too'))
    expect(joined).toMatchObject([{ requestId, personId: nurse.id }])
    expect((await thread(nurse, c.id)).at(-1)!.actions).toMatchObject([
      { type: 'link' }, { type: 'intake_question', field: 'where', question: expect.any(String) },
    ])
  })

  it('changing focus cannot apply a join button to a different draft', async () => {
    const { c } = await splitWithMatch()
    const db = await testDb()
    const [second] = await db.select().from(intakeSessions).where(eq(intakeSessions.state, 'waiting'))
    play(
      { toolCalls: [{ name: 'focus_intake', input: { intakeId: second!.id } }] },
      summary(), // The model proposes the same match for another draft after the person already pressed join.
      { toolCalls: [{ name: 'join_request', input: {} }] },
      { text: 'ตรวจอีกครั้งครับ' },
    )
    await say(nurse, c.id, ME_TOO_JOIN.th)
    expect(await db.select().from(requestRequesters).where(eq(requestRequesters.role, 'me_too'))).toHaveLength(0)
    expect(JSON.stringify(model.doStreamCalls.at(-1)!.prompt)).toContain('has not pressed the join button for this request')
  })

  it('NEW-L1: the offered request stays the one joined, even when a later summary would find another', async () => {
    const { p, requestId: offeredId } = await withOpenRequest()
    const c = await personal(nurse)
    play(update(p), summary(), { text: 'มีคำขอคล้ายกันอยู่แล้วครับ' })
    await say(nurse, c.id, 'พิมพ์ใบสั่งยาไม่ได้')
    // Meanwhile the offered one stops being a candidate and another, equally close, becomes one.
    const db = await testDb()
    await db.update(requests).set({ state: 'new' }).where(eq(requests.id, offeredId))
    const other = await call(dev, 'POST', `/projects/${p}/requests`, { title: 'พิมพ์ใบสั่งยาไม่ได้', summary: 'อีกเรื่อง' })
    await jobs.drain()
    expect((await call(pm, 'PATCH', `/requests/${other.json().requestId}`, { impact: 2 })).statusCode).toBe(200)
    // The model summarises again before joining: the join still goes to the request on the buttons.
    play(summary(), { toolCalls: [{ name: 'join_request', input: {} }] }, { text: 'ร่วมคำขอให้แล้วครับ' })
    await say(nurse, c.id, ME_TOO_JOIN.th)
    const joined = await db.select().from(requestRequesters).where(and(eq(requestRequesters.personId, nurse.id), eq(requestRequesters.role, 'me_too')))
    expect(joined.map((j) => j.requestId)).toEqual([offeredId])
  })

  it('join_request refuses when nothing was offered (the model cannot join a request on its own)', async () => {
    const p = await autoProject()
    const c = await personal(nurse)
    play(update(p), { toolCalls: [{ name: 'join_request', input: {} }] }, { text: 'ok' })
    await say(nurse, c.id, 'พิมพ์ใบสั่งยาไม่ได้')
    expect(await (await testDb()).select().from(requestRequesters).where(eq(requestRequesters.role, 'me_too'))).toHaveLength(0)
    expect(JSON.stringify(model.doStreamCalls.at(-1)!.prompt.filter((m) => m.role === 'tool'))).toContain('No request was offered to join')
  })
})
