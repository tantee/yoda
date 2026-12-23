import type { FastifyInstance } from 'fastify'
import type { Task, WorkItemDetail, WorkspaceView } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AiGateway } from '../src/ai/gateway.js'
import { runDraft } from '../src/ai/drafter.js'
import type { AppDeps } from '../src/app.js'
import { aiCalls, events, projects, tasks, workItems, workspaceMessages, workspaces, workspaceVersions } from '../src/db/schema.js'
import { autoDraftDesignWorkspace } from '../src/workspace/design-turn.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { turnStream } from './ai-mocks.js'
import { mockModels, resetDb, seedWorkflow193, testConfig, testDb } from './helpers.js'
import { acceptStepAdvance, auth, withRev, login, makeApp, type Who } from './support.js'

/**
 * 1.117.8: a design workspace opened for a design task (one with the design workspace, no separate AI draft task) is
 * drafted by the AI when it is first opened: one system turn from the agreed requirement and the exploration report,
 * version source `draft`, with the chat reply and audit events. Idempotent and guarded (no AI, archived, unavailable,
 * over budget, user edits/chat already there, a turn running); opening the workspace of the AI draft-design task and
 * running that task too makes one draft, never two.
 */

type Turn = { text?: string; toolCalls?: { name: string; input: unknown }[] }

function scripted(modelId: string) {
  const state = {
    turns: [] as Turn[],
    fallback: { text: 'done' } as Turn,
    oneCall: '{}',
    calls: 0,
    prompts: [] as string[],
    tools: [] as string[][],
    before: null as null | (() => Promise<void>),
  }
  const model = new MockLanguageModelV4({
    modelId,
    doStream: async (opts) => {
      state.calls++
      const before = state.before
      state.before = null
      if (before) await before()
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
let nurse: Who
let draft: ReturnType<typeof scripted>

const call = async (who: Who, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: (await withRev(url, payload)) as object | undefined })

async function boot() {
  const db = await testDb()
  draft = scripted('claude-opus-5-5')
  const fast = scripted('claude-haiku-5-5')
  const bus = new LiveBus()
  queue = new InlineJobQueue({
    onError: (err, name, id) => console.warn(`test job ${name} ${id} failed`, err),
    ignore: ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-effect', 'gitlab-mr-reconcile', 'phase-plan', 'step-suggest', 'topic-actions', 'task-briefing', 'agent-task-dispatch'] as never,
  })
  const config = testConfig()
  app = await makeApp({ ai: new AiGateway({ db, bus, models: mockModels({ draft: draft.model, fast: fast.model }), config }), jobs: queue, bus, config })
  admin = await login(app, 'boss', { staff: true })
  pm = await login(app, 'pm', { staff: true })
  ba = await login(app, 'ba', { staff: true })
  sa = await login(app, 'sa', { staff: true })
  dev = await login(app, 'dev', { staff: true })
  nurse = await login(app, 'nurse1')
}

async function project(opts: { noAi?: boolean } = {}): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name: 'นัดผู้ป่วยนอก', description: 'ระบบนัด' })).json() as { id: string }
  for (const [who, roles] of [[pm, ['PM']], [ba, ['BA']], [sa, ['SA']], [dev, ['DEV']]] as [Who, string[]][]) {
    const r = await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })
    expect(r.statusCode, `${who.id} ${roles}: ${r.body}`).toBe(200)
  }
  if (opts.noAi) await (await testDb()).update(projects).set({ noAi: true }).where(eq(projects.id, id))
  return id
}

const detail = async (id: string): Promise<WorkItemDetail> => (await call(pm, 'GET', `/work-items/${id}`)).json()
const latest = async (id: string, key: string): Promise<Task | undefined> => (await detail(id)).tasks.filter((t) => t.templateTaskKey === key).at(-1)

async function assign(id: string, key: string, who: Who): Promise<Task> {
  const t = (await latest(id, key))!
  if (t.assigneeId !== who.id) {
    const r = await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: who.id })
    expect(r.statusCode, `${key} (${t.state}, ${t.executor}): ${r.body}`).toBe(200)
  }
  return t
}
async function drive(id: string, key: string, who: Who, result: Record<string, unknown> = { text: 'ok' }): Promise<void> {
  const t = await assign(id, key, who)
  const res = await call(who, 'POST', `/tasks/${t.id}/submit`, result)
  expect(res.statusCode, `${key}: ${res.body}`).toBe(200)
  await acceptStepAdvance(app, pm, id)
}
const approve = { text: '', decision: 'approve' }

