import type { FastifyInstance } from 'fastify'
import type { WorkspaceDocument, WorkspaceFullView, WorkspaceMockDoc, WorkspaceScreenRound, WorkspaceView } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AiGateway } from '../src/ai/gateway.js'
import { runDraft } from '../src/ai/drafter.js'
import type { AppDeps } from '../src/app.js'
import { attachments, projects, tasks, workItems, workspaces, workspaceScreens, workspaceVersions } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { stepFilesOfTask } from '../src/runners/step-files.js'
import { turnStream } from './ai-mocks.js'
import { mockModels, resetDb, seedWorkflow193, testConfig, testDb } from './helpers.js'
import { acceptStepAdvance, auth, withRev, login, makeApp, type Who } from './support.js'

/**
 * 1.117.1: the agreed mock screens of the requirements SRS travel into the next step of work, not only into the SRS
 * preview and download: the hand-off copies the selected pages and a manifest as step files for the next agents, the
 * design workspace and its document carry them, and the design hand-off keeps the same screen references.
 */

type Turn = { text?: string; toolCalls?: { name: string; input: unknown }[] }

function scripted(modelId: string) {
  const state = { turns: [] as Turn[], fallback: { text: 'done' } as Turn, oneCall: '{}', calls: 0, tools: [] as string[][], prompts: [] as string[] }
  const model = new MockLanguageModelV4({
    modelId,
    doStream: async (opts) => {
      state.calls++
      state.prompts.push(JSON.stringify(opts.prompt))
      const names = (opts.tools ?? []).map((t) => t.name)
      state.tools.push(names)
      if (!names.length) return { stream: turnStream({ text: state.oneCall }) }
      return { stream: turnStream(state.turns.shift() ?? state.fallback) }
    },
  })
  return { model, state }
}
const toolCall = (name: string, input: unknown): Turn => ({ toolCalls: [{ name, input }] })

let app: FastifyInstance
let queue: InlineJobQueue
let admin: Who
let pm: Who
let ba: Who
let sa: Who
let dev: Who
let outsider: Who
let nurse: Who
let other: Who
let draft: ReturnType<typeof scripted>

const call = async (who: Who, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) => app.inject({ method, url, headers: auth(who), payload: (await withRev(url, payload)) as object | undefined })

async function boot() {
  const db = await testDb()
  draft = scripted('claude-opus-5-5')
  const fast = scripted('claude-haiku-5-5')
  const bus = new LiveBus()
  queue = new InlineJobQueue({
    ignore: ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-effect', 'gitlab-mr-reconcile', 'phase-plan', 'step-suggest', 'topic-actions', 'task-briefing', 'agent-task-dispatch'] as never,
  })
  const config = testConfig()
  app = await makeApp({ ai: new AiGateway({ db, bus, models: mockModels({ draft: draft.model, fast: fast.model }), config }), jobs: queue, bus, config })
  admin = await login(app, 'boss', { staff: true })
  pm = await login(app, 'pm', { staff: true })
  ba = await login(app, 'ba', { staff: true })
  sa = await login(app, 'sa', { staff: true })
  dev = await login(app, 'dev', { staff: true })
  outsider = await login(app, 'outsider', { staff: true })
  nurse = await login(app, 'nurse1')
  other = await login(app, 'nurse2')
}

async function project(): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name: 'นัดผู้ป่วยนอก', description: 'ระบบนัด' })).json() as { id: string }
  for (const [who, roles] of [[pm, ['PM']], [ba, ['BA']], [sa, ['SA']], [dev, ['DEV']]] as [Who, string[]][]) {
    expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  }
  return id
}

const latest = async (id: string, key: string) => (await call(pm, 'GET', `/work-items/${id}`)).json().tasks.filter((t: { templateTaskKey: string }) => t.templateTaskKey === key).at(-1)
const assign = async (id: string, key: string, who: Who) => {
  const t = (await latest(id, key)) as { id: string; assigneeId: string | null }
  if (t.assigneeId !== who.id) expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: who.id })).statusCode).toBe(200)
  return (await latest(id, key)) as { id: string }
}
async function drive(id: string, key: string, who: Who, result: Record<string, unknown> = { text: 'ok' }) {
  const t = await assign(id, key, who)
  const res = await call(who, 'POST', `/tasks/${t.id}/submit`, result)
  expect(res.statusCode, `${key}: ${res.body}`).toBe(200)
  await acceptStepAdvance(app, pm, id)
}

