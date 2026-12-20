import type { CrossInbox, InboxRequest, MyRequest, MyRequestDetail, RequestBulkResult, RequestConvertedMany, RequestFiled, RequestLabel, SavedView, WorkItemDetail } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AiGateway } from '../src/ai/gateway.js'
import { events, notifications, phasePlans, projects, requestRequesters, requests, workItemPhases, workItemRequesters } from '../src/db/schema.js'
import { LiveBus } from '../src/live/bus.js'
import { ensureSharedSpace, syncSharedSpace } from '../src/projects/shared-space.js'
import { textStream } from './ai-mocks.js'
import { mockModels, resetDb, testConfig, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

/**
 * Request triage phase C (1.113.0, docs/design/request-triage.md §9–§12): merge and undo, split and undo, co-requesters
 * on work items, convert many (one each, or one with a phase per request), move, assign, bulk actions, the
 * cross-project inbox, saved views and the AI's merge and split drafts. Every model is a mock.
 */
let app: FastifyInstance
let admin: Who
let pm: Who
let ba: Who
let dev: Who
let outsider: Who
let nurse: Who
let nurse2: Who
let nurse3: Who
/** What the draft model answers. */
let draftAnswer: Record<string, unknown> = {}
let draftCalls = 0

const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

async function project(name = 'ระบบรายงานแล็บ', members: [Who, string[]][] = [[pm, ['PM']], [ba, ['BA']], [dev, ['DEV']]]): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name })).json() as { id: string }
  for (const [who, roles] of members) expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  return id
}

