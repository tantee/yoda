import type { FastifyInstance } from 'fastify'
import type { Task, TaskDraftResponse, TaskWithContext, WorkItemDetail } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { taskDrafts } from '../src/db/schema.js'
import { resetDb, testDb, seedWorkflow193 } from './helpers.js'
import { acceptStepAdvance, auth, login, makeApp, type Who } from './support.js'

let app: FastifyInstance
let admin: Who
let pm: Who
let ba: Who
let nurse: Who

const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

async function project(): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name: 'ระบบนัดหมาย' })).json() as { id: string }
  for (const [who, roles] of [[pm, ['PM']], [ba, ['BA']]] as const) {
    expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  }
  return id
}
const detail = async (id: string): Promise<WorkItemDetail> => (await call(pm, 'GET', `/work-items/${id}`)).json()
const active = async (itemId: string, key: string): Promise<Task> => (await detail(itemId)).tasks.filter((t) => t.templateTaskKey === key).at(-1)!
const view = async (who: Who, id: string) => (await call(who, 'GET', `/tasks/${id}`)).json() as TaskWithContext
async function assigned(itemId: string, key: string, who: Who): Promise<Task> {
  const t = await active(itemId, key)
  if (t.assigneeId !== who.id) expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: who.id })).statusCode).toBe(200)
  return t
}
async function drive(itemId: string, key: string, who: Who, result: Record<string, unknown>) {
  const t = await assigned(itemId, key, who)
  const res = await call(who, 'POST', `/tasks/${t.id}/submit`, result)
  expect(res.statusCode, `${key}: ${res.body}`).toBe(200)
  await acceptStepAdvance(app, pm, itemId)
  return res.json() as TaskWithContext
}
const approve = { text: '', decision: 'approve' }
const draftsOf = async (taskId: string) => (await (await testDb()).select().from(taskDrafts).where(eq(taskDrafts.taskId, taskId))).map((d) => d.personId)

const REQS = {
  view: 'requirements',
  version: 1,
  stories: [{ id: 'US-1', role: 'ผู้ป่วย', want: 'นัดเอง', so: 'ไม่ต้องโทร', ac: [{ id: 'AC-1.1', text: 'เสนอวันว่าง 3 วัน' }, { id: 'AC-1.2', text: 'ไม่เกิน 30 วัน' }] }],
  outOfScope: [],
  openQuestions: [],
}

/** A new software change at its requirements step: intake accepted and the requirements drafted. */
async function toAnswers(): Promise<string> {
  const p = await project()
  const res = await call(pm, 'POST', `/projects/${p}/work-items`, { title: 'นัดผ่าน LINE', templateKey: 'software-change', requesterId: nurse.id })
  expect(res.statusCode).toBe(201)
  const id = (res.json() as WorkItemDetail).id
  await drive(id, 'accept-intake', pm, approve)
  await drive(id, 'draft-requirements', ba, { text: '## คำถามถึงผู้ขอ\n1. นัดล่วงหน้าได้กี่วัน\n2. ยกเลิกเองได้ไหม' })
  return id
}

