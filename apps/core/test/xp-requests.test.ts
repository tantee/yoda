import type { FastifyInstance } from 'fastify'
import { XP_PENDING_DRAFTS_MAX } from '@yoda/shared'
import type { InboxRequest, RequestInbox, WorkItemDetail, XpDependencyView, XpPanels, XpRequestSent } from '@yoda/shared'
import { and, eq, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  conversations,
  crossDependencies,
  events,
  mergeRequests,
  messages,
  notifications,
  projectMembers,
  projectRepos,
  projects,
  projectSurfaces,
  releaseItems,
  releases,
  requests,
  workItemPhases,
  workItems,
} from '../src/db/schema.js'
import { standDown } from '../src/coordinator/act.js'
import { isWaitingOnProject } from '../src/coordinator/hold.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { createProposal, pendingForDecider } from '../src/proposals/service.js'
import { checkProviderDependencies, dailyDependencies } from '../src/relations/xp.js'
import { relationTools } from '../src/secretary/relation-tools.js'
import { runWork } from '../src/work/context.js'
import { makeProject } from './defect-fixtures.js'
import { resetDb, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

/**
 * Work across projects phase B (1.108.0, docs/design/2026-12-19-cross-project.md §5, §6, §10.2–10.4): requests to
 * another project, waits on it (four conditions), holds and resume, the delivered card, reminders and the cycle check.
 */
let app: FastifyInstance
let admin: Who
let aPm: Who
let aDev: Who
let aQc: Who
let bPm: Who
let outsider: Who
let A: string
let B: string

const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })
const db = () => testDb()

const BASE = {
  title: 'เพิ่ม prop disabledDates ใน FormDate',
  summary: 'ต้องการปิดวันที่เลือกไม่ได้',
  reason: 'หน้านัดหมายต้องห้ามเลือกวันหยุด',
  acceptance: 'เลือกวันหยุดไม่ได้',
  interface: [{ kind: 'component_prop', name: 'disabledDates', detail: 'Date[]' }],
}

