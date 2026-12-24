import type { FastifyInstance } from 'fastify'
import type { MyRequest, RequesterAsk, RequesterAskListItem, Task, WorkItemDetail, WorkspaceAskPreview, WorkspaceView } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { eq, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AiGateway } from '../src/ai/gateway.js'
import { events, notifications, projects, tasks, workItems, workspaceAsks, workspaces, workspaceScreens } from '../src/db/schema.js'
import { InlineJobQueue, type JobName } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { stopTurns } from '../src/workspace/team.js'
import { draftWorkspace } from '../src/workspace/turn.js'
import { turnStream } from './ai-mocks.js'
import { mockModels, resetDb, testConfig, testDb } from './helpers.js'
import { acceptStepAdvance, auth, withRev, login, makeApp, type Who } from './support.js'

/**
 * 1.94.0, the BA step as one workspace: the New feature and Software change workflows' BA step is one workspace task.
 * When it starts the AI drafts the requirement (no separate draft task); the BA sends the open questions to the
 * requester from the workspace (no separate questions task); the requester, staff or not, answers on a page that
 * shows only those questions and what they block, and the answers come in as a version.
 */

type Turn = { text?: string; toolCalls?: { name: string; input: unknown }[] }
function scripted(modelId: string) {
  const state = { turns: [] as Turn[], fallback: { text: 'done' } as Turn, oneCall: '{}', calls: 0, prompts: [] as string[], tools: [] as string[][], onCall: null as (() => Promise<void>) | null }
  const model = new MockLanguageModelV4({
    modelId,
    doStream: async (opts) => {
      state.calls++
      state.prompts.push(JSON.stringify(opts.prompt))
      const names = (opts.tools ?? []).map((t) => t.name)
      state.tools.push(names)
      await state.onCall?.()
      if (!names.length) return { stream: turnStream({ text: state.oneCall }) }
      return { stream: turnStream(state.turns.shift() ?? state.fallback) }
    },
  })
  return { model, state }
}
const toolCall = (name: string, input: unknown): Turn => ({ toolCalls: [{ name, input }] })

/** The AI's first draft: a story with a criterion, a rule, and two questions for the requester (one blocks the story). */
const DRAFT_TURNS = (): Turn[] => [
  toolCall('apply_ops', {
    ops: [
      { op: 'add', kind: 'goal', fields: { title: 'Patients reschedule without calling' } },
      { op: 'add', kind: 'story', fields: { title: 'Reschedule', role: 'patient', want: 'to move my appointment', so: 'I need not call the clinic', ac: [{ text: 'At most twice' }] } },
      { op: 'add', kind: 'rule', fields: { title: 'SECRET-RULE: staff override code 4321', stories: ['US-1'] } },
    ],
  }),
  toolCall('add_question', { question: 'Do public holidays count?', to: 'requester', blocks: ['US-1', 'BR-1'], checked: true }),
  toolCall('add_question', { question: 'Which SMS gateway?', to: 'requester', blocks: [], checked: true }),
  toolCall('add_question', { question: 'Which database table?', to: 'team', blocks: [], checked: true }),
  toolCall('submit_result', { reply: 'Drafted the first version: one story, a rule and three open questions.', summary: 'First draft' }),
]

let app: FastifyInstance
let queue: InlineJobQueue
let admin: Who
let pm: Who
let ba: Who
let dev: Who
let nurse: Who
let other: Who
let draft: ReturnType<typeof scripted>
/** Jobs this test's queue leaves alone (a test adds to it to run one by hand). */
let ignored: JobName[]

const call = async (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) => app.inject({ method, url, headers: auth(who), payload: (await withRev(url, payload)) as object | undefined })

async function boot() {
  const db = await testDb()
  draft = scripted('claude-opus-5-5')
  const fast = scripted('claude-haiku-5-5')
  const bus = new LiveBus()
  ignored = ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-effect', 'gitlab-mr-reconcile', 'phase-plan', 'step-suggest', 'topic-actions', 'task-briefing', 'knowledge-capture'] as never
  queue = new InlineJobQueue({
    ignore: ignored,
    onError: (err, name) => console.error(`JOB ${name}`, err),
  })
  const config = testConfig()
  app = await makeApp({ ai: new AiGateway({ db, bus, models: mockModels({ draft: draft.model, fast: fast.model }), config }), jobs: queue, bus, config })
  admin = await login(app, 'boss', { staff: true })
  pm = await login(app, 'pm', { staff: true })
  ba = await login(app, 'ba', { staff: true })
  dev = await login(app, 'dev', { staff: true })
  // The requester is not staff; another non-staff person tries the same pages.
  nurse = await login(app, 'nurse1')
  other = await login(app, 'nurse2')
}

async function project(opts: { noAi?: boolean } = {}): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name: 'นัดผู้ป่วยนอก', description: 'ระบบนัด' })).json() as { id: string }
  for (const [who, roles] of [[pm, ['PM']], [ba, ['BA']], [dev, ['DEV']]] as [Who, string[]][]) {
    expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  }
  if (opts.noAi) await (await testDb()).update(projects).set({ noAi: true }).where(eq(projects.id, id))
  return id
}