/** A request a DEV files for `requester`. */
async function file(projectId: string, title: string, requester: Who, extra: Record<string, unknown> = {}): Promise<RequestFiled> {
  const res = await call(dev, 'POST', `/projects/${projectId}/requests`, { title, summary: `${title}: รายละเอียด`, requesterId: requester.id, ...extra })
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

const one = async (who: Who, id: string): Promise<InboxRequest> => {
  const res = await call(who, 'GET', `/requests/${id}`)
  expect(res.statusCode, res.body).toBe(200)
  return res.json()
}

async function label(projectId: string, en: string): Promise<RequestLabel> {
  const res = await call(pm, 'POST', `/projects/${projectId}/request-labels`, { name: { th: en, en }, color: 'teal' })
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

const told = async (personId: string) => (await app.deps.db.select({ title: notifications.title }).from(notifications).where(eq(notifications.personId, personId))).map((n) => n.title)

async function start() {
  const db = await testDb()
  await resetDb(db)
  draftCalls = 0
  draftAnswer = {}
  const draft = new MockLanguageModelV4({
    modelId: 'claude-opus-5-5',
    doStream: async () => {
      draftCalls++
      return { stream: textStream(JSON.stringify(draftAnswer)) }
    },
  })
  const ai = new AiGateway({ db, bus: new LiveBus(), models: mockModels({ draft }), config: testConfig() })
  app = await makeApp({ ai })
  admin = await login(app, 'boss')
  pm = await login(app, 'pm', { staff: true })
  ba = await login(app, 'ba', { staff: true })
  dev = await login(app, 'dev', { staff: true })
  outsider = await login(app, 'outsider', { staff: true })
  nurse = await login(app, 'nurse1', { name: 'พยาบาลหนึ่ง' })
  nurse2 = await login(app, 'nurse2', { name: 'พยาบาลสอง' })
  nurse3 = await login(app, 'nurse3', { name: 'พยาบาลสาม' })
}

beforeEach(start)
afterEach(async () => {
  await app.close()
})

describe('request triage phase C: merge and undo (§9.1)', () => {
  it('the others join the primary: requesters, labels, the highest priority; each requester is told; undo restores one', async () => {
    const p = await project()
    const lab = await label(p, 'Lab')
    const er = await label(p, 'ER')
    const a = await file(p, 'ขอเพิ่มช่องค่า eGFR', nurse)
    const b = await file(p, 'อยากเห็น eGFR ในรายงาน', nurse2)
    const c = await file(p, 'eGFR แจ้งเตือนก่อนสั่งยา', nurse3)
    expect((await call(ba, 'PATCH', `/requests/${a.requestId}`, { labelIds: [lab.id], impact: 1, urgency: 1 })).statusCode).toBe(200)
    expect((await call(ba, 'PATCH', `/requests/${c.requestId}`, { labelIds: [er.id], impact: 3, urgency: 3 })).statusCode).toBe(200)
    // A DEV does not triage: no merge.
    expect((await call(dev, 'POST', '/requests/merge', { primaryId: a.requestId, otherIds: [b.requestId] })).statusCode).toBe(403)
    const res = await call(ba, 'POST', '/requests/merge', { primaryId: a.requestId, otherIds: [b.requestId, c.requestId], summary: 'รวม: eGFR ในรายงาน และ R-c ขอให้แจ้งเตือน' })
    expect(res.statusCode, res.body).toBe(200)
    const primary = res.json() as InboxRequest
    expect(primary.number).toBe(a.number)
    expect(primary.state).toBe('triaging')
    expect(primary.summary).toContain('แจ้งเตือน')
    expect(primary.requesters.map((r) => [r.name, r.role])).toEqual([['พยาบาลหนึ่ง', 'original'], ['พยาบาลสอง', 'merged'], ['พยาบาลสาม', 'merged']])
    expect(primary.labelIds.sort()).toEqual([lab.id, er.id].sort())
    expect([primary.impact, primary.urgency, primary.priority]).toEqual([3, 3, 'urgent'])
    expect(primary.mergedFrom.map((r) => r.number)).toEqual([b.number, c.number])
    const merged = await one(pm, b.requestId)
    expect(merged).toMatchObject({ state: 'merged', mergedInto: { id: a.requestId, number: a.number }, undoable: true })
    // Every requester of a merged request is told, with the number they now follow.
    expect((await told(nurse2.id)).some((t) => t.includes(`R-${a.number}`))).toBe(true)
    // My requests: the merged request is followed through the primary (not twice); leaving it is not withdrawing it.
    const mine = (await call(nurse3, 'GET', '/me/requests/open')).json() as { id: string; state: string; canWithdraw: boolean }[]
    expect(mine.map((m) => m.id)).toEqual([a.requestId])
    expect(mine[0]).toMatchObject({ state: 'considering', canWithdraw: true })

    // B's requester leaves A: A stays for the others.
    expect((await call(nurse2, 'POST', `/me/requests/open/${a.requestId}/withdraw`)).statusCode).toBe(200)
    expect((await one(pm, a.requestId)).requesters.map((r) => r.name)).toEqual(['พยาบาลหนึ่ง', 'พยาบาลสาม'])
    await app.deps.db.insert(requestRequesters).values({ requestId: a.requestId, personId: nurse2.id, role: 'merged' })

    // Undo C: it comes back with its own requester and label; A keeps the rest.
    const undo = await call(ba, 'POST', `/requests/${c.requestId}/unmerge`)
    expect(undo.statusCode, undo.body).toBe(200)
    expect(undo.json()).toMatchObject({ state: 'triaging', mergedInto: null })
    const after = await one(pm, a.requestId)
    expect(after.requesters.map((r) => r.name)).toEqual(['พยาบาลหนึ่ง', 'พยาบาลสอง'])
    expect(after.labelIds).toEqual([lab.id])
    expect(after.mergedFrom.map((r) => r.number)).toEqual([b.number])
    const evs = await app.deps.db.select({ type: events.type }).from(events).where(eq(events.requestId, a.requestId))
    expect(evs.map((e) => e.type)).toEqual(expect.arrayContaining(['request.merged', 'request.unmerged']))
  })

  it('merges only undecided requests of one inbox, never one between projects; undo ends once the primary is work', async () => {
    const p = await project()
    const other = await project('อีกโครงการ')
    const a = await file(p, 'หนึ่ง', nurse)
    const b = await file(p, 'สอง', nurse2)
    const x = await file(other, 'อื่น', nurse3)
    expect((await call(pm, 'POST', '/requests/merge', { primaryId: a.requestId, otherIds: [x.requestId] })).json()).toMatchObject({ reason: 'other_inbox' })
    expect((await call(pm, 'POST', '/requests/merge', { primaryId: a.requestId, otherIds: [a.requestId] })).statusCode).toBe(422)
    // Someone outside the project does not find them.
    expect((await call(outsider, 'POST', '/requests/merge', { primaryId: a.requestId, otherIds: [b.requestId] })).statusCode).toBe(404)
    expect((await call(pm, 'POST', '/requests/merge', { primaryId: a.requestId, otherIds: [b.requestId] })).statusCode).toBe(200)
    // B is merged now: merging it again is refused.
    const c = await file(p, 'สาม', nurse3)
    expect((await call(pm, 'POST', '/requests/merge', { primaryId: c.requestId, otherIds: [b.requestId] })).statusCode).toBe(409)
    const conv = await call(pm, 'POST', `/requests/${a.requestId}/convert`, { mode: 'new', templateKey: 'software-change' })
    expect(conv.statusCode, conv.body).toBe(200)
    expect((await one(pm, b.requestId)).undoable).toBe(false)
    expect((await call(pm, 'POST', `/requests/${b.requestId}/unmerge`)).json()).toMatchObject({ reason: 'primary_decided' })
  })
})

describe('request triage phase C: co-requesters on work items (§12.3)', () => {
  it('every requester of a merged request follows the work item; only the requester accepts, the others may say it is not yet right', async () => {
    const p = await project()
    const a = await file(p, 'ขอเพิ่มช่องค่า eGFR', nurse)
    const b = await file(p, 'อยากเห็น eGFR', nurse2)
    expect((await call(pm, 'POST', '/requests/merge', { primaryId: a.requestId, otherIds: [b.requestId] })).statusCode).toBe(200)
    const conv = (await call(pm, 'POST', `/requests/${a.requestId}/convert`, { mode: 'new', templateKey: 'software-change' })).json() as { workItemId: string }
    const rows = await app.deps.db.select().from(workItemRequesters).where(eq(workItemRequesters.workItemId, conv.workItemId))
    expect(rows.map((r) => r.personId)).toEqual([nurse2.id])
    const detail = (await call(pm, 'GET', `/work-items/${conv.workItemId}`)).json() as WorkItemDetail
    expect(detail.requesterId).toBe(nurse.id)
    expect(detail.coRequesters.map((c) => c.name)).toEqual(['พยาบาลสอง'])
    // My requests: the co-requester follows it (the count of others, never their names).
    const list = (await call(nurse2, 'GET', '/me/requests')).json() as MyRequest[]
    expect(list.find((r) => r.workItemId === conv.workItemId)).toMatchObject({ coRequester: true, coRequesters: 1 })
    const own = (await call(nurse, 'GET', '/me/requests')).json() as MyRequest[]
    expect(own.find((r) => r.workItemId === conv.workItemId)).toMatchObject({ coRequester: false, coRequesters: 1 })
    const page = await call(nurse2, 'GET', `/me/requests/${conv.workItemId}`)
    expect(page.statusCode, page.body).toBe(200)
    expect((page.json() as MyRequestDetail).shared).toEqual([])
    // Someone else's work stays 404.
    expect((await call(nurse3, 'GET', `/me/requests/${conv.workItemId}`)).statusCode).toBe(404)
    // The co-requester's word reaches the PM as a note; the requester answers the delivery itself.
    expect((await call(nurse2, 'POST', `/me/requests/${conv.workItemId}/feedback`, { text: 'ยังไม่มีช่องที่ฉันต้องการ' })).statusCode).toBe(204)
    expect((await call(nurse, 'POST', `/me/requests/${conv.workItemId}/feedback`, { text: 'x' })).statusCode).toBe(404)
    expect((await told(pm.id)).some((t) => t.startsWith('ผู้ร่วมขอบอกว่างานยังไม่ตรง'))).toBe(true)
    const [fb] = await app.deps.db.select().from(events).where(and(eq(events.workItemId, conv.workItemId), eq(events.type, 'work_item.requester_feedback')))
    expect(fb?.reason).toBe('ยังไม่มีช่องที่ฉันต้องการ')
    // Cancelling the work tells the co-requester too.
    expect((await call(pm, 'POST', `/work-items/${conv.workItemId}/cancel`, { reason: 'ไม่ทำแล้ว' })).statusCode).toBe(200)
    expect(await told(nurse2.id)).toContain('คำขอของคุณถูกยกเลิก')
  })

  it('a request added to existing work brings its requesters along', async () => {
    const p = await project()
    const a = await file(p, 'งานหลัก', nurse)
    const { workItemId } = (await call(pm, 'POST', `/requests/${a.requestId}/convert`, { mode: 'new', templateKey: 'software-change' })).json() as { workItemId: string }
    const b = await file(p, 'เรื่องเดียวกัน', nurse2)
    expect((await call(pm, 'POST', `/requests/${b.requestId}/convert`, { mode: 'attach', workItemId })).statusCode).toBe(200)
    const rows = await app.deps.db.select({ personId: workItemRequesters.personId, from: workItemRequesters.fromRequestId }).from(workItemRequesters).where(eq(workItemRequesters.workItemId, workItemId))
    expect(rows).toEqual([{ personId: nurse2.id, from: b.requestId }])
  })
})

describe('request triage phase C: split and undo (§9.3)', () => {
  it('each part is a request with the parent\'s requesters and labels; undo merges the parts back while none is decided', async () => {
    const p = await project()
    const lab = await label(p, 'Lab')
    const r = await file(p, 'ขอสามเรื่อง', nurse)
    expect((await call(ba, 'PATCH', `/requests/${r.requestId}`, { labelIds: [lab.id] })).statusCode).toBe(200)
    expect((await call(dev, 'POST', `/requests/${r.requestId}/split`, { parts: [{ title: 'a' }, { title: 'b' }] })).statusCode).toBe(403)
    expect((await call(ba, 'POST', `/requests/${r.requestId}/split`, { parts: [{ title: 'a' }] })).statusCode).toBe(400)
    const res = await call(ba, 'POST', `/requests/${r.requestId}/split`, { parts: [{ title: 'เพิ่มช่อง', summary: 'ช่องใหม่' }, { title: 'แจ้งเตือน' }, { title: 'รายงาน' }] })
    expect(res.statusCode, res.body).toBe(200)
    const parent = res.json() as InboxRequest
    expect(parent.state).toBe('split')
    expect(parent.splitInto.map((c) => c.title)).toEqual(['เพิ่มช่อง', 'แจ้งเตือน', 'รายงาน'])
    expect(parent.undoable).toBe(true)
    const kid = await one(pm, parent.splitInto[0]!.id)
    expect(kid).toMatchObject({ state: 'new', splitFrom: { id: r.requestId }, labelIds: [lab.id], summary: 'ช่องใหม่' })
    expect(kid.requesters.map((x) => x.name)).toEqual(['พยาบาลหนึ่ง'])
    expect((await told(nurse.id)).some((t) => t.includes('ถูกแยกเป็น 3 เรื่อง'))).toBe(true)
    // A part someone joined meanwhile: that person stays with the request after the undo.
    await app.deps.db.insert(requestRequesters).values({ requestId: parent.splitInto[1]!.id, personId: nurse2.id, role: 'me_too' })
    const undo = await call(ba, 'POST', `/requests/${r.requestId}/unsplit`)
    expect(undo.statusCode, undo.body).toBe(200)
    expect((undo.json() as InboxRequest).state).toBe('triaging')
    expect((undo.json() as InboxRequest).requesters.map((x) => x.name)).toEqual(['พยาบาลหนึ่ง', 'พยาบาลสอง'])
    expect((await one(pm, parent.splitInto[0]!.id)).state).toBe('merged')
  })

  it('a split is not undone once a part became work', async () => {
    const p = await project()
    const r = await file(p, 'สองเรื่อง', nurse)
    const parent = (await call(pm, 'POST', `/requests/${r.requestId}/split`, { parts: [{ title: 'a' }, { title: 'b' }] })).json() as InboxRequest
    expect((await call(pm, 'POST', `/requests/${parent.splitInto[0]!.id}/convert`, { mode: 'new', templateKey: 'software-change' })).statusCode).toBe(200)
    expect((await one(pm, r.requestId)).undoable).toBe(false)
    expect((await call(pm, 'POST', `/requests/${r.requestId}/unsplit`)).json()).toMatchObject({ reason: 'part_decided' })
  })
})

describe('request triage phase C: convert many (§10, §9.4)', () => {
  it('one work item each, each with its own workflow; a request the caller may not convert is reported, the rest go on', async () => {
    const p = await project()
    const a = await file(p, 'หนึ่ง', nurse)
    const b = await file(p, 'สอง', nurse2)
    const res = await call(pm, 'POST', '/requests/convert-many', {
      mode: 'each',
      items: [
        { requestId: a.requestId, templateKey: 'software-change' },
        { requestId: b.requestId, templateKey: 'bug-fix', priority: 'high' },
        { requestId: '00000000-0000-4000-8000-000000000000', templateKey: 'bug-fix' },
      ],
    })
    expect(res.statusCode, res.body).toBe(200)
    const out = res.json() as RequestConvertedMany
    expect(out.results.map((r) => r.error)).toEqual([null, null, 'not_found'])
    expect(new Set(out.results.slice(0, 2).map((r) => r.workItemId)).size).toBe(2)
    expect((await one(pm, b.requestId)).state).toBe('converted')
    // A BA triages but does not convert.
    const c = await file(p, 'สาม', nurse3)
    const ba1 = (await call(ba, 'POST', '/requests/convert-many', { mode: 'each', items: [{ requestId: c.requestId, templateKey: 'bug-fix' }] })).json() as RequestConvertedMany
    expect(ba1.results[0]?.error).toBe('not_found')
  })

  it('one work item with a proposed phase per request, everyone a co-requester; a workflow with no phased step changes nothing', async () => {
    const p = await project()
    const a = await file(p, 'ระยะ 1: หน้าจอ', nurse)
    const b = await file(p, 'ระยะ 2: รายงาน', nurse2)
    const c = await file(p, 'ระยะ 3: แจ้งเตือน', nurse3)
    const ids = [a.requestId, b.requestId, c.requestId]
    const wrong = await call(pm, 'POST', '/requests/convert-many', { mode: 'phases', requestIds: ids, title: 'eGFR', templateKey: 'bug-fix' })
    expect(wrong.json()).toMatchObject({ reason: 'no_repeat_step' })
    expect((await one(pm, a.requestId)).state).toBe('new')
    const res = await call(pm, 'POST', '/requests/convert-many', { mode: 'phases', requestIds: ids, title: 'eGFR ครบชุด', templateKey: 'software-change' })
    expect(res.statusCode, res.body).toBe(200)
    const { workItemId } = res.json() as RequestConvertedMany
    expect(workItemId).toBeTruthy()
    for (const id of ids) expect((await one(pm, id)).workItem?.id).toBe(workItemId)
    const [plan] = await app.deps.db.select().from(phasePlans).where(eq(phasePlans.workItemId, workItemId!))
    expect(plan).toMatchObject({ state: 'proposed', source: 'person' })
    const phases = await app.deps.db.select().from(workItemPhases).where(eq(workItemPhases.workItemId, workItemId!)).orderBy(workItemPhases.position)
    expect(phases.map((x) => x.title)).toEqual(['ระยะ 1: หน้าจอ', 'ระยะ 2: รายงาน', 'ระยะ 3: แจ้งเตือน'])
    const cos = await app.deps.db.select({ id: workItemRequesters.personId }).from(workItemRequesters).where(eq(workItemRequesters.workItemId, workItemId!))
    expect(cos.map((x) => x.id).sort()).toEqual([nurse2.id, nurse3.id].sort())
  })
})

describe('request triage phase C: move, assign, start triage, bulk actions (§11)', () => {
  it('moves to another project the mover triages; its project labels stay behind; both timelines record it', async () => {
    const p = await project()
    const q = await project('ห้องยา', [[pm, ['PM']]])
    const elsewhere = await project('ไม่เกี่ยว', [[dev, ['DEV']]])
    const lab = await label(p, 'Lab')
    const r = await file(p, 'ย้ายฉัน', nurse)
    expect((await call(ba, 'PATCH', `/requests/${r.requestId}`, { labelIds: [lab.id] })).statusCode).toBe(200)
    // The BA triages but does not decide where it goes; the PM has no rights in the third project.
    expect((await call(ba, 'POST', `/requests/${r.requestId}/move`, { projectId: q })).statusCode).toBe(403)
    expect((await call(pm, 'POST', `/requests/${r.requestId}/move`, { projectId: elsewhere })).statusCode).toBe(404)
    expect((await call(pm, 'POST', `/requests/${r.requestId}/move`, { projectId: p })).json()).toMatchObject({ reason: 'already_there' })
    const res = await call(pm, 'POST', `/requests/${r.requestId}/move`, { projectId: q })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ projectId: q, labelIds: [] })
    const moved = await app.deps.db.select({ projectId: events.projectId }).from(events).where(and(eq(events.requestId, r.requestId), eq(events.type, 'request.moved')))
    expect(moved.map((m) => m.projectId).sort()).toEqual([p, q].sort())
    expect((await told(nurse.id)).some((t) => t.includes('ห้องยา'))).toBe(true)
    // The BA of the first project no longer reads it.
    expect((await call(ba, 'GET', `/requests/${r.requestId}`)).statusCode).toBe(404)
  })

  it('assigns a person who may triage it; a new request is then being triaged; start and back to triage', async () => {
    const p = await project()
    const r = await file(p, 'มอบหมาย', nurse)
    expect((await call(pm, 'POST', `/requests/${r.requestId}/assign`, { triagerId: dev.id })).json()).toMatchObject({ reason: 'not_triager' })
    const res = await call(pm, 'POST', `/requests/${r.requestId}/assign`, { triagerId: ba.id })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ state: 'triaging', triager: { id: ba.id } })
    expect((await told(ba.id)).some((t) => t.startsWith('คุณได้รับมอบหมายให้คัดแยกคำขอ'))).toBe(true)
    expect((await call(ba, 'POST', `/requests/${r.requestId}/ready`)).statusCode).toBe(200)
    expect((await call(ba, 'POST', `/requests/${r.requestId}/triage`)).json()).toMatchObject({ state: 'triaging' })
    expect((await call(ba, 'POST', `/requests/${r.requestId}/triage`)).statusCode).toBe(409)
    const triagers = (await call(dev, 'GET', `/projects/${p}/triagers`)).json() as { id: string }[]
    expect(triagers.map((t) => t.id).sort()).toEqual([pm.id, ba.id].sort())
  })

  it('a bulk action changes each request on its own and says which it could not', async () => {
    const p = await project()
    const other = await project('อีกโครงการ', [[dev, ['DEV']]])
    const lab = await label(p, 'Lab')
    const a = await file(p, 'หนึ่ง', nurse)
    const b = await file(p, 'สอง', nurse2)
    const x = await file(other, 'อื่น', nurse3)
    const res = await call(ba, 'POST', '/requests/bulk', { ids: [a.requestId, b.requestId, x.requestId], action: { kind: 'labels', add: [lab.id] } })
    expect(res.statusCode, res.body).toBe(200)
    expect((res.json() as RequestBulkResult).results.map((r) => [r.ok, r.error])).toEqual([[true, null], [true, null], [false, 'not_found']])
    expect((await one(pm, a.requestId)).labelIds).toEqual([lab.id])
    const levels = (await call(ba, 'POST', '/requests/bulk', { ids: [a.requestId, b.requestId], action: { kind: 'levels', impact: 3, urgency: 2 } })).json() as RequestBulkResult
    expect(levels.results.every((r) => r.ok)).toBe(true)
    expect((await one(pm, b.requestId)).priority).toBe('high')
    // Deciding is the PM's: a BA's bulk defer is refused per request.
    const until = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10)
    const baDefer = (await call(ba, 'POST', '/requests/bulk', { ids: [a.requestId], action: { kind: 'defer', until, reason: 'รอรุ่นหน้า' } })).json() as RequestBulkResult
    expect(baDefer.results[0]).toMatchObject({ ok: false, error: 'not_found' })
    const pmDefer = (await call(pm, 'POST', '/requests/bulk', { ids: [a.requestId, b.requestId], action: { kind: 'defer', until, reason: 'รอรุ่นหน้า' } })).json() as RequestBulkResult
    expect(pmDefer.results.every((r) => r.ok)).toBe(true)
    // One event per request.
    const evs = await app.deps.db.select({ requestId: events.requestId }).from(events).where(eq(events.type, 'request.state_changed'))
    expect(evs.filter((e) => e.requestId === a.requestId || e.requestId === b.requestId).length).toBeGreaterThanOrEqual(2)
    expect((await told(nurse2.id)).some((t) => t.startsWith('คำขอของคุณถูกเลื่อนไว้ถึง'))).toBe(true)
  })
})

