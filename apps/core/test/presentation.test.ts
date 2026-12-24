import type { FastifyInstance } from 'fastify'
import type { PresentationCreated, PresentationOptions, PresentationState, WorkItemDetail, WorkspaceFullView } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import { strFromU8, unzipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { projectMembers, projects, workspaces, workspaceVersions } from '../src/db/schema.js'
import { fitSize, lineCount } from '../src/discussions/text-fit.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { runPresentation, sweepPresentations } from '../src/presentations/service.js'
import { resetDb, seedWorkflow193, testConfig, testDb } from './helpers.js'
import { acceptStepAdvance, auth, login, makeApp, withRev, type Who } from './support.js'

/** The presentation export (docs/design/presentation-export.md): who may make one, what is in it, and how it fails. */

let app: FastifyInstance
let queue: InlineJobQueue
let admin: Who
let pm: Who
let ba: Who
let outsider: Who
let nurse: Who
let other: Who

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
/** A PNG header saying `w` × `h`; core reads the size and passes the bytes on. */
const png = (w: number, h: number) => {
  const b = Buffer.from(PNG)
  b.writeUInt32BE(w, 16)
  b.writeUInt32BE(h, 20)
  return b
}
const call = async (who: Who, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) => app.inject({ method, url, headers: auth(who), payload: (await withRev(url, payload)) as object | undefined })
const put = (who: Who, id: string, key: string, body: Buffer, meta: object = {}) =>
  app.inject({ method: 'PUT', url: `/presentations/${id}/pictures/${key}?meta=${encodeURIComponent(JSON.stringify(meta))}`, headers: { ...auth(who), 'content-type': 'image/png' }, payload: body })
const latest = async (id: string, key: string) => ((await call(pm, 'GET', `/work-items/${id}`)).json() as WorkItemDetail).tasks.filter((t) => t.templateTaskKey === key).at(-1)!
async function drive(id: string, key: string, who: Who, result: Record<string, unknown> = { text: 'ok' }) {
  const t = await latest(id, key)
  if (t.assigneeId !== who.id) expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: who.id })).statusCode).toBe(200)
  const res = await call(who, 'POST', `/tasks/${t.id}/submit`, result)
  expect(res.statusCode, `${key}: ${res.body}`).toBe(200)
  await acceptStepAdvance(app, pm, id)
}

const LONG = 'ผู้ป่วยต้องเลื่อนนัดได้เองจากมือถือโดยไม่ต้องโทรหาคลินิก และเจ้าหน้าที่ต้องเห็นนัดใหม่ในตารางทันที เพื่อไม่ให้มีการจองซ้อนกันในช่วงเวลาเดียวกันของแพทย์คนเดิม ไม่เกิน 2 ครั้งต่อเดือน'