const DRAFT_DATA = {
  view: 'requirements',
  version: 1,
  stories: [
    { id: 'US-1', role: 'ผู้ป่วย', want: 'เลื่อนนัดเอง', so: 'ไม่ต้องโทรหาคลินิก', ac: [{ id: 'AC-1.1', text: 'เลื่อนได้ไม่เกิน 2 ครั้ง' }] },
    { id: 'US-2', role: 'พยาบาล', want: 'เห็นนัดที่ถูกเลื่อน', so: 'จัดคิวได้', ac: [{ id: 'AC-2.1', text: 'เห็นภายใน 1 นาที' }] },
  ],
  outOfScope: [],
  openQuestions: [],
}
const REPORT = 'The appointments live in `apps/api/src/appointments/service.ts`; reminders are sent by apps/api/src/jobs/reminder.ts (a cron job).'

/** A new feature through the BA step to the SA step (the requirements workspace agreed at version 1 and handed in). */
async function atSaStep(p: string): Promise<{ itemId: string; reqWs: string }> {
  const res = await call(pm, 'POST', `/projects/${p}/work-items`, { title: 'นัดตรวจติดตามออนไลน์', description: 'ให้ผู้ป่วยเลื่อนนัดเอง', templateKey: 'new-feature', requesterId: nurse.id })
  expect(res.statusCode, res.body).toBe(201)
  const itemId = (res.json() as WorkItemDetail).id
  await drive(itemId, 'accept-intake', pm, approve)
  await drive(itemId, 'draft-requirements', ba, { text: 'ข้อกำหนด' })
  const db = await testDb()
  const d = (await latest(itemId, 'draft-requirements'))!
  await db.update(tasks).set({ result: { text: 'ข้อกำหนด', attachmentIds: [], data: DRAFT_DATA } as never }).where(eq(tasks.id, d.id))
  await drive(itemId, 'answer-questions', nurse, { text: 'ไม่มี', data: { view: 'questions', version: 1, answers: [] } })
  const clarify = await assign(itemId, 'clarify-requirements', ba)
  const reqWs = ((await call(ba, 'POST', `/tasks/${clarify.id}/workspace`)).json() as { id: string }).id
  expect((await call(ba, 'POST', `/workspaces/${reqWs}/agree`, { n: 1 })).statusCode).toBe(200)
  expect((await call(ba, 'POST', `/workspaces/${reqWs}/handoff`, { n: 1 })).statusCode).toBe(200)
  await acceptStepAdvance(app, pm, itemId)
  await drive(itemId, 'signoff-scope', nurse, approve)
  const explore = (await latest(itemId, 'explore-existing'))!
  if (explore.state === 'accepted') await db.update(tasks).set({ result: { text: REPORT, attachmentIds: [] } as never }).where(eq(tasks.id, explore.id))
  else await drive(itemId, 'explore-existing', sa, { text: REPORT })
  return { itemId, reqWs }
}

/**
 * The item at the SA step's person design task (`design-system`), with the AI draft task already accepted by a person:
 * no design workspace exists yet. This is the case the owner asked to pre-generate by default on first open.
 */
async function atDesignTask(p: string): Promise<{ itemId: string; reqWs: string; taskId: string }> {
  const { itemId, reqWs } = await atSaStep(p)
  await drive(itemId, 'draft-design', sa, { text: 'แบบระบบ (ร่าง)' })
  const t = await assign(itemId, 'design-system', sa)
  const open = (await detail(itemId)).tasks.find((x) => x.id === t.id)!
  expect(open).toMatchObject({ state: 'open', workspace: 'design' })
  return { itemId, reqWs, taskId: open.id }
}

const openDesign = async (who: Who, taskId: string): Promise<string> => {
  const res = await call(who, 'POST', `/tasks/${taskId}/workspace`)
  expect(res.statusCode, res.body).toBe(200)
  return (res.json() as { id: string }).id
}
const viewOf = async (who: Who, id: string): Promise<WorkspaceView> => (await call(who, 'GET', `/workspaces/${id}`)).json() as WorkspaceView