describe('request triage phase C: the cross-project inbox and saved views (§4.2, §11)', () => {
  it('lists every inbox the caller reads, with what they may do per request; the shared space only for those who may read it', async () => {
    const p = await project()
    const q = await project('ห้องยา', [[dev, ['PM']], [ba, ['DEV']]])
    const shared = await ensureSharedSpace(app.deps.db)
    await syncSharedSpace(app.deps)
    await file(p, 'ในแล็บ', nurse)
    await file(q, 'ในห้องยา', nurse2)
    await app.deps.db.insert(requests).values({ projectId: null, title: 'ไม่มีโครงการ', source: 'chat' })
    const forBa = (await call(ba, 'GET', '/inbox')).json() as CrossInbox
    expect(forBa.requests.map((r) => r.title).sort()).toEqual(['ในห้องยา', 'ในแล็บ'].sort())
    expect(forBa.requests.find((r) => r.title === 'ในแล็บ')?.can).toEqual({ triage: true, decide: false })
    expect(forBa.requests.find((r) => r.title === 'ในห้องยา')?.can).toEqual({ triage: false, decide: false })
    expect(forBa.projects.some((x) => x.id === shared)).toBe(false)
    // A PM of a project reads the shared space's inbox (B1) and its unassigned requests.
    const forPm = (await call(pm, 'GET', '/inbox')).json() as CrossInbox
    expect(forPm.requests.map((r) => r.title)).toContain('ไม่มีโครงการ')
    expect(forPm.requests.map((r) => r.title)).not.toContain('ในห้องยา')
    expect(forPm.projects.find((x) => x.id === shared)).toMatchObject({ shared: true, canTriage: true })
    // Requesters (not staff) have no inbox.
    expect((await call(nurse, 'GET', '/inbox')).statusCode).toBe(403)
    expect((await call(outsider, 'GET', '/inbox')).json()).toMatchObject({ requests: [] })
  })

  it('a person keeps their views; a PM shares one with the project; others read it but do not change its filters', async () => {
    const p = await project()
    const filters = { state: 'open', layout: 'board', labelIds: [], sources: ['tester'] }
    const mine = await call(ba, 'POST', '/request-views', { name: 'ของฉัน', projectId: p, filters })
    expect(mine.statusCode, mine.body).toBe(201)
    expect((await call(ba, 'POST', '/request-views', { name: 'แชร์', projectId: p, shared: true, filters })).statusCode).toBe(403)
    expect((await call(ba, 'POST', '/request-views', { name: 'ทั้งหมด', projectId: null, shared: true, filters })).statusCode).toBe(403)
    const shared = await call(pm, 'POST', '/request-views', { name: 'Tester สัปดาห์นี้', projectId: p, shared: true, filters })
    expect(shared.statusCode, shared.body).toBe(201)
    const cross = await call(ba, 'POST', '/request-views', { name: 'ข้ามโครงการ', projectId: null, filters: { layout: 'list' } })
    expect(cross.statusCode).toBe(201)
    const forDev = (await call(dev, 'GET', `/request-views?projectId=${p}`)).json() as SavedView[]
    expect(forDev.map((v) => [v.name, v.mine])).toEqual([['Tester สัปดาห์นี้', false]])
    expect(forDev[0]?.filters).toMatchObject({ layout: 'board', sources: ['tester'] })
    const forBa = (await call(ba, 'GET', `/request-views?projectId=${p}`)).json() as SavedView[]
    expect(forBa.map((v) => v.name).sort()).toEqual(['Tester สัปดาห์นี้', 'ของฉัน'].sort())
    expect(((await call(ba, 'GET', '/request-views')).json() as SavedView[]).map((v) => v.name)).toEqual(['ข้ามโครงการ'])
    const sid = (shared.json() as SavedView).id
    expect((await call(dev, 'PATCH', `/request-views/${sid}`, { name: 'x' })).statusCode).toBe(403)
    expect((await call(ba, 'DELETE', `/request-views/${sid}`)).statusCode).toBe(403)
    expect((await call(outsider, 'GET', `/request-views?projectId=${p}`)).statusCode).toBe(404)
    expect((await call(pm, 'PATCH', `/request-views/${sid}`, { shared: false })).json()).toMatchObject({ shared: false })
    expect((await call(dev, 'GET', `/request-views?projectId=${p}`)).json()).toEqual([])
  })
})