const detail = async (id: string): Promise<WorkItemDetail> => (await call(pm, 'GET', `/work-items/${id}`)).json()
const latest = async (id: string, key: string): Promise<Task | undefined> => (await detail(id)).tasks.filter((t) => t.templateTaskKey === key).at(-1)

/** A new item past intake: the BA step has started (its draft job ran). */
async function atBaStep(p: string, templateKey = 'new-feature'): Promise<{ itemId: string; taskId: string }> {
  const res = await call(pm, 'POST', `/projects/${p}/work-items`, { title: 'นัดตรวจติดตามออนไลน์', description: 'ให้ผู้ป่วยเลื่อนนัดเอง', templateKey, requesterId: nurse.id })
  expect(res.statusCode, res.body).toBe(201)
  const itemId = (res.json() as WorkItemDetail).id
  const intake = (await latest(itemId, 'accept-intake'))!
  if (intake.assigneeId !== pm.id) await call(pm, 'POST', `/tasks/${intake.id}/assign`, { personId: pm.id })
  expect((await call(pm, 'POST', `/tasks/${intake.id}/submit`, { text: '', decision: 'approve' })).statusCode).toBe(200)
  await acceptStepAdvance(app, pm, itemId)
  await queue.drain()
  const t = (await latest(itemId, 'clarify-requirements'))!
  if (t.assigneeId !== ba.id) expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: ba.id })).statusCode).toBe(200)
  return { itemId, taskId: t.id }
}

/** The workspace's head version (what a send names as `baseN`, as the preview gives it). */
async function headOf(id: string): Promise<number> {
  const [ws] = await (await testDb()).select({ headN: workspaces.headN }).from(workspaces).where(eq(workspaces.id, id))
  return ws!.headN
}

async function workspaceOf(itemId: string): Promise<string> {
  const [ws] = await (await testDb()).select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.workItemId, itemId))
  return ws!.id
}