async function send(who: Who, to: string, body: Record<string, unknown> = {}): Promise<XpRequestSent> {
  const res = await call(who, 'POST', `/projects/${to}/xp-requests`, { fromProjectId: A, ...BASE, ...body })
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

async function item(projectId: string, title = 'หน้านัดหมาย', who: Who = aPm): Promise<string> {
  const res = await call(who, 'POST', `/projects/${projectId}/work-items`, { title, templateKey: 'software-change' })
  expect(res.statusCode, res.body).toBe(201)
  return (res.json() as WorkItemDetail).id
}

async function phase(itemId: string, title = 'เฟส 2 หน้าจอ', state = 'planned'): Promise<string> {
  const [p] = await (await db()).insert(workItemPhases).values({ workItemId: itemId, position: 2, title, state }).returning({ id: workItemPhases.id })
  return p!.id
}

const phaseRow = async (id: string) => (await (await db()).select().from(workItemPhases).where(eq(workItemPhases.id, id)))[0]!
const depRow = async (id: string) => (await (await db()).select().from(crossDependencies).where(eq(crossDependencies.id, id)))[0]!
const view = async (who: Who, id: string): Promise<XpDependencyView> => {
  const res = await call(who, 'GET', `/xp-dependencies/${id}`)
  expect(res.statusCode, res.body).toBe(200)
  return res.json()
}
const panels = async (who: Who, projectId: string): Promise<XpPanels> => {
  const res = await call(who, 'GET', `/projects/${projectId}/xp-requests`)
  expect(res.statusCode, res.body).toBe(200)
  return res.json()
}
const inboxOf = async (who: Who, projectId: string): Promise<RequestInbox> => (await call(who, 'GET', `/projects/${projectId}/requests?state=all`)).json()
const notesOf = async (who: Who) => (await db()).select().from(notifications).where(eq(notifications.personId, who.id))
/** The check run directly, after any check a B event queued has finished (review N2: the two raced). */
/** Raw query rows, whichever shape the driver returns. */
const rowsOf = <T>(r: unknown): T[] => ((r as { rows?: T[] }).rows ?? (r as T[]))
const check = async () => {
  await InlineJobQueue.drainAll()
  return checkProviderDependencies(app.deps, B)
}

/** B makes the request into a new work item (its PM), returns the item id. */
async function convert(requestId: string): Promise<string> {
  const res = await call(bPm, 'POST', `/requests/${requestId}/convert`, { mode: 'new', templateKey: 'software-change' })
  expect(res.statusCode, res.body).toBe(200)
  return res.json().workItemId as string
}

describe('work across projects: requests and waits (phase B)', { timeout: 60_000 }, () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    app = await makeApp()
    admin = await login(app, 'boss')
    aPm = await login(app, 'a-pm', { staff: true, name: 'A PM' })
    aDev = await login(app, 'a-dev', { staff: true, name: 'A Dev' })
    aQc = await login(app, 'a-qc', { staff: true, name: 'A QC' })
    bPm = await login(app, 'b-pm', { staff: true, name: 'B PM' })
    outsider = await login(app, 'outsider', { staff: true })
    A = await makeProject(app, admin, 'his-portal', [[aPm, ['PM']], [aDev, ['DEV']], [aQc, ['QC']]])
    B = await makeProject(app, admin, 'nuxt-commons', [[bPm, ['PM']]])
  })
  afterEach(async () => {
    await app.close()
  })

  it('sends a request into the other project inbox as source project, with its reason, acceptance and interface', async () => {
    const sent = await send(aQc, B, { neededBy: '2027-01-15' })
    expect(sent.dependencyId).toBeNull()
    const inbox = await inboxOf(bPm, B)
    const r = inbox.requests.find((x) => x.id === sent.requestId) as InboxRequest
    expect(r.source).toBe('project')
    expect(r.summary).toContain('หน้านัดหมายต้องห้ามเลือกวันหยุด')
    expect(r.summary).toContain('disabledDates')
    expect(r.crossProject).toMatchObject({ fromProject: { id: A, name: 'his-portal' }, reason: BASE.reason, neededBy: '2027-01-15', condition: 'done', blocks: [] })
    // B's PM hears of it; A's panel lists it as outgoing, B's as incoming.
    expect((await notesOf(bPm)).some((n) => n.title.includes(`R-${sent.number}`))).toBe(true)
    const out = await panels(aQc, A)
    expect(out.outgoing).toEqual([expect.objectContaining({ requestId: sent.requestId, toProject: { id: B, name: 'nuxt-commons' }, state: 'received', canAnswer: true })])
    const inc = await panels(bPm, B)
    expect(inc.incoming).toEqual([expect.objectContaining({ requestId: sent.requestId, fromProject: { id: A, name: 'his-portal' }, waitingProjects: 0 })])
    // Not a member of B: no panel there.
    expect((await call(aQc, 'GET', `/projects/${B}/xp-requests`)).statusCode).toBe(404)
    const [ev] = await (await db()).select().from(events).where(and(eq(events.projectId, A), eq(events.type, 'xp_request.sent')))
    expect(ev?.payload).toMatchObject({ requestId: sent.requestId, toProjectId: B })
  })

  it('refuses sends that are not allowed: not a member of A, the same project, an unlisted B, a block by a QC, over 50 a day', async () => {
    expect((await call(outsider, 'POST', `/projects/${B}/xp-requests`, { fromProjectId: A, ...BASE })).statusCode).toBe(404)
    expect((await call(aPm, 'POST', `/projects/${A}/xp-requests`, { fromProjectId: A, ...BASE })).json()).toMatchObject({ reason: 'same_project' })
    expect((await call(aPm, 'POST', `/projects/${B}/xp-requests`, { fromProjectId: A, ...BASE, reason: '' })).statusCode).toBe(400)
    const x = await item(A)
    expect((await call(aQc, 'POST', `/projects/${B}/xp-requests`, { fromProjectId: A, ...BASE, blocks: { workItemId: x } })).statusCode).toBe(403)
    // An item of another project is never A's to block.
    const other = await item(B, 'งานของ B', bPm)
    expect((await call(aPm, 'POST', `/projects/${B}/xp-requests`, { fromProjectId: A, ...BASE, blocks: { workItemId: other } })).statusCode).toBe(422)

    await (await db()).insert(projectSurfaces).values({ projectId: B, unlisted: true }).onConflictDoUpdate({ target: projectSurfaces.projectId, set: { unlisted: true } })
    expect((await call(aPm, 'POST', `/projects/${B}/xp-requests`, { fromProjectId: A, ...BASE })).statusCode).toBe(404)
    await (await db()).update(projectSurfaces).set({ unlisted: false }).where(eq(projectSurfaces.projectId, B))

    await (await db()).insert(requests).values(
      Array.from({ length: 50 }, (_, i) => ({ projectId: B, title: `r${i}`, summary: '', source: 'project', sourceRef: { fromProjectId: A }, state: 'new' })),
    )
    const limited = await call(aPm, 'POST', `/projects/${B}/xp-requests`, { fromProjectId: A, ...BASE })
    expect(limited.statusCode).toBe(429)
    expect(limited.json()).toMatchObject({ error: 'rate_limited' })
  })

  it('a phase waits on the other project: held, not released by a planner, met when B finishes (done), resumed by hand with the coordinator off', async () => {
    const x = await item(A)
    const ph = await phase(x)
    const sent = await send(aDev, B, { blocks: { workItemId: x, phaseId: ph } })
    expect(sent.dependencyId).toBeTruthy()
    expect(await phaseRow(ph)).toMatchObject({ holdReason: 'waiting_on_project' })
    // A planner cannot resume it by hand (review N1: the real route).
    const byHand = await call(aPm, 'POST', `/work-items/${x}/coordinator/phases/${ph}/resume`, {})
    expect(byHand.statusCode, byHand.body).toBe(409)
    expect(byHand.json()).toMatchObject({ error: 'invalid_state', reason: 'waiting_on_project' })
    const before = await view(aPm, sent.dependencyId!)
    expect(before).toMatchObject({ state: 'waiting', condition: 'done', waiting: { workItemId: x, phaseId: ph, phaseTitle: 'เฟส 2 หน้าจอ' }, provider: { projectId: B }, request: { state: 'received' }, canAct: true })
    // B's inbox shows what it blocks.
    const r = (await inboxOf(bPm, B)).requests.find((q) => q.id === sent.requestId)!
    expect(r.crossProject?.blocks).toEqual([expect.objectContaining({ title: 'หน้านัดหมาย' })])

    const y = await convert(sent.requestId)
    expect(await check()).toBe(0)
    const work = await view(aPm, sent.dependencyId!)
    expect(work.request.state).toBe('started')
    expect(work.providerWork).toMatchObject({ state: 'active' })

    await (await db()).update(workItems).set({ state: 'done' }).where(eq(workItems.id, y))
    expect(await check()).toBe(1)
    const met = await view(aPm, sent.dependencyId!)
    expect(met).toMatchObject({ state: 'met', held: true, delivered: { version: null } })
    // The coordinator is off: the hold stays until A resumes the phase.
    expect((await phaseRow(ph)).holdReason).toBe('waiting_on_project')
    expect((await notesOf(aDev)).some((n) => n.title.includes('ส่งมอบตามคำขอ'))).toBe(true)
    // The delivered card in the sender's personal chat.
    const cards = await (await db())
      .select({ actions: messages.actions })
      .from(messages)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .where(eq(conversations.ownerId, aDev.id))
    expect(cards.flatMap((m) => m.actions ?? [])).toContainEqual({ type: 'xp_delivered', dependencyId: sent.dependencyId })

    expect((await call(aQc, 'POST', `/xp-dependencies/${sent.dependencyId}/resume`)).statusCode).toBe(403)
    const resumed = await call(aPm, 'POST', `/xp-dependencies/${sent.dependencyId}/resume`)
    expect(resumed.statusCode, resumed.body).toBe(200)
    expect((await phaseRow(ph)).holdAt).toBeNull()
    expect(resumed.json()).toMatchObject({ held: false })
    expect((await call(aPm, 'POST', `/xp-dependencies/${sent.dependencyId}/resume`)).statusCode).toBe(409)
  })

  it('B events queue the check (no manual run); the coordinator standing down keeps a hold for another project', async () => {
    const x = await item(A)
    const ph = await phase(x)
    const keepHeld = await phase(x, 'เฟส 3 รอคำตอบ')
    await (await db()).update(workItemPhases).set({ holdAt: new Date(), holdReason: 'question' }).where(eq(workItemPhases.id, keepHeld))
    const sent = await send(aPm, B, { blocks: { workItemId: x, phaseId: ph } })
    expect(await standDown(app.deps as never, x, async () => false)).toBe(true)
    expect(await phaseRow(ph)).toMatchObject({ holdReason: 'waiting_on_project' })
    expect((await phaseRow(keepHeld)).holdAt).toBeNull()
    expect((await call(bPm, 'POST', `/requests/${sent.requestId}/reject`, { reason: 'ไม่อยู่ในแผน' })).statusCode).toBe(200)
    await InlineJobQueue.drainAll()
    expect(await depRow(sent.dependencyId!)).toMatchObject({ state: 'blocked', blockedReason: 'ไม่อยู่ในแผน' })
    // Blocked still holds; A sends again (ส่งคำขอใหม่): the blocked wait is replaced by the new one.
    const again = await send(aPm, B, { blocks: { workItemId: x, phaseId: ph }, title: 'ขอใหม่ แบบย่อ' })
    expect((await depRow(sent.dependencyId!)).state).toBe('dropped')
    expect((await depRow(again.dependencyId!)).state).toBe('waiting')
    expect(await phaseRow(ph)).toMatchObject({ holdReason: 'waiting_on_project' })
  })

  it('merged: met once the work item merge requests merged and none is open', async () => {
    const x = await item(A)
    const sent = await send(aPm, B, { blocks: { workItemId: x }, condition: 'merged' })
    expect(await isWaitingOnProject(await db(), { id: x, parentId: null })).toBe(true)
    const y = await convert(sent.requestId)
    const [repo] = await (await db()).insert(projectRepos).values({ projectId: B, externalId: 77, pathWithNamespace: 'lib/nuxt-commons', webUrl: 'https://git.example.test/lib/nuxt-commons', defaultBranch: 'main' }).returning({ id: projectRepos.id })
    const mr = { repoId: repo!.id, workItemId: y, title: 'feat', url: 'https://git.example.test/mr', sourceBranch: 'feat' }
    await (await db()).insert(mergeRequests).values([{ ...mr, mrIid: 1, state: 'merged' }, { ...mr, mrIid: 2, state: 'opened' }] as never)
    expect(await check()).toBe(0)
    await (await db()).update(mergeRequests).set({ state: 'closed' }).where(eq(mergeRequests.mrIid, 2))
    expect(await check()).toBe(1)
    expect((await depRow(sent.dependencyId!)).state).toBe('met')
    expect(await isWaitingOnProject(await db(), { id: x, parentId: null })).toBe(false)
  })

  it('released: met by the first released B release that carries the work and meets the range; its notes on the card', async () => {
    const x = await item(A)
    const sent = await send(aPm, B, { blocks: { workItemId: x }, condition: 'released', versionRange: '>=2.4' })
    expect((await depRow(sent.dependencyId!)).versionRange).toBe('>= 2.4')
    const y = await convert(sent.requestId)
    const d = await db()
    const [old] = await d.insert(releases).values({ projectId: B, version: '2.3.1', state: 'released' }).returning({ id: releases.id })
    await d.insert(releaseItems).values({ releaseId: old!.id, workItemId: y })
    expect(await check()).toBe(0)
    const [next] = await d.insert(releases).values({ projectId: B, version: '2.4.0', state: 'testing', targetDate: '2027-01-10', changelogTh: 'เพิ่ม disabledDates' }).returning({ id: releases.id })
    await d.insert(releaseItems).values({ releaseId: next!.id, workItemId: y })
    expect((await view(aPm, sent.dependencyId!)).providerWork?.targetRelease).toMatchObject({ version: '2.4.0', targetDate: '2027-01-10' })
    expect(await check()).toBe(0)
    await d.update(releases).set({ state: 'released' }).where(eq(releases.id, next!.id))
    expect(await check()).toBe(1)
    expect(await view(aPm, sent.dependencyId!)).toMatchObject({ state: 'met', delivered: { version: '2.4.0', notes: 'เพิ่ม disabledDates' } })
    expect((await depRow(sent.dependencyId!)).metReleaseId).toBe(next!.id)
  })

  it('deployed: never met by itself; A marks it met with a reason, which releases the hold', async () => {
    const x = await item(A)
    const ph = await phase(x)
    const sent = await send(aPm, B, { blocks: { workItemId: x, phaseId: ph }, condition: 'deployed' })
    const y = await convert(sent.requestId)
    await (await db()).update(workItems).set({ state: 'done' }).where(eq(workItems.id, y))
    expect(await check()).toBe(0)
    expect((await call(aPm, 'POST', `/xp-dependencies/${sent.dependencyId}/met`, { reason: '' })).statusCode).toBe(400)
    const met = await call(aDev, 'POST', `/xp-dependencies/${sent.dependencyId}/met`, { reason: 'ขึ้นเครื่องทดสอบแล้ว' })
    expect(met.statusCode, met.body).toBe(200)
    expect(met.json()).toMatchObject({ state: 'met', metReason: 'ขึ้นเครื่องทดสอบแล้ว', metByName: 'A Dev' })
    expect((await phaseRow(ph)).holdAt).toBeNull()
  })

  it('B rejects (already in a version): the wait is blocked with that version; reopened, it waits again', async () => {
    const x = await item(A)
    const sent = await send(aPm, B, { blocks: { workItemId: x } })
    const rej = await call(bPm, 'POST', `/requests/${sent.requestId}/reject`, { reason: 'มีแล้ว', availableIn: '2.3.0' })
    expect(rej.statusCode, rej.body).toBe(200)
    await check()
    expect(await depRow(sent.dependencyId!)).toMatchObject({ state: 'blocked', availableIn: '2.3.0' })
    expect(await view(aPm, sent.dependencyId!)).toMatchObject({ state: 'blocked', request: { state: 'rejected', reason: 'มีแล้ว', availableIn: '2.3.0' } })
    expect((await notesOf(aPm)).some((n) => n.title.includes('ไม่ดำเนินการ') && n.body.includes('2.3.0'))).toBe(true)
    expect((await call(bPm, 'POST', `/requests/${sent.requestId}/reopen`)).statusCode).toBe(200)
    await check()
    expect((await depRow(sent.dependencyId!)).state).toBe('waiting')
  })

  it('B asks back: any PM, SA or DEV of A answers for it, A is told once; others may not', async () => {
    const sent = await send(aQc, B)
    expect((await call(bPm, 'POST', `/requests/${sent.requestId}/ask`, { question: 'ต้องรองรับช่วงวันที่ไหม' })).statusCode).toBe(200)
    const out = await panels(aPm, A)
    expect(out.outgoing[0]).toMatchObject({ state: 'needs_info', question: 'ต้องรองรับช่วงวันที่ไหม', canAnswer: true })
    expect((await call(outsider, 'POST', `/xp-requests/${sent.requestId}/answer`, { text: 'ใช่' })).statusCode).toBe(404)
    const ans = await call(aDev, 'POST', `/xp-requests/${sent.requestId}/answer`, { text: 'รองรับช่วงด้วย' })
    expect(ans.statusCode, ans.body).toBe(204)
    const [r] = await (await db()).select().from(requests).where(eq(requests.id, sent.requestId))
    expect(r?.state).toBe('triaging')
  })

  it('refuses a circle: at send, and when B attaches the request to work that waits on A', async () => {
    // X (A) waits on B; B makes it Y; Y may not then wait on A.
    const x = await item(A)
    const s1 = await send(aPm, B, { blocks: { workItemId: x } })
    const y = await convert(s1.requestId)
    const back = await call(bPm, 'POST', `/projects/${A}/xp-requests`, { fromProjectId: B, ...BASE, blocks: { workItemId: y } })
    expect(back.statusCode).toBe(409)
    expect(back.json()).toMatchObject({ reason: 'dependency_cycle', items: ['งานของ B', 'หน้านัดหมาย'].map(() => expect.any(String)) })

    // Z (B) waits on A (R2) and W (A) waits on B (R3), both still in the inboxes. A attaches R2 to W: then B attaching
    // R3 to Z closes the circle. (Sending R3 after A attached R2 is refused at the send already.)
    const z = await item(B, 'งานของ B 2', bPm)
    const r2 = (await call(bPm, 'POST', `/projects/${A}/xp-requests`, { fromProjectId: B, ...BASE, blocks: { workItemId: z } })).json() as XpRequestSent
    const w = await item(A, 'งาน W')
    const r3 = await send(aPm, B, { blocks: { workItemId: w }, title: 'อีกเรื่อง' })
    expect((await call(aPm, 'POST', `/requests/${r2.requestId}/convert`, { mode: 'attach', workItemId: w })).statusCode).toBe(200)
    expect((await call(aPm, 'POST', `/projects/${B}/xp-requests`, { fromProjectId: A, ...BASE, blocks: { workItemId: w } })).json()).toMatchObject({ reason: 'dependency_cycle' })
    const attach = await call(bPm, 'POST', `/requests/${r3.requestId}/convert`, { mode: 'attach', workItemId: z })
    expect(attach.statusCode).toBe(409)
    expect(attach.json()).toMatchObject({ error: 'invalid_state', reason: 'dependency_cycle', items: ['งาน W', 'งานของ B 2'] })
  })

  it('A stops waiting (and withdraws), or cancels the waiting work: the wait is dropped and the hold goes', async () => {
    const x = await item(A)
    const ph = await phase(x)
    const sent = await send(aPm, B, { blocks: { workItemId: x, phaseId: ph } })
    const drop = await call(aPm, 'POST', `/xp-dependencies/${sent.dependencyId}/drop`, { reason: 'ทำเอง', withdraw: true })
    expect(drop.statusCode, drop.body).toBe(200)
    expect(drop.json()).toMatchObject({ state: 'dropped' })
    expect((await phaseRow(ph)).holdAt).toBeNull()
    const [r] = await (await db()).select().from(requests).where(eq(requests.id, sent.requestId))
    expect(r?.state).toBe('withdrawn')

    const x2 = await item(A, 'งานที่สอง')
    const s2 = await send(aDev, B, { blocks: { workItemId: x2 } })
    expect((await call(aPm, 'POST', `/work-items/${x2}/cancel`, { reason: 'ไม่ทำแล้ว' })).statusCode).toBe(200)
    expect((await depRow(s2.dependencyId!)).state).toBe('dropped')
    expect((await notesOf(aDev)).some((n) => n.title.includes('ถอนคำขอ'))).toBe(true)
    // B sees the requester no longer needs it.
    const inc = await panels(bPm, B)
    expect(inc.incoming.find((i) => i.requestId === s2.requestId)).toMatchObject({ noLongerNeeded: true })
  })

  it('reminders: a needed-by date passed is told to both PMs once; a B plan later than it is told once', async () => {
    const x = await item(A)
    const sent = await send(aDev, B, { blocks: { workItemId: x }, neededBy: '2026-01-05', condition: 'released' })
    await dailyDependencies(app.deps)
    await dailyDependencies(app.deps)
    const lateA = (await notesOf(aPm)).filter((n) => n.title.includes('เลยวันที่ต้องการ'))
    const lateB = (await notesOf(bPm)).filter((n) => n.title.includes('เลยวันที่ต้องการ'))
    expect(lateA).toHaveLength(1)
    expect(lateB).toHaveLength(1)
    const late = await (await db()).select().from(events).where(eq(events.type, 'dependency.late'))
    expect(late.map((e) => e.projectId).sort()).toEqual([A, B].sort())
    expect((await view(aPm, sent.dependencyId!)).late).toBe(true)

    const y = await convert(sent.requestId)
    const [rel] = await (await db()).insert(releases).values({ projectId: B, version: '3.0.0', targetDate: '2026-03-01' }).returning({ id: releases.id })
    await (await db()).insert(releaseItems).values({ releaseId: rel!.id, workItemId: y })
    await check()
    await check()
    expect((await notesOf(bPm)).filter((n) => n.title.includes('วางแผนไว้'))).toHaveLength(1)
  })

  it('the chat drafts a send card; ส่งคำขอ sends it as the person pressing it', async () => {
    const x = await item(A)
    const pending: Parameters<typeof relationTools>[2] extends infer O ? NonNullable<O extends { pending?: infer P } ? P : never> : never = []
    const me = { id: aDev.id, username: 'a-dev', displayName: 'A Dev', email: null, isStaff: true, isAdmin: false }
    const tools = relationTools(await db(), me as never, { pending, guarded: (fn) => fn, refuse: (m) => new Error(m) })
    const exec = tools.propose_xp_request!.execute as (i: unknown) => Promise<{ status: string }>
    const out = await exec({ fromProjectId: A, toProjectId: B, ...BASE, blocksWorkItemId: x, workingText: 'Add disabledDates' })
    expect(out.status).toBe('prepared')
    expect(await (await db()).select().from(requests).where(eq(requests.projectId, B))).toHaveLength(0)
    const card = await runWork(app.deps, { id: aDev.id, kind: 'person' }, (ctx) => pending[0]!(ctx))
    const proposalId = (card as { proposalId: string }).proposalId
    const res = await call(aDev, 'POST', `/proposals/${proposalId}/decide`, { decision: 'accept' })
    expect(res.statusCode, res.body).toBe(200)
    const [r] = await (await db()).select().from(requests).where(eq(requests.projectId, B))
    expect(r).toMatchObject({ source: 'project', title: BASE.title })
    expect(r?.crossProject?.workingText).toBe('Add disabledDates')
    const [dep] = await (await db()).select().from(crossDependencies).where(eq(crossDependencies.requestId, r!.id))
    expect(dep).toMatchObject({ waitingWorkItemId: x, createdBy: aDev.id })
    // A QC may not draft a wait (the card would not be theirs to send).
    const qcTools = relationTools(await db(), { ...me, id: aQc.id } as never, { pending: [], guarded: (fn) => fn, refuse: (m) => new Error(m) })
    await expect((qcTools.propose_xp_request!.execute as (i: unknown) => Promise<unknown>)({ fromProjectId: A, toProjectId: B, ...BASE, blocksWorkItemId: x, workingText: '' })).rejects.toThrow(/PM, SA or DEV/)
    // The form's send settles a card too (แก้ไข, then ส่ง).
    const p2 = await runWork(app.deps, { id: aPm.id, kind: 'person' }, (ctx) =>
      createProposal(ctx, { projectId: A, workItemId: null, kind: 'xp_request', summary: 't', reason: 'r', payload: { fromProjectId: A, toProjectId: B, toProjectName: 'nuxt-commons', ...BASE }, onBehalfOf: aPm.id }),
    )
    await send(aPm, B, { proposalId: p2, title: 'แก้ชื่อแล้ว' })
    const [settled] = await (await db()).execute(sql`select state from proposals where id = ${p2}`).then((r) => (r as unknown as { rows: { state: string }[] }).rows ?? r)
    expect(settled).toMatchObject({ state: 'accepted' })
    void projects
  })

  /* ---------- security review of PR #216 ---------- */

  const draftCard = async (who: Who, extra: Record<string, unknown> = {}) => {
    const pending: Parameters<typeof relationTools>[2] extends infer O ? NonNullable<O extends { pending?: infer P } ? P : never> : never = []
    const me = { id: who.id, username: 'x', displayName: 'x', email: null, isStaff: true, isAdmin: false }
    const tools = relationTools(await db(), me as never, { pending, guarded: (fn) => fn, refuse: (m) => new Error(m) })
    const out = await (tools.propose_xp_request!.execute as (i: unknown) => Promise<{ status: string }>)({ fromProjectId: A, toProjectId: B, ...BASE, workingText: '', ...extra })
    expect(out.status).toBe('prepared')
    const card = await runWork(app.deps, { id: who.id, kind: 'person' }, (ctx) => pending[0]!(ctx))
    return (card as { proposalId: string }).proposalId
  }

  it('M1: a send card is its drafter\'s own: A\'s PMs are not told, do not see it, cannot send it; admins only reject; drafts are capped', async () => {
    const id = await draftCard(aDev)
    // No proposal notification for A's PMs, and not on their to-do.
    expect((await notesOf(aPm)).filter((n) => n.kind === 'proposal_pending')).toHaveLength(0)
    const pmMe = { id: aPm.id, username: 'a-pm', displayName: 'A PM', email: null, isStaff: true, isAdmin: false }
    expect((await pendingForDecider(await db(), pmMe as never)).map((p) => p.id)).not.toContain(id)
    const devMe = { ...pmMe, id: aDev.id }
    expect((await pendingForDecider(await db(), devMe as never)).map((p) => p.id)).toContain(id)
    // Not in the project's proposal list for a PM (B's name stays with the drafter).
    const listed = await call(aPm, 'GET', `/proposals?projectId=${A}`)
    expect(listed.statusCode, listed.body).toBe(200)
    expect((listed.json() as { id: string }[]).map((p) => p.id)).not.toContain(id)
    // A PM cannot send it, nor settle it through the form.
    expect((await call(aPm, 'POST', `/proposals/${id}/decide`, { decision: 'accept' })).statusCode).toBe(403)
    expect((await call(aPm, 'POST', `/projects/${B}/xp-requests`, { fromProjectId: A, ...BASE, proposalId: id })).statusCode).toBe(404)
    expect(await (await db()).select().from(requests).where(eq(requests.projectId, B))).toHaveLength(0)
    // An administrator never sends it as someone else, but may reject a stale one.
    expect((await call(admin, 'POST', `/proposals/${id}/decide`, { decision: 'accept' })).statusCode).toBe(403)
    expect((await call(admin, 'POST', `/proposals/${id}/decide`, { decision: 'reject' })).statusCode).toBe(200)
    // At most XP_PENDING_DRAFTS_MAX unsent cards per person.
    for (let i = 0; i < XP_PENDING_DRAFTS_MAX; i++) await draftCard(aDev)
    await expect(draftCard(aDev)).rejects.toThrow(/unsent send cards/)
  })

  it('M2: a wait never replaces or lifts a planner\'s own hold; lifting that hold falls back to the wait while it is open', async () => {
    await (await db()).update(projects).set({ coordinator: { enabled: true, capUsd: null, capRunnerMinutes: null } }).where(eq(projects.id, A))
    const x = await item(A)
    const ph = await phase(x)
    const held = await call(aPm, 'POST', `/work-items/${x}/coordinator/phases/${ph}/hold`, { reason: 'รอลูกค้าอนุมัติ' })
    expect(held.statusCode, held.body).toBe(200)
    const sent = await send(aPm, B, { blocks: { workItemId: x, phaseId: ph } })
    expect(await phaseRow(ph)).toMatchObject({ holdReason: 'รอลูกค้าอนุมัติ', holdBy: aPm.id })
    // The planner lifts their hold: the phase is held for the wait instead (it still waits).
    expect((await call(aPm, 'POST', `/work-items/${x}/coordinator/phases/${ph}/resume`, {})).statusCode).toBe(200)
    expect(await phaseRow(ph)).toMatchObject({ holdReason: 'waiting_on_project' })
    // A planner's hold goes on top of the wait again.
    expect((await call(aPm, 'POST', `/work-items/${x}/coordinator/phases/${ph}/hold`, { reason: 'รอลูกค้าอนุมัติ' })).statusCode).toBe(200)
    expect(await phaseRow(ph)).toMatchObject({ holdReason: 'รอลูกค้าอนุมัติ' })
    // B delivers with A's coordinator on: the wait is met, the planner's hold stays.
    const y = await convert(sent.requestId)
    await (await db()).update(workItems).set({ state: 'done' }).where(eq(workItems.id, y))
    await check()
    expect((await depRow(sent.dependencyId!)).state).toBe('met')
    expect(await phaseRow(ph)).toMatchObject({ holdReason: 'รอลูกค้าอนุมัติ', holdBy: aPm.id })
    expect((await call(aPm, 'POST', `/xp-dependencies/${sent.dependencyId}/resume`)).statusCode).toBe(409)
    // Only the planner lifts it, and nothing waits any more.
    expect((await call(aPm, 'POST', `/work-items/${x}/coordinator/phases/${ph}/resume`, {})).statusCode).toBe(200)
    expect((await phaseRow(ph)).holdAt).toBeNull()
  })

  it('L1: someone who left A is no longer told of the wait, nor gets the delivered card', async () => {
    const x = await item(A)
    const sent = await send(aDev, B, { blocks: { workItemId: x } })
    await (await db()).delete(projectMembers).where(and(eq(projectMembers.projectId, A), eq(projectMembers.personId, aDev.id)))
    const y = await convert(sent.requestId)
    await (await db()).update(workItems).set({ state: 'done' }).where(eq(workItems.id, y))
    await check()
    expect((await depRow(sent.dependencyId!)).state).toBe('met')
    // Nothing about A's wait (the request's own requester notices from B are the inbox's, as for any requester).
    expect((await notesOf(aDev)).filter((n) => n.kind === 'project_relation')).toEqual([])
    expect((await notesOf(aPm)).some((n) => n.title.includes('ส่งมอบตามคำขอ'))).toBe(true)
    const cards = await (await db()).select({ actions: messages.actions }).from(messages).innerJoin(conversations, eq(conversations.id, messages.conversationId)).where(eq(conversations.ownerId, aDev.id))
    expect(cards.flatMap((m) => m.actions ?? [])).toHaveLength(0)
  })

  it('L2: A\'s own words on marking met or dropping stay on A\'s timeline; B sees only a code', async () => {
    const x = await item(A)
    const one = await send(aPm, B, { blocks: { workItemId: x }, condition: 'deployed' })
    expect((await call(aPm, 'POST', `/xp-dependencies/${one.dependencyId}/met`, { reason: 'ทำทางเลี่ยงเองเพราะทีม B ช้า' })).statusCode).toBe(200)
    const two = await send(aPm, B, { blocks: { workItemId: x }, title: 'อีกเรื่อง' })
    expect((await call(aPm, 'POST', `/xp-dependencies/${two.dependencyId}/drop`, { reason: 'ไม่รอแล้ว ทีม B ช้า', withdraw: false })).statusCode).toBe(200)
    const rows = await (await db()).select({ projectId: events.projectId, type: events.type, reason: events.reason }).from(events).where(sql`${events.type} in ('dependency.met', 'dependency.dropped')`)
    const onB = rows.filter((r) => r.projectId === B)
    expect(onB.map((r) => r.reason).sort()).toEqual(['by_hand', 'dropped'])
    expect(rows.filter((r) => r.projectId === A).map((r) => r.reason)).toEqual(expect.arrayContaining(['ทำทางเลี่ยงเองเพราะทีม B ช้า', 'ไม่รอแล้ว ทีม B ช้า']))
  })

  it('L3 and N4: a "do not send to AI" A is marked and carries no AI text; the description is marked as from another project and never cut after the summary', async () => {
    await (await db()).update(projects).set({ noAi: true }).where(eq(projects.id, A))
    const sent = await send(aPm, B, { workingText: 'secret working text', summary: 'ก'.repeat(10000), acceptance: 'เกณฑ์ท้ายสุด'.padEnd(3000, '.') })
    const [r] = await (await db()).select().from(requests).where(eq(requests.id, sent.requestId))
    expect(r?.crossProject).toMatchObject({ fromNoAi: true, workingText: '' })
    expect(r!.summary.length).toBeLessThanOrEqual(10000)
    expect(r!.summary.startsWith('คำขอจากโครงการ his-portal')).toBe(true)
    expect(r!.summary).toContain('เกณฑ์ท้ายสุด')
    expect(r!.summary).toContain('disabledDates')
  })

  it('L4: the cycle check follows phase items: B\'s phase item cannot wait on A while A waits on its parent', async () => {
    const x = await item(A)
    const first = await send(aPm, B, { blocks: { workItemId: x } })
    const y = await convert(first.requestId)
    // A phase item of B's work waits on A.
    const yc = await item(B, 'เฟสของ B', bPm)
    await (await db()).update(workItems).set({ parentId: y }).where(eq(workItems.id, yc))
    const back = await call(bPm, 'POST', `/projects/${A}/xp-requests`, { fromProjectId: B, ...BASE, title: 'ขอจาก B', blocks: { workItemId: yc } })
    // yc is part of y, which A's x waits on: B's phase item waiting on A closes a circle (review L4).
    expect(back.statusCode, back.body).toBe(409)
    expect(back.json()).toMatchObject({ reason: 'dependency_cycle' })
  })

  it('L5: a phase wait whose phase is removed is dropped (phase_removed), never widened to the whole item', async () => {
    const x = await item(A)
    const ph = await phase(x)
    const sent = await send(aDev, B, { blocks: { workItemId: x, phaseId: ph } })
    await (await db()).delete(workItemPhases).where(eq(workItemPhases.id, ph))
    expect(await isWaitingOnProject(await db(), { id: x, parentId: null })).toBe(false)
    await check()
    expect(await depRow(sent.dependencyId!)).toMatchObject({ state: 'dropped', metReason: 'phase_removed' })
    // B had not decided: the notice says the wait ended, and offers to withdraw.
    expect((await notesOf(aDev)).some((n) => n.title.includes('เฟสที่รอถูกนำออกจากแผน') && n.body.includes('ถอนคำขอ'))).toBe(true)
  })

  it('L6: drop with withdraw after B decided drops the wait alone and says so', async () => {
    const x = await item(A)
    const sent = await send(aPm, B, { blocks: { workItemId: x } })
    await convert(sent.requestId)
    const res = await call(aPm, 'POST', `/xp-dependencies/${sent.dependencyId}/drop`, { reason: '', withdraw: true })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ state: 'dropped', withdrawn: false })
    const [r] = await (await db()).select({ state: requests.state }).from(requests).where(eq(requests.id, sent.requestId))
    expect(r?.state).toBe('converted')
  })

  it('re-review R1 and R3: a send card is not a coordinator question on its item; the draft cap holds in the pending action too', async () => {
    const x = await item(A)
    const id = await draftCard(aDev, { blocksWorkItemId: x })
    const view = await call(aPm, 'GET', `/work-items/${x}/coordinator`)
    expect(view.statusCode, view.body).toBe(200)
    expect(JSON.stringify(view.json())).not.toContain(id)
    expect(JSON.stringify(view.json())).not.toContain('xp_request')
    // Two turns pass the tool's check together: the second pending action finds the cap reached and adds nothing.
    for (let i = 1; i < XP_PENDING_DRAFTS_MAX - 1; i++) await draftCard(aDev)
    const late: Parameters<typeof relationTools>[2] extends infer O ? NonNullable<O extends { pending?: infer P } ? P : never> : never = []
    const me = { id: aDev.id, username: 'x', displayName: 'x', email: null, isStaff: true, isAdmin: false }
    const other: typeof late = []
    const t1 = relationTools(await db(), me as never, { pending: late, guarded: (fn) => fn, refuse: (m) => new Error(m) }).propose_xp_request!.execute as (i: unknown) => Promise<unknown>
    const t2 = relationTools(await db(), me as never, { pending: other, guarded: (fn) => fn, refuse: (m) => new Error(m) }).propose_xp_request!.execute as (i: unknown) => Promise<unknown>
    await t1({ fromProjectId: A, toProjectId: B, ...BASE, workingText: '' })
    await t2({ fromProjectId: A, toProjectId: B, ...BASE, workingText: '' })
    expect(await runWork(app.deps, { id: aDev.id, kind: 'person' }, (ctx) => late[0]!(ctx))).toMatchObject({ type: 'proposal' })
    expect(await runWork(app.deps, { id: aDev.id, kind: 'person' }, (ctx) => other[0]!(ctx))).toBeNull()
    const [{ n }] = rowsOf<{ n: number }>(await (await db()).execute(sql`select count(*)::int as n from proposals where kind = 'xp_request' and state = 'pending' and on_behalf_of = ${aDev.id}`))
    expect(n).toBe(XP_PENDING_DRAFTS_MAX)
  })

  it('re-review R2: a phase removed after B accepted tells A\'s side the wait ended', async () => {
    const x = await item(A)
    const ph = await phase(x)
    const sent = await send(aDev, B, { blocks: { workItemId: x, phaseId: ph } })
    await convert(sent.requestId)
    await (await db()).delete(workItemPhases).where(eq(workItemPhases.id, ph))
    await check()
    expect(await depRow(sent.dependencyId!)).toMatchObject({ state: 'dropped', metReason: 'phase_removed' })
    for (const who of [aPm, aDev]) expect((await notesOf(who)).filter((n) => n.title.includes('เฟสที่รอถูกนำออกจากแผน'))).toHaveLength(1)
  })

  it('re-review nit: a planner lifting their hold on a phase that still waits is logged as such', async () => {
    const x = await item(A)
    const ph = await phase(x)
    expect((await call(aPm, 'POST', `/work-items/${x}/coordinator/phases/${ph}/hold`, { reason: 'พักไว้' })).statusCode).toBe(200)
    await send(aPm, B, { blocks: { workItemId: x, phaseId: ph } })
    expect((await call(aPm, 'POST', `/work-items/${x}/coordinator/phases/${ph}/resume`, {})).statusCode).toBe(200)
    const codes = rowsOf<{ code: string }>(await (await db()).execute(sql`select code from coordinator_log where work_item_id = ${x} order by created_at`)).map((r) => r.code)
    expect(codes).toContain('phase_resume_waiting')
    expect(codes).not.toContain('phase_resume')
  })
})
