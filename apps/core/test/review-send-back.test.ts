import type { FastifyInstance } from 'fastify'
import type { Task, TaskWithContext, WorkItemDetail } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { events, notifications, tasks, workItems } from '../src/db/schema.js'
import { resetDb, testDb } from './helpers.js'
import { acceptStepAdvance, auth, login, makeApp, timelineOf, type Who } from './support.js'

// D14: a review/approval that asks for changes as the first task of its step sends the work item back to the earlier
// step its workflow allows, with the comment as the reason. Any other one is redone in its step, unless the person
// chooses a step to send it back to.

let app: FastifyInstance
let admin: Who
let pm: Who
let dev: Who
let qc: Who
let ba: Who
let sa: Who
let owner: Who
let nurse: Who

const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

async function project(): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name: 'ระบบทดสอบ' })).json() as { id: string }
  const members: [Who, string[]][] = [[pm, ['PM']], [dev, ['DEV']], [qc, ['QC']], [ba, ['BA']], [sa, ['SA']], [owner, ['OWNER']]]
  for (const [who, roles] of members) {
    expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  }
  return id
}

async function createItem(projectId: string, templateKey: string, title = 'งานทดสอบ'): Promise<string> {
  const res = await call(pm, 'POST', `/projects/${projectId}/work-items`, { title, templateKey, requesterId: nurse.id })
  expect(res.statusCode, res.body).toBe(201)
  return (res.json() as { id: string }).id
}

const detail = async (id: string): Promise<WorkItemDetail> => (await call(pm, 'GET', `/work-items/${id}`)).json()
const attempts = async (id: string, key: string): Promise<Task[]> =>
  (await detail(id)).tasks.filter((t) => t.templateTaskKey === key).sort((a, b) => a.attempt - b.attempt)
const latest = async (id: string, key: string): Promise<Task> => (await attempts(id, key)).at(-1)!
const approve = { text: '', decision: 'approve' }

async function assign(id: string, key: string, who: Who): Promise<void> {
  const t = await latest(id, key)
  if (t.assigneeId === who.id) return
  const res = await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: who.id })
  expect(res.statusCode, `assign ${key}: ${res.body}`).toBe(200)
}

/** Hands the latest attempt of `key` to `who` and submits it; accepts the step advance when one is proposed. */
async function drive(id: string, key: string, who: Who, result: Record<string, unknown> = { text: 'ok' }): Promise<void> {
  const t = await latest(id, key)
  if (t.state === 'accepted') return
  await assign(id, key, who)
  const res = await call(who, 'POST', `/tasks/${t.id}/submit`, result)
  expect(res.statusCode, `${key}: ${res.body}`).toBe(200)
  await acceptStepAdvance(app, pm, id)
}

async function submitLatest(id: string, key: string, who: Who, result: Record<string, unknown>) {
  await assign(id, key, who)
  const t = await latest(id, key)
  return call(who, 'POST', `/tasks/${t.id}/submit`, result)
}