/** A requirements workspace with a screen, agreed and handed in: the item waits at the requester's sign-off. */
async function atSignoff(): Promise<{ projectId: string; itemId: string; ws: WorkspaceFullView; signoffId: string }> {
  const projectId = (await call(admin, 'POST', '/projects', { name: 'นัดผู้ป่วยนอก', description: 'ระบบนัด' })).json().id as string
  for (const [who, roles] of [[pm, ['PM']], [ba, ['BA']]] as [Who, string[]][]) expect((await call(admin, 'PUT', `/projects/${projectId}/members/${who.id}`, { roles })).statusCode).toBe(200)
  const itemId = (await call(pm, 'POST', `/projects/${projectId}/work-items`, { title: 'นัดตรวจติดตามออนไลน์', description: 'INTERNAL-NOTE คลินิกรับสายเลื่อนนัดวันละ 60 สาย', templateKey: 'new-feature', requesterId: nurse.id })).json().id as string
  await drive(itemId, 'accept-intake', pm, { text: '', decision: 'approve' })
  await drive(itemId, 'draft-requirements', ba, { text: 'ข้อกำหนด' })
  await drive(itemId, 'answer-questions', nurse, { text: 'ไม่มี', data: { view: 'questions', version: 1, answers: [] } })
  const t = await latest(itemId, 'clarify-requirements')
  if (t.assigneeId !== ba.id) await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: ba.id })
  const id = (await call(ba, 'POST', `/tasks/${t.id}/workspace`)).json().id as string
  const base = ((await call(ba, 'GET', `/workspaces/${id}`)).json() as WorkspaceFullView).headN
  const added = await call(ba, 'POST', `/workspaces/${id}/ops`, {
    base,
    ops: [
      { op: 'add', kind: 'story', fields: { title: 'เลื่อนนัดเอง', want: LONG, so: 'ไม่ต้องโทร', priority: 'must' } },
      { op: 'add', kind: 'rule', fields: { title: 'RULE-FOR-TEAM ห้ามเปิดสิทธิ์ข้ามแผนก' } },
      { op: 'add', kind: 'question', fields: { title: 'TEAM-QUESTION เก็บประวัติกี่ปี', to: 'team', blocks: ['US-1'] } },
      { op: 'add', kind: 'question', fields: { title: 'เลื่อนได้กี่ครั้ง', to: 'requester', blocks: ['US-1'] } },
      { op: 'add', kind: 'entity', fields: { title: 'STAFF-DATA ตารางนัด', attributes: [{ name: 'slot' }] } },
      { op: 'add', kind: 'screen', fields: { title: 'นัดของฉัน', stories: ['US-1'], states: [{ id: 'list', label: 'มีนัด' }] } },
      { op: 'add', kind: 'flow', fields: { title: 'ขั้นตอนเลื่อนนัด', nodes: [{ id: 'a', type: 'start', label: 'เริ่ม' }, { id: 'b', type: 'end', label: 'จบ' }], edges: [{ from: 'a', to: 'b' }] } },
    ],
  })
  expect(added.statusCode, added.body).toBe(200)
  vi.spyOn(app.deps.ai, 'generateObject').mockResolvedValue({ model: 'm', object: { html: '<div data-state="list"><h1>นัดของฉัน</h1></div>', states: [{ id: 'list', label: 'มีนัด' }], note: '' } } as never)
  expect((await call(ba, 'POST', `/workspaces/${id}/screens/sketch`, { screen: 'S-1', request: '' })).statusCode).toBe(200)
  vi.restoreAllMocks()
  const headN = ((await call(ba, 'GET', `/workspaces/${id}`)).json() as WorkspaceFullView).headN
  expect((await call(ba, 'POST', `/workspaces/${id}/agree`, { n: headN })).statusCode).toBe(200)
  const off = await call(ba, 'POST', `/workspaces/${id}/handoff`, { n: headN })
  expect(off.statusCode, off.body).toBe(200)
  await acceptStepAdvance(app, pm, itemId)
  const ws = (await call(ba, 'GET', `/workspaces/${id}`)).json() as WorkspaceFullView
  const signoff = await latest(itemId, 'signoff-scope')
  if (signoff.assigneeId !== nurse.id) await call(pm, 'POST', `/tasks/${signoff.id}/assign`, { personId: nurse.id })
  return { projectId, itemId, ws, signoffId: signoff.id }
}

const ALL = ['background', 'proposal', 'flows', 'screens', 'data', 'impact', 'settled', 'open', 'decisions']
async function make(who: Who, path: string, body: object = {}, draw = true) {
  const res = await call(who, 'POST', `${path}/presentation`, { parts: ALL, ...body })
  expect(res.statusCode, res.body).toBe(200)
  const created = res.json() as PresentationCreated
  if (draw) for (const p of created.pictures) expect((await put(who, created.export.id, p.key, png(1280, 900), { cuts: [100], font: 14 })).statusCode).toBe(200)
  expect((await call(who, 'POST', `/presentations/${created.export.id}/start`)).statusCode).toBe(200)
  await queue.drain()
  return { created, state: (await call(who, 'GET', `/presentations/${created.export.id}`)).json() as PresentationState }
}
async function read(who: Who, id: string) {
  const res = await app.inject({ method: 'GET', url: `/presentations/${id}/file`, headers: auth(who) })
  expect(res.statusCode, res.body.slice(0, 200)).toBe(200)
  const files = unzipSync(new Uint8Array(res.rawPayload))
  const names = Object.keys(files)
  const text = (re: RegExp) => names.filter((n) => re.test(n)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).map((n) => strFromU8(files[n]!).replace(/<\/a:p>/g, '\n').replace(/<[^>]+>/g, ''))
  // PowerPoint repairs a file whose paragraph has its settings twice, or after its text.
  for (const n of names.filter((x) => /^ppt\/slides\/slide\d+\.xml$/.test(x))) for (const p of strFromU8(files[n]!).match(/<a:p>[\s\S]*?<\/a:p>/g) ?? []) expect(p.match(/<a:pPr\b/g)?.length ?? 0, p.slice(0, 300)).toBeLessThanOrEqual(1)
  return { res, names, slides: text(/^ppt\/slides\/slide\d+\.xml$/), notes: text(/^ppt\/notesSlides\/notesSlide\d+\.xml$/).join('\n') }
}