const DRAFT_OPS = [
  { op: 'add', kind: 'component', fields: { title: 'Appointments database', type: 'database', tech: 'PostgreSQL' }, as: '$db' },
  { op: 'add', kind: 'component', fields: { title: 'Appointment service', type: 'service', tech: 'Node', uses: [{ to: '$db', label: 'reads and writes' }], stories: ['US-1'] }, as: '$svc' },
  {
    op: 'add',
    kind: 'table',
    fields: { title: 'appointment_reschedules', columns: [{ name: 'id', type: 'uuid', key: 'pk', nullable: false }, { name: 'appointment_id', type: 'uuid', key: 'fk' }], stories: ['US-1'] },
  },
  { op: 'add', kind: 'api', fields: { title: 'Reschedule an appointment', method: 'POST', path: '/appointments/{id}/reschedule', component: '$svc', stories: ['US-1'] } },
  {
    op: 'add',
    kind: 'sequence',
    fields: {
      title: 'Reschedule',
      participants: ['$svc', '$db'],
      messages: [
        { from: '$svc', to: '$db', label: 'move the slot', group: 'one transaction' },
        { from: '$db', to: '$svc', label: 'ok', kind: 'reply', group: 'one transaction' },
      ],
      stories: ['US-1', 'US-2'],
    },
  },
  { op: 'add', kind: 'decision', fields: { title: 'Reuse the notification queue', context: 'SMS goes out today through notification-service', options: [{ title: 'Call the SMS gateway directly', why: 'a second path to watch' }] } },
  { op: 'add', kind: 'risk', fields: { title: 'Double booking', level: 'high', mitigation: 'A unique index on the slot' } },
]
const DRAFT_TURNS = () => [toolCall('apply_ops', { ops: DRAFT_OPS }), toolCall('submit_result', { reply: 'Drafted the design: a service, a table, an API and a sequence.', summary: 'First draft' })]

const draftEvents = async (workspaceId: string) =>
  (
    await (await testDb())
      .select({ seq: events.seq, type: events.type, payload: events.payload, taskId: events.taskId })
      .from(events)
      .where(sql`${events.payload}->>'workspaceId' = ${workspaceId}`)
      .orderBy(events.seq)
  )
    .filter((e) => e.type === 'workspace.draft_started' || e.type === 'workspace.drafted')
    .map(({ seq: _seq, ...e }) => e)

