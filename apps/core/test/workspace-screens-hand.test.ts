import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { DesignSystem, joinDesignDoc, MOCK_HTML_MAX_BYTES, WORKSPACE_HAND_ROUNDS_KEPT, WsScreenSource, type Task, type WorkItemDetail, type WorkspaceFullView, type WorkspaceMockDoc, type WorkspaceScreenRound, type WsDiffEntry } from '@yoda/shared'
import { and, asc, eq, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agentTasks, attachments, events, knowledgeEntries, tasks, workspaceScreenPins, workspaceScreens } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { resetDb, testConfig, testDb, seedWorkflow193 } from './helpers.js'
import { acceptStepAdvance, auth, withRev, login, makeApp, type Who } from './support.js'

/**
 * The hand editor of the mock screens (1.96.0): a page a person edited is saved as the screen's next round through the
 * same sanitizer and limits as the AI's pages, as a version of the model (history, changed marks), under the
 * workspace's lock and edit rights, and never over a page someone else (or the AI) saved meanwhile.
 */

let app: FastifyInstance
let queue: InlineJobQueue
let admin: Who
let pm: Who
let ba: Who
let dev: Who
let outsider: Who
let nurse: Who
let other: Who

const call = async (who: Who, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) => app.inject({ method, url, headers: auth(who), payload: (await withRev(url, payload)) as object | undefined })

async function boot() {
  queue = new InlineJobQueue({
    ignore: ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-effect', 'gitlab-mr-reconcile', 'phase-plan', 'step-suggest', 'topic-actions', 'task-briefing'] as never,
  })
  app = await makeApp({ jobs: queue, bus: new LiveBus(), config: testConfig() })
  admin = await login(app, 'boss', { staff: true })
  pm = await login(app, 'pm', { staff: true })
  ba = await login(app, 'ba', { staff: true })
  dev = await login(app, 'dev', { staff: true })
  outsider = await login(app, 'outsider', { staff: true })
  nurse = await login(app, 'nurse1')
  other = await login(app, 'nurse2')
}

async function project(): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name: 'นัดผู้ป่วยนอก', description: 'ระบบนัด' })).json() as { id: string }
  for (const [who, roles] of [[pm, ['PM']], [ba, ['BA']], [dev, ['DEV']]] as [Who, string[]][]) {
    expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  }
  return id
}
const detail = async (id: string): Promise<WorkItemDetail> => (await call(pm, 'GET', `/work-items/${id}`)).json()
const latest = async (id: string, key: string): Promise<Task | undefined> => (await detail(id)).tasks.filter((t) => t.templateTaskKey === key).at(-1)
async function drive(id: string, key: string, who: Who, result: Record<string, unknown> = { text: 'ok' }): Promise<void> {
  const t = (await latest(id, key))!
  if (t.assigneeId !== who.id) expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: who.id })).statusCode).toBe(200)
  const res = await call(who, 'POST', `/tasks/${t.id}/submit`, result)
  expect(res.statusCode, `${key}: ${res.body}`).toBe(200)
  await acceptStepAdvance(app, pm, id)
}

/** A feature at the BA's clarify task with the workspace open (version 1: US-1, and a screen S-1 as version 2). */
async function workspace(): Promise<{ itemId: string; taskId: string; ws: WorkspaceFullView; answerTaskId: string }> {
  const p = await project()
  const res = await call(pm, 'POST', `/projects/${p}/work-items`, { title: 'นัดตรวจติดตามออนไลน์', description: 'ให้ผู้ป่วยเลื่อนนัดเอง', templateKey: 'new-feature', requesterId: nurse.id })
  expect(res.statusCode, res.body).toBe(201)
  const itemId = (res.json() as WorkItemDetail).id
  await drive(itemId, 'accept-intake', pm, { text: '', decision: 'approve' })
  await drive(itemId, 'draft-requirements', ba, { text: 'ข้อกำหนด\n\n## คำถาม\n1. นับวันหยุดไหม' })
  const db = await testDb()
  const d = (await latest(itemId, 'draft-requirements'))!
  await db
    .update(tasks)
    .set({ result: { text: 'ข้อกำหนด', attachmentIds: [], data: { view: 'requirements', version: 1, stories: [{ id: 'US-1', role: 'ผู้ป่วย', want: 'เลื่อนนัดเอง', so: 'ไม่ต้องโทร', ac: [] }], outOfScope: [], openQuestions: ['นับวันหยุดไหม'] } } as never })
    .where(eq(tasks.id, d.id))
  await drive(itemId, 'answer-questions', nurse, { text: 'ไม่นับ', data: { view: 'questions', version: 1, answers: [{ question: 'นับวันหยุดไหม', answer: 'ไม่นับ', teamDecides: false }] } })
  const answerTaskId = (await latest(itemId, 'answer-questions'))!.id
  const t = (await latest(itemId, 'clarify-requirements'))!
  if (t.assigneeId !== ba.id) expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: ba.id })).statusCode).toBe(200)
  const opened = await call(ba, 'POST', `/tasks/${t.id}/workspace`)
  expect(opened.statusCode, opened.body).toBe(200)
  const id = (opened.json() as { id: string }).id
  const added = await call(ba, 'POST', `/workspaces/${id}/ops`, { base: 1, ops: [{ op: 'add', kind: 'screen', fields: { title: 'นัดของฉัน', stories: ['US-1'], states: [{ id: 'list', label: 'มีนัด' }, { id: 'empty', label: 'ไม่มีนัด' }] } }] })
  expect(added.statusCode, added.body).toBe(200)
  return { itemId, taskId: t.id, ws: (added.json() as { workspace: WorkspaceFullView }).workspace, answerTaskId }
}


