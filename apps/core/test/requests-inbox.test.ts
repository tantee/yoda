import { readFileSync } from 'node:fs'
import type { FastifyInstance } from 'fastify'
import type { InboxRequest, InboxWaiting, MyOpenRequest, ProjectStatus, Proposal, RequestFiled, RequestInbox, WorkflowTemplateDef, WorkItemDetail } from '@yoda/shared'
import { and, eq, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { events, notifications, projectMembers, projects, proposals, requestRequesters, requests, tasks, workflowTemplates, workItems } from '../src/db/schema.js'
import { ensureSharedSpace, syncSharedSpace } from '../src/projects/shared-space.js'
import { fileRequest, returnDueDeferred } from '../src/requests/service.js'
import { runWork } from '../src/work/context.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { resetDb, testDeps, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

/** Request triage phase A (1.90.0, docs/design/request-triage.md): the inbox, its decisions and the requester's side. */
let app: FastifyInstance
let admin: Who
let pm: Who
let ba: Who
let qc: Who
let dev: Who
let outsider: Who
let nurse: Who

const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

async function project(members: [Who, string[]][] = [[pm, ['PM']], [ba, ['BA']], [qc, ['QC']], [dev, ['DEV']]]): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name: 'ระบบรายงานแล็บ' })).json() as { id: string }
  for (const [who, roles] of members) {
    expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  }
  return id
}

async function file(projectId: string, who: Who = dev, body: Record<string, unknown> = {}): Promise<RequestFiled> {
  const res = await call(who, 'POST', `/projects/${projectId}/requests`, { title: 'รายงานผลแล็บรายวัน', summary: 'ต้องการรายงานสรุปรายวัน', priority: 'normal', ...body })
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

const inbox = async (who: Who, projectId: string, state = 'open'): Promise<RequestInbox> => {
  const res = await call(who, 'GET', `/projects/${projectId}/requests?state=${state}`)
  expect(res.statusCode, res.body).toBe(200)
  return res.json()
}
const one = async (who: Who, id: string): Promise<InboxRequest> => {
  const res = await call(who, 'GET', `/requests/${id}`)
  expect(res.statusCode, res.body).toBe(200)
  return res.json()
}
const mine = async (who: Who): Promise<MyOpenRequest[]> => (await call(who, 'GET', '/me/requests/open')).json()
const notes = async (who: Who) => (await testDb()).select().from(notifications).where(eq(notifications.personId, who.id))
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000 + 7 * 3_600_000).toISOString().slice(0, 10)