describe('presentation export', { timeout: 60_000 }, () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    await seedWorkflow193(await testDb())
    queue = new InlineJobQueue({
      ignore: ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-effect', 'gitlab-mr-reconcile', 'phase-plan', 'step-suggest', 'topic-actions', 'task-briefing', 'workspace-sketches', 'workspace-draft'] as never,
    })
    app = await makeApp({ jobs: queue, bus: new LiveBus(), config: testConfig() })
    admin = await login(app, 'boss', { staff: true })
    pm = await login(app, 'pm', { staff: true })
    ba = await login(app, 'ba', { staff: true })
    outsider = await login(app, 'outsider', { staff: true })
    nurse = await login(app, 'nurse1')
    other = await login(app, 'nurse2')
  }, 60_000)
  afterEach(async () => {
    vi.restoreAllMocks()
    await queue.drain()
    await app.close()
  })

  it('makes slides of the version on screen, and changes nothing in the work', async () => {
    const { ws, projectId } = await atSignoff()
    const db = await testDb()
    const before = await db.select().from(workspaceVersions).where(eq(workspaceVersions.workspaceId, ws.id))
    const o = (await call(ba, 'GET', `/workspaces/${ws.id}/presentation?n=${ws.headN}`)).json() as PresentationOptions
    expect(o.versionLabel).toBe(`ข้อกำหนด ฉบับ ${ws.headN}`)
    expect(o.parts.map((p) => p.part)).toEqual(expect.arrayContaining(['background', 'proposal', 'flows', 'screens', 'data', 'open', 'decisions']))

    const { created, state } = await make(ba, `/workspaces/${ws.id}`, { n: ws.headN })
    expect(created.pictures.map((p) => p.kind)).toEqual(['diagram', 'screen'])
    expect(state).toMatchObject({ state: 'ready', missing: 0, shorten: 'off', reason: null })
    const f = await read(ba, created.export.id)
    expect(f.res.headers['content-type']).toContain('presentationml')
    expect(f.res.headers['content-disposition']).toContain('.pptx')
    expect(f.slides).toHaveLength(state.slides!)
    expect(f.slides[0]).toContain('นัดตรวจติดตามออนไลน์')
    expect(f.slides[0]).toContain(`ข้อกำหนด ฉบับ ${ws.headN}`)
    expect(f.slides[0]).toContain('ยืนยันแล้ว')
    expect(f.slides.join('\n')).toContain('เลื่อนได้กี่ครั้ง')
    // The whole saved text is in the notes when the slide holds a shorter one.
    expect(f.notes).toContain(LONG)
    expect(f.names.filter((n) => n.startsWith('ppt/media/') && n.endsWith('.png'))).toHaveLength(2)
    expect(await db.select().from(workspaceVersions).where(eq(workspaceVersions.workspaceId, ws.id))).toEqual(before)

    // An older version says so.
    const old = await make(ba, `/workspaces/${ws.id}`, { n: 1, parts: ['proposal'] })
    expect((await read(ba, old.created.export.id)).slides[0]).toContain('ข้อกำหนด ฉบับ 1')
    expect((await call(ba, 'GET', `/workspaces/${ws.id}/presentation?n=99`)).statusCode).toBe(404)

    // Everybody else: no workspace, no export, and no export of somebody else's.
    for (const who of [outsider, nurse, other]) {
      expect([403, 404]).toContain((await call(who, 'GET', `/workspaces/${ws.id}/presentation?n=1`)).statusCode)
      expect([403, 404]).toContain((await call(who, 'POST', `/workspaces/${ws.id}/presentation`, { n: 1, parts: ALL })).statusCode)
    }
    for (const who of [outsider, nurse, pm]) for (const at of ['', '/file', '/pictures/s1']) expect((await call(who, 'GET', `/presentations/${created.export.id}${at}`)).statusCode).toBe(404)

    // Someone who loses the project loses the file too.
    await db.delete(projectMembers).where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.personId, ba.id)))
    for (const at of ['', '/file']) expect((await call(ba, 'GET', `/presentations/${created.export.id}${at}`)).statusCode).toBe(404)
  })

  it('gives the requester only what their own page shows', async () => {
    const { ws, signoffId } = await atSignoff()
    const o = (await call(nurse, 'GET', `/tasks/${signoffId}/presentation`)).json() as PresentationOptions
    expect(o.ai).toBe('requester')
    const { created, state } = await make(nurse, `/tasks/${signoffId}`, { shorten: true })
    expect(state).toMatchObject({ state: 'ready', shorten: 'unavailable' })
    const f = await read(nurse, created.export.id)
    const all = `${f.slides.join('\n')}\n${f.notes}`
    expect(all).toContain('เลื่อนนัดเอง')
    expect(all).toContain('เลื่อนได้กี่ครั้ง')
    expect(all).toContain('อนุมัติ หรือขอให้แก้')
    for (const hidden of ['RULE-FOR-TEAM', 'TEAM-QUESTION', 'STAFF-DATA', 'INTERNAL-NOTE', 'นัดผู้ป่วยนอก']) expect(all, hidden).not.toContain(hidden)
    // Their pictures come from the page they may already open.
    const draw = (await call(nurse, 'POST', `/tasks/${signoffId}/presentation`, { parts: ['screens'] })).json() as PresentationCreated
    const doc = await call(nurse, 'GET', `/presentations/${draw.export.id}/pictures/s1`)
    expect(doc.statusCode).toBe(200)
    expect(doc.json().doc).toContain("default-src 'none'")
    expect((await call(other, 'GET', `/tasks/${signoffId}/presentation`)).statusCode).toBe(404)
    // Staff read the same task with the team's parts.
    const staff = await make(pm, `/tasks/${signoffId}`)
    expect((await read(pm, staff.created.export.id)).slides.join('\n')).toContain('TEAM-QUESTION')
    expect((await call(pm, 'GET', `/workspaces/${ws.id}`)).statusCode).toBe(200)
  })

  it('is for reviews and approvals, and works from plain results', async () => {
    const { itemId } = await atSignoff()
    const db = await testDb()
    expect((await call(ba, 'GET', `/tasks/${(await latest(itemId, 'clarify-requirements')).id}/presentation`)).statusCode).toBe(404)
    // An approval whose workspace is gone still has the text handed in to it.
    const intake = await latest(itemId, 'signoff-scope')
    await db.delete(workspaces).where(eq(workspaces.workItemId, itemId))
    const { created, state } = await make(pm, `/tasks/${intake.id}`)
    expect(state.state).toBe('ready')
    expect((await read(pm, created.export.id)).slides.length).toBeGreaterThan(2)
  })

  it('takes only pictures it asked for, and only while they are drawn', async () => {
    const { ws } = await atSignoff()
    const { export: e } = (await call(ba, 'POST', `/workspaces/${ws.id}/presentation`, { n: ws.headN, parts: ALL })).json() as PresentationCreated
    expect((await put(ba, e.id, 'f1', Buffer.from('<svg/>'))).statusCode).toBe(422)
    expect((await put(ba, e.id, 'f1', png(40_000, 10))).statusCode).toBe(422)
    expect((await put(ba, e.id, 'f9', png(10, 10))).statusCode).toBe(404)
    expect((await put(pm, e.id, 'f1', png(10, 10))).statusCode).toBe(404)
    expect((await put(ba, e.id, 'f1', png(10, 10), { font: 'x' })).statusCode).toBe(400)
    expect((await call(ba, 'GET', `/presentations/${e.id}/file`)).statusCode).toBe(409)
    // Nothing was drawn: the slides name the pictures instead.
    await call(ba, 'POST', `/presentations/${e.id}/start`)
    await queue.drain()
    expect((await call(ba, 'GET', `/presentations/${e.id}`)).json()).toMatchObject({ state: 'ready', missing: 2 })
    expect((await read(ba, e.id)).slides.join('\n')).toContain('วาดภาพไม่สำเร็จ')
    expect((await put(ba, e.id, 'f1', png(10, 10))).statusCode).toBe(409)
  })

  it('lets the AI only shorten, and never where the project keeps its data from it', async () => {
    const { ws, projectId } = await atSignoff()
    const db = await testDb()
    vi.spyOn(app.deps.ai, 'available').mockReturnValue(true)
    const ai = vi.spyOn(app.deps.ai, 'generateObject')
    const run = (body = {}) => make(ba, `/workspaces/${ws.id}`, { n: ws.headN, parts: ['proposal'], shorten: true, ...body })

    // Off unless asked for.
    expect((await run({ shorten: false })).state.shorten).toBe('off')
    expect(ai).not.toHaveBeenCalled()

    ai.mockResolvedValueOnce({ model: 'm', object: { texts: [{ i: 0, text: 'เลื่อนนัดเองจากมือถือ ไม่ต้องโทร ไม่ให้จองซ้อน ไม่เกิน 2 ครั้งต่อเดือน' }] } } as never)
    const good = await run()
    expect(good.state.shorten).toBe('used')
    const f = await read(ba, good.created.export.id)
    expect(f.slides.join('\n')).toContain('เลื่อนนัดเองจากมือถือ ไม่ต้องโทร')
    expect(f.notes).toContain(LONG)

    // A number of its own, then no answer at all: the saved text stays.
    ai.mockResolvedValueOnce({ model: 'm', object: { texts: [{ i: 0, text: 'เลื่อนนัดได้ 5 ครั้งต่อเดือน' }, { i: 99, text: 'x' }] } } as never)
    const invented = await run()
    expect(invented.state.shorten).toBe('unchanged')
    expect((await read(ba, invented.created.export.id)).slides.join('\n')).not.toContain('5 ครั้ง')
    ai.mockRejectedValueOnce(new Error('budget'))
    expect((await run()).state).toMatchObject({ state: 'ready', shorten: 'unavailable' })

    const calls = ai.mock.calls.length
    await db.update(projects).set({ noAi: true }).where(eq(projects.id, projectId))
    expect((await call(ba, 'GET', `/workspaces/${ws.id}/presentation?n=1`)).json().ai).toBe('no_ai')
    expect((await run()).state).toMatchObject({ state: 'ready', shorten: 'unavailable' })
    expect(ai.mock.calls.length).toBe(calls)
  })

  it('says why it failed, and is gone after a day', async () => {
    const { ws, projectId } = await atSignoff()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { export: e } = (await call(ba, 'POST', `/workspaces/${ws.id}/presentation`, { n: ws.headN, parts: ['proposal'] })).json() as PresentationCreated
    const keep = app.deps.storage.put
    app.deps.storage.put = async (key, body, type) => {
      if (key.endsWith('file.pptx')) throw new Error('disk full')
      return keep.call(app.deps.storage, key, body, type)
    }
    await call(ba, 'POST', `/presentations/${e.id}/start`)
    await queue.drain()
    app.deps.storage.put = keep
    expect((await call(ba, 'GET', `/presentations/${e.id}`)).json()).toMatchObject({ state: 'failed', reason: 'failed' })

    // Access lost between asking and the job.
    const late = (await call(ba, 'POST', `/workspaces/${ws.id}/presentation`, { n: ws.headN, parts: ['proposal'] })).json() as PresentationCreated
    const db = await testDb()
    const mine = and(eq(projectMembers.projectId, projectId), eq(projectMembers.personId, ba.id))
    const send = vi.spyOn(app.deps.jobs, 'send').mockResolvedValue(true)
    await call(ba, 'POST', `/presentations/${late.export.id}/start`)
    send.mockRestore()
    const [member] = await db.delete(projectMembers).where(mine).returning()
    await runPresentation(app.deps, { id: `${ba.id}:${late.export.id}`, attempt: 1, isFinalAttempt: true })
    await db.insert(projectMembers).values(member!)
    expect((await call(ba, 'GET', `/presentations/${late.export.id}`)).json()).toMatchObject({ state: 'failed', reason: 'no_access' })

    // A run nobody finished.
    const lost = (await call(ba, 'POST', `/workspaces/${ws.id}/presentation`, { n: ws.headN, parts: ['proposal'] })).json() as PresentationCreated
    vi.spyOn(app.deps.jobs, 'send').mockResolvedValue(true)
    await call(ba, 'POST', `/presentations/${lost.export.id}/start`)
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 16 * 60_000)
    expect((await call(ba, 'GET', `/presentations/${lost.export.id}`)).json()).toMatchObject({ state: 'failed', reason: 'timeout' })
    clock.mockRestore()

    expect(await sweepPresentations(app.deps.storage, now)).toBe(0)
    expect(await sweepPresentations(app.deps.storage, now + 25 * 3_600_000)).toBeGreaterThan(3)
    expect((await call(ba, 'GET', `/presentations/${e.id}`)).statusCode).toBe(404)
  })
})

describe('text fit', () => {
  it('gives Thai marks no width and breaks long text into lines', () => {
    expect(lineCount([{ text: 'กี่' }], 1, 18)).toBe(lineCount([{ text: 'ก' }], 1, 18))
    expect(lineCount([{ text: LONG }], 6, 18)).toBeGreaterThan(3)
    expect(fitSize([[{ text: LONG }]], { w: 6, h: 1 }, [20, 18, 14, 12])).toBe(14)
    expect(fitSize([[{ text: LONG }]], { w: 2, h: 0.3 }, [20, 12])).toBeNull()
  })

  it('keeps a path whole, as PowerPoint does: it goes to the next line rather than break after a hyphen', () => {
    // "GET" alone, then a path a little longer than one line.
    expect(lineCount([{ text: 'GET /reports/appointments/rescheduled/by-clinic/{clinicId}/10', bold: true }], 3, 11)).toBe(3)
  })
})