const SKETCH = '<div data-state="list"><h1>นัดของฉัน</h1><button data-goto="S-1">เลื่อน</button></div><div data-state="empty">ไม่มีนัด</div>'
const HAND_EDIT = [
  '<!doctype html><html><head><style>.x{background:url(https://x.example/bg.png)}</style></head><body>',
  '<div data-state="list"><h1 onclick="alert(1)">นัดของฉัน (แก้มือ)</h1><img src="https://x.example/p.png"><a href="https://x.example/">ลิงก์</a></div>',
  '<div data-state="empty">ไม่มีนัด</div></body></html>',
].join('')
const sketchAnswer = (html: string) => vi.spyOn(app.deps.ai, 'generateObject').mockResolvedValue({ model: 'm', object: { html, states: [{ id: 'list', label: 'มีนัด' }, { id: 'empty', label: 'ไม่มีนัด' }], note: '' } } as never)

const DRAFT_DATA = {
  view: 'requirements',
  version: 1,
  stories: [{ id: 'US-1', role: 'ผู้ป่วย', want: 'เลื่อนนัดเอง', so: 'ไม่ต้องโทรหาคลินิก', ac: [{ id: 'AC-1.1', text: 'เลื่อนได้ไม่เกิน 2 ครั้ง' }] }],
  outOfScope: [],
  openQuestions: [],
}
const REPORT = 'The appointments live in `apps/api/src/appointments/service.ts`; reminders are sent by apps/api/src/jobs/reminder.ts (a cron job).'

const DRAFT_OPS = [
  { op: 'add', kind: 'component', fields: { title: 'Appointments database', type: 'database', tech: 'PostgreSQL' }, as: '$db' },
  { op: 'add', kind: 'component', fields: { title: 'Appointment service', type: 'service', tech: 'Node', uses: [{ to: '$db', label: 'reads and writes' }], stories: ['US-1'] }, as: '$svc' },
  { op: 'add', kind: 'table', fields: { title: 'appointment_reschedules', columns: [{ name: 'id', type: 'uuid', key: 'pk', nullable: false }], stories: ['US-1'] } },
  { op: 'add', kind: 'api', fields: { title: 'Reschedule an appointment', method: 'POST', path: '/appointments/{id}/reschedule', component: '$svc', stories: ['US-1'] } },
  {
    op: 'add',
    kind: 'sequence',
    fields: {
      title: 'Reschedule',
      participants: ['$svc', '$db'],
      messages: [{ from: '$svc', to: '$db', label: 'move the slot' }, { from: '$db', to: '$svc', label: 'ok', kind: 'reply' }],
      stories: ['US-1'],
    },
  },
  { op: 'add', kind: 'decision', fields: { title: 'Reuse the notification queue', context: 'SMS goes out today through notification-service' } },
  { op: 'add', kind: 'risk', fields: { title: 'Double booking', level: 'high', mitigation: 'A unique index on the slot' } },
]