describe('the design workspace drafts its first version automatically on first open (1.117.8)', () => {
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

  it('first open of the design task opens seeded, shows drafting, then fills the design model as version 2 (source draft); it is editable and never drafts twice', async () => {
    const p = await project()
    const { itemId, reqWs, taskId } = await atDesignTask(p)
    draft.state.turns = DRAFT_TURNS()
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    draft.state.before = () => gate
    const id = await openDesign(sa, taskId)
    // The seeded workspace is there at once, with the drafting notice while the AI works.
    for (let i = 0; i < 100 && draft.state.calls < 1; i++) await new Promise((r) => setTimeout(r, 10))
    expect(draft.state.calls).toBe(1)
    const during = await viewOf(sa, id)
    expect(during).toMatchObject({ kind: 'design', headN: 1, drafting: true, canEdit: true })
    expect(during.model.stories.map((s) => s.id)).toEqual(['US-1', 'US-2'])
    expect(during.model.components).toEqual([])
    release()
    await queue.drain()
    const view = await viewOf(sa, id)
    expect(view).toMatchObject({ kind: 'design', headN: 2, drafting: false, taskId })
    expect(view.versions.map((v) => [v.n, v.source, v.authorKind, v.authorId])).toEqual([
      [1, 'seed', 'system', null],
      [2, 'draft', 'ai', null],
    ])
    expect(view.model.basedOn).toEqual({ workspaceId: reqWs, n: 1 })
    expect(view.model.stories.map((s) => s.id)).toEqual(['US-1', 'US-2'])
    expect(view.model.components.map((c) => [c.id, c.type])).toEqual([
      ['C-1', 'database'],
      ['C-2', 'service'],
    ])
    expect(view.model.components[1]!.uses).toMatchObject([{ to: 'C-1' }])
    expect(view.model.tables[0]).toMatchObject({ id: 'TB-1', title: { team: 'appointment_reschedules', en: 'appointment_reschedules' } })
    expect(view.model.apis[0]).toMatchObject({ id: 'API-1', method: 'POST', path: '/appointments/{id}/reschedule', component: 'C-2', stories: ['US-1'] })
    expect(view.model.sequences[0]!.messages).toHaveLength(2)
    expect(view.model.decisions).toHaveLength(1)
    expect(view.model.risks).toHaveLength(1)
    expect(view.model.impacts.map((i) => i.title.team)).toEqual(['apps/api/src/appointments/service.ts', 'apps/api/src/jobs/reminder.ts'])
    // The AI's reply is in the chat and links version 2; the prompt had the report and the agreed requirement.
    expect(view.messages).toMatchObject([{ authorKind: 'ai', versionN: 2, text: 'Drafted the design: a service, a table, an API and a sequence.' }])
    expect(draft.state.prompts[0]).toContain('apps/api/src/jobs/reminder.ts')
    expect(draft.state.prompts[0]).toContain('never add, change or remove a requirement element')
    expect(draft.state.tools[0]).toEqual(expect.arrayContaining(['read_model', 'apply_ops', 'add_question', 'submit_result']))
    expect(await draftEvents(id)).toEqual([
      expect.objectContaining({ type: 'workspace.draft_started', payload: { workspaceId: id, kind: 'design' } }),
      expect.objectContaining({ type: 'workspace.drafted', payload: { workspaceId: id, n: 2 } }),
    ])

    // The SA edits it as usual: the seeded requirement stays read-only, the design is editable.
    let res = await call(sa, 'POST', `/workspaces/${id}/ops`, { base: 2, ops: [{ op: 'add', kind: 'api', fields: { title: 'List moved appointments', method: 'GET', path: '/appointments/moved', stories: ['US-2'] } }] })
    expect(res.statusCode, res.body).toBe(200)
    res = await call(sa, 'POST', `/workspaces/${id}/ops`, { base: 3, ops: [{ op: 'remove', id: 'US-2' }] })
    expect(res.json()).toMatchObject({ reason: 'ops_refused', missing: [expect.stringContaining('cannot be changed in this workspace')] })

    // Reopening, refreshing, another viewer or another open never starts a second draft.
    const calls = draft.state.calls
    expect(await openDesign(sa, taskId)).toBe(id)
    expect(await openDesign(pm, taskId)).toBe(id)
    await viewOf(dev, id)
    await queue.drain()
    expect(draft.state.calls).toBe(calls)
    const again = await viewOf(sa, id)
    expect(again.headN).toBe(3)
    expect(again.versions.map((v) => v.source)).toEqual(['seed', 'draft', 'edit'])
    expect(again.messages).toHaveLength(1)
    expect(await draftEvents(id)).toHaveLength(2)
  }, 90_000)

  it('an existing seeded workspace drafts when opened with AI allowed; without AI it is a usable visual editor and no call is made', async () => {
    const p = await project({ noAi: true })
    const { taskId } = await atDesignTask(p)
    // No AI: opening makes the seeded workspace, no job, no AI call; the page says why; it is editable.
    const id = await openDesign(sa, taskId)
    await queue.drain()
    expect(draft.state.calls).toBe(0)
    const off = await viewOf(sa, id)
    expect(off).toMatchObject({ headN: 1, drafting: false, ai: { available: false, reason: 'no_ai' } })
    expect(off.model.stories.map((s) => s.id)).toEqual(['US-1', 'US-2'])
    expect(await draftEvents(id)).toEqual([])
    expect((await call(sa, 'POST', `/workspaces/${id}/ops`, { base: 1, ops: [{ op: 'add', kind: 'component', fields: { title: 'خدمة المواعيد' } }] })).statusCode).toBe(200)
    // Back to full AI: the seeded workspace is not redrafted because a person edited it.
    await (await testDb()).update(projects).set({ noAi: false }).where(eq(projects.id, p))
    await openDesign(sa, taskId)
    await queue.drain()
    expect(draft.state.calls).toBe(0)
    expect((await viewOf(sa, id)).headN).toBe(2)

    // A second item, seeded without AI and never worked: opening it with AI allowed fills it by the automatic draft.
    const p2 = await project({ noAi: true })
    const other = await atDesignTask(p2)
    const id2 = await openDesign(sa, other.taskId)
    await queue.drain()
    expect(draft.state.calls).toBe(0)
    await (await testDb()).update(projects).set({ noAi: false }).where(eq(projects.id, p2))
    draft.state.turns = DRAFT_TURNS()
    expect(await openDesign(sa, other.taskId)).toBe(id2)
    await queue.drain()
    expect(draft.state.calls).toBe(2)
    const on = await viewOf(sa, id2)
    expect(on).toMatchObject({ headN: 2, drafting: false })
    expect(on.versions.at(-1)).toMatchObject({ n: 2, source: 'draft', authorKind: 'ai' })
    expect(on.model.components).toHaveLength(2)
    expect(on.messages).toMatchObject([{ authorKind: 'ai', versionN: 2 }])
    expect(await draftEvents(id2)).toMatchObject([
      { type: 'workspace.draft_started', payload: { workspaceId: id2, kind: 'design' } },
      { type: 'workspace.drafted', payload: { workspaceId: id2, n: 2 } },
    ])
  }, 120_000)

  it('a rebased-only design (seed + rebase, no design elements) still gets its first draft, based on the newer requirement version', async () => {
    const p = await project({ noAi: true })
    const { itemId, reqWs, taskId } = await atDesignTask(p)
    const id = await openDesign(sa, taskId)
    await queue.drain()
    expect(draft.state.calls).toBe(0)
    // The BA changes and agrees a newer requirement version; the SA moves the design onto it before any design exists.
    expect((await call(ba, 'POST', `/workspaces/${reqWs}/ops`, { base: 1, ops: [{ op: 'update', id: 'US-1', fields: { want: 'เลื่อนนัดผ่านเว็บ' } }] })).statusCode).toBe(200)
    expect((await call(ba, 'POST', `/workspaces/${reqWs}/agree`, { n: 2 })).statusCode).toBe(200)
    expect((await call(sa, 'POST', `/workspaces/${id}/rebase`)).statusCode).toBe(200)
    const rebased = await viewOf(sa, id)
    expect(rebased).toMatchObject({ headN: 2, drafting: false })
    expect(rebased.versions.map((v) => [v.n, v.source])).toEqual([
      [1, 'seed'],
      [2, 'rebase'],
    ])
    expect(rebased.model.components).toEqual([])
    // With AI allowed, the first open still drafts: version 3 on top of the rebased requirement.
    await (await testDb()).update(projects).set({ noAi: false }).where(eq(projects.id, p))
    draft.state.turns = DRAFT_TURNS()
    expect(await openDesign(sa, taskId)).toBe(id)
    await queue.drain()
    expect(draft.state.calls).toBe(2)
    const view = await viewOf(sa, id)
    expect(view).toMatchObject({ headN: 3, drafting: false })
    expect(view.versions.map((v) => [v.n, v.source])).toEqual([
      [1, 'seed'],
      [2, 'rebase'],
      [3, 'draft'],
    ])
    expect(view.model.basedOn).toEqual({ workspaceId: reqWs, n: 2 })
    expect(view.model.stories[0]!.want.team).toContain('เลื่อนนัดผ่านเว็บ')
    expect(view.model.components).toHaveLength(2)
    expect(view.model.apis).toHaveLength(1)
    expect(await draftEvents(id)).toMatchObject([
      { type: 'workspace.draft_started', payload: { workspaceId: id, kind: 'design' } },
      { type: 'workspace.drafted', payload: { workspaceId: id, n: 3 } },
    ])
    expect(itemId).toBeTruthy()
  }, 120_000)

  it('an already-drafted or person-worked workspace never starts another draft (edits and chat count as work)', async () => {
    // Person's edit before AI is allowed.
    const p = await project({ noAi: true })
    const { taskId } = await atDesignTask(p)
    const id = await openDesign(sa, taskId)
    await (await testDb()).update(projects).set({ noAi: false }).where(eq(projects.id, p))
    expect((await call(sa, 'POST', `/workspaces/${id}/ops`, { base: 1, ops: [{ op: 'add', kind: 'component', fields: { title: 'Manual component' } }] })).statusCode).toBe(200)
    draft.state.turns = DRAFT_TURNS()
    await openDesign(sa, taskId)
    await queue.drain()
    expect(draft.state.calls).toBe(0)
    const edited = await viewOf(sa, id)
    expect(edited.headN).toBe(2)
    expect(edited.model.components).toMatchObject([{ title: { team: 'Manual component' } }])
    expect(await draftEvents(id)).toEqual([])

    // A person's chat message before the draft job runs: no automatic draft steps in.
    const p2 = await project({ noAi: true })
    const other = await atDesignTask(p2)
    const id2 = await openDesign(sa, other.taskId)
    const db = await testDb()
    await db.update(projects).set({ noAi: false }).where(eq(projects.id, p2))
    await db.insert(workspaceMessages).values({ workspaceId: id2, authorKind: 'person', personId: sa.id, text: 'เริ่มเองก่อน', askedAi: false, purpose: 'chat' })
    await openDesign(sa, other.taskId)
    await queue.drain()
    expect(draft.state.calls).toBe(0)
    expect((await viewOf(sa, id2)).headN).toBe(1)
    expect(await draftEvents(id2)).toEqual([])
  }, 120_000)

  it('AI unavailable, archived project and over-budget AI leave the seed usable and say why; opening later does not retry', async () => {
    // AI unavailable at open: no job, no call, the page says unavailable; the seed is editable.
    const p = await project()
    const { taskId } = await atDesignTask(p)
    draft.state.turns = DRAFT_TURNS()
    const avail = vi.spyOn(app.deps.ai, 'available').mockReturnValue(false)
    const id = await openDesign(sa, taskId)
    await queue.drain()
    expect(draft.state.calls).toBe(0)
    const off = await viewOf(sa, id)
    expect(off).toMatchObject({ headN: 1, drafting: false, ai: { available: false, reason: 'ai_unavailable' } })
    expect(await draftEvents(id)).toEqual([])
    expect((await call(sa, 'POST', `/workspaces/${id}/ops`, { base: 1, ops: [{ op: 'add', kind: 'component', fields: { title: 'โดยคน' } }] })).statusCode).toBe(200)
    avail.mockRestore()
    // Once AI is available again, the workspace already has a person's edit: no draft.
    await openDesign(sa, taskId)
    await queue.drain()
    expect(draft.state.calls).toBe(0)

    // Job finds the model unavailable (AI switched off between opening and the job): says so in the chat, no retry later.
    const p2 = await project({ noAi: true })
    const other = await atDesignTask(p2)
    const id2 = await openDesign(sa, other.taskId)
    await (await testDb()).update(projects).set({ noAi: false }).where(eq(projects.id, p2))
    const avail2 = vi.spyOn(app.deps.ai, 'available').mockReturnValue(false)
    await autoDraftDesignWorkspace(app.deps as unknown as Parameters<typeof autoDraftDesignWorkspace>[0], id2)
    avail2.mockRestore()
    expect(draft.state.calls).toBe(0)
    const unavailable = await viewOf(sa, id2)
    expect(unavailable).toMatchObject({ headN: 1, drafting: false, ai: { available: true } })
    expect(unavailable.messages.at(-1)).toMatchObject({ authorKind: 'ai', text: expect.stringContaining('ใช้ AI ไม่ได้') })
    expect(await draftEvents(id2)).toMatchObject([{ type: 'workspace.drafted', payload: { workspaceId: id2, n: null, reason: 'ai_unavailable' } }])
    draft.state.turns = DRAFT_TURNS()
    await openDesign(sa, other.taskId)
    await queue.drain()
    expect(draft.state.calls).toBe(0)
    expect((await viewOf(sa, id2)).headN).toBe(1)

    // Archived project: no automatic draft and no call; opening later does not retry.
    const p3 = await project({ noAi: true })
    const third = await atDesignTask(p3)
    const id3 = await openDesign(sa, third.taskId)
    await (await testDb()).update(projects).set({ noAi: false, status: 'archived' }).where(eq(projects.id, p3))
    draft.state.turns = DRAFT_TURNS()
    expect((await call(sa, 'POST', `/tasks/${third.taskId}/workspace`)).statusCode).toBe(200)
    await queue.drain()
    expect(draft.state.calls).toBe(0)
    expect(await draftEvents(id3)).toEqual([])
    expect((await viewOf(sa, id3)).headN).toBe(1)

    // Over budget: the gateway refuses before any model call; the chat says why, the seed stays and is editable; no retry.
    const p4 = await project()
    const fourth = await atDesignTask(p4)
    const db = await testDb()
    await db.update(projects).set({ aiBudgetUsd: '1.00' }).where(eq(projects.id, p4))
    await db.insert(aiCalls).values({ projectId: p4, job: 'draft', provider: 'anthropic', model: 'x', costUsd: '2.000000', ok: true })
    draft.state.turns = DRAFT_TURNS()
    const id4 = await openDesign(sa, fourth.taskId)
    await queue.drain()
    expect(draft.state.calls).toBe(0)
    const over = await viewOf(sa, id4)
    expect(over).toMatchObject({ headN: 1, drafting: false })
    expect(over.versions.map((v) => v.source)).toEqual(['seed'])
    expect(over.messages.at(-1)).toMatchObject({ authorKind: 'ai', text: expect.stringContaining('งบ AI') })
    expect(await draftEvents(id4)).toMatchObject([
      { type: 'workspace.draft_started' },
      { type: 'workspace.drafted', payload: { workspaceId: id4, n: null, reason: 'budget_exceeded' } },
    ])
    expect((await call(sa, 'POST', `/workspaces/${id4}/ops`, { base: 1, ops: [{ op: 'add', kind: 'component', fields: { title: 'เอง' } }] })).statusCode).toBe(200)
    await openDesign(sa, fourth.taskId)
    await queue.drain()
    expect(draft.state.calls).toBe(0)
    expect((await viewOf(sa, id4)).headN).toBe(2)
  }, 150_000)

  it('a running turn holds the workspace: the automatic draft waits, then records that it did not run; no worker runs two turns', async () => {
    const p = await project({ noAi: true })
    const { taskId } = await atDesignTask(p)
    const id = await openDesign(sa, taskId)
    const db = await testDb()
    await db.update(projects).set({ noAi: false }).where(eq(projects.id, p))
    // A turn holds the slot when the automatic job runs (last attempt): no AI call, recorded, seed stays.
    await db.update(workspaces).set({ turnStartedAt: sql`now()`, turnPersonId: sa.id }).where(eq(workspaces.id, id))
    draft.state.turns = DRAFT_TURNS()
    await autoDraftDesignWorkspace(app.deps as unknown as Parameters<typeof autoDraftDesignWorkspace>[0], id)
    expect(draft.state.calls).toBe(0)
    expect((await viewOf(sa, id)).headN).toBe(1)
    expect(await draftEvents(id)).toEqual([expect.objectContaining({ type: 'workspace.drafted', payload: { workspaceId: id, n: null, reason: 'turn_running' } })])
  }, 90_000)

  it('opening the AI draft-design task\'s workspace and running that task too makes one draft, not two', async () => {
    const p = await project()
    const { itemId } = await atSaStep(p)
    const draftTask = (await latest(itemId, 'draft-design'))!
    expect(draftTask).toMatchObject({ state: 'open', executor: 'ai' })
    draft.state.turns = DRAFT_TURNS()
    // The draft task's page opens its workspace (first open: the automatic draft runs there).
    const id = await openDesign(sa, draftTask.id)
    await queue.drain()
    expect(draft.state.calls).toBe(2)
    const afterAuto = await viewOf(sa, id)
    expect(afterAuto).toMatchObject({ headN: 2 })
    expect(afterAuto.versions.at(-1)).toMatchObject({ n: 2, source: 'draft' })
    // The workflow draft task then runs: it sees the workspace already has a draft and calls no model; its result points
    // at the workspace.
    await runDraft(app.deps as unknown as AppDeps, draftTask.id)
    expect(draft.state.calls).toBe(2)
    const done = (await latest(itemId, 'draft-design'))!
    expect(done.state).toBe('accepted')
    expect((done.result as { text: string }).text).toMatch(/ฉบับ 2|version 2/)
    const view = await viewOf(sa, id)
    expect(view.headN).toBe(2)
    expect(view.versions.map((v) => v.source)).toEqual(['seed', 'draft'])
    expect(view.messages).toHaveLength(1)
    expect(await draftEvents(id)).toEqual([
      expect.objectContaining({ type: 'workspace.draft_started', payload: { workspaceId: id, kind: 'design' } }),
      expect.objectContaining({ type: 'workspace.drafted', payload: { workspaceId: id, n: 2 } }),
    ])
  }, 90_000)
})