describe('review asking for changes sends the item back (D14)', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    app = await makeApp()
    admin = await login(app, 'boss')
    pm = await login(app, 'pm', { staff: true })
    dev = await login(app, 'dev', { staff: true })
    qc = await login(app, 'qc', { staff: true })
    ba = await login(app, 'ba', { staff: true })
    sa = await login(app, 'sa', { staff: true })
    owner = await login(app, 'owner', { staff: true })
    nurse = await login(app, 'nurse1')
  })
  afterEach(async () => {
    await app.close()
  })

  it('research: a rejected review sends the item back to study with feedback, then returns for a fresh review', async () => {
    const p = await project()
    const id = await createItem(p, 'research', 'ศึกษาคำถาม')
    await drive(id, 'accept-intake', pm, approve)
    await drive(id, 'research', sa, { text: 'ผลการศึกษา' })
    await drive(id, 'findings', sa, { text: 'ข้อสรุปเดิม' })
    expect((await detail(id)).currentStepKey).toBe('close')
    const review = await latest(id, 'review-findings')
    expect(review).toMatchObject({ attempt: 1 })

    const feedback = 'ยังขาดแหล่งอ้างอิงของข้อสรุป และตัวเลขไม่ตรงกับตาราง'
    const res = await submitLatest(id, 'review-findings', pm, { text: feedback, decision: 'changes' })
    expect(res.statusCode, res.body).toBe(200)

    const back = await detail(id)
    expect(back.currentStepKey).toBe('study')
    expect(back.steps.map((s) => [s.key, s.status])).toEqual([
      ['intake', 'done'],
      ['study', 'current'],
      ['close', 'pending'],
    ])
    expect(back.sendBack).toMatchObject({ from: 'close', to: 'study', reason: feedback, byId: pm.id, redoBetween: false })
    expect(await attempts(id, 'review-findings')).toHaveLength(1)
    expect(await latest(id, 'review-findings')).toMatchObject({ attempt: 1, state: 'rejected', result: { decision: 'changes', text: feedback } })
    expect((await latest(id, 'research')).attempt).toBe(2)
    const findings = await latest(id, 'findings')
    expect(findings).toMatchObject({ attempt: 2, state: 'open' })
    expect(findings.feedback).toContain(feedback)

    const evs = await timelineOf(app, pm, id)
    const rejected = evs.filter((e) => e.type === 'task.rejected' && e.taskId === review.id)
    expect(rejected).toHaveLength(1)
    expect(rejected[0]).toMatchObject({ reason: feedback })
    const sent = evs.filter((e) => e.type === 'work_item.sent_back')
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ actorId: pm.id, reason: feedback, payload: { from: 'close', to: 'study', count: 1, redoBetween: false } })

    const db = await testDb()
    const told = await db.select().from(notifications).where(and(eq(notifications.personId, sa.id), eq(notifications.kind, 'request_update')))
    expect(told.filter((n) => n.body === feedback)).toHaveLength(1)

    // Study is done again: the item returns to close and the review is a fresh attempt, which approves.
    await drive(id, 'research', sa, { text: 'ผลการศึกษาใหม่' })
    await drive(id, 'findings', sa, { text: 'ข้อสรุปใหม่พร้อมแหล่งอ้างอิง' })
    const returned = await detail(id)
    expect(returned.currentStepKey).toBe('close')
    expect(returned.sendBack).toBeNull()
    expect((await attempts(id, 'review-findings')).map((t) => [t.attempt, t.state])).toEqual([
      [1, 'rejected'],
      [2, 'open'],
    ])
    expect((await timelineOf(app, pm, id)).some((e) => e.type === 'work_item.returned')).toBe(true)
    expect((await submitLatest(id, 'review-findings', pm, approve)).statusCode).toBe(200)
    await drive(id, 'accept-delivery', nurse, approve)
    const done = await detail(id)
    expect(done.state).toBe('done')
    expect(done.currentStepKey).toBeNull()
  })

  it('data request: check-data requesting changes sends the item back to prepare and returns for a fresh check', async () => {
    const p = await project()
    const id = await createItem(p, 'data-request', 'ขอข้อมูลผู้ป่วย')
    await drive(id, 'accept-intake', pm, approve)
    await drive(id, 'approve-data-use', owner, approve)
    await drive(id, 'draft-query', dev, { text: 'select hn from visits' })
    await drive(id, 'run-query', dev, { text: 'ได้ผลลัพธ์' })
    expect((await detail(id)).currentStepKey).toBe('check')

    const feedback = 'ข้อมูลยังมี HN ของผู้ป่วยที่ไม่ถูกปิดบัง'
    const res = await submitLatest(id, 'check-data', qc, { text: feedback, decision: 'changes' })
    expect(res.statusCode, res.body).toBe(200)
    const back = await detail(id)
    expect(back.currentStepKey).toBe('prepare')
    expect(back.sendBack).toMatchObject({ from: 'check', to: 'prepare', reason: feedback, byId: qc.id })
    expect(await attempts(id, 'check-data')).toHaveLength(1)
    expect(await latest(id, 'check-data')).toMatchObject({ attempt: 1, state: 'rejected', result: { decision: 'changes', text: feedback } })
    const query = await latest(id, 'run-query')
    expect(query).toMatchObject({ attempt: 2, state: 'open' })
    expect(query.feedback).toContain(feedback)

    await drive(id, 'draft-query', dev, { text: 'select masked from visits' })
    await drive(id, 'run-query', dev, { text: 'ผลลัพธ์ที่ปิดบังแล้ว' })
    const returned = await detail(id)
    expect(returned.currentStepKey).toBe('check')
    expect(returned.sendBack).toBeNull()
    expect((await attempts(id, 'check-data')).map((t) => [t.attempt, t.state])).toEqual([
      [1, 'rejected'],
      [2, 'open'],
    ])
    await drive(id, 'check-data', qc, approve)
    await drive(id, 'accept-delivery', nurse, approve)
    expect((await detail(id)).state).toBe('done')
  })

  it('document: the PM review sends back to draft by itself, the requester acceptance when they choose it; no second notice', async () => {
    const p = await project()
    const id = await createItem(p, 'document', 'จัดทำคู่มือ')
    await drive(id, 'accept-intake', pm, approve)
    await drive(id, 'draft-document', ba, { text: 'ร่างคู่มือ' })
    await drive(id, 'finish-document', ba, { text: 'คู่มือฉบับแรก' })
    expect((await detail(id)).currentStepKey).toBe('close')

    const reviewFeedback = 'ต้องเพิ่มบทสรุปผู้บริหาร'
    expect((await submitLatest(id, 'review-document', pm, { text: reviewFeedback, decision: 'changes' })).statusCode).toBe(200)
    let d = await detail(id)
    expect(d.currentStepKey).toBe('draft')
    expect(d.sendBack).toMatchObject({ from: 'close', to: 'draft', reason: reviewFeedback, byId: pm.id })
    expect(await attempts(id, 'review-document')).toHaveLength(1)
    expect(await latest(id, 'review-document')).toMatchObject({ state: 'rejected', result: { decision: 'changes', text: reviewFeedback } })
    expect(await latest(id, 'finish-document')).toMatchObject({ attempt: 2, state: 'open' })
    expect((await latest(id, 'finish-document')).feedback).toContain(reviewFeedback)

    await drive(id, 'draft-document', ba, { text: 'ร่างคู่มือใหม่' })
    await drive(id, 'finish-document', ba, { text: 'คู่มือฉบับที่สอง' })
    d = await detail(id)
    expect(d.currentStepKey).toBe('close')
    expect(d.sendBack).toBeNull()
    expect((await attempts(id, 'review-document')).map((t) => [t.attempt, t.state])).toEqual([
      [1, 'rejected'],
      [2, 'open'],
    ])
    await drive(id, 'review-document', pm, approve)

    // The requester's acceptance is not the step's first task: it goes back to draft because they choose it.
    const requesterFeedback = 'ขอให้แก้ถ้อยคำในบทนำ'
    expect((await submitLatest(id, 'accept-delivery', nurse, { text: requesterFeedback, decision: 'changes', sendBackToStep: 'draft' })).statusCode).toBe(200)
    d = await detail(id)
    expect(d.currentStepKey).toBe('draft')
    expect(d.sendBack).toMatchObject({ from: 'close', to: 'draft', reason: requesterFeedback, byId: nurse.id })
    expect((await attempts(id, 'review-document')).map((t) => [t.attempt, t.state])).toEqual([
      [1, 'rejected'],
      [2, 'accepted'],
    ])
    expect(await attempts(id, 'accept-delivery')).toHaveLength(1)
    expect(await latest(id, 'accept-delivery')).toMatchObject({ state: 'rejected', result: { decision: 'changes', text: requesterFeedback } })
    expect(await latest(id, 'finish-document')).toMatchObject({ attempt: 3, state: 'open' })
    expect((await latest(id, 'finish-document')).feedback).toContain(requesterFeedback)

    const db = await testDb()
    const notes = await db.select().from(notifications).where(eq(notifications.link, `/work-items/${id}`))
    expect(notes.filter((n) => n.title.includes('ผู้ขอขอให้แก้ไข'))).toEqual([])
    expect(notes.filter((n) => n.title.startsWith('ส่งกลับไปขั้น') && n.body === requesterFeedback).map((n) => n.personId).sort()).toEqual([pm.id, ba.id].sort())
    const evs = await timelineOf(app, pm, id)
    expect(evs.filter((e) => e.type === 'task.rejected' && e.reason === requesterFeedback)).toHaveLength(1)
    expect(evs.filter((e) => e.type === 'work_item.sent_back')).toHaveLength(2)
  })

  it('release: approve-window requesting changes sends the item back to prepare', async () => {
    const p = await project()
    const id = await createItem(p, 'release', 'นำขึ้นระบบจริง')
    await drive(id, 'accept-intake', pm, approve)
    await drive(id, 'release-notes', dev, { text: 'บันทึกการเปลี่ยนแปลง' })
    await drive(id, 'confirm-tested', qc, approve)
    expect((await detail(id)).currentStepKey).toBe('deploy')

    const feedback = 'ช่วงเวลาที่ขอทับช่วงตรวจผู้ป่วย'
    const res = await submitLatest(id, 'approve-window', pm, { text: feedback, decision: 'changes' })
    expect(res.statusCode, res.body).toBe(200)
    const back = await detail(id)
    expect(back.currentStepKey).toBe('prepare')
    expect(back.sendBack).toMatchObject({ from: 'deploy', to: 'prepare', reason: feedback, byId: pm.id })
    expect(await attempts(id, 'approve-window')).toHaveLength(1)
    expect(await latest(id, 'approve-window')).toMatchObject({ state: 'rejected', result: { decision: 'changes', text: feedback } })
    const notes = await latest(id, 'release-notes')
    expect(notes).toMatchObject({ attempt: 2, state: 'open' })
    expect(notes.feedback).toContain(feedback)
    expect((await attempts(id, 'deploy-production'))).toEqual([])
  })

  it('access request: the requester asking for changes at confirmation sends the item back to grant', async () => {
    const p = await project()
    const id = await createItem(p, 'access-request', 'ขอสิทธิ์ระบบห้องยา')
    await drive(id, 'accept-intake', pm, approve)
    await drive(id, 'approve-access', owner, approve)
    await drive(id, 'grant-access', dev, { text: 'ให้สิทธิ์แล้ว' })
    expect((await detail(id)).currentStepKey).toBe('close')

    const feedback = 'ยังเข้าใช้งานด้วยบัญชีใหม่ไม่ได้'
    const res = await submitLatest(id, 'confirm-access', nurse, { text: feedback, decision: 'changes' })
    expect(res.statusCode, res.body).toBe(200)
    const back = await detail(id)
    expect(back.currentStepKey).toBe('grant')
    expect(back.sendBack).toMatchObject({ from: 'close', to: 'grant', reason: feedback, byId: nurse.id })
    expect(await attempts(id, 'confirm-access')).toHaveLength(1)
    expect(await latest(id, 'confirm-access')).toMatchObject({ state: 'rejected', result: { decision: 'changes', text: feedback } })
    const grant = await latest(id, 'grant-access')
    expect(grant).toMatchObject({ attempt: 2, state: 'open' })
    expect(grant.feedback).toContain(feedback)

    await drive(id, 'grant-access', dev, { text: 'ให้สิทธิ์อีกครั้ง' })
    const returned = await detail(id)
    expect(returned.currentStepKey).toBe('close')
    expect(returned.sendBack).toBeNull()
    expect((await attempts(id, 'confirm-access')).map((t) => [t.attempt, t.state])).toEqual([
      [1, 'rejected'],
      [2, 'open'],
    ])
    await drive(id, 'confirm-access', nurse, approve)
    expect((await detail(id)).state).toBe('done')
  })

  it('a review with a same-step work dependency still redoes that work here instead of sending back', async () => {
    const p = await project()
    const id = await createItem(p, 'bug-fix', 'แก้รายงานแล็บ')
    await drive(id, 'accept-bug', pm, approve)
    await drive(id, 'investigate', dev, { text: 'พบสาเหตุ' })
    await drive(id, 'implement', dev, { text: 'แก้โค้ด' })
    await drive(id, 'draft-tests', qc, { text: 'TC-1: เปิดรายงาน' })
    expect((await detail(id)).currentStepKey).toBe('dev')

    const feedback = 'ต้องตรวจค่า null ก่อนแสดงผล'
    const res = await submitLatest(id, 'review-code', dev, { text: feedback, decision: 'changes' })
    expect(res.statusCode, res.body).toBe(200)
    const same = await detail(id)
    expect(same.currentStepKey).toBe('dev')
    expect(same.sendBack).toBeNull()
    expect(await attempts(id, 'review-code')).toHaveLength(1)
    expect(await latest(id, 'review-code')).toMatchObject({ attempt: 1, state: 'rejected', result: { decision: 'changes', text: feedback } })
    const implement = await latest(id, 'implement')
    expect(implement).toMatchObject({ attempt: 2, state: 'open' })
    expect(implement.feedback).toContain(feedback)
    expect((await timelineOf(app, pm, id)).some((e) => e.type === 'work_item.sent_back')).toBe(false)
  })

  it('an approval after another review of same-step work stays in the step (new feature: approve-design)', async () => {
    const p = await project()
    const id = await createItem(p, 'new-feature', 'ระบบนัดหมาย')
    // Put the item at the design approval directly: only the decision is under test.
    const db = await testDb()
    await db.delete(tasks).where(eq(tasks.workItemId, id))
    await db.update(workItems).set({ currentStepKey: 'sa' }).where(eq(workItems.id, id))
    const row = (templateTaskKey: string, type: string, role: string, state: string, assigneeId: string) =>
      ({ workItemId: id, projectId: p, stepKey: 'sa', templateTaskKey, executor: 'human', type, role, state, assigneeId, attempt: 1 })
    await db.insert(tasks).values([
      row('explore-existing', 'human', 'SA', 'accepted', sa.id),
      row('draft-design', 'human', 'SA', 'accepted', sa.id),
      row('design-system', 'human', 'SA', 'accepted', sa.id),
      row('review-feasibility', 'review', 'DEV', 'accepted', dev.id),
      row('approve-design', 'approval', 'SA', 'open', sa.id),
    ])

    const res = await submitLatest(id, 'approve-design', sa, { text: 'ขาดแผนย้ายข้อมูล', decision: 'changes' })
    expect(res.statusCode, res.body).toBe(200)
    const same = await detail(id)
    expect(same.currentStepKey).toBe('sa')
    expect(same.sendBack).toBeNull()
    expect(await latest(id, 'review-feasibility')).toMatchObject({ attempt: 2, state: 'open', feedback: 'ขาดแผนย้ายข้อมูล' })
  })

  /** A research item at its closing step; with `reviewed`, the review is approved and the requester's acceptance is open. */
  async function researchAtClose(reviewed: boolean): Promise<{ p: string; id: string }> {
    const p = await project()
    const id = await createItem(p, 'research', 'ศึกษาคำถาม')
    await drive(id, 'accept-intake', pm, approve)
    await drive(id, 'research', sa, { text: 'ผลการศึกษา' })
    await drive(id, 'findings', sa, { text: 'ข้อสรุป' })
    if (reviewed) await drive(id, 'review-findings', pm, approve)
    expect((await detail(id)).currentStepKey).toBe('close')
    return { p, id }
  }
  const page = async (who: Who, id: string, key: string): Promise<TaskWithContext> => (await call(who, 'GET', `/tasks/${(await latest(id, key)).id}`)).json()
  const sentBack = async (id: string) => (await timelineOf(app, pm, id)).filter((e) => e.type === 'work_item.sent_back')

  it('a decision after another decision stays in its step when nothing is chosen (research: accept-delivery)', async () => {
    const { id } = await researchAtClose(true)
    const feedback = 'ยังไม่ตอบคำถามข้อ 2'
    const res = await submitLatest(id, 'accept-delivery', nurse, { text: feedback, decision: 'changes' })
    expect(res.statusCode, res.body).toBe(200)
    const same = await detail(id)
    expect(same).toMatchObject({ currentStepKey: 'close', sendBack: null })
    expect(await sentBack(id)).toEqual([])
    expect((await attempts(id, 'review-findings')).map((t) => [t.attempt, t.state, t.feedback])).toEqual([
      [1, 'accepted', null],
      [2, 'open', feedback],
    ])
    expect(await attempts(id, 'findings')).toHaveLength(1)
  })

  it('a chosen step sends the item back once, with the comment as the reason; the choice is not kept in the result', async () => {
    const { id } = await researchAtClose(true)
    const feedback = 'ขอข้อมูลปีล่าสุด'
    const res = await submitLatest(id, 'accept-delivery', nurse, { text: feedback, decision: 'changes', sendBackToStep: 'study' })
    expect(res.statusCode, res.body).toBe(200)
    const back = await detail(id)
    expect(back.currentStepKey).toBe('study')
    expect(back.sendBack).toMatchObject({ from: 'close', to: 'study', reason: feedback, byId: nurse.id })
    expect(await attempts(id, 'review-findings')).toHaveLength(1)
    const findings = await latest(id, 'findings')
    expect(findings).toMatchObject({ attempt: 2, state: 'open' })
    expect(findings.feedback).toContain(feedback)
    const rejected = await latest(id, 'accept-delivery')
    expect(rejected).toMatchObject({ state: 'rejected', result: { decision: 'changes', text: feedback } })
    expect(rejected.result).not.toHaveProperty('sendBackToStep')
    expect(await sentBack(id)).toHaveLength(1)
    expect((await timelineOf(app, pm, id)).filter((e) => e.type === 'task.rejected' && e.reason === feedback)).toHaveLength(1)
    const notes = await (await testDb()).select().from(notifications).where(eq(notifications.link, `/work-items/${id}`))
    expect(notes.filter((n) => n.title.includes('ผู้ขอขอให้แก้ไข'))).toEqual([])
    expect(notes.filter((n) => n.personId === sa.id && n.body === feedback)).toHaveLength(1)
  })

  it.each([null, ''])('sendBackToStep %j keeps the first review in its step', async (sendBackToStep) => {
    const { id } = await researchAtClose(false)
    const res = await submitLatest(id, 'review-findings', pm, { text: 'ตรวจใหม่เองพรุ่งนี้', decision: 'changes', sendBackToStep })
    expect(res.statusCode, res.body).toBe(200)
    expect(await detail(id)).toMatchObject({ currentStepKey: 'close', sendBack: null })
    expect(await sentBack(id)).toEqual([])
    expect((await attempts(id, 'review-findings')).map((t) => [t.attempt, t.state])).toEqual([
      [1, 'rejected'],
      [2, 'open'],
    ])
  })

  it('a step the current one does not send back to is refused, and nothing is written', async () => {
    const { id } = await researchAtClose(false)
    for (const sendBackToStep of ['intake', 'close', 'nope']) {
      const res = await submitLatest(id, 'review-findings', pm, { text: 'ขอแก้ไข', decision: 'changes', sendBackToStep })
      expect(res.statusCode, sendBackToStep).toBe(422)
      expect(res.json()).toMatchObject({ reason: 'not_a_send_back_step' })
    }
    expect(await latest(id, 'review-findings')).toMatchObject({ attempt: 1, state: 'open', result: null })
    expect(await sentBack(id)).toEqual([])
  })

  it('only the person holding the task chooses, and not on an archived project', async () => {
    const { p, id } = await researchAtClose(false)
    await assign(id, 'review-findings', pm)
    const review = await latest(id, 'review-findings')
    const body = { text: 'ขอแก้ไข', decision: 'changes', sendBackToStep: 'study' }
    expect((await call(dev, 'POST', `/tasks/${review.id}/submit`, body)).statusCode).toBe(403)
    expect((await call(nurse, 'POST', `/tasks/${review.id}/submit`, body)).statusCode).toBeGreaterThanOrEqual(403)
    expect((await call(admin, 'POST', `/projects/${p}/archive`, { reason: 'ปิดโครงการชั่วคราว' })).statusCode).toBe(200)
    const res = await call(pm, 'POST', `/tasks/${review.id}/submit`, body)
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ reason: 'project_archived' })
    const [row] = await (await testDb()).select().from(tasks).where(eq(tasks.id, review.id))
    expect(row).toMatchObject({ state: 'open', result: null })
  })

  it('the task page lists the steps with their names and the default; none on a step without send-back or a done task', async () => {
    const { id } = await researchAtClose(false)
    const option = { key: 'study', name: { th: expect.any(String), en: expect.any(String) }, used: 0, max: 3 }
    await assign(id, 'review-findings', pm)
    expect((await page(pm, id, 'review-findings')).sendBack).toEqual({ options: [option], auto: 'study' })
    expect((await page(pm, id, 'accept-intake')).sendBack).toBeUndefined()
    await drive(id, 'review-findings', pm, approve)
    expect((await page(pm, id, 'review-findings')).sendBack).toBeUndefined()
    await assign(id, 'accept-delivery', nurse)
    expect((await page(nurse, id, 'accept-delivery')).sendBack).toEqual({ options: [option], auto: null })
  })

  it('a code review may be sent to a chosen earlier step instead of redoing the code', async () => {
    const p = await project()
    const id = await createItem(p, 'new-feature', 'ระบบนัดหมาย')
    const db = await testDb()
    await db.delete(tasks).where(eq(tasks.workItemId, id))
    await db.update(workItems).set({ currentStepKey: 'dev' }).where(eq(workItems.id, id))
    const row = (stepKey: string, templateTaskKey: string, type: string, role: string, state: string, assigneeId: string) =>
      ({ workItemId: id, projectId: p, stepKey, templateTaskKey, executor: 'human', type, role, state, assigneeId, attempt: 1 })
    await db.insert(tasks).values([
      row('ba', 'clarify-requirements', 'human', 'BA', 'accepted', ba.id),
      row('dev', 'implement', 'human', 'DEV', 'accepted', dev.id),
      row('dev', 'draft-tests', 'human', 'QC', 'accepted', qc.id),
      row('dev', 'review-code', 'review', 'DEV', 'open', dev.id),
    ])
    const shown = (await page(dev, id, 'review-code')).sendBack
    expect(shown?.options.map((o) => o.key)).toEqual(['ba', 'sa'])
    expect(shown?.auto).toBeNull()

    const res = await submitLatest(id, 'review-code', dev, { text: 'กติกาไม่ชัด', decision: 'changes', sendBackToStep: 'ba' })
    expect(res.statusCode, res.body).toBe(200)
    expect(await detail(id)).toMatchObject({ currentStepKey: 'ba', sendBack: { from: 'dev', to: 'ba', reason: 'กติกาไม่ชัด', byId: dev.id } })
    expect(await latest(id, 'clarify-requirements')).toMatchObject({ attempt: 2, state: 'open' })
    expect(await attempts(id, 'implement')).toHaveLength(1)
  })

  it('a non-PM reviewer may send back from the review within the edge limit; past it only a PM does', async () => {
    const p = await project()
    const id = await createItem(p, 'research', 'ศึกษาคำถาม')
    const toClose = async () => {
      await drive(id, 'accept-intake', pm, approve)
      await drive(id, 'research', sa, { text: 'ผลการศึกษา' })
      await drive(id, 'findings', sa, { text: 'ข้อสรุป' })
      expect((await detail(id)).currentStepKey).toBe('close')
    }
    const studyAgain = async () => {
      await drive(id, 'research', sa, { text: 'ผลการศึกษาใหม่' })
      await drive(id, 'findings', sa, { text: 'ข้อสรุปใหม่' })
      expect((await detail(id)).currentStepKey).toBe('close')
    }
    await toClose()

    // A member who is not a PM, assigned the review, may reject it and send the item back (up to the limit).
    for (let i = 1; i <= 3; i++) {
      const res = await submitLatest(id, 'review-findings', sa, { text: `รอบที่ ${i}`, decision: 'changes' })
      expect(res.statusCode, res.body).toBe(200)
      expect((await detail(id)).currentStepKey).toBe('study')
      await studyAgain()
      expect((await detail(id)).sendBackOptions[0]).toMatchObject({ key: 'study', used: i, max: 3 })
    }
    expect((await attempts(id, 'review-findings'))).toHaveLength(4)
    expect(await latest(id, 'review-findings')).toMatchObject({ attempt: 4, state: 'open' })
    // Past the limit the non-PM reviewer's rejection is refused (nothing written) ...
    const refused = await submitLatest(id, 'review-findings', sa, { text: 'รอบที่ 4', decision: 'changes' })
    expect(refused.statusCode).toBe(403)
    expect(refused.json()).toMatchObject({ reason: 'send_back_limit', count: 3 })
    const held = await detail(id)
    expect(held.currentStepKey).toBe('close')
    expect(held.sendBack).toBeNull()
    expect(await latest(id, 'review-findings')).toMatchObject({ attempt: 4, state: 'open', result: null })
    expect((await timelineOf(app, pm, id)).filter((e) => e.type === 'work_item.sent_back')).toHaveLength(3)
    // ... the same when they choose the step ...
    expect((await submitLatest(id, 'review-findings', sa, { text: 'รอบที่ 4', decision: 'changes', sendBackToStep: 'study' })).json()).toMatchObject({ reason: 'send_back_limit' })
    // ... while the PM still may.
    const pmBack = await submitLatest(id, 'review-findings', pm, { text: 'รอบที่ 4 โดย PM', decision: 'changes' })
    expect(pmBack.statusCode, pmBack.body).toBe(200)
    expect((await detail(id)).currentStepKey).toBe('study')
    expect((await detail(id)).sendBack).toMatchObject({ from: 'close', to: 'study', reason: 'รอบที่ 4 โดย PM', byId: pm.id })
  })

  it('an archived project refuses the review send-back and leaves the task untouched', async () => {
    const p = await project()
    const id = await createItem(p, 'research', 'ศึกษาคำถาม')
    await drive(id, 'accept-intake', pm, approve)
    await drive(id, 'research', sa, { text: 'ผลการศึกษา' })
    await drive(id, 'findings', sa, { text: 'ข้อสรุป' })
    const review = await latest(id, 'review-findings')
    await assign(id, 'review-findings', pm)
    expect((await call(admin, 'POST', `/projects/${p}/archive`, { reason: 'ปิดโครงการชั่วคราว' })).statusCode).toBe(200)

    const res = await submitLatest(id, 'review-findings', pm, { text: 'ขอแก้ไข', decision: 'changes' })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ reason: 'project_archived' })
    const db = await testDb()
    const [row] = await db.select().from(tasks).where(eq(tasks.id, review.id))
    expect(row).toMatchObject({ state: 'open', result: null })
    const evs = await db.select().from(events).where(eq(events.workItemId, id))
    expect(evs.some((e) => e.type === 'work_item.sent_back')).toBe(false)
    expect(evs.some((e) => e.type === 'task.rejected')).toBe(false)
    const [w] = await db.select().from(workItems).where(eq(workItems.id, id))
    expect(w).toMatchObject({ currentStepKey: 'close', sendBack: null })
  })
})