describe('request triage phase C: the AI\'s merge and split drafts', () => {
  it('drafts a consolidated summary and the parts; never in a "do not send to AI" project', async () => {
    const p = await project()
    const a = await file(p, 'ขอ eGFR', nurse)
    const b = await file(p, 'ขอแจ้งเตือน eGFR', nurse2)
    draftAnswer = { title: 'eGFR ในรายงานและแจ้งเตือน', summary: `R-${b.number} ขอแจ้งเตือนก่อนสั่งยาเพิ่ม` }
    const m = await call(ba, 'POST', '/requests/merge/draft', { primaryId: a.requestId, otherIds: [b.requestId] })
    expect(m.statusCode, m.body).toBe(200)
    expect(m.json()).toEqual(draftAnswer)
    expect((await call(dev, 'POST', '/requests/merge/draft', { primaryId: a.requestId, otherIds: [b.requestId] })).statusCode).toBe(403)
    draftAnswer = { parts: [{ title: 'ช่อง eGFR', summary: 'x' }, { title: 'แจ้งเตือน', summary: 'y' }] }
    const s = await call(ba, 'POST', `/requests/${a.requestId}/split/draft`)
    expect(s.statusCode, s.body).toBe(200)
    expect((s.json() as { parts: unknown[] }).parts).toHaveLength(2)
    const calls = draftCalls
    await app.deps.db.update(projects).set({ noAi: true }).where(eq(projects.id, p))
    expect((await call(ba, 'POST', `/requests/${a.requestId}/split/draft`)).json()).toMatchObject({ reason: 'no_ai' })
    expect(draftCalls).toBe(calls)
  })
})