describe('the BA step as one workspace (1.94.0)', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    await boot()
  }, 60_000)
  afterEach(async () => {
    await queue.drain()
    await app.close()
  })

  it('the step is one task; when it starts the AI drafts the workspace as the version after the seed', async () => {
    const p = await project()
    draft.state.turns = DRAFT_TURNS()
    const { itemId, taskId } = await atBaStep(p)
    const d = await detail(itemId)
    expect(d.tasks.filter((t) => t.stepKey === 'ba').map((t) => t.templateTaskKey)).toEqual(['clarify-requirements'])

    const id = await workspaceOf(itemId)
    const ws = (await call(ba, 'GET', `/workspaces/${id}`)).json() as WorkspaceView
    expect(ws).toMatchObject({ taskId, headN: 2, drafting: false })
    expect(ws.versions.map((v) => [v.n, v.source, v.authorKind])).toEqual([
      [1, 'seed', 'system'],
      [2, 'draft', 'ai'],
    ])
    expect(ws.model.stories).toHaveLength(1)
    expect(ws.model.questions.map((q) => [q.id, q.to, q.blocks])).toEqual([
      ['Q-1', 'requester', ['US-1', 'BR-1']],
      ['Q-2', 'requester', []],
      ['Q-3', 'team', []],
    ])
    // The AI's reply is in the chat, written for no one in particular; the draft counts against nobody's turns.
    expect(ws.messages.map((m) => [m.authorKind, m.authorName, m.versionN])).toEqual([['ai', null, 2]])
    expect(ws.ai.turnsLeft).toBe(60)
    // It was asked as Yoda, with the step's request, and could not sketch.
    expect(draft.state.prompts[0]).toContain("Yoda's request")
    expect(draft.state.tools[0]).not.toContain('sketch_screen')
    expect(ws.asking).toMatchObject({ requesterName: 'nurse1', canAsk: true, ask: null })
    const db = await testDb()
    expect((await db.select({ payload: events.payload }).from(events).where(eq(events.type, 'workspace.drafted'))).map((e) => e.payload)).toEqual([{ workspaceId: id, n: 2 }])

    // The job again (a retry, a duplicate): nothing new.
    const calls = draft.state.calls
    await draftWorkspace(app.deps, taskId)
    expect(draft.state.calls).toBe(calls)
    // A retry after a crash between the paid call and the version (no draft version, no stories) does not draft again
    // either: the attempt's start is recorded (security review of PR #182, L5).
    expect((await db.select().from(events).where(eq(events.type, 'workspace.draft_started'))).map((e) => e.taskId)).toEqual([taskId])
    await db.delete(events).where(eq(events.type, 'workspace.drafted'))
    await db.execute(sql`update workspace_versions set source = 'edit' where workspace_id = ${id} and source = 'draft'`)
    await db.execute(sql`update workspace_versions set model = (select model from workspace_versions where workspace_id = ${id} and n = 1) where workspace_id = ${id} and n = 2`)
    await db.update(workspaces).set({ headN: 1 }).where(eq(workspaces.id, id))
    await draftWorkspace(app.deps, taskId)
    expect(draft.state.calls).toBe(calls)
    await db.update(workspaces).set({ headN: 2 }).where(eq(workspaces.id, id))
    expect(((await call(ba, 'GET', `/workspaces/${id}`)).json() as WorkspaceView).headN).toBe(2)
  }, 60_000)

  // 1.117.14: the draft lists the screens too. The draft's own turn sketches none: their mockups are a job of its own
  // after the version is kept (1.117.21, ba-first-draft.test.ts).
  it('the draft lists the screens its stories imply: ids by code, checked, and sketches none itself', async () => {
    ignored.push('workspace-sketches')
    const p = await project()
    const [ops, ...rest] = DRAFT_TURNS()
    draft.state.turns = [
      ops!,
      toolCall('apply_ops', {
        ops: [
          { op: 'add', kind: 'screen', fields: { title: 'My appointments', detail: 'See and pick an appointment to move', stories: ['US-1'], states: [{ id: 'empty', label: 'No appointments' }] } },
          { op: 'add', kind: 'screen', fields: { title: 'Pick a new time', detail: 'Choose another slot', stories: ['US-1'] } },
          { op: 'add', kind: 'screen', fields: { title: 'Reports', stories: ['US-99'] } },
        ],
      }),
      ...rest,
    ]
    const { itemId, taskId } = await atBaStep(p)
    const id = await workspaceOf(itemId)
    const ws = (await call(ba, 'GET', `/workspaces/${id}`)).json() as WorkspaceView
    expect(ws.versions.map((v) => [v.n, v.source])).toEqual([[1, 'seed'], [2, 'draft']])
    // The screen of a story that does not exist is refused; the others are kept, in the same version as the stories.
    expect(ws.model.screens.map((s) => [s.id, s.title.en, s.stories, s.states.map((x) => x.id)])).toEqual([
      ['S-1', 'My appointments', ['US-1'], ['empty']],
      ['S-2', 'Pick a new time', ['US-1'], []],
    ])
    expect(ws.model.stories).toHaveLength(1)
    expect(draft.state.prompts[0]).toContain('screens: REQUIRED when people use the result on a screen')
    expect(draft.state.tools.flat()).not.toContain('sketch_screen')
    expect(await (await testDb()).select().from(workspaceScreens).where(eq(workspaceScreens.workspaceId, id))).toHaveLength(0)
    const calls = draft.state.calls
    await draftWorkspace(app.deps, taskId)
    expect(draft.state.calls).toBe(calls)
  }, 60_000)

  it('with step-by-step drafting off, the one-call draft holds the stories, the flow and the screens', async () => {
    const p = await project()
    const settings = (await call(admin, 'GET', '/admin/ai-settings')).json() as { stepAgent: Record<string, unknown> }
    expect((await call(admin, 'PATCH', '/admin/ai-settings', { stepAgent: { ...settings.stepAgent, draft: { ...(settings.stepAgent.draft as object), enabled: false } } })).statusCode).toBe(200)
    const ops = [
      { op: 'add', kind: 'story', as: '$s1', fields: { title: 'Reschedule', role: 'patient', want: 'to move it', so: 'no call', ac: [{ text: 'At most twice' }] } },
      { op: 'add', kind: 'flow', fields: { title: 'Main', stories: ['$s1'], nodes: [{ id: 'S', type: 'start', label: 'a' }, { id: 'E', type: 'end', label: 'b' }], edges: [{ from: 'S', to: 'E' }] } },
      ...Array.from({ length: 32 }, (_, i) => ({ op: 'add', kind: 'term', fields: { title: `Term ${i + 1}` } })),
      ...Array.from({ length: 3 }, (_, i) => ({ op: 'add', kind: 'screen', fields: { title: `Screen ${i + 1}`, stories: ['$s1'] } })),
    ]
    draft.state.oneCall = JSON.stringify({ reply: 'Drafted.', summary: 'First draft', ops })
    const { itemId } = await atBaStep(p)
    const ws = (await call(ba, 'GET', `/workspaces/${await workspaceOf(itemId)}`)).json() as WorkspaceView
    expect(draft.state.tools[0]).toEqual([])
    expect(ws.versions.at(-1)).toMatchObject({ n: 2, source: 'draft' })
    expect(ws.model.terms).toHaveLength(32)
    expect(ws.model.screens.map((s) => [s.id, s.stories])).toEqual([['S-1', ['US-1']], ['S-2', ['US-1']], ['S-3', ['US-1']]])
  }, 60_000)

  it('a stopped draft keeps nothing (no screens either) and does not start again', async () => {
    const p = await project()
    draft.state.turns = [toolCall('apply_ops', { ops: [{ op: 'add', kind: 'story', fields: { title: 'Reschedule', ac: [{ text: 'x' }] } }, { op: 'add', kind: 'screen', fields: { title: 'My appointments', stories: ['US-1'] } }] })]
    draft.state.onCall = async () => {
      if (draft.state.calls === 2) for (const w of await (await testDb()).select({ id: workspaces.id }).from(workspaces)) stopTurns(w.id)
    }
    const { itemId, taskId } = await atBaStep(p)
    const id = await workspaceOf(itemId)
    const ws = (await call(ba, 'GET', `/workspaces/${id}`)).json() as WorkspaceView
    expect(ws).toMatchObject({ headN: 1, drafting: false })
    expect(ws.model.screens).toEqual([])
    draft.state.onCall = null
    const calls = draft.state.calls
    await draftWorkspace(app.deps, taskId)
    expect(draft.state.calls).toBe(calls)
  }, 60_000)

  it('no draft, so no screens and no AI call: an archived project, no budget left, a restricted item, a BA who wrote first', async () => {
    ignored.push('workspace-draft')
    const db = await testDb()
    const p = await project()
    const { itemId, taskId } = await atBaStep(p)
    const id = ((await call(ba, 'POST', `/tasks/${taskId}/workspace`)).json() as { id: string }).id
    const skipped = async () => {
      // Each case starts afresh: the attempt's start is not what stops it.
      await db.delete(events).where(eq(events.type, 'workspace.draft_started'))
      draft.state.turns = DRAFT_TURNS()
      await draftWorkspace(app.deps, taskId)
      expect(draft.state.calls).toBe(0)
      expect(await headOf(id)).toBe(1)
    }
    await db.update(projects).set({ status: 'archived' }).where(eq(projects.id, p))
    await skipped()
    await db.update(projects).set({ status: 'active', aiBudgetUsd: '0' }).where(eq(projects.id, p))
    await skipped()
    await db.update(projects).set({ aiBudgetUsd: null }).where(eq(projects.id, p))
    const [item] = await db.select({ title: workItems.title }).from(workItems).where(eq(workItems.id, itemId))
    await db.update(workItems).set({ title: 'ขอรายชื่อผู้ป่วยนัดทั้งหมด' }).where(eq(workItems.id, itemId))
    await skipped()
    await db.update(workItems).set({ title: item!.title }).where(eq(workItems.id, itemId))

    // The BA wrote a story first: theirs stays as it is.
    expect((await call(ba, 'POST', `/workspaces/${id}/ops`, { base: 1, ops: [{ op: 'add', kind: 'story', fields: { title: 'เลื่อนนัดเอง' } }] })).statusCode).toBe(200)
    await db.delete(events).where(eq(events.type, 'workspace.draft_started'))
    await draftWorkspace(app.deps, taskId)
    expect(draft.state.calls).toBe(0)
    const ws = (await call(ba, 'GET', `/workspaces/${id}`)).json() as WorkspaceView
    expect(ws.model.stories.map((x) => x.title.team)).toEqual(['เลื่อนนัดเอง'])
    expect(ws.model.screens).toEqual([])
  }, 60_000)

  it('the Software change workflow too; a "no AI" project starts with the BA writing (no draft, no call)', async () => {
    const p = await project()
    draft.state.turns = DRAFT_TURNS()
    const sc = await atBaStep(p, 'software-change')
    expect((await detail(sc.itemId)).tasks.filter((t) => t.stepKey === 'ba').map((t) => t.templateTaskKey)).toEqual(['clarify-requirements'])
    expect(((await call(ba, 'GET', `/workspaces/${await workspaceOf(sc.itemId)}`)).json() as WorkspaceView).versions.at(-1)).toMatchObject({ source: 'draft' })

    const q = await project({ noAi: true })
    const calls = draft.state.calls
    const { itemId, taskId } = await atBaStep(q)
    expect(draft.state.calls).toBe(calls)
    expect(await (await testDb()).select().from(workspaces).where(eq(workspaces.workItemId, itemId))).toHaveLength(0)
    // The BA opens it: the seed only, and the chat says why there is no AI.
    const res = await call(ba, 'POST', `/tasks/${taskId}/workspace`)
    const ws = (await call(ba, 'GET', `/workspaces/${(res.json() as { id: string }).id}`)).json() as WorkspaceView
    expect(ws).toMatchObject({ headN: 1, ai: { available: false, reason: 'no_ai' } })
  }, 60_000)

  it('the BA asks the requester; the requester (not staff) answers on a page with only those questions and what they block', async () => {
    const p = await project()
    draft.state.turns = DRAFT_TURNS()
    const { itemId, taskId } = await atBaStep(p)
    const id = await workspaceOf(itemId)

    // Only an editor asks, and only the requester's open questions.
    expect((await call(dev, 'POST', `/workspaces/${id}/asks`, { baseN: await headOf(id), questionIds: ['Q-1'] })).statusCode).toBe(403)
    expect((await call(nurse, 'POST', `/workspaces/${id}/asks`, { baseN: await headOf(id), questionIds: ['Q-1'] })).statusCode).toBe(403)
    expect((await call(ba, 'POST', `/workspaces/${id}/asks`, { baseN: await headOf(id), questionIds: ['Q-3'] })).json()).toMatchObject({ reason: 'unknown_question' })
    // Each question is named (ticked after reading the preview); "send all" is no longer a request (review M2).
    expect((await call(ba, 'POST', `/workspaces/${id}/asks`, { baseN: await headOf(id), note: 'x' })).statusCode).toBe(400)
    // The preview: each question exactly as the requester will read it. Editors only.
    const preview = (await call(ba, 'GET', `/workspaces/${id}/asks/preview`)).json() as WorkspaceAskPreview
    expect(preview.questions.map((q) => [q.id, q.blocks.map((b) => b.id)])).toEqual([
      ['Q-1', ['US-1']],
      ['Q-2', []],
    ])
    expect(JSON.stringify(preview)).not.toContain('SECRET-RULE')
    for (const who of [dev, nurse]) expect((await call(who, 'GET', `/workspaces/${id}/asks/preview`)).statusCode).toBe(403)
    const sent = await call(ba, 'POST', `/workspaces/${id}/asks`, { baseN: await headOf(id), questionIds: ['Q-1', 'Q-2'], note: 'ช่วยตอบภายในวันศุกร์' })
    expect(sent.statusCode, sent.body).toBe(200)
    const view = sent.json() as WorkspaceView
    expect(view.asking!.ask).toMatchObject({ state: 'open', questionIds: ['Q-1', 'Q-2'] })
    expect(view.messages.at(-1)).toMatchObject({ authorKind: 'person', authorName: 'ba', text: 'ส่งคำถาม Q-1, Q-2 ให้ผู้ขอตอบแล้ว' })
    const askId = view.asking!.ask!.id

    // A notification and an entry on the requester's pages (no task).
    const db = await testDb()
    const notes = await db.select().from(notifications).where(eq(notifications.personId, nurse.id))
    expect(notes.find((n) => n.link === `/questions/${askId}`)).toMatchObject({ kind: 'request_update', title: 'ทีมมีคำถามถึงคุณ 2 ข้อ' })
    expect(((await call(nurse, 'GET', '/me/asks')).json() as RequesterAskListItem[]).map((a) => [a.id, a.count, a.askedBy])).toEqual([[askId, 2, 'ba']])
    expect(((await call(nurse, 'GET', '/me/requests')).json() as MyRequest[]).find((r) => r.workItemId === itemId)).toMatchObject({ status: 'waiting_for_you' })
    expect((await call(other, 'GET', '/me/asks')).json()).toEqual([])

    // The page: the questions and the elements they block, in plain words; never the rule, the team's question, the
    // chat or the versions.
    const page = (await call(nurse, 'GET', `/me/asks/${askId}`)).json() as RequesterAsk
    expect(page).toMatchObject({ state: 'open', note: 'ช่วยตอบภายในวันศุกร์', askedBy: 'ba', workItemTitle: 'นัดตรวจติดตามออนไลน์' })
    expect(page.questions.map((q) => [q.id, q.blocks.map((b) => b.id)])).toEqual([
      ['Q-1', ['US-1']],
      ['Q-2', []],
    ])
    expect(page.questions[0]!.blocks[0]!.lines).toEqual(['ในฐานะ patient ต้องการ to move my appointment เพื่อ I need not call the clinic', '• At most twice'])
    expect(page.questions).toEqual(preview.questions.map((q) => ({ ...q, answer: null, teamDecides: false })))
    const raw = JSON.stringify(page)
    for (const hidden of ['SECRET-RULE', 'BR-1', 'Which database table', 'Q-3', 'Drafted the first version', 'versions', 'messages', 'model']) expect(raw).not.toContain(hidden)
    // Nobody else reads it (other people, the BA, an admin): 404; the requester still cannot open the workspace.
    for (const who of [other, ba, admin]) expect((await call(who, 'GET', `/me/asks/${askId}`)).statusCode).toBe(404)
    expect((await call(other, 'POST', `/me/asks/${askId}/answers`, { answers: [{ id: 'Q-1', answer: 'x' }] })).statusCode).toBe(404)
    expect((await call(nurse, 'GET', `/workspaces/${id}`)).statusCode).toBe(403)
    expect((await call(nurse, 'GET', '/me/asks/not-a-uuid')).statusCode).toBe(400)

    // What was sent is what the page shows: the team's later edits to the story never reach it (review M1).
    const now = (await call(ba, 'GET', `/workspaces/${id}`)).json() as WorkspaceView
    expect((await call(ba, 'POST', `/workspaces/${id}/ops`, { base: now.headN, ops: [{ op: 'update', id: 'US-1', fields: { want: 'INTERNAL: vendor X workaround' } }] })).statusCode).toBe(200)
    expect(JSON.stringify((await call(nurse, 'GET', `/me/asks/${askId}`)).json())).not.toContain('INTERNAL')
    // A sent question the BA turns into a team question leaves the requester's page.
    const head = (await call(ba, 'GET', `/workspaces/${id}`)).json() as WorkspaceView
    expect((await call(ba, 'POST', `/workspaces/${id}/ops`, { base: head.headN, ops: [{ op: 'update', id: 'Q-2', fields: { to: 'team' } }] })).statusCode).toBe(200)
    expect(((await call(nurse, 'GET', `/me/asks/${askId}`)).json() as RequesterAsk).questions.map((q) => q.id)).toEqual(['Q-1'])
    const back = (await call(ba, 'GET', `/workspaces/${id}`)).json() as WorkspaceView
    expect((await call(ba, 'POST', `/workspaces/${id}/ops`, { base: back.headN, ops: [{ op: 'update', id: 'Q-2', fields: { to: 'requester' } }] })).statusCode).toBe(200)

    // Answers: one answered, one left to the team, and an id that was not asked (ignored).
    expect((await call(nurse, 'POST', `/me/asks/${askId}/answers`, { answers: [{ id: 'Q-1', answer: '  ' }] })).json()).toMatchObject({ reason: 'no_answers' })
    const ans = await call(nurse, 'POST', `/me/asks/${askId}/answers`, {
      answers: [
        { id: 'Q-1', answer: 'ไม่นับวันหยุดราชการ' },
        { id: 'Q-2', answer: '', teamDecides: true },
        { id: 'Q-3', answer: 'ตาราง appointments' },
      ],
    })
    expect(ans.statusCode, ans.body).toBe(200)
    expect(ans.json()).toMatchObject({ state: 'answered', questions: [{ id: 'Q-1', answer: 'ไม่นับวันหยุดราชการ' }, { id: 'Q-2', teamDecides: true }] })
    const after = (await call(ba, 'GET', `/workspaces/${id}`)).json() as WorkspaceView
    expect(after.versions.at(-1)).toMatchObject({ n: after.headN, source: 'answers', authorKind: 'person', authorName: 'nurse1' })
    expect(after.model.questions.map((q) => [q.id, q.answer?.team ?? null])).toEqual([
      ['Q-1', 'ไม่นับวันหยุดราชการ'],
      ['Q-2', 'ผู้ขอให้ทีมตัดสิน (the requester leaves it to the team)'],
      ['Q-3', null],
    ])
    expect(after.asking!.ask).toMatchObject({ id: askId, state: 'answered', answeredN: after.headN })
    expect(after.messages.at(-1)).toMatchObject({ authorName: 'nurse1', versionN: after.headN, text: `ผู้ขอตอบคำถาม Q-1, Q-2 เป็นฉบับที่ ${after.headN}` })
    // The BA hears of it; the requester's list is empty again; once is all.
    expect((await db.select().from(notifications).where(eq(notifications.personId, ba.id))).find((n) => n.link === `/workspaces/${id}`)).toBeTruthy()
    expect((await call(nurse, 'GET', '/me/asks')).json()).toEqual([])
    expect((await call(nurse, 'POST', `/me/asks/${askId}/answers`, { answers: [{ id: 'Q-1', answer: 'อีกครั้ง' }] })).json()).toMatchObject({ reason: 'ask_closed' })
    // Nothing left to ask.
    expect((await call(ba, 'POST', `/workspaces/${id}/asks`, { baseN: await headOf(id), questionIds: ['Q-1'] })).json()).toMatchObject({ reason: 'no_open_questions' })
    const types = (await db.select({ type: events.type }).from(events).where(eq(events.workItemId, itemId))).map((e) => e.type)
    expect(types).toEqual(expect.arrayContaining(['workspace.asked', 'workspace.ask_answered']))
    // The step's task is still the BA's to hand off (approval stays its own task after it).
    expect((await latest(itemId, 'clarify-requirements'))!.state).not.toBe('accepted')
    expect(taskId).toBeTruthy()
  }, 60_000)

  it('asking again adds to the open ask; handing off closes it and the requester can no longer answer', async () => {
    const p = await project()
    draft.state.turns = DRAFT_TURNS()
    const { itemId } = await atBaStep(p)
    const id = await workspaceOf(itemId)
    const first = ((await call(ba, 'POST', `/workspaces/${id}/asks`, { baseN: await headOf(id), questionIds: ['Q-1'] })).json() as WorkspaceView).asking!.ask!
    const second = ((await call(ba, 'POST', `/workspaces/${id}/asks`, { baseN: await headOf(id), questionIds: ['Q-2'] })).json() as WorkspaceView).asking!.ask!
    expect(second).toMatchObject({ id: first.id, questionIds: ['Q-1', 'Q-2'] })
    const db = await testDb()
    // Notified again for the added question (a new count), once per count.
    expect((await db.select().from(notifications).where(eq(notifications.personId, nurse.id))).filter((n) => n.link === `/questions/${first.id}`)).toHaveLength(2)

    // The BA agrees the version and hands off: the ask closes.
    const ws = (await call(ba, 'GET', `/workspaces/${id}`)).json() as WorkspaceView
    expect((await call(ba, 'POST', `/workspaces/${id}/agree`, { n: ws.headN })).statusCode).toBe(200)
    const off = await call(ba, 'POST', `/workspaces/${id}/handoff`, { n: ws.headN })
    expect(off.statusCode, off.body).toBe(200)
    const [ask] = await db.select().from(workspaceAsks).where(eq(workspaceAsks.id, first.id))
    expect(ask!.state).toBe('closed')
    expect((await call(nurse, 'GET', '/me/asks')).json()).toEqual([])
    // A closed ask shows no questions any more, only that it is no longer needed (review M1).
    expect((await call(nurse, 'GET', `/me/asks/${first.id}`)).json()).toMatchObject({ state: 'closed', questions: [], note: null })
    expect((await call(nurse, 'POST', `/me/asks/${first.id}/answers`, { answers: [{ id: 'Q-1', answer: 'x' }] })).json()).toMatchObject({ reason: 'ask_closed' })
    // The hand-off's result keeps the requirements form other steps read; the requester's sign-off is next.
    const clarify = (await latest(itemId, 'clarify-requirements'))!
    expect(clarify.state).toBe('accepted')
    expect((clarify.result as { data?: { view?: string } }).data?.view).toBe('requirements')
    await acceptStepAdvance(app, pm, itemId)
    expect((await latest(itemId, 'signoff-scope'))!).toMatchObject({ assigneeId: nurse.id })
  }, 60_000)

  // Security review of PR #182: an ask ends with its task (L2), sends are counted (L3), a reused id is not the sent
  // question (L4).
  it('an ask ends with its task; sends are counted; a question id reused after a restore is not the one sent', async () => {
    const p = await project()
    draft.state.turns = DRAFT_TURNS()
    const { itemId, taskId } = await atBaStep(p)
    const id = await workspaceOf(itemId)
    const db = await testDb()
    const ask = ((await call(ba, 'POST', `/workspaces/${id}/asks`, { baseN: await headOf(id), questionIds: ['Q-1', 'Q-2'] })).json() as WorkspaceView).asking!.ask!

    // L4: the BA restores the draft and the AI-less edit adds a different question that takes the id Q-2 back.
    const ws = (await call(ba, 'GET', `/workspaces/${id}`)).json() as WorkspaceView
    expect((await call(ba, 'POST', `/workspaces/${id}/ops`, { base: ws.headN, ops: [{ op: 'remove', id: 'Q-2', reason: 'not needed' }] })).statusCode).toBe(200)
    const v2 = (await call(ba, 'GET', `/workspaces/${id}`)).json() as WorkspaceView
    // Simulate the id coming back with other words (a restore resets the counter).
    const model = { ...v2.model, questions: [...v2.model.questions, { id: 'Q-2', title: { team: 'INTERNAL: may we reuse the vendor contract?', en: '' }, to: 'requester', answer: null, blocks: ['US-1'] }] }
    await db.execute(sql`update workspace_versions set model = ${JSON.stringify(model)}::jsonb where workspace_id = ${id} and n = ${v2.headN}`)
    const page = (await call(nurse, 'GET', `/me/asks/${ask.id}`)).json() as RequesterAsk
    expect(page.questions.map((q) => q.id)).toEqual(['Q-1'])
    expect(JSON.stringify(page)).not.toContain('INTERNAL')
    const ans = await call(nurse, 'POST', `/me/asks/${ask.id}/answers`, { answers: [{ id: 'Q-2', answer: 'ใช่' }, { id: 'Q-1', answer: 'ไม่นับ' }] })
    expect(ans.statusCode, ans.body).toBe(200)
    const after = (await call(ba, 'GET', `/workspaces/${id}`)).json() as WorkspaceView
    expect(after.model.questions.find((q) => q.id === 'Q-2')!.answer).toBeNull()

    // L3: re-sends merge into one ask, but each send counts: ten a day.
    for (let i = 0; i < 10; i++) await db.insert(events).values({ type: 'workspace.asked', projectId: p, workItemId: itemId, taskId, payload: { workspaceId: id } } as never)
    await db.update(workspaceAsks).set({ state: 'closed' }).where(eq(workspaceAsks.workspaceId, id))
    const fresh = (await call(ba, 'GET', `/workspaces/${id}`)).json() as WorkspaceView
    expect((await call(ba, 'POST', `/workspaces/${fresh.id}/ops`, { base: fresh.headN, ops: [{ op: 'add', kind: 'question', fields: { title: 'อีกข้อ', to: 'requester' } }] })).statusCode).toBe(200)
    const qid = ((await call(ba, 'GET', `/workspaces/${id}`)).json() as WorkspaceView).model.questions.at(-1)!.id
    expect((await call(ba, 'POST', `/workspaces/${id}/asks`, { baseN: await headOf(id), questionIds: [qid] })).json()).toMatchObject({ reason: 'ask_limit' })
    await db.delete(events).where(eq(events.type, 'workspace.asked'))
    const again = ((await call(ba, 'POST', `/workspaces/${id}/asks`, { baseN: await headOf(id), questionIds: [qid] })).json() as WorkspaceView).asking!.ask!

    // L2: the BA's task ends another way (not a hand-off): the ask is shown closed, closes, and stops "waiting for you".
    expect(((await call(nurse, 'GET', '/me/requests')).json() as MyRequest[]).find((r) => r.workItemId === itemId)).toMatchObject({ status: 'waiting_for_you' })
    await db.update(tasks).set({ state: 'submitted' }).where(eq(tasks.id, taskId))
    expect(((await call(nurse, 'GET', '/me/requests')).json() as MyRequest[]).find((r) => r.workItemId === itemId)!.status).not.toBe('waiting_for_you')
    expect((await call(nurse, 'GET', `/me/asks/${again.id}`)).json()).toMatchObject({ state: 'closed', questions: [] })
    expect((await db.select().from(workspaceAsks).where(eq(workspaceAsks.id, again.id)))[0]!.state).toBe('closed')
    expect((await call(nurse, 'POST', `/me/asks/${again.id}/answers`, { answers: [{ id: qid, answer: 'x' }] })).json()).toMatchObject({ reason: 'ask_closed' })
  }, 60_000)

  // Security re-review of PR #182: a send names the head it was read at (N1); what is sent and previewed is bounded (N2).
  it('a send after the head moved is refused; the preview leaves out waiting questions; lines, elements and the snapshot are bounded', async () => {
    const p = await project()
    draft.state.turns = DRAFT_TURNS()
    const { itemId } = await atBaStep(p)
    const id = await workspaceOf(itemId)
    const db = await testDb()

    // N1: the BA read the preview at its head; an edit lands; the send is refused and the dialog reads again.
    const read = (await call(ba, 'GET', `/workspaces/${id}/asks/preview`)).json() as WorkspaceAskPreview
    expect(read.headN).toBe(await headOf(id))
    const ws = (await call(ba, 'GET', `/workspaces/${id}`)).json() as WorkspaceView
    expect((await call(ba, 'POST', `/workspaces/${id}/ops`, { base: ws.headN, ops: [{ op: 'add', kind: 'goal', fields: { title: 'ลดสายโทรเข้า' } }] })).statusCode).toBe(200)
    const moved = await call(ba, 'POST', `/workspaces/${id}/asks`, { baseN: read.headN, questionIds: ['Q-1'] })
    expect(moved.statusCode).toBe(409)
    expect(moved.json()).toMatchObject({ reason: 'head_moved' })
    expect(await db.select().from(workspaceAsks).where(eq(workspaceAsks.workspaceId, id))).toHaveLength(0)
    const again = (await call(ba, 'GET', `/workspaces/${id}/asks/preview`)).json() as WorkspaceAskPreview
    const sent = await call(ba, 'POST', `/workspaces/${id}/asks`, { baseN: again.headN, questionIds: ['Q-1'] })
    expect(sent.statusCode, sent.body).toBe(200)
    // N2: the preview holds only what can still be sent (Q-1 waits in the open ask).
    expect(((await call(ba, 'GET', `/workspaces/${id}/asks/preview`)).json() as WorkspaceAskPreview).questions.map((q) => q.id)).toEqual(['Q-2'])

    // N2: large stories, blocked by many questions. Each line and each element is cut; a snapshot too large is refused.
    await db.update(workspaceAsks).set({ state: 'closed' }).where(eq(workspaceAsks.workspaceId, id))
    const v = (await call(ba, 'GET', `/workspaces/${id}`)).json() as WorkspaceView
    const us1 = v.model.stories.find((s) => s.id === 'US-1')!
    const big = (c: string) => ({ team: c.repeat(1900), en: '' })
    const stories = Array.from({ length: 8 }, (_, i) => ({ ...us1, id: `US-${10 + i}`, title: big('ท'), want: big('w'), ac: Array.from({ length: 20 }, () => ({ ...us1.ac[0]!, text: big('a') })) }))
    const questions = Array.from({ length: 30 }, (_, i) => ({ id: `Q-${10 + i}`, title: big('q'), to: 'requester', answer: null, blocks: stories.map((s) => s.id) }))
    const model = { ...v.model, stories: [...v.model.stories, ...stories], questions: [...v.model.questions, ...questions] }
    await db.execute(sql`update workspace_versions set model = ${JSON.stringify(model)}::jsonb where workspace_id = ${id} and n = ${v.headN}`)
    const preview = (await call(ba, 'GET', `/workspaces/${id}/asks/preview`)).json() as WorkspaceAskPreview
    expect(preview.questions.length).toBeLessThanOrEqual(30)
    const q = preview.questions.find((x) => x.id === 'Q-10')!
    expect([...q.question].length).toBe(500)
    expect(q.question.endsWith('…')).toBe(true)
    for (const b of q.blocks) {
      expect([...b.title].length).toBeLessThanOrEqual(500)
      for (const l of b.lines) expect([...l].length).toBeLessThanOrEqual(500)
      expect(b.title.length + b.lines.reduce((n, l) => n + l.length, 0)).toBeLessThanOrEqual(4000)
    }
    const ids = questions.map((x) => x.id)
    const tooLarge = await call(ba, 'POST', `/workspaces/${id}/asks`, { baseN: preview.headN, questionIds: ids })
    expect(tooLarge.statusCode).toBe(422)
    expect(tooLarge.json()).toMatchObject({ reason: 'ask_too_large' })
    // A few of them fit.
    const few = await call(ba, 'POST', `/workspaces/${id}/asks`, { baseN: preview.headN, questionIds: ids.slice(0, 3) })
    expect(few.statusCode, few.body).toBe(200)
  }, 60_000)
})
