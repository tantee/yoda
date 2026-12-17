import type { FastifyInstance } from 'fastify'
import type { Task, WorkItemDetail } from '@yoda/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { workItems } from '../src/db/schema.js'
import { classicDesignStep, resetDb, seedWorkflow193, testDb } from './helpers.js'
import { acceptStepAdvance, auth, login, makeApp, timelineOf, type Who } from './support.js'

// Large projects D14: send back along the workflow's edges, with a reason, returning to the step that sent it.

let app: FastifyInstance
let admin: Who
let pm: Who
let dev: Who
let qc: Who
let ba: Who
let sa: Who
let nurse: Who
let outsider: Who

const call = (who: Who, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

async function project(): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name: 'ระบบนัดหมาย' })).json() as { id: string }
  for (const [who, roles] of [[pm, ['PM']], [dev, ['DEV']], [qc, ['QC']], [ba, ['BA']], [sa, ['SA']]] as [Who, string[]][]) {
    expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  }
  return id
}

const detail = async (id: string): Promise<WorkItemDetail> => (await call(pm, 'GET', `/work-items/${id}`)).json()
const latest = async (id: string, key: string): Promise<Task> => (await detail(id)).tasks.filter((t) => t.templateTaskKey === key).at(-1)!
const sendBack = (who: Who, id: string, body: Record<string, unknown>) => call(who, 'POST', `/work-items/${id}/send-back`, body)

/** Hands the latest attempt of `key` to `who` and submits it; accepts the step advance when one is proposed. */
async function drive(id: string, key: string, who: Who, result: Record<string, unknown> = { text: 'ok' }): Promise<void> {
  const t = await latest(id, key)
  // Done by the engine (an agent task skipped without a repository).
  if (t.state === 'accepted') return
  if (t.assigneeId !== who.id) {
    const a = await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: who.id })
    expect(a.statusCode, `${key}: ${a.body}`).toBe(200)
  }
  const res = await call(who, 'POST', `/tasks/${t.id}/submit`, result)
  expect(res.statusCode, `${key}: ${res.body}`).toBe(200)
  await acceptStepAdvance(app, pm, id)
}
const approve = { text: '', decision: 'approve' }

async function assign(id: string, key: string, who: Who): Promise<void> {
  const t = await latest(id, key)
  expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: who.id })).statusCode).toBe(200)
}