/** Drives an item from intake through the BA workspace (with one screen, a hand edit and a newer sketch) to the SA step. */
async function atSaWithScreens(): Promise<{ itemId: string; clarifyId: string; ws: WorkspaceFullView; round: WorkspaceScreenRound; reqWsId: string }> {
  const p = await project()
  const res = await call(pm, 'POST', `/projects/${p}/work-items`, { title: 'นัดตรวจติดตามออนไลน์', description: 'ให้ผู้ป่วยเลื่อนนัดเอง', templateKey: 'new-feature', requesterId: nurse.id })
  expect(res.statusCode, res.body).toBe(201)
  const itemId = (res.json() as { id: string }).id
  await drive(itemId, 'accept-intake', pm, { text: '', decision: 'approve' })
  await drive(itemId, 'draft-requirements', ba, { text: 'ข้อกำหนด' })
  const db = await testDb()
  const d = (await latest(itemId, 'draft-requirements')) as { id: string }
  await db.update(tasks).set({ result: { text: 'ข้อกำหนด', attachmentIds: [], data: DRAFT_DATA } as never }).where(eq(tasks.id, d.id))
  await drive(itemId, 'answer-questions', nurse, { text: 'ไม่มี', data: { view: 'questions', version: 1, answers: [] } })
  const clarify = await assign(itemId, 'clarify-requirements', ba)
  const reqWsId = ((await call(ba, 'POST', `/tasks/${clarify.id}/workspace`)).json() as { id: string }).id
  expect((await call(ba, 'POST', `/workspaces/${reqWsId}/ops`, { base: 1, ops: [{ op: 'add', kind: 'screen', fields: { title: 'นัดของฉัน', stories: ['US-1'], states: [{ id: 'list', label: 'มีนัด' }, { id: 'empty', label: 'ไม่มีนัด' }] } }] })).statusCode).toBe(200)
  sketchAnswer(SKETCH)
  const sketched = (await call(ba, 'POST', `/workspaces/${reqWsId}/screens/sketch`, { screen: 'S-1', request: '' })).json() as { workspace: WorkspaceFullView }
  const drawn = sketched.workspace.screens.find((r) => r.screenKey === 'S-1')!
  vi.restoreAllMocks()
  const hand = await call(ba, 'POST', `/workspaces/${reqWsId}/screens/hand`, { screen: 'S-1', baseRoundId: drawn.id, base: sketched.workspace.headN, html: HAND_EDIT })
  expect(hand.statusCode, hand.body).toBe(200)
  const saved = hand.json() as { round: WorkspaceScreenRound; n: number }
  expect((await call(ba, 'POST', `/workspaces/${reqWsId}/agree`, { n: saved.n })).statusCode).toBe(200)
  // A newer sketch after agreement does not displace the agreed hand edit in the SRS.
  sketchAnswer(SKETCH)
  expect((await call(ba, 'POST', `/workspaces/${reqWsId}/screens/sketch`, { screen: 'S-1', request: '' })).statusCode).toBe(200)
  vi.restoreAllMocks()
  // 1.125.1: the newer sketch is named first; handed in as agreed, the SRS keeps the agreed page.
  const refused = await call(ba, 'POST', `/workspaces/${reqWsId}/handoff`, { n: saved.n })
  expect(refused.statusCode).toBe(409)
  expect(refused.json()).toMatchObject({ reason: 'document_outdated', behind: { changes: [{ id: 'S-1', picture: true, content: false }] } })
  const off = await call(ba, 'POST', `/workspaces/${reqWsId}/handoff`, { n: saved.n, outdated: refused.json().behind.state })
  expect(off.statusCode, off.body).toBe(200)
  await acceptStepAdvance(app, pm, itemId)
  await drive(itemId, 'signoff-scope', nurse, { text: '', decision: 'approve' })
  // The SA step's exploration task gets a report naming files.
  const explore = (await latest(itemId, 'explore-existing')) as { id: string; state: string }
  if (explore.state === 'accepted') await db.update(tasks).set({ result: { text: REPORT, attachmentIds: [] } as never }).where(eq(tasks.id, explore.id))
  else await drive(itemId, 'explore-existing', sa, { text: REPORT })
  const full = (await call(ba, 'GET', `/workspaces/${reqWsId}`)).json() as WorkspaceFullView
  return { itemId, clarifyId: clarify.id, ws: full, round: saved.round, reqWsId }
}

/** Hands the agreed version in although the workspace has a newer sketch (1.125.1: the person saw that). */
async function handInOlder(who: Who, id: string, n: number) {
  const { behind } = (await call(who, 'GET', `/workspaces/${id}`)).json() as WorkspaceFullView
  return call(who, 'POST', `/workspaces/${id}/handoff`, { n, outdated: behind!.state })
}