const sketchAnswer = (html: string) => vi.spyOn(app.deps.ai, 'generateObject').mockResolvedValue({ model: 'm', object: { html, states: [{ id: 'list', label: 'มีนัด' }, { id: 'empty', label: 'ไม่มีนัด' }], note: '' } } as never)
const SKETCH = '<div data-state="list"><h1>นัดของฉัน</h1><button data-goto="S-1">เลื่อน</button></div><div data-state="empty">ไม่มีนัด</div>'
/** What a hand edit could try to slip in: scripts, handlers, outside addresses, a frame, a style leaving the page. */
const EVIL_EDIT = [
  '<!doctype html><html><head><style>@import url(https://x.example/a.css);.x{background:url(https://x.example/bg.png)}</style>',
  '<meta http-equiv="refresh" content="0;url=https://x.example/"><base href="https://x.example/"></head><body>',
  '<div data-state="list"><h1 onclick="alert(1)">นัดของฉัน (แก้มือ)</h1><a href="https://x.example/">ลิงก์</a>',
  '<img src="https://x.example/p.png"><iframe src="https://x.example/"></iframe><script>parent.postMessage(1,"*")</script>',
  '<p style="position:fixed;inset:0;background:url(https://x.example/z.png)">ช่องค้นหา</p><button data-goto="S-1">เลื่อน</button></div>',
  '<div data-state="empty">ไม่มีนัด</div></body></html>',
].join('')

async function sketched(): Promise<{ ws: WorkspaceFullView; round: WorkspaceScreenRound }> {
  const { ws } = await workspace()
  sketchAnswer(SKETCH)
  const res = await call(ba, 'POST', `/workspaces/${ws.id}/screens/sketch`, { screen: 'S-1', request: '' })
  expect(res.statusCode, res.body).toBe(200)
  vi.restoreAllMocks()
  const out = (res.json() as { workspace: WorkspaceFullView }).workspace
  return { ws: out, round: out.screens.find((r) => r.screenKey === 'S-1')! }
}
const readAll = async (s: AsyncIterable<Buffer | string>) => {
  const parts: Buffer[] = []
  for await (const c of s) parts.push(Buffer.from(c))
  return Buffer.concat(parts).toString('utf8')
}
const hand = (who: Who, ws: WorkspaceFullView, body: Record<string, unknown>) => call(who, 'POST', `/workspaces/${ws.id}/screens/hand`, body)