describe('task views', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    await seedWorkflow193(await testDb())
    app = await makeApp()
    admin = await login(app, 'boss')
    pm = await login(app, 'pm', { staff: true })
    ba = await login(app, 'ba', { staff: true })
    nurse = await login(app, 'nurse1')
  })
  afterEach(async () => {
    await app.close()
  })

  it('names each task’s view and carries the template checklist', async () => {
    const id = await toAnswers()
    const answers = await active(id, 'answer-questions')
    expect(answers.view).toBe('questions')
    const asRequester = await view(nurse, answers.id)
    expect(asRequester.viewerIsRequester).toBe(true)
    expect(asRequester.view).toBe('questions')
    expect(asRequester.checklist).toEqual([])
    expect(asRequester.example).toBeNull()
    expect((await active(id, 'accept-intake')).view).toBe('intake')
  })

  it('saves a draft for the assignee only and drops it on submit', async () => {
    const id = await toAnswers()
    const t = await active(id, 'answer-questions')
    const data = { view: 'questions', version: 1, answers: [{ question: 'นัดล่วงหน้าได้กี่วัน', answer: '30 วัน' }, { question: 'ยกเลิกเองได้ไหม', answer: '', teamDecides: true }] }

    // Not the assignee: refused; not visible: 404.
    expect((await call(ba, 'PUT', `/tasks/${t.id}/draft`, { data, text: '' })).statusCode).toBe(409)
    const stranger = await login(app, 'other1')
    expect((await call(stranger, 'PUT', `/tasks/${t.id}/draft`, { data })).statusCode).toBe(404)

    expect((await call(nurse, 'GET', `/tasks/${t.id}/draft`)).json()).toEqual({ draft: null })
    const saved = await call(nurse, 'PUT', `/tasks/${t.id}/draft`, { data, text: 'ขอบคุณ', checks: [1, 0, 1] })
    expect(saved.statusCode, saved.body).toBe(200)
    const got = (await call(nurse, 'GET', `/tasks/${t.id}/draft`)).json() as TaskDraftResponse
    expect(got.draft?.text).toBe('ขอบคุณ')
    expect(got.draft?.checks).toEqual([0, 1])
    expect(got.draft?.data).toEqual({ ...data, answers: [{ ...data.answers[0], teamDecides: false }, data.answers[1]] })

    const res = await call(nurse, 'POST', `/tasks/${t.id}/submit`, { text: 'ขอบคุณ', data })
    expect(res.statusCode, res.body).toBe(200)
    const done = res.json() as TaskWithContext
    expect(done.result?.text).toBe('1. **นัดล่วงหน้าได้กี่วัน**\n   คำตอบ: 30 วัน\n2. **ยกเลิกเองได้ไหม**\n   คำตอบ: ให้ทีมตัดสิน\n\nขอบคุณ')
    // The requester reads the text; the structured fields are for staff (L1).
    expect(done.result?.data).toBeUndefined()
    expect((await view(nurse, t.id)).result?.data).toBeUndefined()
    expect((await view(pm, t.id)).result?.data?.view).toBe('questions')
    expect((await call(nurse, 'GET', `/tasks/${t.id}/draft`)).json()).toEqual({ draft: null })
  })

  it('writes the text from a form, in the language asked, and refuses a view that does not fit', async () => {
    const id = await toAnswers()
    await drive(id, 'answer-questions', nurse, { text: '30 วัน' })
    const t = await assigned(id, 'clarify-requirements', ba)
    expect(t.view).toBe('requirements')

    const wrong = await call(ba, 'POST', `/tasks/${t.id}/submit`, { text: '', data: { view: 'approval', version: 1, reason: null } })
    expect(wrong.statusCode).toBe(422)
    expect(wrong.json()).toMatchObject({ error: 'view_mismatch' })

    const res = await call(ba, 'POST', `/tasks/${t.id}/submit`, { text: 'note', data: REQS, lang: 'en' })
    expect(res.statusCode, res.body).toBe(200)
    const text = (res.json() as TaskWithContext).result!.text
    expect(text).toContain('**As** ผู้ป่วย **I want** นัดเอง **so that** ไม่ต้องโทร')
    expect(text.endsWith('\n\nnote')).toBe(true)

    // The next task reads the text as before, and the fields beside it.
    await acceptStepAdvance(app, pm, id)
    const next = await active(id, 'approve-requirements')
    expect(next.view).toBe('approval')
    const input = (await view(ba, next.id)).inputs.find((i) => i.templateTaskKey === 'clarify-requirements')!
    expect(input.result.text).toBe(text)
    expect(input.result.data).toEqual(REQS)
  })

  it('writes an approval’s reason when changes are asked', async () => {
    const id = await toAnswers()
    await drive(id, 'answer-questions', nurse, { text: '30 วัน' })
    await drive(id, 'clarify-requirements', ba, { text: 'REQ' })
    const t = await assigned(id, 'approve-requirements', ba)
    const reason = { view: 'approval', version: 1, reason: 'scope' }
    // A reason chip alone is not a comment: asking for changes says what to change (M1).
    const bare = await call(ba, 'POST', `/tasks/${t.id}/submit`, { text: '  ', decision: 'changes', data: reason })
    expect(bare.statusCode).toBe(422)
    expect(bare.json()).toMatchObject({ error: 'comment_required' })
    const res = await call(ba, 'POST', `/tasks/${t.id}/submit`, { text: 'แยกเรื่องการเตือนออกไป', decision: 'changes', data: reason })
    expect(res.statusCode, res.body).toBe(200)
    expect((res.json() as TaskWithContext).result!.text).toBe('เหตุผลที่ไม่อนุมัติ: ขอบเขตไม่ตรงกับที่ขอ\n\nแยกเรื่องการเตือนออกไป')
  })

  it('drops a draft when the task leaves its person: reassigned or cancelled (L4)', async () => {
    const id = await toAnswers()
    await drive(id, 'answer-questions', nurse, { text: '30 วัน' })
    const t = await assigned(id, 'clarify-requirements', ba)
    expect((await call(ba, 'PUT', `/tasks/${t.id}/draft`, { data: REQS })).statusCode).toBe(200)
    expect(await draftsOf(t.id)).toEqual([ba.id])

    // Given to someone else: the person it was taken from loses theirs; the new assignee keeps their own.
    expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: pm.id })).statusCode).toBe(200)
    expect(await draftsOf(t.id)).toEqual([])
    expect((await call(pm, 'PUT', `/tasks/${t.id}/draft`, { text: 'ร่าง' })).statusCode).toBe(200)
    expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: pm.id })).statusCode).toBe(200)
    expect(await draftsOf(t.id)).toEqual([pm.id])

    // The work item cancelled: the open task is rejected and its draft goes.
    expect((await call(pm, 'POST', `/work-items/${id}/cancel`)).statusCode).toBe(200)
    expect(await draftsOf(t.id)).toEqual([])
  })

  it('drops the drafts of a person who leaves the project (L4)', async () => {
    const id = await toAnswers()
    await drive(id, 'answer-questions', nurse, { text: '30 วัน' })
    const t = await assigned(id, 'clarify-requirements', ba)
    expect((await call(ba, 'PUT', `/tasks/${t.id}/draft`, { text: 'ร่าง' })).statusCode).toBe(200)
    const p = (await view(pm, t.id)).projectId
    const res = await call(admin, 'DELETE', `/projects/${p}/members/${ba.id}`)
    expect(res.statusCode, res.body).toBeLessThan(300)
    expect(await draftsOf(t.id)).toEqual([])
  })
})