describe('request inbox (phase A)', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    app = await makeApp()
    admin = await login(app, 'boss')
    pm = await login(app, 'pm', { staff: true })
    ba = await login(app, 'ba', { staff: true })
    qc = await login(app, 'qc', { staff: true })
    dev = await login(app, 'dev', { staff: true })
    outsider = await login(app, 'outsider', { staff: true })
    nurse = await login(app, 'nurse1', { name: 'พยาบาลหนึ่ง' })
  })
  afterEach(async () => {
    await app.close()
  })

  it('D2: with triage on, a member files a request instead of creating work; the PM still creates work, recorded as a converted request', async () => {
    const p = await project()
    const denied = await call(dev, 'POST', `/projects/${p}/work-items`, { title: 'งานตรง', templateKey: 'software-change' })
    expect(denied.statusCode).toBe(409)
    expect(denied.json()).toMatchObject({ error: 'invalid_state', reason: 'triage_required' })

    const created = await call(pm, 'POST', `/projects/${p}/work-items`, { title: 'งานของ PM', templateKey: 'software-change' })
    expect(created.statusCode).toBe(201)
    const wi = created.json() as WorkItemDetail
    const db = await testDb()
    const [r] = await db.select().from(requests).where(eq(requests.workItemId, wi.id))
    expect(r).toMatchObject({ state: 'converted', source: 'manual', convertedBy: 'person', projectId: p })
    const [item] = await db.select({ requestId: workItems.requestId }).from(workItems).where(eq(workItems.id, wi.id))
    expect(item!.requestId).toBe(r!.id)

    // Off: members create work as before, and nothing is recorded.
    expect((await call(pm, 'PATCH', `/projects/${p}`, { triage: { enabled: false } })).statusCode).toBe(200)
    expect((await call(pm, 'GET', `/projects/${p}`)).json()).toMatchObject({ triage: { enabled: false } })
    const direct = await call(dev, 'POST', `/projects/${p}/work-items`, { title: 'งานตรง', templateKey: 'software-change' })
    expect(direct.statusCode).toBe(201)
    expect(await db.select().from(requests).where(eq(requests.workItemId, (direct.json() as WorkItemDetail).id))).toEqual([])
  })

  it('D4: who sees, who triages, who decides; numbers start at 1001; triagers are told', async () => {
    const p = await project()
    const a = await file(p)
    const b = await file(p, dev, { title: 'สิทธิ์เข้าระบบ' })
    expect(a.number).toBeGreaterThanOrEqual(1001)
    expect(b.number).toBe(a.number + 1)
    expect(a.workItemId).toBeNull()

    expect(await inbox(pm, p)).toMatchObject({ canTriage: true, canDecide: true, triage: { enabled: true }, counts: { new: 2 } })
    expect(await inbox(ba, p)).toMatchObject({ canTriage: true, canDecide: false })
    expect(await inbox(dev, p)).toMatchObject({ canTriage: false, canDecide: false })
    expect((await inbox(pm, p)).requests.map((r) => r.title).sort()).toEqual(['รายงานผลแล็บรายวัน', 'สิทธิ์เข้าระบบ'])
    expect((await call(outsider, 'GET', `/projects/${p}/requests`)).statusCode).toBe(404)
    expect((await call(outsider, 'GET', `/requests/${a.requestId}`)).statusCode).toBe(404)
    expect((await call(nurse, 'GET', `/projects/${p}/requests`)).statusCode).toBe(403)

    // The QC triages only bug and defect requests.
    expect((await call(qc, 'PATCH', `/requests/${a.requestId}`, { title: 'x' })).statusCode).toBe(403)
    expect((await call(ba, 'PATCH', `/requests/${a.requestId}`, { requestType: 'bug' })).statusCode).toBe(200)
    expect((await call(qc, 'PATCH', `/requests/${a.requestId}`, { priority: 'high' })).statusCode).toBe(200)
    // A member who is not a triager cannot edit; the BA cannot decide.
    expect((await call(dev, 'PATCH', `/requests/${b.requestId}`, { title: 'x' })).statusCode).toBe(403)
    expect((await call(ba, 'POST', `/requests/${b.requestId}/reject`, { reason: 'ไม่' })).statusCode).toBe(403)
    expect((await call(ba, 'POST', `/requests/${b.requestId}/convert`, { mode: 'new', templateKey: 'software-change' })).statusCode).toBe(403)

    // The PM and the BA are told about new requests; the person who filed it is not.
    expect((await notes(pm)).filter((n) => n.kind === 'proposal_pending')).toHaveLength(2)
    expect((await notes(ba)).filter((n) => n.kind === 'proposal_pending')).toHaveLength(2)
    expect((await notes(dev)).filter((n) => n.kind === 'proposal_pending')).toHaveLength(0)

    // To-do: the waiting count per project, for triagers only.
    expect((await call(pm, 'GET', '/me/inbox-waiting')).json()).toMatchObject([{ projectId: p, waiting: 2 }] satisfies Partial<InboxWaiting[number]>[])
    expect((await call(dev, 'GET', '/me/inbox-waiting')).json()).toEqual([])
  })

  it('ask, answer, ready, then make it work: the intake step is closed by the triage and no step-advance proposal waits', async () => {
    const p = await project()
    const { requestId } = await file(p, dev, { requesterId: nurse.id, templateKey: 'software-change' })
    expect(await one(pm, requestId)).toMatchObject({ state: 'new', requesters: [{ id: nurse.id, name: 'พยาบาลหนึ่ง' }], filedBy: { id: dev.id }, source: 'manual' })
    // Filed for the nurse by a team member: the nurse sees who filed it and cannot withdraw it (security review L6).
    expect(await mine(nurse)).toMatchObject([{ id: requestId, state: 'received', canWithdraw: false, filedByName: expect.any(String) }])

    expect((await call(ba, 'POST', `/requests/${requestId}/ask`, { question: 'ต้องการรายงานกี่โมง?' })).statusCode).toBe(200)
    expect((await one(ba, requestId)).state).toBe('needs_info')
    expect(await mine(nurse)).toMatchObject([{ state: 'needs_info', question: 'ต้องการรายงานกี่โมง?' }])
    expect((await notes(nurse)).filter((n) => n.kind === 'request_update')).toHaveLength(1)
    // Only the requester answers.
    expect((await call(dev, 'POST', `/me/requests/open/${requestId}/answer`, { text: 'x' })).statusCode).toBe(404)
    expect((await call(nurse, 'POST', `/me/requests/open/${requestId}/answer`, { text: 'แปดโมงเช้า' })).statusCode).toBe(200)
    const answered = await one(ba, requestId)
    expect(answered.state).toBe('triaging')
    expect(answered.messages.map((m) => [m.kind, m.text])).toEqual([['question', 'ต้องการรายงานกี่โมง?'], ['answer', 'แปดโมงเช้า']])
    expect((await notes(ba)).some((n) => n.title.includes('ตอบคำถามแล้ว'))).toBe(true)

    expect((await call(ba, 'POST', `/requests/${requestId}/ready`)).statusCode).toBe(200)
    expect((await inbox(pm, p)).counts).toMatchObject({ ready: 1 })

    const res = await call(pm, 'POST', `/requests/${requestId}/convert`, { mode: 'new', templateKey: 'software-change', priority: 'high', closeIntake: true })
    expect(res.statusCode, res.body).toBe(200)
    const { workItemId } = res.json() as { workItemId: string }
    const wi = (await call(pm, 'GET', `/work-items/${workItemId}`)).json() as WorkItemDetail
    expect(wi).toMatchObject({ title: 'รายงานผลแล็บรายวัน', priority: 'high', requesterId: nurse.id })
    // The intake step's PM approval is done by the triage, and the item is past intake without a step-advance proposal.
    const intake = wi.tasks.filter((t) => t.templateTaskKey === 'accept-intake')
    expect(intake).toMatchObject([{ state: 'accepted', assigneeId: pm.id }])
    expect(wi.currentStepKey).not.toBe('intake')
    const pending = (await call(pm, 'GET', '/proposals?state=pending')).json() as Proposal[]
    expect(pending.filter((x) => x.workItemId === workItemId)).toEqual([])
    const db = await testDb()
    expect(await db.select().from(events).where(and(eq(events.workItemId, workItemId), eq(events.type, 'work_item.intake_by_triage')))).toHaveLength(1)

    expect(await one(pm, requestId)).toMatchObject({ state: 'converted', workItem: { id: workItemId }, convertedBy: 'person' })
    expect((await call(pm, 'POST', `/requests/${requestId}/reject`, { reason: 'x' })).statusCode).toBe(409)
    // The requester sees it among their requests now (the work item), no longer as an open request.
    expect((await mine(nurse)).filter((r) => r.state !== 'started')).toEqual([])
    expect((await notes(nurse)).filter((n) => n.kind === 'request_update').length).toBeGreaterThanOrEqual(2)
  })

  it('make it work without closing intake: the work starts at the intake step as a new item does', async () => {
    const p = await project()
    const { requestId } = await file(p)
    const res = await call(pm, 'POST', `/requests/${requestId}/convert`, { mode: 'new', templateKey: 'software-change', closeIntake: false })
    expect(res.statusCode, res.body).toBe(200)
    const wi = (await call(pm, 'GET', `/work-items/${(res.json() as { workItemId: string }).workItemId}`)).json() as WorkItemDetail
    expect(wi.currentStepKey).toBe('intake')
    expect(wi.tasks.find((t) => t.templateTaskKey === 'accept-intake')!.state).not.toBe('accepted')
  })

  it('into an existing item: the request is converted onto it and the item records it; another project is refused', async () => {
    const p = await project()
    const other = await project([[pm, ['PM']]])
    const wi = (await call(pm, 'POST', `/projects/${p}/work-items`, { title: 'รายงานแล็บ', templateKey: 'software-change' })).json() as WorkItemDetail
    const elsewhere = (await call(pm, 'POST', `/projects/${other}/work-items`, { title: 'อื่น', templateKey: 'software-change' })).json() as WorkItemDetail
    const { requestId } = await file(p, dev, { requesterId: nurse.id })

    const wrong = await call(pm, 'POST', `/requests/${requestId}/convert`, { mode: 'attach', workItemId: elsewhere.id })
    expect(wrong.statusCode).toBe(422)
    expect(wrong.json()).toMatchObject({ reason: 'other_project' })

    const res = await call(pm, 'POST', `/requests/${requestId}/convert`, { mode: 'attach', workItemId: wi.id, note: 'ครอบคลุมแล้ว' })
    expect(res.statusCode, res.body).toBe(200)
    expect(await one(pm, requestId)).toMatchObject({ state: 'converted', workItem: { id: wi.id } })
    const db = await testDb()
    const ev = await db.select().from(events).where(and(eq(events.workItemId, wi.id), eq(events.type, 'request.converted')))
    expect(ev).toHaveLength(1)
    expect((await notes(nurse)).some((n) => n.kind === 'request_update')).toBe(true)
  })

  it('defer (back on its date), park, reopen, reject with a reason the requester reads, and withdraw', async () => {
    const p = await project()
    const a = await file(p, dev, { requesterId: nurse.id })
    const b = await file(p, dev, { requesterId: nurse.id, title: 'คำขอที่สอง' })
    const c = await file(p, dev, { requesterId: nurse.id, title: 'คำขอที่สาม' })

    const bad = await call(pm, 'POST', `/requests/${a.requestId}/defer`, { until: inDays(400), reason: 'ปีหน้า' })
    expect(bad.statusCode).toBe(422)
    expect(bad.json()).toMatchObject({ reason: 'defer_date' })
    expect((await call(pm, 'POST', `/requests/${a.requestId}/defer`, { until: inDays(10), reason: 'รอรอบงบประมาณ', note: 'งบไตรมาสหน้า' })).statusCode).toBe(200)
    expect(await one(pm, a.requestId)).toMatchObject({ state: 'deferred', deferUntil: inDays(10), stateReason: 'รอรอบงบประมาณ', stateNote: 'งบไตรมาสหน้า' })
    const seen = (await mine(nurse)).find((r) => r.id === a.requestId)!
    expect(seen).toMatchObject({ state: 'deferred', reason: 'รอรอบงบประมาณ', deferUntil: inDays(10) })
    // The team's note never reaches the requester.
    expect(JSON.stringify(await mine(nurse))).not.toContain('งบไตรมาสหน้า')
    expect((await inbox(pm, p, 'deferred')).requests.map((r) => r.id)).toEqual([a.requestId])

    // The daily job brings it back on its date, not before.
    const deps = await testDeps()
    expect(await returnDueDeferred(deps, new Date(Date.now() + 5 * 86_400_000))).toBe(0)
    expect(await returnDueDeferred(deps, new Date(Date.now() + 11 * 86_400_000))).toBe(1)
    expect(await one(pm, a.requestId)).toMatchObject({ state: 'triaging', deferUntil: null })

    expect((await call(pm, 'POST', `/requests/${b.requestId}/park`, { reason: 'ไว้ทีหลัง' })).statusCode).toBe(200)
    expect((await one(pm, b.requestId)).state).toBe('parked')
    expect((await call(pm, 'POST', `/requests/${b.requestId}/reopen`)).statusCode).toBe(200)
    expect((await one(pm, b.requestId)).state).toBe('triaging')

    expect((await call(pm, 'POST', `/requests/${b.requestId}/reject`, { reason: 'ระบบเดิมทำได้แล้ว' })).statusCode).toBe(200)
    expect((await mine(nurse)).find((r) => r.id === b.requestId)).toMatchObject({ state: 'rejected', reason: 'ระบบเดิมทำได้แล้ว', canWithdraw: false })
    expect((await call(nurse, 'POST', `/me/requests/open/${b.requestId}/withdraw`)).statusCode).toBe(403)
    expect((await call(dev, 'POST', `/requests/${b.requestId}/withdraw`)).statusCode).toBe(409)

    // Named as the requester by a team member: not theirs to withdraw; the filer takes it back (security review L6).
    expect((await call(nurse, 'POST', `/me/requests/open/${c.requestId}/withdraw`)).statusCode).toBe(403)
    expect((await call(ba, 'POST', `/requests/${c.requestId}/withdraw`)).statusCode).toBe(403)
    expect((await call(dev, 'POST', `/requests/${c.requestId}/withdraw`)).statusCode).toBe(204)
    expect((await one(pm, c.requestId)).state).toBe('withdrawn')
    expect((await notes(nurse)).some((n) => n.title.includes('ยื่นแทนคุณถูกถอน'))).toBe(true)
    // A request of one's own is withdrawn from My requests.
    const own = await file(p, ba)
    expect((await mine(ba)).find((r) => r.id === own.requestId)).toMatchObject({ canWithdraw: true, filedByName: null })
    expect((await call(ba, 'POST', `/me/requests/open/${own.requestId}/withdraw`)).statusCode).toBe(200)
    expect((await inbox(pm, p, 'closed')).requests.map((r) => r.id).sort()).toEqual([b.requestId, c.requestId, own.requestId].sort())
  })

  it('B1: the shared space inbox (requests with no project) is for admins and PMs, not every staff member', async () => {
    const db = await testDb()
    const shared = await ensureSharedSpace(db)
    await project() // pm is a PM of a project; ba is a BA only; dev a DEV
    await syncSharedSpace(await testDeps())
    const filed = await runWork(await testDeps(), { id: null, kind: 'system' }, (ctx) =>
      fileRequest(ctx, { projectId: null, title: 'ขอสิทธิ์ดูเวชระเบียน', summary: 'HN 123', source: 'line', requesterId: nurse.id, stateNote: 'เฉพาะทีม' }))

    // Every staff member is a member of the shared space; membership alone reads nothing.
    for (const who of [dev, ba, outsider]) {
      expect((await call(who, 'GET', `/projects/${shared}/requests?state=all`)).statusCode).toBe(404)
      expect((await call(who, 'GET', `/requests/${filed.id}`)).statusCode).toBe(404)
      expect((await call(who, 'PATCH', `/requests/${filed.id}`, { title: 'x' })).statusCode).toBe(404)
      expect((await call(who, 'POST', `/requests/${filed.id}/reject`, { reason: 'x' })).statusCode).toBe(404)
      expect((await call(who, 'GET', '/me/inbox-waiting')).json()).toEqual([])
      // Nor through the shared space's timeline.
      const status = (await call(who, 'GET', `/projects/${shared}/status`)).json() as ProjectStatus
      expect(status.recentEvents.some((e) => e.type.startsWith('request.'))).toBe(false)
    }
    // Admins and the PMs of any project read and triage it, team note included; the requester sees their own.
    expect((await inbox(admin, shared, 'all')).requests.map((r) => r.id)).toEqual([filed.id])
    expect((await inbox(pm, shared, 'all')).requests).toMatchObject([{ id: filed.id, stateNote: 'เฉพาะทีม' }])
    expect(((await call(admin, 'GET', `/projects/${shared}/status`)).json() as ProjectStatus).recentEvents.some((e) => e.type === 'request.filed')).toBe(true)
    expect((await mine(nurse)).map((r) => r.id)).toEqual([filed.id])
    expect(JSON.stringify(await mine(nurse))).not.toContain('เฉพาะทีม')
  })

  it('B1: team notes are for the people who triage; other members read the request without them', async () => {
    const p = await project()
    const { requestId } = await file(p)
    expect((await call(pm, 'POST', `/requests/${requestId}/park`, { reason: 'ไว้ก่อน', note: 'งบหมด' })).statusCode).toBe(200)
    expect((await one(pm, requestId)).stateNote).toBe('งบหมด')
    expect((await one(dev, requestId)).stateNote).toBeNull()
    expect((await inbox(dev, p, 'deferred')).requests[0]!.stateNote).toBeNull()
  })

  it('M1: requests with no project leave an audit trail in the shared space; an edit keeps what it said before; events outlive the request', async () => {
    const db = await testDb()
    const shared = await ensureSharedSpace(db)
    const filed = await runWork(await testDeps(), { id: null, kind: 'system' }, (ctx) =>
      fileRequest(ctx, { projectId: null, title: 'เดิม', summary: 'คำของผู้ขอ', source: 'chat', requesterId: nurse.id }))
    expect((await call(admin, 'PATCH', `/requests/${filed.id}`, { summary: 'เขียนใหม่' })).statusCode).toBe(200)
    expect((await call(admin, 'POST', `/requests/${filed.id}/ask`, { question: 'อะไร?' })).statusCode).toBe(200)
    expect((await call(nurse, 'POST', `/me/requests/open/${filed.id}/answer`, { text: 'นี่' })).statusCode).toBe(200)
    expect((await call(admin, 'POST', `/requests/${filed.id}/reject`, { reason: 'ไม่ทำ' })).statusCode).toBe(200)
    const ev = await db.select().from(events).where(eq(events.requestId, filed.id))
    expect(ev.every((e) => e.projectId === shared)).toBe(true)
    expect(ev.map((e) => e.type)).toEqual(expect.arrayContaining(['request.filed', 'request.edited', 'request.asked', 'request.answered', 'request.state_changed']))
    expect(ev.find((e) => e.type === 'request.edited')!.payload).toMatchObject({ fields: ['summary'], before: { summary: 'คำของผู้ขอ' } })
    expect(ev.find((e) => e.type === 'request.state_changed' && (e.payload as { to?: string }).to === 'rejected')!.actorId).toBe(admin.id)

    await db.delete(requests).where(eq(requests.id, filed.id))
    const kept = await db.select().from(events).where(and(eq(events.projectId, shared), sql`${events.type} like 'request.%'`))
    expect(kept.length).toBe(ev.length)
    expect(kept.every((e) => e.requestId === null)).toBe(true)
    // Re-review L-N2: still hidden from other staff on the shared space's timeline once the request is gone.
    await syncSharedSpace(await testDeps())
    const status = (await call(dev, 'GET', `/projects/${shared}/status`)).json() as ProjectStatus
    expect(status.recentEvents.some((e) => e.type.startsWith('request.'))).toBe(false)
  })

  it('M2: making a request work signs only the PM tasks of the intake step; a QC approval stays for a QC', async () => {
    const db = await testDb()
    const base = (await latestTemplate(db, 'software-change'))!
    const def = structuredClone(base.definition) as WorkflowTemplateDef
    const first = def.steps[0]!
    first.tasks.push({ ...structuredClone(first.tasks[0]!), key: 'qc-check', role: 'QC' })
    await db.insert(workflowTemplates).values({ key: 'software-change', version: base.version + 1, definition: def })
    const p = await project()

    const a = await file(p)
    const res = await call(pm, 'POST', `/requests/${a.requestId}/convert`, { mode: 'new', templateKey: 'software-change', closeIntake: true })
    expect(res.statusCode, res.body).toBe(200)
    const wi = (await call(pm, 'GET', `/work-items/${(res.json() as { workItemId: string }).workItemId}`)).json() as WorkItemDetail
    expect(wi.tasks.find((t) => t.templateTaskKey === 'accept-intake')).toMatchObject({ state: 'accepted', assigneeId: pm.id })
    const qcTask = wi.tasks.find((t) => t.templateTaskKey === 'qc-check')!
    expect(qcTask.state).not.toBe('accepted')
    expect(qcTask.assigneeId).not.toBe(pm.id)
    expect(wi.currentStepKey).toBe(first.key)

    // A PM who is also the project's QC stands for both.
    expect((await call(admin, 'PUT', `/projects/${p}/members/${pm.id}`, { roles: ['PM', 'QC'] })).statusCode).toBe(200)
    const b = await file(p)
    const res2 = await call(pm, 'POST', `/requests/${b.requestId}/convert`, { mode: 'new', templateKey: 'software-change', closeIntake: true })
    const wi2 = (await call(pm, 'GET', `/work-items/${(res2.json() as { workItemId: string }).workItemId}`)).json() as WorkItemDetail
    expect(wi2.currentStepKey).not.toBe(first.key)
    const signed = await db.select().from(tasks).where(and(eq(tasks.workItemId, wi2.id), eq(tasks.stepKey, first.key)))
    expect(signed.map((t) => [t.templateTaskKey, t.state]).sort()).toEqual([['accept-intake', 'accepted'], ['qc-check', 'accepted']])
  })

  it('M2: with no intake summary, nothing stands for the intake step unless the PM says so', async () => {
    const p = await project()
    const { requestId } = await file(p)
    const res = await call(pm, 'POST', `/requests/${requestId}/convert`, { mode: 'new', templateKey: 'software-change' })
    expect(res.statusCode, res.body).toBe(200)
    const wi = (await call(pm, 'GET', `/work-items/${(res.json() as { workItemId: string }).workItemId}`)).json() as WorkItemDetail
    expect(wi.currentStepKey).toBe('intake')
  })

  it('L1: an impossible defer date is a 400, not a 500', async () => {
    const p = await project()
    const { requestId } = await file(p)
    const year = new Date().getUTCFullYear() + 1
    expect((await call(pm, 'POST', `/requests/${requestId}/defer`, { until: `${year}-02-30`, reason: 'x' })).statusCode).toBe(400)
    expect((await one(pm, requestId)).state).toBe('new')
  })

  it('L2: filing and asking are rate limited per person', async () => {
    const p = await project()
    for (let i = 0; i < 10; i++) await file(p, dev, { title: `คำขอ ${i}` })
    const over = await call(dev, 'POST', `/projects/${p}/requests`, { title: 'อีก', summary: '', priority: 'normal' })
    expect(over.statusCode).toBe(429)
    expect(over.json()).toMatchObject({ error: 'rate_limited' })
    // Another person is not held back.
    await file(p, ba)
    const { requestId } = await file(p, ba, { requesterId: nurse.id })
    for (let i = 0; i < 10; i++) {
      expect((await call(pm, 'POST', `/requests/${requestId}/ask`, { question: `คำถาม ${i}` })).statusCode).toBe(200)
      await call(nurse, 'POST', `/me/requests/open/${requestId}/answer`, { text: 'ตอบ' })
    }
    expect((await call(pm, 'POST', `/requests/${requestId}/ask`, { question: 'อีก' })).statusCode).toBe(429)
  })

  it("L3: a request added to someone else's work does not tell its requester that work's title", async () => {
    const p = await project()
    const wi = (await call(pm, 'POST', `/projects/${p}/work-items`, { title: 'ระบบลับของหอผู้ป่วย', templateKey: 'software-change' })).json() as WorkItemDetail
    const { requestId } = await file(p, dev, { requesterId: nurse.id })
    expect((await call(pm, 'POST', `/requests/${requestId}/convert`, { mode: 'attach', workItemId: wi.id })).statusCode).toBe(200)
    const told = (await notes(nurse)).filter((n) => n.kind === 'request_update')
    expect(told.length).toBeGreaterThan(0)
    expect(JSON.stringify(told)).not.toContain('ระบบลับ')
    expect(JSON.stringify(await mine(nurse))).not.toContain('ระบบลับ')
  })

  it('re-review L-N1: a PM of an archived project reads nothing; a PM of an active one triages and makes it work in their project, but does not reject', async () => {
    const db = await testDb()
    const shared = await ensureSharedSpace(db)
    const p = await project()
    const old = await project([[ba, ['PM']]])
    await db.update(projects).set({ status: 'archived' }).where(eq(projects.id, old))
    await syncSharedSpace(await testDeps())
    const deps = await testDeps()
    const file0 = () => runWork(deps, { id: null, kind: 'system' }, (ctx) =>
      fileRequest(ctx, { projectId: null, title: 'ไม่มีโครงการ', summary: '', source: 'line', requesterId: nurse.id }))
    const a = await file0()
    // BA here is the PM of an archived project only.
    expect((await call(ba, 'GET', `/projects/${shared}/requests`)).statusCode).toBe(404)
    expect((await call(ba, 'POST', `/requests/${a.id}/ask`, { question: 'อะไร?' })).statusCode).toBe(404)
    expect((await call(ba, 'POST', `/requests/${a.id}/reject`, { reason: 'x' })).statusCode).toBe(404)
    // The PM of an active project triages, cannot reject, defer or park, and makes it work in their own project.
    expect((await inbox(pm, shared)).canDecide).toBe(false)
    expect((await call(pm, 'PATCH', `/requests/${a.id}`, { priority: 'high' })).statusCode).toBe(200)
    expect((await call(pm, 'POST', `/requests/${a.id}/reject`, { reason: 'x' })).statusCode).toBe(403)
    expect((await call(pm, 'POST', `/requests/${a.id}/park`, { reason: 'x' })).statusCode).toBe(403)
    expect((await call(pm, 'POST', `/requests/${a.id}/convert`, { mode: 'new', templateKey: 'software-change', projectId: shared })).statusCode).toBe(403)
    const res = await call(pm, 'POST', `/requests/${a.id}/convert`, { mode: 'new', templateKey: 'software-change', projectId: p })
    expect(res.statusCode, res.body).toBe(200)
    // Admins still decide.
    const b = await file0()
    expect((await call(admin, 'POST', `/requests/${b.id}/reject`, { reason: 'x' })).statusCode).toBe(200)
  })

  it('re-review L-N3: in the list, a QC reads the team note of bug and defect requests only', async () => {
    const p = await project()
    const feature = await file(p)
    const bug = await file(p, dev, { title: 'บั๊ก' })
    expect((await call(ba, 'PATCH', `/requests/${bug.requestId}`, { requestType: 'bug' })).statusCode).toBe(200)
    expect((await call(pm, 'POST', `/requests/${feature.requestId}/park`, { reason: 'ไว้ก่อน', note: 'TEAM-ONLY' })).statusCode).toBe(200)
    expect((await call(pm, 'POST', `/requests/${bug.requestId}/park`, { reason: 'ไว้ก่อน', note: 'BUG-NOTE' })).statusCode).toBe(200)
    const list = (await inbox(qc, p, 'deferred')).requests
    expect(list.find((r) => r.id === feature.requestId)!.stateNote).toBeNull()
    expect(list.find((r) => r.id === bug.requestId)!.stateNote).toBe('BUG-NOTE')
    expect((await one(qc, feature.requestId)).stateNote).toBeNull()
  })

  it('re-review L-N4: the filer withdraws only while they still have access; a chat filer without inbox access withdraws from My requests', async () => {
    const db = await testDb()
    const shared = await ensureSharedSpace(db)
    const p = await project()
    await syncSharedSpace(await testDeps())
    // A member files for the nurse, then leaves the project: no longer theirs to act on.
    const { requestId } = await file(p, dev, { requesterId: nurse.id })
    await db.delete(projectMembers).where(and(eq(projectMembers.projectId, p), eq(projectMembers.personId, dev.id)))
    expect((await call(dev, 'POST', `/requests/${requestId}/withdraw`)).statusCode).toBe(404)
    expect((await call(dev, 'POST', `/me/requests/open/${requestId}/withdraw`)).statusCode).toBe(404)
    expect((await mine(dev)).find((r) => r.id === requestId)).toMatchObject({ canWithdraw: false, filedForName: 'พยาบาลหนึ่ง' })

    // A plain staff member files a request with no project for the nurse (the chat does this): they cannot open the
    // shared space's inbox, but they see it on My requests and withdraw it there.
    const filed = await runWork(await testDeps(), { id: outsider.id, kind: 'person' }, (ctx) =>
      fileRequest(ctx, { projectId: null, title: 'แทนพยาบาล', summary: '', source: 'chat', requesterId: nurse.id, filedBy: outsider.id }))
    expect((await call(outsider, 'GET', `/requests/${filed.id}`)).statusCode).toBe(404)
    const row = (await mine(outsider)).find((r) => r.id === filed.id)
    expect(row).toMatchObject({ canWithdraw: true, filedForName: 'พยาบาลหนึ่ง', filedByName: null, question: null })
    expect((await call(outsider, 'POST', `/me/requests/open/${filed.id}/withdraw`)).statusCode).toBe(200)
    expect((await one(admin, filed.id)).state).toBe('withdrawn')
    expect(shared).toBeTruthy()
  })

  it('a request with nobody to ask is refused, not left waiting', async () => {
    const p = await project()
    const { requestId } = await file(p)
    await (await testDb()).delete(requestRequesters).where(eq(requestRequesters.requestId, requestId))
    const res = await call(ba, 'POST', `/requests/${requestId}/ask`, { question: 'อะไร?' })
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({ reason: 'no_requester' })
  })

  it('a Yoda Tester defect stays direct (D5 phase A) and is recorded as a converted request with source tester', async () => {
    const p = await project()
    const db = await testDb()
    // The defect service is exercised in defects-service.test.ts; here the recorded request is what matters.
    const { recordConvertedRequest } = await import('../src/requests/service.js')
    const { runWork } = await import('../src/work/context.js')
    const wi = (await call(pm, 'POST', `/projects/${p}/work-items`, { title: 'ข้อบกพร่อง', templateKey: 'software-change' })).json() as WorkItemDetail
    await db.update(workItems).set({ requestId: null }).where(eq(workItems.id, wi.id))
    await runWork(await testDeps(), { id: qc.id, kind: 'person' }, (ctx) =>
      recordConvertedRequest(ctx, { projectId: p, workItemId: wi.id, title: 'ข้อบกพร่อง', summary: '', source: 'tester', requesterId: qc.id, convertedBy: 'auto' }))
    const rows = await db.select().from(requests).where(eq(requests.source, 'tester'))
    expect(rows).toMatchObject([{ state: 'converted', convertedBy: 'auto', workItemId: wi.id }])
  })
})