describe('requirements workspace: the hand editor of the mock screens', { timeout: 60_000 }, () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    await seedWorkflow193(await testDb())
    await boot()
  }, 60_000)
  afterEach(async () => {
    vi.restoreAllMocks()
    await queue.drain()
    await app.close()
  })

  it('keeps the agreed hand edit in the preview, the task and its sign-off input, even after a newer sketch', async () => {
    const { ws, round } = await sketched()
    const edit = await hand(ba, ws, { screen: 'S-1', baseRoundId: round.id, base: ws.headN, html: EVIL_EDIT })
    const saved = edit.json() as { round: WorkspaceScreenRound; n: number }
    const n = saved.n
    const base = `/workspaces/${ws.id}`
    expect((await call(ba, 'POST', `${base}/agree`, { n })).statusCode).toBe(200)
    // The sketch button adds a round without changing the version number.
    sketchAnswer(SKETCH)
    expect((await call(ba, 'POST', `${base}/screens/sketch`, { screen: 'S-1', request: '' })).statusCode).toBe(200)
    vi.restoreAllMocks()
    const doc = await call(ba, 'POST', `${base}/document`, { n, intro: false })
    expect(doc.statusCode, doc.body).toBe(200)
    const ref = { key: 'S-1', roundId: saved.round.id }
    expect(doc.json().parts).toContainEqual(expect.objectContaining({ kind: 'screen', ...ref }))
    expect(doc.json().checks).toContainEqual({ key: 'screens', ok: true, count: 1, total: 1 })
    expect(doc.json().markdown).toContain('![S-1 นัดของฉัน](yoda-screen:S-1)')
    expect(doc.body).not.toMatch(/แก้มือ|x\.example|data:image/)
    const path = `/document-screens/${saved.round.id}`
    const preview = await call(ba, 'GET', base + path)
    expect(preview.json().doc).toContain('นัดของฉัน (แก้มือ)')
    expect(preview.json().doc).not.toContain('x.example')
    expect(preview.headers['cache-control']).toBe('no-store')
    expect((await call(outsider, 'GET', base + path)).statusCode).toBe(404)
    expect((await call(nurse, 'GET', base + path)).statusCode).toBe(403)

    // 1.125.1: the newer sketch is named first; the person hands the agreed page in anyway.
    expect((await call(ba, 'POST', `${base}/handoff`, { n })).json().reason).toBe('document_outdated')
    const result = await call(ba, 'POST', `${base}/handoff`, { n, outdated: doc.json().behind.state })
    expect(result.statusCode, result.body).toBe(200)
    const task = `/tasks/${ws.taskId}`
    const submitted = (await call(ba, 'GET', task)).json().result
    expect(submitted.text).toBe(doc.json().markdown)
    expect(submitted.workspace.screens).toEqual([ref])
    expect((await call(dev, 'GET', task + path)).json()).toEqual(preview.json())
    expect((await call(dev, 'GET', task + '/document-screens/' + round.id)).statusCode).toBe(404)
    expect((await call(outsider, 'GET', task + path)).statusCode).toBe(404)
    const signoff = (await latest(ws.workItemId, 'signoff-scope'))!
    expect((await call(nurse, 'GET', `/tasks/${signoff.id}${path}`)).json()).toEqual(preview.json())
    expect((await call(other, 'GET', `/tasks/${signoff.id}${path}`)).statusCode).toBe(404)
  })

  it('requester sign-off reads an adopted alternative\'s hand edit pinned by the hand-off (1.117.1)', async () => {
    const { ws, round } = await sketched()
    const made = await call(ba, 'POST', `/workspaces/${ws.id}/alternatives`, { name: 'ใช้แบบนี้', fromN: ws.headN })
    expect(made.statusCode, made.body).toBe(200)
    const line = (made.json() as WorkspaceFullView).line!
    const saved = (await hand(ba, ws, { screen: 'S-1', baseRoundId: round.id, base: ws.headN, html: EVIL_EDIT, alternativeId: line })).json() as { round: WorkspaceScreenRound; n: number }
    const adopted = await call(ba, 'POST', `/workspaces/${ws.id}/alternatives/${line}`, { action: 'adopt' })
    expect(adopted.statusCode, adopted.body).toBe(200)
    const n = (adopted.json() as WorkspaceFullView).headN
    expect((await call(ba, 'POST', `/workspaces/${ws.id}/agree`, { n })).statusCode).toBe(200)
    const off = await call(ba, 'POST', `/workspaces/${ws.id}/handoff`, { n })
    expect(off.statusCode, off.body).toBe(200)
    const submitted = (await call(ba, 'GET', `/tasks/${ws.taskId}`)).json().result
    expect(submitted.workspace.screens).toEqual([{ key: 'S-1', roundId: saved.round.id }])
    const doc = (await call(ba, 'POST', `/workspaces/${ws.id}/document`, { n, intro: false })).json()
    expect(doc.parts).toContainEqual(expect.objectContaining({ kind: 'screen', key: 'S-1', roundId: saved.round.id }))

    const signoff = (await latest(ws.workItemId, 'signoff-scope'))!
    const path = `/tasks/${signoff.id}/document-screens/${saved.round.id}`
    const res = await call(nurse, 'GET', path)
    expect(res.statusCode, res.body).toBe(200)
    expect((res.json() as { doc: string }).doc).toContain('นัดของฉัน (แก้มือ)')
    expect((res.json() as { doc: string }).doc).not.toContain('x.example')
    expect((await call(other, 'GET', path)).statusCode).toBe(404)
    // The plain view stays consistent with the SRS: the adopted hand edit is the screen's selected round.
    const plain = (await call(nurse, 'GET', `/tasks/${signoff.id}/workspace-plain`)).json()
    expect(plain.screens.map((r: { id: string }) => r.id)).toEqual([saved.round.id])
    const frame = await call(nurse, 'GET', `/tasks/${signoff.id}/workspace-plain/screens/${saved.round.id}`)
    expect(frame.statusCode, frame.body).toBe(200)
    expect((frame.json() as { doc: string }).doc).toContain('นัดของฉัน (แก้มือ)')
  })

  it('retains the agreed hand edit when old unpinned rounds are pruned', async () => {
    const { ws, round } = await sketched()
    const saved = (await hand(ba, ws, { screen: 'S-1', baseRoundId: round.id, base: ws.headN, html: SKETCH })).json()
    const base = `/workspaces/${ws.id}`
    expect((await call(ba, 'POST', base + '/agree', { n: saved.n })).statusCode).toBe(200)
    const db = await testDb()
    const rows = await db.insert(workspaceScreens).values(Array.from({ length: WORKSPACE_HAND_ROUNDS_KEPT + 1 }, (_, i) => ({
      workspaceId: ws.id, screenKey: 'S-1', source: 'hand', round: i + 3, status: 'ready', html: SKETCH, personId: ba.id,
    }))).returning({ id: workspaceScreens.id, round: workspaceScreens.round })
    const newer = await hand(ba, ws, { screen: 'S-1', baseRoundId: rows.at(-1)!.id, base: saved.n, html: EVIL_EDIT })
    expect(newer.statusCode, newer.body).toBe(200)
    const left = await db.select({ id: workspaceScreens.id }).from(workspaceScreens).where(eq(workspaceScreens.workspaceId, ws.id))
    expect(left).toContainEqual({ id: saved.round.id })
    expect(left).not.toContainEqual({ id: rows[0]!.id })
    const preview = (await call(ba, 'POST', base + '/document', { n: saved.n, intro: false })).json()
    expect(preview.parts).toContainEqual(expect.objectContaining({ kind: 'screen', roundId: saved.round.id }))
  })

  it('keeps a hand edit as the next round, sanitized, and as a version that shows in the history', async () => {
    const { ws, round } = await sketched()
    expect(ws.headN).toBe(2)
    const res = await hand(ba, ws, { screen: 'S-1', baseRoundId: round.id, base: ws.headN, html: EVIL_EDIT })
    expect(res.statusCode, res.body).toBe(200)
    const out = res.json() as { round: WorkspaceScreenRound; n: number; removed: string[]; workspace: WorkspaceFullView }
    expect(out.round).toMatchObject({ source: 'hand', status: 'ready', round: 2, versionN: 3, states: [{ id: 'list' }, { id: 'empty' }] })
    expect(out.n).toBe(3)
    expect(out.removed.length).toBeGreaterThan(0)
    // The screen shows the hand round now; the version is the head and says what happened.
    expect(out.workspace.headN).toBe(3)
    expect(out.workspace.screens.find((r) => r.screenKey === 'S-1')!.id).toBe(out.round.id)
    const v = out.workspace.versions.find((x) => x.n === 3)!
    expect(v).toMatchObject({ source: 'edit', changed: 1 })
    expect(v.summary).toContain('S-1')
    const diff = (await call(ba, 'GET', `/workspaces/${ws.id}/diff?from=2&to=3`)).json() as { changes: WsDiffEntry[] }
    expect(diff.changes).toEqual([expect.objectContaining({ id: 'S-1', change: 'changed', fields: ['page'] })])

    // What was stored holds nothing that runs, navigates, loads or leaves the frame.
    const db = await testDb()
    const [row] = await db.select().from(workspaceScreens).where(eq(workspaceScreens.id, out.round.id))
    expect(row!.html).toContain('นัดของฉัน (แก้มือ)')
    for (const bad of ['<script', 'onclick', 'x.example', '<iframe', '<meta', '<base', 'href', '@import']) expect(row!.html).not.toContain(bad)
    const doc = (await call(ba, 'GET', `/workspaces/${ws.id}/screens/${out.round.id}`)).json() as WorkspaceMockDoc
    expect(doc.doc.indexOf('Content-Security-Policy')).toBeLessThan(200)
    expect(doc.doc).not.toContain('x.example')
    const [ev] = await db.select().from(events).where(eq(events.type, 'workspace.screen_created')).orderBy(events.createdAt).offset(1)
    expect(ev!.payload).toMatchObject({ screenKey: 'S-1', round: 2, source: 'hand', n: 3 })

    // The AI keeps working on the edited page: the next sketch is given it as the current page.
    const ask = sketchAnswer(SKETCH)
    expect((await call(ba, 'POST', `/workspaces/${ws.id}/screens/sketch`, { screen: 'S-1', request: 'ปรับ' })).statusCode).toBe(200)
    expect((ask.mock.calls[0]![0] as { prompt: string }).prompt).toContain('นัดของฉัน (แก้มือ)')
  })

  it('1.98.0 (#187 review, R1): a hand save names its base revision; a fold of the screen since the page read it is refused', async () => {
    const { ws, round } = await sketched()
    const missing = await hand(ba, ws, { screen: 'S-1', baseRoundId: round.id, base: ws.headN, rev: undefined, html: SKETCH })
    expect(missing.statusCode).toBe(400)
    expect(missing.json()).toMatchObject({ error: 'bad_request', reason: 'rev_required' })
    // The BA edits something else (a version of their own), then the screen's title: it folds into that version.
    let r = await call(ba, 'POST', `/workspaces/${ws.id}/ops`, { base: ws.headN, rev: ws.headRev, ops: [{ op: 'update', id: 'US-1', fields: { want: 'ดูนัดของฉัน' } }] })
    expect(r.statusCode, r.body).toBe(200)
    const read = (r.json() as { workspace: WorkspaceFullView }).workspace
    r = await call(ba, 'POST', `/workspaces/${ws.id}/ops`, { base: read.headN, rev: read.headRev, ops: [{ op: 'update', id: 'S-1', fields: { title: 'นัดทั้งหมด' } }] })
    const folded = (r.json() as { workspace: WorkspaceFullView }).workspace
    expect(folded.headN).toBe(read.headN)
    expect(folded.headRev).not.toBe(read.headRev)
    // Another tab still on the version as it was: refused, as /ops refuses; on the revision as it is now, kept.
    const stale = await hand(ba, ws, { screen: 'S-1', baseRoundId: round.id, base: read.headN, rev: read.headRev, html: SKETCH })
    expect(stale.statusCode).toBe(409)
    expect(stale.json()).toMatchObject({ reason: 'changed_since', ids: ['S-1'] })
    const fresh = await hand(ba, ws, { screen: 'S-1', baseRoundId: round.id, base: folded.headN, rev: folded.headRev, html: SKETCH })
    expect(fresh.statusCode, fresh.body).toBe(200)
  })

  it('never saves over a newer page or the model changed since, nor while the AI sketches the screen', async () => {
    const { ws, round } = await sketched()
    const first = await hand(ba, ws, { screen: 'S-1', baseRoundId: round.id, base: ws.headN, html: SKETCH })
    expect(first.statusCode, first.body).toBe(200)
    // A second editor still on the old round: refused, nothing kept.
    const stale = await hand(pm, ws, { screen: 'S-1', baseRoundId: round.id, base: ws.headN, html: '<p>ของ PM</p>' })
    expect(stale.statusCode).toBe(409)
    expect(stale.json()).toMatchObject({ reason: 'screen_changed' })
    const now = (first.json() as { round: WorkspaceScreenRound; workspace: WorkspaceFullView })
    // The screen itself changed in the model after the editor's version: refused as /ops refuses.
    // (By the PM: the BA's own edit of the last minute would fold into the BA's version.)
    expect((await call(pm, 'POST', `/workspaces/${ws.id}/ops`, { base: now.workspace.headN, ops: [{ op: 'update', id: 'S-1', fields: { title: 'นัดทั้งหมด' } }] })).statusCode).toBe(200)
    const moved = await hand(ba, ws, { screen: 'S-1', baseRoundId: now.round.id, base: now.workspace.headN, html: SKETCH })
    expect(moved.statusCode).toBe(409)
    expect(moved.json()).toMatchObject({ reason: 'changed_since', ids: ['S-1'] })
    // A sketch of the screen in progress holds it.
    const db = await testDb()
    await db.insert(workspaceScreens).values({ workspaceId: ws.id, screenKey: 'S-1', round: 9, source: 'sketch', status: 'pending', personId: ba.id })
    const head = ((await call(ba, 'GET', `/workspaces/${ws.id}`)).json() as WorkspaceFullView).headN
    const busy = await hand(ba, ws, { screen: 'S-1', baseRoundId: now.round.id, base: head, html: SKETCH })
    expect(busy.statusCode).toBe(409)
    expect(busy.json()).toMatchObject({ reason: 'screen_busy' })
    // An operation can never set the page's round (it is not an input field).
    const sneaky = await call(ba, 'POST', `/workspaces/${ws.id}/ops`, { base: head, ops: [{ op: 'update', id: 'S-1', fields: { title: 'นัด', page: 99 } }] })
    expect(sneaky.statusCode, sneaky.body).toBe(200)
    expect((sneaky.json() as { workspace: WorkspaceFullView }).workspace.versions.at(-1)).toBeDefined()
    const v = (await call(ba, 'GET', `/workspaces/${ws.id}/versions/${(sneaky.json() as { n: number }).n}`)).json() as { model: { screens: { id: string; page: number | null }[] } }
    expect(v.model.screens.find((s) => s.id === 'S-1')!.page).toBe(2)
  })

  it('takes hand edits only from those who may edit, and keeps the size and complexity limits', async () => {
    const { ws, round } = await sketched()
    const body = { screen: 'S-1', baseRoundId: round.id, base: ws.headN, html: SKETCH }
    expect((await hand(dev, ws, body)).statusCode).toBe(403)
    expect((await hand(outsider, ws, body)).statusCode).toBe(404)
    expect((await hand(nurse, ws, body)).statusCode).toBe(403)
    expect((await hand(ba, ws, { ...body, screen: 'S-7' })).statusCode).toBe(422)
    expect((await hand(ba, ws, { ...body, html: `<p>${'ก'.repeat(MOCK_HTML_MAX_BYTES)}</p>` })).statusCode).toBe(400)
    const deep = await hand(ba, ws, { ...body, html: '<div>'.repeat(400) })
    expect(deep.statusCode).toBe(422)
    expect(deep.json()).toMatchObject({ reason: 'mock_too_complex' })
    // Nothing was kept by the refused saves.
    const db = await testDb()
    expect((await db.select().from(workspaceScreens).where(eq(workspaceScreens.workspaceId, ws.id))).length).toBe(1)
  })

  it('#190 M2/L1: a save prunes only its own line, never the page another line shows, a pinned round or the sketches', async () => {
    const { ws, round: mainRound } = await sketched()
    const db = await testDb()
    // The main line's page is an older sketch (pruned by age before 1.96.0's review).
    await db.update(workspaceScreens).set({ day: '2020-01-01' }).where(eq(workspaceScreens.id, mainRound.id))
    const made = await call(ba, 'POST', `/workspaces/${ws.id}/alternatives`, { name: 'อีกแบบ', fromN: ws.headN })
    expect(made.statusCode, made.body).toBe(200)
    const alt = made.json() as WorkspaceFullView
    const line = alt.line!
    // The alternative's history: three old sketches (rounds 2-4), then 25 hand edits (rounds 5-29).
    const rows = [
      ...[2, 3, 4].map((round) => ({ round, source: 'sketch', day: '2020-01-01' })),
      ...Array.from({ length: 25 }, (_, i) => ({ round: 5 + i, source: 'hand', day: null })),
    ]
    const ids = await db
      .insert(workspaceScreens)
      .values(rows.map((r) => ({ workspaceId: ws.id, screenKey: 'S-1', round: r.round, source: r.source, status: 'ready', html: SKETCH, states: mainRound.states, personId: ba.id, alternativeId: line, day: r.day })))
      .returning({ id: workspaceScreens.id, round: workspaceScreens.round })
    const idOf = (round: number) => ids.find((r) => r.round === round)!.id
    // An open pin on an old hand round, a resolved one on another.
    await db.insert(workspaceScreenPins).values([
      { workspaceId: ws.id, screenId: idOf(6), screenKey: 'S-1', body: 'ปุ่มเล็กไป', authorId: pm.id, authorKind: 'staff' },
      { workspaceId: ws.id, screenId: idOf(7), screenKey: 'S-1', body: 'แก้แล้ว', authorId: pm.id, authorKind: 'staff', status: 'resolved' },
    ])
    const shownOnAlt = ((await call(ba, 'GET', `/workspaces/${ws.id}?line=${line}`)).json() as WorkspaceFullView).screens.find((r) => r.screenKey === 'S-1')!
    expect(shownOnAlt.id).toBe(idOf(29))
    const res = await hand(ba, ws, { screen: 'S-1', baseRoundId: idOf(29), base: alt.headN, html: SKETCH, alternativeId: line })
    expect(res.statusCode, res.body).toBe(200)
    expect((res.json() as { round: WorkspaceScreenRound }).round).toMatchObject({ round: 30, alternativeId: line })

    const left = await db.select({ round: workspaceScreens.round, alt: workspaceScreens.alternativeId }).from(workspaceScreens).where(eq(workspaceScreens.workspaceId, ws.id)).orderBy(asc(workspaceScreens.round))
    // The main line's page stays, and the main line still shows it.
    expect(left.find((r) => r.round === 1)).toEqual({ round: 1, alt: null })
    const main = (await call(ba, 'GET', `/workspaces/${ws.id}`)).json() as WorkspaceFullView
    expect(main.screens.find((r) => r.screenKey === 'S-1')!.id).toBe(mainRound.id)
    // On the alternative: the sketches, the pinned round and the newest hand edits stay; older hand edits go.
    const altRounds = left.filter((r) => r.alt === line).map((r) => r.round)
    const handsKept = Array.from({ length: WORKSPACE_HAND_ROUNDS_KEPT }, (_, i) => 30 - WORKSPACE_HAND_ROUNDS_KEPT + 1 + i)
    expect(altRounds).toEqual([2, 3, 4, 6, ...handsKept])
    expect((await db.select().from(workspaceScreenPins).where(eq(workspaceScreenPins.status, 'open')))[0]!.screenId).toBe(idOf(6))
  })

  it('#190 M1: one hand save at a time per person, and a few a minute', async () => {
    const { ws, round } = await sketched()
    const body = { screen: 'S-1', baseRoundId: round.id, base: ws.headN, html: EVIL_EDIT }
    // Two at once from the same person: the second is refused at once, not queued.
    const both = await Promise.all([hand(ba, ws, body), hand(ba, ws, body)])
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 429])
    expect(both.find((r) => r.statusCode === 429)!.json()).toMatchObject({ error: 'rate_limited', reason: 'hand_saving' })
    // Then, one after another, the minute's limit (6, the refused one counted) answers 429 with a time to wait.
    let last = (both.find((r) => r.statusCode === 200)!.json() as { round: WorkspaceScreenRound; n: number }) as { round: WorkspaceScreenRound; n: number }
    let saved = 1
    for (;;) {
      const res = await hand(ba, ws, { ...body, baseRoundId: last.round.id, base: last.n })
      if (res.statusCode === 429) {
        expect(res.json()).toMatchObject({ error: 'rate_limited' })
        expect(Number(res.headers['retry-after'])).toBeGreaterThan(0)
        break
      }
      expect(res.statusCode, res.body).toBe(200)
      last = res.json() as { round: WorkspaceScreenRound; n: number }
      saved++
      expect(saved).toBeLessThanOrEqual(6)
    }
    expect(saved).toBe(5)
    // Another person is not held by it.
    const pmRes = await hand(pm, ws, { ...body, baseRoundId: last.round.id, base: last.n })
    expect(pmRes.statusCode, pmRes.body).toBe(200)
  })

  it('#190 L2: the rollback step in the runbook leaves rounds an older release reads, and no sketch counted', async () => {
    const { ws, round } = await sketched()
    const before = ((await call(ba, 'GET', `/workspaces/${ws.id}`)).json() as WorkspaceFullView).sketchesLeft
    expect((await hand(ba, ws, { screen: 'S-1', baseRoundId: round.id, base: ws.headN, html: SKETCH })).statusCode).toBe(200)
    const db = await testDb()
    // docs/operations.md, "Rolling back below 1.96.0 after pages were edited by hand".
    await db.execute(sql`update workspace_screens set source = 'sketch', calls = 0 where source = 'hand'`)
    const older = WsScreenSource.exclude(['hand'])
    for (const r of await db.select({ source: workspaceScreens.source }).from(workspaceScreens).where(and(eq(workspaceScreens.workspaceId, ws.id)))) {
      expect(older.safeParse(r.source).success).toBe(true)
    }
    expect(((await call(ba, 'GET', `/workspaces/${ws.id}`)).json() as WorkspaceFullView).sketchesLeft).toBe(before)
  })

  it("1.119.0: a sketch keeps the look of the project's design document, and the editor, SRS, requester and hand-off show it", async () => {
    const source = { repo: 'dept/web', path: 'src/theme.ts' }
    const app1 = {
      repo: 'dept/web', name: 'Clinic web',
      colors: [{ name: 'p', role: 'primary', value: '#0f766e', source }],
      kit: { shell: { kind: 'sidebar', brand: 'Clinic', menu: [{ label: 'นัดหมาย' }, { label: 'ผลตรวจ' }], source } },
      components: [{ name: 'AppCard', use: 'lists of visits', source }],
    }
    const body = (...apps: object[]) => joinDesignDoc('# Design\n\nPROSE-OF-THE-DOCUMENT', DesignSystem.parse({ apps }))
    const { ws } = await workspace()
    const base = `/workspaces/${ws.id}`
    const ask = vi.spyOn(app.deps.ai, 'generateObject').mockResolvedValue({ model: 'm', object: { html: '<style>.y-btn{color:red}</style><div data-state="list"><h1>นัดของฉัน</h1><button class="y-btn is-primary" style="background:#f00">เลื่อน</button></div>', states: [], menu: 'ผลตรวจ', note: '' } } as never)
    let turn = 0
    const sketch = async () => {
      // By turns: one person may sketch only a few times a minute.
      const res = await call(turn++ % 2 ? pm : ba, 'POST', `${base}/screens/sketch`, { screen: 'S-1', request: '' })
      expect(res.statusCode, res.body).toBe(200)
      const out = res.json() as { round: string; removed: string[]; workspace: WorkspaceFullView }
      return { removed: out.removed, round: out.workspace.screens.find((r) => r.screenKey === 'S-1')! }
    }
    const frame = async (id: string) => (await call(ba, 'GET', `${base}/screens/${id}`)).json().doc as string
    const prompt = () => (ask.mock.calls.at(-1)![0] as unknown as { prompt: string }).prompt

    // The document as people keep it: a knowledge entry, confirmed and changed through the API (each version has its own id).
    const db = await testDb()
    const entry = async (over: object) => (await db.insert(knowledgeEntries).values({ lineageId: randomUUID(), version: 1, sourceKind: 'ai', scope: 'project', projectId: ws.projectId, type: 'document', title: 'UI guideline design style screens', body: body(app1), status: 'draft', topic: 'design', ...over } as never).returning())[0]!.id
    const knowledge = async (method: 'POST' | 'PATCH', path: string, payload?: object) => {
      const res = await app.inject({ method, url: `/knowledge/${path}`, headers: auth(pm), payload })
      expect(res.statusCode, res.body).toBe(200)
      return (res.json() as { id: string }).id
    }

    // Missing, waiting for a person, two apps with no main one, not for AI: neutral, and it says why. The prompt has nothing of it.
    const first = await sketch()
    expect(first.round.look).toMatchObject({ neutral: 'missing', app: null })
    let id = await entry({})
    expect((await sketch()).round.look).toMatchObject({ neutral: 'unconfirmed' })
    expect(prompt()).not.toMatch(/AppCard|PROSE/)
    id = await knowledge('POST', `${id}/confirm`)
    const admin = { ...app1, name: 'Admin', colors: [{ name: 'p', role: 'primary', value: '#123456', source }] }
    id = await knowledge('PATCH', id, { body: body(admin, app1) })
    expect((await sketch()).round.look).toMatchObject({ neutral: 'no_primary', app: null })
    id = await knowledge('PATCH', id, { noAi: true, body: body(app1) })
    const closed = (await sketch()).round
    expect(closed.look).toMatchObject({ neutral: 'no_ai', entryId: null })
    expect(await frame(closed.id)).not.toMatch(/#0f766e|นัดหมาย/)
    expect(prompt()).not.toMatch(/AppCard|PROSE|นัดหมาย/)

    // Two apps, one of them the main one. The project's own UI guidance goes to the AI beside it; the document only as its digest.
    id = await knowledge('PATCH', id, { noAi: false, body: body(admin, { ...app1, primary: true }) })
    await entry({ topic: null, body: 'Confirm buttons sit on the right.', status: 'confirmed' })
    const version = (await db.select().from(knowledgeEntries).where(eq(knowledgeEntries.id, id)))[0]!.version
    const { round, removed } = await sketch()
    expect(removed).toContain('colours and styles')
    expect(round.look).toMatchObject({ neutral: null, entryId: id, version, app: 'Clinic web' })
    expect(round.look).not.toHaveProperty('css')
    expect(prompt()).toContain('AppCard')
    expect(prompt()).toContain('Confirm buttons sit on the right.')
    expect(prompt()).not.toMatch(/#0f766e|PROSE|design-system/)
    const shown = await frame(round.id)
    expect(shown).toContain('.y-btn.is-primary{background:#0f766e')
    expect(shown).toContain('ผลตรวจ')
    expect(shown).not.toMatch(/color:red|#f00|#123456/)
    const [row] = await db.select().from(workspaceScreens).where(eq(workspaceScreens.id, round.id))
    expect(row!.html).not.toMatch(/<style|#0f766e/)
    expect(row!.html).toContain('<a class="y-menu-item is-on">ผลตรวจ</a>')

    // The document changes: rounds made before keep the look they were made with, and so does a hand edit of one.
    // A proposed version changes nothing until a person accepts it.
    const red = { ...app1, colors: [{ name: 'p', role: 'primary', value: '#aa0000', source }] }
    const proposal = await entry({ body: body(red), supersedesId: id })
    expect((await sketch()).round.look).toMatchObject({ neutral: null, entryId: id })
    id = await knowledge('POST', `${proposal}/accept-version`)
    expect(await frame(round.id)).toBe(shown)
    const latestRound = (await sketch()).round
    expect(await frame(latestRound.id)).toContain('#aa0000')
    await knowledge('PATCH', id, { noAi: true })
    const page = (await db.select().from(workspaceScreens).where(eq(workspaceScreens.id, latestRound.id)))[0]!.html!
    const n = ((await call(ba, 'GET', base)).json() as WorkspaceFullView).headN
    const edit = await hand(ba, ws, { screen: 'S-1', baseRoundId: latestRound.id, base: n, html: page.replace('</main>', '<p style="color:#f00;text-align:right" class="y-muted">แก้มือ</p></main>') })
    expect(edit.statusCode, edit.body).toBe(200)
    const saved = edit.json() as { round: WorkspaceScreenRound; n: number }
    expect(saved.round.look).toMatchObject({ neutral: null, entryId: id, app: 'Clinic web' })
    const edited = await frame(saved.round.id)
    expect(edited).toContain('#aa0000')
    expect(edited).toContain('แก้มือ')
    expect(edited).not.toContain('#f00')

    // The SRS, the hand-off's files and the requester all show that look; the requester is told of no document.
    expect((await call(ba, 'POST', `${base}/agree`, { n: saved.n })).statusCode).toBe(200)
    expect((await call(ba, 'GET', `${base}/document-screens/${saved.round.id}`)).json().doc).toBe(edited)
    const off = await call(ba, 'POST', `${base}/handoff`, { n: saved.n })
    expect(off.statusCode, off.body).toBe(200)
    const files = await db.select().from(attachments).where(eq(attachments.contentType, 'text/html'))
    expect(files.length).toBeGreaterThan(0)
    const file = await readAll(await app.deps.storage.get(files.at(-1)!.storageKey))
    expect(file).toContain('#aa0000')
    expect(files.at(-1)!.extractedText).not.toContain('#aa0000')
    const signoff = (await latest(ws.workItemId, 'signoff-scope'))!
    const plain = (await call(nurse, 'GET', `/tasks/${signoff.id}/workspace-plain`)).json()
    expect(plain.screens[0].look).toMatchObject({ neutral: null, entryId: null, version: null, app: null, fallback: [], contrast: [] })
    expect((await call(nurse, 'GET', `/tasks/${signoff.id}/workspace-plain/screens/${saved.round.id}`)).json().doc).toBe(edited)
  })

  it('1.119.0: a runner that polishes gets the confirmed design document, unless it is not for AI', async () => {
    const { ws } = await sketched()
    const db = await testDb()
    const source = { repo: 'dept/web', path: 'src/theme.ts' }
    const md = joinDesignDoc('# Design', DesignSystem.parse({ apps: [{ repo: 'dept/web', name: 'Clinic web', colors: [{ name: 'p', role: 'primary', value: '#0f766e', source }] }] }))
    const [doc] = await db.insert(knowledgeEntries).values({ lineageId: randomUUID(), version: 1, sourceKind: 'ai', scope: 'project', projectId: ws.projectId, type: 'document', title: 'Design system', body: md, status: 'draft', topic: 'design' } as never).returning()
    const polish = async () => {
      const res = await call(pm, 'POST', `/workspaces/${ws.id}/polish`, { screens: ['S-1'], note: '' })
      expect(res.statusCode, res.body).toBe(200)
      const taskId = (res.json() as { agentTaskId: string }).agentTaskId
      const files = await db.select().from(attachments).where(eq(attachments.workItemId, ws.workItemId))
      const [task] = await db.select().from(agentTasks).where(eq(agentTasks.id, taskId))
      const out = { names: files.map((f) => f.fileName).sort(), text: files.find((f) => f.fileName === 'DESIGN.md')?.extractedText, goal: task!.goal }
      // Ready for the next one.
      await db.delete(workspaceScreens).where(eq(workspaceScreens.source, 'runner'))
      await db.delete(attachments).where(eq(attachments.workItemId, ws.workItemId))
      return out
    }
    expect((await polish()).names).toEqual(['screens-brief.md', 'sketch-s-1.html'])
    await db.update(knowledgeEntries).set({ status: 'confirmed' }).where(eq(knowledgeEntries.id, doc!.id))
    const got = await polish()
    expect(got.names).toEqual(['DESIGN.md', 'screens-brief.md', 'sketch-s-1.html'])
    expect(got.text).toBe(md)
    expect(got.goal).toContain('in/DESIGN.md')
    await db.update(knowledgeEntries).set({ noAi: true }).where(eq(knowledgeEntries.id, doc!.id))
    const none = await polish()
    expect(none.names).toEqual(['screens-brief.md', 'sketch-s-1.html'])
    expect(none.goal).not.toContain('DESIGN.md')
  })

  it('1.119.0: a page made before looks stays as it was, in the frame and after a hand edit', async () => {
    const { ws, round } = await sketched()
    const db = await testDb()
    const old = '<!doctype html><html><head><meta charset="utf-8"><style>.a{background:#00f}</style></head><body><p class="a" style="color:#f00">เดิม</p></body></html>'
    await db.update(workspaceScreens).set({ html: old, look: null }).where(eq(workspaceScreens.id, round.id))
    const get = async (id: string) => (await call(ba, 'GET', `/workspaces/${ws.id}/screens/${id}`)).json().doc as string
    const before = await get(round.id)
    expect(before).toContain('.a{background:#00f}')
    expect(before).toContain('color:#f00')
    expect(before).not.toContain('.y-btn')
    const saved = (await hand(ba, ws, { screen: 'S-1', baseRoundId: round.id, base: ws.headN, html: old.replace('เดิม', 'แก้') })).json() as { round: WorkspaceScreenRound }
    expect(saved.round.look).toBeNull()
    expect(await get(saved.round.id)).toBe(before.replace('เดิม', 'แก้'))
  })
})
