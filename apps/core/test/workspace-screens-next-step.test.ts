import type { FastifyInstance } from 'fastify'
import type { WorkspaceDocument, WorkspaceFullView, WorkspaceMockDoc, WorkspaceScreenRound, WorkspaceView } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AiGateway } from '../src/ai/gateway.js'
import { runDraft } from '../src/ai/drafter.js'
import type { AppDeps } from '../src/app.js'
import { attachments, projects, tasks, workItems, workspaceScreens } from '../src/db/schema.js'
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
  const off = await call(ba, 'POST', `/workspaces/${reqWsId}/handoff`, { n: saved.n })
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
    expect((await call(sa, 'POST', `/workspaces/${designWsId}/handoff`, { n: 2 })).statusCode).toBe(200)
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
})