describe('request inbox migration (0103)', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    app = await makeApp()
    admin = await login(app, 'boss')
    pm = await login(app, 'pm', { staff: true })
    dev = await login(app, 'dev', { staff: true })
    nurse = await login(app, 'nurse1', { name: 'พยาบาลหนึ่ง' })
  })
  afterEach(async () => {
    await app.close()
  })

  it('moves pending create_work_item proposals into the inbox and supersedes them; recent declined ones become rejected requests', async () => {
    const { id: p } = (await call(admin, 'POST', '/projects', { name: 'ระบบแล็บ' })).json() as { id: string }
    const db = await testDb()
    const day = 86_400_000
    const [pending, declined, old, other] = await db
      .insert(proposals)
      .values([
        { projectId: p, kind: 'create_work_item', summary: 'สร้างงาน', payload: { title: 'รายงานใหม่', description: 'รายละเอียด', priority: 'high', templateKey: 'software-change', requesterId: nurse.id }, createdByKind: 'ai', onBehalfOf: dev.id },
        { projectId: p, kind: 'create_work_item', summary: 'สร้างงาน', payload: { title: 'ที่ไม่รับ' }, state: 'rejected', createdByKind: 'ai', onBehalfOf: nurse.id, decidedAt: new Date(Date.now() - 3 * day) },
        { projectId: p, kind: 'create_work_item', summary: 'เก่า', payload: { title: 'เก่ามาก' }, state: 'rejected', createdByKind: 'ai', onBehalfOf: nurse.id, decidedAt: new Date(Date.now() - 40 * day) },
        { projectId: p, kind: 'create_work_item', summary: 'ไม่มีผู้ขอ', payload: { title: 'ไม่มีผู้ขอ', requesterId: '00000000-0000-4000-8000-000000000000', choiceId: '-'.repeat(36) }, createdByKind: 'ai' },
      ])
      .returning()
    // Run the migration's data statements (the part after the schema changes) against these rows.
    const file = readFileSync(new URL('../drizzle/0103_request_inbox.sql', import.meta.url), 'utf8')
    const data = file.slice(file.indexOf('-- Request triage (1.90.0'))
    for (const stmt of data.split('--> statement-breakpoint').map((s) => s.trim()).filter(Boolean)) await db.execute(sql.raw(stmt))

    const rows = await db.select().from(requests).where(eq(requests.source, 'migrated'))
    expect(rows).toHaveLength(3)
    const byProposal = (id: string) => rows.find((r) => (r.sourceRef as { proposalId?: string }).proposalId === id)
    expect(byProposal(pending!.id)).toMatchObject({ projectId: p, title: 'รายงานใหม่', summary: 'รายละเอียด', priority: 'high', templateKey: 'software-change', state: 'new', filedBy: dev.id })
    // Made for the requester themself: no "filed by" (as fileRequest stores it).
    expect(byProposal(declined!.id)).toMatchObject({ title: 'ที่ไม่รับ', state: 'rejected', stateReason: 'ทีมไม่ได้รับคำขอนี้ไปดำเนินการ', filedBy: null })
    // A loose id (36 dashes) is dropped; the proposal id stays.
    expect(byProposal(other!.id)!.sourceRef).toEqual({ proposalId: other!.id })
    expect(byProposal(old!.id)).toBeUndefined()
    // A requester who does not exist and no one it was made for: the request has no requester rather than failing.
    expect(byProposal(other!.id)).toMatchObject({ state: 'new' })
    const reqs = await db.select().from(requestRequesters)
    expect(reqs.find((x) => x.requestId === byProposal(pending!.id)!.id)).toMatchObject({ personId: nurse.id, role: 'original' })
    expect(reqs.find((x) => x.requestId === byProposal(other!.id)!.id)).toBeUndefined()

    // Run again (a restore): nothing is copied twice.
    for (const stmt of data.split('--> statement-breakpoint').map((s) => s.trim()).filter(Boolean)) await db.execute(sql.raw(stmt))
    expect(await db.select().from(requests).where(eq(requests.source, 'migrated'))).toHaveLength(3)

    const after = await db.select().from(proposals)
    expect(after.find((x) => x.id === pending!.id)).toMatchObject({ state: 'superseded', decisionNote: 'moved to the request inbox (1.90.0)' })
    expect(after.find((x) => x.id === declined!.id)!.state).toBe('rejected')

    // The PM sees the migrated request in the inbox; the requester sees it among their open requests, not twice.
    expect((await call(pm, 'GET', `/projects/${p}/requests`)).statusCode).toBe(404) // not a member
    expect((await call(admin, 'GET', `/projects/${p}/requests`)).json()).toMatchObject({ counts: { new: 2 } })
    expect((await call(nurse, 'GET', '/me/requests/open')).json()).toMatchObject(expect.arrayContaining([expect.objectContaining({ title: 'รายงานใหม่', state: 'received' })]))
    expect(((await call(nurse, 'GET', '/me/requests/pending')).json() as unknown[]).length).toBe(0)
  })
})