describe('send back (D14)', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    await seedWorkflow193(await testDb())
    app = await makeApp()
    admin = await login(app, 'boss')
    pm = await login(app, 'pm', { staff: true })
    dev = await login(app, 'dev', { staff: true })
    qc = await login(app, 'qc', { staff: true })
    ba = await login(app, 'ba', { staff: true })
    sa = await login(app, 'sa', { staff: true })
    outsider = await login(app, 'outsider', { staff: true })
    nurse = await login(app, 'nurse1')
  })
  afterEach(async () => {
    await app.close()
  })

  /** A bug fix in its QC step, with `verify` assigned to QC. */
  async function bugInQc(): Promise<string> {
    const p = await project()
    const res = await call(pm, 'POST', `/projects/${p}/work-items`, { title: 'วันนัดผิด', templateKey: 'bug-fix', requesterId: nurse.id })
    expect(res.statusCode).toBe(201)
    const id = (res.json() as WorkItemDetail).id
    await drive(id, 'accept-bug', pm, approve)
    await drive(id, 'investigate', dev, { text: 'พบสาเหตุ' })
    await drive(id, 'implement', dev, { text: 'แก้แล้ว' })
    await drive(id, 'draft-tests', qc, { text: 't' })
    await drive(id, 'review-code', dev, approve)
    expect((await detail(id)).currentStepKey).toBe('qc')
    await drive(id, 'deploy-test', dev, { text: 'deployed' })
    await assign(id, 'verify', qc)
    return id
  }

  it('QC sends back to dev with a reason; dev is redone and the item returns to QC without a proposal', async () => {
    const id = await bugInQc()
    expect((await detail(id)).sendBackOptions).toEqual([{ key: 'dev', name: expect.objectContaining({ en: expect.any(String) }), used: 0, max: 3 }])

    const res = await sendBack(qc, id, { toStep: 'dev', reason: 'วันนัดยังเลื่อนหนึ่งวันเมื่อเปิดจากมือถือ' })
    expect(res.statusCode, res.body).toBe(200)
    const d = res.json() as WorkItemDetail
    expect(d.currentStepKey).toBe('dev')
    expect(d.sendBack).toMatchObject({ from: 'qc', to: 'dev', reason: 'วันนัดยังเลื่อนหนึ่งวันเมื่อเปิดจากมือถือ', byId: qc.id, redoBetween: false })
    const implement = d.tasks.filter((t) => t.templateTaskKey === 'implement').at(-1)!
    expect(implement).toMatchObject({ attempt: 2, state: 'open' })
    expect(implement.feedback).toContain('วันนัดยังเลื่อนหนึ่งวันเมื่อเปิดจากมือถือ')
    expect(d.tasks.filter((t) => t.templateTaskKey === 'verify').at(-1)).toMatchObject({ state: 'rejected' })

    const evs = await timelineOf(app, pm, id)
    const sent = evs.find((e) => e.type === 'work_item.sent_back')!
    expect(sent).toMatchObject({ actorId: qc.id, reason: 'วันนัดยังเลื่อนหนึ่งวันเมื่อเปิดจากมือถือ', payload: { from: 'qc', to: 'dev', count: 1, redoBetween: false } })
    expect(evs.filter((e) => e.type === 'task.rejected' && e.reason === 'sent_back')).toHaveLength(1)

    // Dev is done again; then the item goes back to QC at once (no step-advance proposal), and QC is redone.
    await drive(id, 'investigate', dev, { text: 'x' }).catch(() => undefined)
    for (const key of ['implement', 'draft-tests']) {
      const t = await latest(id, key)
      if (t.state === 'open' || t.state === 'in_progress') await drive(id, key, key === 'draft-tests' ? qc : dev, { text: 'แก้อีกครั้ง' })
    }
    const review = await latest(id, 'review-code')
    expect(review).toMatchObject({ state: 'open', attempt: 2 })
    if (review.assigneeId !== dev.id) await assign(id, 'review-code', dev)
    expect((await call(dev, 'POST', `/tasks/${review.id}/submit`, approve)).statusCode).toBe(200)
    const back = await detail(id)
    expect(back.currentStepKey).toBe('qc')
    expect(back.sendBack).toBeNull()
    expect(await latest(id, 'verify')).toMatchObject({ state: 'open' })
    const after = await timelineOf(app, pm, id)
    expect(after.some((e) => e.type === 'work_item.returned' && (e.payload as { to: string }).to === 'qc')).toBe(true)
    // The returned move needed no PM decision.
    const pending = ((await call(pm, 'GET', '/proposals?state=pending')).json() as { workItemId: string }[]).filter((p) => p.workItemId === id)
    expect(pending).toEqual([])
  })

  it('who may send back, which steps, and the limit per edge', async () => {
    const id = await bugInQc()
    // Not assigned to a task of the step, a requester, a non-member: refused.
    expect((await sendBack(dev, id, { toStep: 'dev', reason: 'x' })).statusCode).toBe(403)
    expect((await sendBack(nurse, id, { toStep: 'dev', reason: 'x' })).statusCode).toBe(403)
    expect((await sendBack(outsider, id, { toStep: 'dev', reason: 'x' })).statusCode).toBe(404)
    // Only the step's edges; a reason is required.
    const bad = await sendBack(qc, id, { toStep: 'intake', reason: 'x' })
    expect(bad.statusCode).toBe(422)
    expect(bad.json()).toMatchObject({ reason: 'not_a_send_back_step' })
    expect((await sendBack(qc, id, { toStep: 'dev', reason: '  ' })).statusCode).toBe(400)

    // Three times along qc → dev by QC; the fourth needs a PM.
    for (let i = 1; i <= 3; i++) {
      if (i > 1) {
        // Back in QC with verify assigned again (the PM sends dev's work straight on).
        for (const key of ['investigate', 'implement', 'draft-tests', 'review-code']) {
          const t = await latest(id, key)
          if (t.state === 'open' || t.state === 'in_progress') {
            await drive(id, key, key === 'draft-tests' ? qc : dev, key === 'review-code' ? approve : { text: 'x' })
          }
        }
        expect((await detail(id)).currentStepKey).toBe('qc')
        const deploy = await latest(id, 'deploy-test')
        if (deploy.state === 'open') await drive(id, 'deploy-test', dev, { text: 'deployed' })
        await assign(id, 'verify', qc)
      }
      expect((await sendBack(qc, id, { toStep: 'dev', reason: `รอบที่ ${i}` })).statusCode).toBe(200)
    }
    for (const key of ['investigate', 'implement', 'draft-tests', 'review-code']) {
      const t = await latest(id, key)
      if (t.state === 'open' || t.state === 'in_progress') await drive(id, key, key === 'draft-tests' ? qc : dev, key === 'review-code' ? approve : { text: 'x' })
    }
    const deploy = await latest(id, 'deploy-test')
    if (deploy.state === 'open') await drive(id, 'deploy-test', dev, { text: 'deployed' })
    await assign(id, 'verify', qc)
    expect((await detail(id)).sendBackOptions[0]).toMatchObject({ used: 3, max: 3 })
    const limited = await sendBack(qc, id, { toStep: 'dev', reason: 'อีกครั้ง' })
    expect(limited.statusCode).toBe(403)
    expect(limited.json()).toMatchObject({ reason: 'send_back_limit' })
    expect((await sendBack(pm, id, { toStep: 'dev', reason: 'PM ตัดสินใจส่งกลับ' })).statusCode).toBe(200)
  })

  it('approvals between the target and the sender are done again; other accepted tasks there stand', async () => {
    const p = await project()
    const res = await call(pm, 'POST', `/projects/${p}/work-items`, { title: 'เพิ่มหน้านัดหมาย', templateKey: 'software-change', requesterId: nurse.id })
    const id = (res.json() as WorkItemDetail).id
    await classicDesignStep(id) // These tests drive the SA step as before the design workspace (1.92.0, tested in design-workspace.test.ts).
    await drive(id, 'accept-intake', pm, approve)
    await drive(id, 'draft-requirements', ba, { text: 'req' })
    await drive(id, 'answer-questions', nurse, { text: 'ตอบแล้ว' })
    await drive(id, 'clarify-requirements', ba, { text: 'ok' })
    await drive(id, 'approve-requirements', ba, approve)
    await drive(id, 'explore-existing', sa, { text: 'e' })
    await drive(id, 'draft-design', sa, { text: 'd' })
    await drive(id, 'approve-design', sa, approve)
    expect((await detail(id)).currentStepKey).toBe('dev')
    await assign(id, 'implement', dev)

    // Dev needs more from the BA.
    const sent = await sendBack(dev, id, { toStep: 'ba', reason: 'ต้องการกติกาการเลื่อนนัดในวันหยุด' })
    expect(sent.statusCode, sent.body).toBe(200)
    const d = sent.json() as WorkItemDetail
    expect(d.currentStepKey).toBe('ba')
    expect(d.tasks.filter((t) => t.templateTaskKey === 'draft-requirements').at(-1)).toMatchObject({ attempt: 2, state: 'open' })

    await drive(id, 'draft-requirements', ba, { text: 'req v2' })
    await drive(id, 'answer-questions', nurse, { text: 'ตอบเพิ่ม' })
    await drive(id, 'clarify-requirements', ba, { text: 'ok' })
    await drive(id, 'approve-requirements', ba, approve)
    // SA: its approval is done again, its other accepted tasks stand.
    const atSa = await detail(id)
    expect(atSa.currentStepKey).toBe('sa')
    expect(atSa.tasks.filter((t) => t.templateTaskKey === 'draft-design').at(-1)).toMatchObject({ attempt: 1, state: 'accepted' })
    expect(atSa.tasks.filter((t) => t.templateTaskKey === 'approve-design').at(-1)).toMatchObject({ attempt: 2, state: 'open' })
    await drive(id, 'approve-design', sa, approve)
    const atDev = await detail(id)
    expect(atDev.currentStepKey).toBe('dev')
    expect(atDev.sendBack).toBeNull()
    expect(atDev.tasks.filter((t) => t.templateTaskKey === 'implement').at(-1)).toMatchObject({ attempt: 2 })
  })

  it('redoBetween redoes every step in between; a PM reopen clears a pending return', async () => {
    const p = await project()
    const res = await call(pm, 'POST', `/projects/${p}/work-items`, { title: 'เพิ่มหน้านัดหมาย', templateKey: 'software-change', requesterId: nurse.id })
    const id = (res.json() as WorkItemDetail).id
    await classicDesignStep(id) // These tests drive the SA step as before the design workspace (1.92.0, tested in design-workspace.test.ts).
    await drive(id, 'accept-intake', pm, approve)
    await drive(id, 'draft-requirements', ba, { text: 'req' })
    await drive(id, 'answer-questions', nurse, { text: 'ตอบแล้ว' })
    await drive(id, 'clarify-requirements', ba, { text: 'ok' })
    await drive(id, 'approve-requirements', ba, approve)
    await drive(id, 'explore-existing', sa, { text: 'e' })
    await drive(id, 'draft-design', sa, { text: 'd' })
    await drive(id, 'approve-design', sa, approve)
    expect((await sendBack(pm, id, { toStep: 'ba', reason: 'ขอบเขตเปลี่ยน', redoBetween: true })).statusCode).toBe(200)
    await drive(id, 'draft-requirements', ba, { text: 'req v2' })
    await drive(id, 'answer-questions', nurse, { text: 'ตอบเพิ่ม' })
    await drive(id, 'clarify-requirements', ba, { text: 'ok' })
    await drive(id, 'approve-requirements', ba, approve)
    const atSa = await detail(id)
    expect(atSa.currentStepKey).toBe('sa')
    expect(atSa.tasks.filter((t) => t.templateTaskKey === 'explore-existing').at(-1)).toMatchObject({ attempt: 2 })

    expect((await call(pm, 'POST', `/work-items/${id}/reopen`, { stepKey: 'ba' })).statusCode).toBe(200)
    expect((await detail(id)).sendBack).toBeNull()
  })
  it('the guard rails hold on the way back: a tripped guard asks the PM, and accepting it still ends the return', async () => {
    const id = await bugInQc()
    expect((await sendBack(qc, id, { toStep: 'dev', reason: 'ยังผิดบนมือถือ' })).statusCode).toBe(200)
    // G4: a high-priority item never moves on by itself.
    await (await testDb()).update(workItems).set({ priority: 'high' }).where(eq(workItems.id, id))
    for (const key of ['investigate', 'implement', 'draft-tests']) {
      const t = await latest(id, key)
      if (t.state !== 'open' && t.state !== 'in_progress') continue
      const who = key === 'draft-tests' ? qc : dev
      if (t.assigneeId !== who.id) await assign(id, key, who)
      expect((await call(who, 'POST', `/tasks/${t.id}/submit`, { text: 'แก้อีกครั้ง' })).statusCode).toBe(200)
    }
    await assign(id, 'review-code', dev)
    expect((await call(dev, 'POST', `/tasks/${(await latest(id, 'review-code')).id}/submit`, approve)).statusCode).toBe(200)
    const held = await detail(id)
    expect(held.currentStepKey).toBe('dev')
    expect(held.sendBack).toMatchObject({ from: 'qc' })
    const pending = ((await call(pm, 'GET', '/proposals?state=pending')).json() as { workItemId: string; kind: string }[]).filter((p) => p.workItemId === id)
    expect(pending.map((p) => p.kind)).toEqual(['step_advance'])
    expect(await acceptStepAdvance(app, pm, id)).toBe(true)
    const back = await detail(id)
    expect(back.currentStepKey).toBe('qc')
    expect(back.sendBack).toBeNull()
    expect((await timelineOf(app, pm, id)).some((e) => e.type === 'work_item.returned')).toBe(true)
  })
})