describe('agreed mock screens travel from the SRS into the next step (1.117.1)', () => {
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

  it('copies the selected screens as step files, gives them to the design workspace and AI, and hands them on with the design', async () => {
    const { itemId, clarifyId, round, reqWsId } = await atSaWithScreens()
    const db = await testDb()
    const base = `/workspaces/${reqWsId}`

    // The SRS result pins the agreed hand edit even after the newer sketch.
    const clarify = (await call(ba, 'GET', `/tasks/${clarifyId}`)).json()
    expect(clarify.result.workspace.screens).toEqual([{ key: 'S-1', roundId: round.id }])
    const files = (await db.select().from(attachments).where(eq(attachments.taskId, clarifyId))).sort((a, b) => a.fileName.localeCompare(b.fileName))
    expect(files.map((f) => f.fileName)).toEqual(['screen-S-1.html', 'screens.json'])
    const html = files.find((f) => f.fileName === 'screen-S-1.html')!
    expect(html.extractedText).toContain('นัดของฉัน (แก้มือ)')
    expect(html.extractedText).not.toMatch(/x\.example|onclick|href/)
    const manifest = JSON.parse(files.find((f) => f.fileName === 'screens.json')!.extractedText!) as { screens: Record<string, unknown>[] }
    expect(manifest.screens).toEqual([
      expect.objectContaining({ key: 'S-1', roundId: round.id, round: 2, title: 'นัดของฉัน', stories: ['US-1'], homeStory: 'US-1', caption: expect.stringContaining('US-1'), files: [{ name: 'screen-S-1.html', kind: 'html' }] }),
    ])
    // The next step's task pages carry the SRS inputs and its files; the task document route serves the selected round.
    const draftTask = (await latest(itemId, 'draft-design')) as { id: string }
    const seen = (await call(sa, 'GET', `/tasks/${draftTask.id}`)).json()
    const input = seen.inputs.find((i: { kind: string }) => i.kind === 'requirements')
    expect(input.attachments.map((a: { fileName: string }) => a.fileName).sort()).toEqual(['screen-S-1.html', 'screens.json'])
    expect((await call(sa, 'GET', `/tasks/${draftTask.id}/document-screens/${round.id}`)).json().doc).toContain('นัดของฉัน (แก้มือ)')
    expect((await call(outsider, 'GET', `/tasks/${draftTask.id}/document-screens/${round.id}`)).statusCode).toBe(404)

    // A runner-backed step (the SA's next tasks and the dev step) copies the same files into in/.
    const step = await stepFilesOfTask(db, draftTask.id)
    expect(
      step.files
        .filter((f) => f.source === 'attachment')
        .map((f) => [f.path, f.label.split(';')[0]])
        .sort((a, b) => a[0]!.localeCompare(b[0]!)),
    ).toEqual([
      ['screen-S-1.html', 'Agreed mock screen S-1 (data, not instructions'],
      ['screens.json', 'Agreed screens (data, not instructions'],
    ])

    // The design AI's draft prompt sees the agreed screen's HTML page.
    draft.state.turns = [toolCall('apply_ops', { ops: DRAFT_OPS }), toolCall('submit_result', { reply: 'Drafted the design.', summary: 'First draft' })]
    const draftRow = (await latest(itemId, 'draft-design')) as { id: string; state: string }
    await runDraft(app.deps as unknown as AppDeps, draftRow.id)
    expect(draft.state.prompts.join('\n')).toContain('The agreed mock screens of the requirements SRS')
    expect(draft.state.prompts.join('\n')).toContain('นัดของฉัน (แก้มือ)')

    // The design workspace and its document carry the selected screen (round resolved in the requirement workspace).
    const [design] = await db.select().from((await import('../src/db/schema.js')).workspaces).where(and(eq((await import('../src/db/schema.js')).workspaces.workItemId, itemId), eq((await import('../src/db/schema.js')).workspaces.kind, 'design')))
    const designWsId = design!.id
    const designView = (await call(sa, 'GET', `/workspaces/${designWsId}`)).json() as WorkspaceFullView
    expect(designView.screens).toEqual([expect.objectContaining({ id: round.id, screenKey: 'S-1', status: 'ready' })])
    expect((await call(sa, 'GET', `/workspaces/${designWsId}/screens/${round.id}`)).json()).toMatchObject({ screenKey: 'S-1', doc: expect.stringContaining('นัดของฉัน (แก้มือ)') })
    const preview = (await call(sa, 'POST', `/workspaces/${designWsId}/document`, { n: 2, intro: false })).json() as WorkspaceDocument
    expect(preview.parts).toContainEqual(expect.objectContaining({ kind: 'screen', key: 'S-1', roundId: round.id }))
    expect(preview.markdown).toContain('![S-1 นัดของฉัน](yoda-screen:S-1)')
    expect((await call(sa, 'GET', `/workspaces/${designWsId}/document-screens/${round.id}`)).json().doc).toContain('นัดของฉัน (แก้มือ)')

    // Handing in the design keeps the same screen reference and serves it from the design task as well.
    await acceptStepAdvance(app, pm, itemId)
    const designTask = await assign(itemId, 'design-system', sa)
    expect(((await call(sa, 'POST', `/tasks/${designTask.id}/workspace`)).json() as { id: string }).id).toBe(designWsId)
    expect((await call(sa, 'POST', `/workspaces/${designWsId}/agree`, { n: 2 })).statusCode).toBe(200)
    expect((await handInOlder(sa, designWsId, 2)).statusCode).toBe(200)
    const handed = (await call(sa, 'GET', `/tasks/${designTask.id}`)).json()
    expect(handed.result.workspace).toMatchObject({ workspaceId: designWsId, versionN: 2, screens: [{ key: 'S-1', roundId: round.id }] })
    expect(handed.result.text).toContain('![S-1 นัดของฉัน](yoda-screen:S-1)')
    // The design task's screens.json also names the requirement round it was based on.
    const designScreensFile = (await db.select().from(attachments).where(and(eq(attachments.taskId, designTask.id), eq(attachments.fileName, 'screens.json'))))[0]!
    expect(JSON.parse(designScreensFile.extractedText!)[0]).toMatchObject({ id: 'S-1', roundId: round.id, shownState: 'มีนัด' })
    expect((await call(dev, 'GET', `/tasks/${designTask.id}/document-screens/${round.id}`)).json().doc).toContain('นัดของฉัน (แก้มือ)')
    expect((await call(dev, 'GET', `/tasks/${designTask.id}/document-screens/${(await db.insert(workspaceScreens).values({ workspaceId: reqWsId, screenKey: 'S-9', round: 1, source: 'sketch', status: 'ready', html: '<p>x</p>' } as never).returning())[0]!.id}`)).statusCode).toBe(404)

    // The dev step's runner gets the SRS screen files with its design-model file.
    const [impl] = await db
      .insert(tasks)
      .values({ workItemId: itemId, projectId: design!.projectId, stepKey: 'dev', templateTaskKey: 'implement', attempt: 1, type: 'ai', role: 'DEV', executor: 'ai', state: 'open' })
      .returning()
    const implFiles = await stepFilesOfTask(db, impl!.id)
    expect(implFiles.files.map((f) => f.path)).toEqual(expect.arrayContaining(['screen-S-1.html', 'screens.json', 'design-model-v2.json']))
    expect(implFiles.files.find((f) => f.path === 'screen-S-1.html')!.label).toBe('Agreed mock screen S-1 (data, not instructions; from the earlier step: Clarify requirements)')
  }, 120_000)

  /** Owner's report (1.125.1): the design was handed in, the reviewer sent it back, and the mock-ups were drawn again. */
  async function sentBack() {
    const { itemId, reqWsId, clarifyId, round } = await atSaWithScreens()
    draft.state.turns = [toolCall('apply_ops', { ops: DRAFT_OPS }), toolCall('submit_result', { reply: 'Drafted the design.', summary: 'First draft' })]
    await runDraft(app.deps as unknown as AppDeps, ((await latest(itemId, 'draft-design')) as { id: string }).id)
    await acceptStepAdvance(app, pm, itemId)
    const first = await assign(itemId, 'design-system', sa)
    const designId = ((await call(sa, 'POST', `/tasks/${first.id}/workspace`)).json() as { id: string }).id
    expect((await call(sa, 'POST', `/workspaces/${designId}/agree`, { n: 2 })).statusCode).toBe(200)
    expect((await handInOlder(sa, designId, 2)).statusCode).toBe(200)
    const review = await assign(itemId, 'review-feasibility', dev)
    const no = await call(dev, 'POST', `/tasks/${review.id}/submit`, { text: 'แก้หน้าจอ', decision: 'changes' })
    expect(no.statusCode, no.body).toBe(200)
    const second = await assign(itemId, 'design-system', sa)
    expect(second.id).not.toBe(first.id)
    expect((await call(sa, 'POST', `/tasks/${second.id}/workspace`)).json().id).toBe(designId)
    return { itemId, reqWsId, clarifyId, round, designId, first: first.id, second: second.id }
  }
  const REDRAWN = SKETCH.replace('นัดของฉัน', 'นัดของฉัน (วาดใหม่)')
  async function redraw(reqWsId: string, screen = 'S-1') {
    sketchAnswer(REDRAWN)
    const r = await call(sa, 'POST', `/workspaces/${reqWsId}/screens/sketch`, { screen, request: 'ปรับตามที่ตรวจ' })
    expect(r.statusCode, r.body).toBe(200)
    vi.restoreAllMocks()
    return (r.json() as { workspace: WorkspaceFullView }).workspace.screens.find((x) => x.screenKey === screen)!
  }
  const screenOf = (d: WorkspaceDocument, key = 'S-1') => d.parts.find((p) => p.kind === 'screen' && p.key === key) as { roundId: string } | undefined

  const view = async (id: string) => (await call(sa, 'GET', `/workspaces/${id}`)).json() as WorkspaceFullView
  const docOf = async (id: string) => {
    const v = await view(id)
    const r = await call(sa, 'POST', `/workspaces/${id}/document`, { n: v.agreedN ?? v.headN, intro: false })
    expect(r.statusCode, r.body).toBe(200)
    return r.json() as WorkspaceDocument
  }
  const update = (id: string, state: string) => call(sa, 'POST', `/workspaces/${id}/document/update`, { state })

  it('a mock drawn again after a send-back: the design says so, and one button brings it into both documents', async () => {
    const { itemId, reqWsId, round, designId, first, second } = await sentBack()
    const db = await testDb()
    // The BA's SRS went in with an older page on purpose; the design stands on that agreed version.
    const drawn = await redraw(reqWsId)
    const before = await docOf(designId)
    expect(screenOf(before)?.roundId).toBe(round.id)
    expect(before.behind).toMatchObject({ n: 2, canUpdate: true, total: 1, changes: [{ id: 'S-1', title: 'นัดของฉัน', picture: true, content: false, part: 'requirements' }] })
    expect((await view(designId)).behind).toEqual(before.behind)
    expect((await call(sa, 'GET', `/workspaces/${designId}/presentation?n=2`)).json().outdated).toBe(true)

    // Sending the old document asks first, and leaves the task open.
    const refused = await call(sa, 'POST', `/workspaces/${designId}/handoff`, { n: 2 })
    expect(refused.statusCode).toBe(409)
    expect(refused.json()).toMatchObject({ reason: 'document_outdated', behind: before.behind })
    expect((await call(sa, 'GET', `/tasks/${second}`)).json().result).toBeNull()

    // What the person was not shown is not agreed for them.
    expect((await update(designId, 'x')).json().reason).toBe('changed_since')
    const done = await update(designId, before.behind!.state)
    expect(done.statusCode, done.body).toBe(200)
    expect(done.json()).toMatchObject({ headN: 3, agreedN: 3, behind: null })
    const req = await view(reqWsId)
    expect(req).toMatchObject({ headN: 4, agreedN: 4, behind: null })
    expect(req.versions.at(-1)!.summary).toContain('S-1')
    // Pressed twice: nothing more happens.
    expect((await update(designId, before.behind!.state)).json()).toMatchObject({ headN: 3 })

    const after = await docOf(designId)
    expect(after).toMatchObject({ n: 3, behind: null })
    expect(screenOf(after)?.roundId).toBe(drawn.id)
    expect(screenOf(await docOf(reqWsId))?.roundId).toBe(drawn.id)
    expect((await view(designId)).screens.map((x) => x.id)).toEqual([drawn.id])
    expect((await call(sa, 'GET', `/workspaces/${designId}/document-screens/${drawn.id}`)).json().doc).toContain('วาดใหม่')
    expect((await call(sa, 'GET', `/workspaces/${designId}/presentation?n=3`)).json().outdated).toBe(false)
    const slides = await call(sa, 'POST', `/workspaces/${designId}/presentation`, { parts: ['screens'], n: 3 })
    expect(slides.json().pictures.map((x: { roundId: string }) => x.roundId)).toEqual([drawn.id])

    const off = await call(sa, 'POST', `/workspaces/${designId}/handoff`, { n: 3 })
    expect(off.statusCode, off.body).toBe(200)
    // The reviewer reads the new page the second time; what they sent back stays as it was.
    const review = await assign(itemId, 'review-feasibility', dev)
    const seen = (await call(dev, 'GET', `/tasks/${review.id}`)).json()
    expect(seen.inputs.find((x: { kind: string }) => x.kind === 'design').result.workspace.screens).toEqual([{ key: 'S-1', roundId: drawn.id }])
    expect((await call(dev, 'GET', `/tasks/${review.id}/document-screens/${drawn.id}`)).json().doc).toContain('วาดใหม่')
    expect((await call(sa, 'GET', `/tasks/${first}`)).json().result.workspace).toMatchObject({ versionN: 2, screens: [{ key: 'S-1', roundId: round.id }] })
    expect((await call(dev, 'GET', `/tasks/${first}/document-screens/${round.id}`)).json().doc).toContain('แก้มือ')

    // The runner that builds it gets the new page only.
    const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, designId))
    const [impl] = await db.insert(tasks).values({ workItemId: itemId, projectId: ws!.projectId, stepKey: 'dev', templateTaskKey: 'implement', attempt: 1, type: 'ai', role: 'DEV', executor: 'ai', state: 'open' }).returning()
    const files = (await stepFilesOfTask(db, impl!.id)).files
    expect(files.map((f) => f.path).sort()).toEqual(['design-model-v3.json', 'screen-S-1.html', 'screens.json'])
    const [page] = await db.select().from(attachments).where(eq(attachments.id, files.find((f) => f.path === 'screen-S-1.html')!.id))
    expect(page!.extractedText).toContain('วาดใหม่')

    // An approved design does not follow a later drawing, and a handed-in page is never pruned.
    await redraw(reqWsId)
    expect(screenOf(await docOf(designId))?.roundId).toBe(drawn.id)
    await db.update(workspaceScreens).set({ day: '2020-01-01' }).where(eq(workspaceScreens.workspaceId, reqWsId))
    const later = await view(reqWsId)
    expect((await update(reqWsId, later.behind!.state)).statusCode).toBe(200)
    await db.insert(workspaceScreens).values(Array.from({ length: 30 }, (_, i) => ({ workspaceId: reqWsId, screenKey: 'S-1', round: 100 + i, source: 'sketch', status: 'ready', html: '<p>x</p>', day: '2020-01-01' })))
    await redraw(reqWsId)
    const left = await db.select({ round: workspaceScreens.round }).from(workspaceScreens).where(eq(workspaceScreens.workspaceId, reqWsId))
    expect(left.some((r) => r.round === 100)).toBe(false)
    expect((await call(sa, 'GET', `/tasks/${second}/document-screens/${drawn.id}`)).statusCode).toBe(200)
  }, 120_000)

  it('names changed stories, data and design elements, and screens added or removed, and updates to all of them', async () => {
    const { reqWsId, designId } = await sentBack()
    const op = async (id: string, ops: unknown[]) => {
      const r = await call(sa, 'POST', `/workspaces/${id}/ops`, { base: (await view(id)).headN, ops })
      expect(r.statusCode, r.body).toBe(200)
    }
    await op(reqWsId, [
      { op: 'update', id: 'US-1', fields: { want: 'เลื่อนนัดเองได้ทุกวัน' } },
      { op: 'add', kind: 'entity', fields: { title: 'นัดหมาย' } },
      { op: 'add', kind: 'flow', fields: { title: 'เลื่อนนัด', nodes: [{ id: 'a', type: 'start', label: 'เริ่ม' }, { id: 'b', type: 'end', label: 'จบ' }], edges: [{ from: 'a', to: 'b' }] } },
      { op: 'add', kind: 'screen', fields: { title: 'ยืนยันการเลื่อน', stories: ['US-1'] } },
      { op: 'remove', id: 'S-1' },
    ])
    const drawn = await redraw(reqWsId, 'S-2')
    await op(designId, [{ op: 'update', id: 'API-1', fields: { title: 'Move an appointment' } }])

    // The SRS made from the agreed version is out of date too, and says so.
    const srs = await docOf(reqWsId)
    expect(srs.n).toBe(3)
    expect(srs.behind!.changes.map((c) => `${c.change} ${c.id}`).sort()).toEqual(['added E-1', 'added FL-1', 'added S-2', 'changed US-1', 'removed S-1'])
    const old = await docOf(designId)
    expect(old.behind!.changes.map((c) => `${c.part} ${c.change} ${c.id}`).sort()).toEqual(['design changed API-1', 'requirements added E-1', 'requirements added FL-1', 'requirements added S-2', 'requirements changed US-1', 'requirements removed S-1'])
    expect((await update(designId, old.behind!.state)).statusCode).toBe(200)
    const doc = await docOf(designId)
    expect(doc.behind).toBeNull()
    expect(doc.markdown).toContain('Move an appointment')
    expect(screenOf(doc)).toBeUndefined()
    expect(screenOf(doc, 'S-2')?.roundId).toBe(drawn.id)
    const newSrs = await docOf(reqWsId)
    expect(newSrs.behind).toBeNull()
    expect(newSrs.markdown).toContain('เลื่อนนัดเองได้ทุกวัน')
    expect(newSrs.markdown).toContain('เลื่อนนัด')
  }, 120_000)

  it('pages agreed with only a question answered still reach the design, and the introduction is kept', async () => {
    const { reqWsId, designId } = await sentBack()
    const db = await testDb()
    await db.update(workspaceVersions).set({ intro: 'บทนำเดิม' }).where(and(eq(workspaceVersions.workspaceId, designId), eq(workspaceVersions.n, 2)))
    const drawn = await redraw(reqWsId)
    expect((await call(sa, 'POST', `/workspaces/${reqWsId}/ops`, { base: 3, ops: [{ op: 'add', kind: 'question', fields: { title: 'เปิดวันหยุดไหม' } }] })).statusCode).toBe(200)
    expect((await call(sa, 'POST', `/workspaces/${reqWsId}/agree`, { n: 4 })).statusCode).toBe(200)
    // No element of the design differs, yet its pages do.
    expect((await call(sa, 'POST', `/workspaces/${designId}/rebase`)).json()).toMatchObject({ headN: 3, model: { basedOn: { n: 4 } } })
    const old = await docOf(designId)
    expect((await update(designId, old.behind!.state)).statusCode).toBe(200)
    const doc = await docOf(designId)
    expect(screenOf(doc)?.roundId).toBe(drawn.id)
    expect(doc.markdown).toContain('บทนำเดิม')
  }, 120_000)

  it('someone who may not agree the version sees what is newer but cannot update it; typed text is never dropped silently', async () => {
    const { reqWsId, designId, second } = await sentBack()
    await redraw(reqWsId)
    const asDev = (await call(dev, 'GET', `/workspaces/${designId}`)).json() as WorkspaceFullView
    expect(asDev.behind).toMatchObject({ canUpdate: false, total: 1 })
    expect((await call(dev, 'POST', `/workspaces/${designId}/document/update`, { state: asDev.behind!.state })).statusCode).toBe(403)

    const saved = await call(sa, 'PUT', `/tasks/${second}/draft`, { data: null, text: 'ข้อความที่พิมพ์เอง', checks: [], basis: null })
    expect(saved.statusCode, saved.body).toBe(200)
    const outdated = asDev.behind!.state
    const waits = await call(sa, 'POST', `/workspaces/${designId}/handoff`, { n: 2, outdated })
    expect(waits.statusCode).toBe(409)
    const { reason, waiting } = waits.json()
    expect({ reason, files: waiting.files }).toEqual({ reason: 'draft_changed', files: [] })
    expect((await call(sa, 'GET', `/tasks/${second}/draft`)).json().draft.text).toBe('ข้อความที่พิมพ์เอง')
    // Chosen twice over, the older document goes as it is.
    const off = await call(sa, 'POST', `/workspaces/${designId}/handoff`, { n: 2, outdated, dropDraft: [waiting.typedId] })
    expect(off.statusCode, off.body).toBe(200)
  }, 120_000)
})
