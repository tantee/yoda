import type { FastifyInstance } from 'fastify'
import type { AgendaItem, DeckResponse, Discussion, LiveEvent, PhasePlanView, StepRunView, Task, TaskAskResponse, WorkItemDetail } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { asc, eq } from 'drizzle-orm'
import { AiGateway } from '../src/ai/gateway.js'
import { aiCalls, aiStepRuns, knowledgeEntries, people, projects, webLookups } from '../src/db/schema.js'
import { checkDeck } from '../src/discussions/decks.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { deliverable } from '../src/routes/stream.js'
import { ASK_SECONDS_MAX, askTask } from '../src/work/briefing.js'
import { checkPhasePlan, runPhasePlan } from '../src/work/phases.js'
import { turnStream } from './ai-mocks.js'
import { classicDesignStep, mockModels, resetDb, seedWorkflow193, testConfig, testDb } from './helpers.js'
import { acceptStepAdvance, auth, login, makeApp, type Who } from './support.js'

/**
 * Agentic steps, wave 2 (1.64.0): the phase plan, the agenda deck and ถาม AI work step by step: plan, look things up
 * (scoped by the loop), hand in through submit_result, get checked by code and revise; a person may stop the plan and
 * the deck; each falls back to its one call when the loop cannot run.
 */

type Turn = { text?: string; toolCalls?: { name: string; input: unknown }[] }
/** A turn, or one made from the prompt so far (to cite the source id a tool result gave). */
type Script = Turn | ((prompt: string) => Turn)

/** A model that plays queued turns while it is offered tools, and answers `oneCall` (text) without tools. */
function scripted(modelId: string) {
  const state = {
    turns: [] as Script[],
    fallback: { text: 'done' } as Script,
    oneCall: '{}',
    calls: 0,
    prompts: [] as string[],
    tools: [] as string[][],
    /** Runs before each call that offers tools (call number from 1). */
    before: null as ((n: number) => Promise<void>) | null,
  }
  const model = new MockLanguageModelV4({
    modelId,
    doStream: async (opts) => {
      state.calls++
      const prompt = JSON.stringify(opts.prompt)
      state.prompts.push(prompt)
      const names = (opts.tools ?? []).map((t) => t.name)
      state.tools.push(names)
      if (!names.length) return { stream: turnStream({ text: state.oneCall }) }
      if (state.before) await state.before(state.calls)
      const next = state.turns.shift() ?? state.fallback
      return { stream: turnStream(typeof next === 'function' ? next(prompt) : next) }
    },
  })
  return { model, state }
}

const toolCall = (name: string, input: unknown): Turn => ({ toolCalls: [{ name, input }] })
const PLAN = toolCall('update_plan', { items: [{ text: 'ดูโครงสร้างโค้ด', status: 'in_progress' }, { text: 'ตรวจแผน', status: 'pending' }] })
/** The source id the last result of `tool` gave in the prompt so far. */
const lastSource = (prompt: string, tool = 'project_status') =>
  [...prompt.matchAll(new RegExp(`"toolName":"${tool}","output":[^]*?"source":"(S\\d+)"`, 'g'))].at(-1)?.[1] ?? null

let app: FastifyInstance
let queue: InlineJobQueue
let bus: LiveBus
let admin: Who
let pm: Who
let ba: Who
let sa: Who
let dev: Who
let outsider: Who
let nurse: Who
let draft: ReturnType<typeof scripted>
let fast: ReturnType<typeof scripted>

const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

async function boot(include: string[] = [], config: Partial<ReturnType<typeof testConfig>> = {}) {
  const db = await testDb()
  draft = scripted('claude-opus-5-5')
  fast = scripted('claude-haiku-5-5')
  bus = new LiveBus()
  queue = new InlineJobQueue({
    include: include as never,
    ignore: ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-effect', 'gitlab-mr-reconcile', 'phase-plan', 'step-suggest', 'topic-actions', 'task-briefing'],
  })
  const full = { ...testConfig(), ...config }
  app = await makeApp({ ai: new AiGateway({ db, bus, models: mockModels({ draft: draft.model, fast: fast.model }), config: full }), jobs: queue, bus, config: full })
  admin = await login(app, 'boss', { staff: true })
  pm = await login(app, 'pm', { staff: true })
  ba = await login(app, 'ba', { staff: true })
  sa = await login(app, 'sa', { staff: true })
  dev = await login(app, 'dev', { staff: true })
  outsider = await login(app, 'outsider', { staff: true })
  nurse = await login(app, 'nurse1')
}

async function project(name = 'ระบบการเงิน'): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name, description: 'ระบบการเงินของโรงพยาบาล' })).json() as { id: string }
  for (const [who, roles] of [[pm, ['PM']], [ba, ['BA']], [sa, ['SA']], [dev, ['DEV']]] as [Who, string[]][]) {
    expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  }
  return id
}

const detail = async (id: string): Promise<WorkItemDetail> => (await call(pm, 'GET', `/work-items/${id}`)).json()
const latest = async (id: string, key: string): Promise<Task | undefined> => (await detail(id)).tasks.filter((t) => t.templateTaskKey === key).at(-1)
const phasesOf = async (id: string): Promise<PhasePlanView> => (await call(pm, 'GET', `/work-items/${id}/phases`)).json()

async function drive(id: string, key: string, who: Who, result: Record<string, unknown> = { text: 'ok' }): Promise<void> {
  const t = (await latest(id, key))!
  if (t.state === 'accepted') return
  if (t.assigneeId !== who.id) expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: who.id })).statusCode).toBe(200)
  const res = await call(who, 'POST', `/tasks/${t.id}/submit`, result)
  expect(res.statusCode, `${key}: ${res.body}`).toBe(200)
  await acceptStepAdvance(app, pm, id)
}
const approve = { text: '', decision: 'approve' }

/** A new feature through a design that names phases: the item waits for its phase plan (`planning`). */
async function planning(p: string): Promise<string> {
  const res = await call(pm, 'POST', `/projects/${p}/work-items`, { title: 'ระบบชำระเงิน', templateKey: 'new-feature', requesterId: nurse.id })
  expect(res.statusCode).toBe(201)
  const id = (res.json() as WorkItemDetail).id
  await classicDesignStep(id) // These tests drive the SA step as before the design workspace (1.92.0, tested in design-workspace.test.ts).
  await drive(id, 'accept-intake', pm, approve)
  await drive(id, 'draft-requirements', ba, { text: 'ข้อกำหนด' })
  await drive(id, 'answer-questions', nurse, { text: 'ตอบ' })
  await drive(id, 'clarify-requirements', ba, { text: 'ข้อกำหนดชัดเจน' })
  await drive(id, 'signoff-scope', nurse, approve)
  await queue.drain()
  await drive(id, 'draft-design', sa, { text: 'การออกแบบ: เฟส 1 โครงสร้างข้อมูล, เฟส 2 API, เฟส 3 หน้าจอแคชเชียร์' })
  await drive(id, 'review-feasibility', dev, approve)
  await drive(id, 'approve-design', sa, approve)
  await queue.drain()
  await acceptStepAdvance(app, pm, id)
  expect((await phasesOf(id)).plan).toMatchObject({ state: 'planning' })
  return id
}

const PHASE = (title: string, testCases = 'TC-1') => ({ title, scope: `ขอบเขต ${title}`, acceptance: `ผ่านเมื่อ ${title} ใช้งานได้`, testCases })
const GOOD_PLAN = { split: true, phases: [PHASE('โครงสร้างข้อมูล'), { ...PHASE('API', 'TC-2'), dependsOn: [0] }], reasonTh: 'โค้ดแยกชั้นข้อมูลกับ API ชัดเจน', reasonEn: 'The code separates the data layer and the API' }

const runsOf = async (col: 'workItemId' | 'agendaItemId' | 'taskId', id: string) => {
  const db = await testDb()
  return db.select().from(aiStepRuns).where(eq(aiStepRuns[col], id)).orderBy(asc(aiStepRuns.startedAt))
}

describe('agentic steps wave 2: the phase plan', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    await seedWorkflow193(await testDb())
    await boot()
  }, 60_000)
  afterEach(async () => {
    await queue.drain()
    await app.close()
  })

  it('looks at the project, is sent back once by the check, and hands in a plan people confirm; the work log shows it', async () => {
    const p = await project()
    const id = await planning(p)
    const bad = { ...GOOD_PLAN, phases: [PHASE('โครงสร้างข้อมูล'), { ...PHASE('API', ''), dependsOn: [3] }] }
    draft.state.turns = [PLAN, toolCall('project_status', {}), toolCall('submit_result', bad), toolCall('submit_result', GOOD_PLAN)]
    await runPhasePlan(app.deps, { id })

    const v = await phasesOf(id)
    expect(v.plan).toMatchObject({ state: 'proposed', source: 'ai', reason: { en: GOOD_PLAN.reasonEn } })
    expect(v.phases.map((x) => x.title)).toEqual(['โครงสร้างข้อมูล', 'API'])
    expect(draft.state.prompts[3]).toContain('has no test cases')
    expect(draft.state.prompts[3]).toContain('only earlier phases')
    expect(draft.state.prompts[2]).toContain('openTopics')
    // Staff tools, scoped to the project; never a runner or a question.
    expect(draft.state.tools[0]).toEqual(expect.arrayContaining(['project_status', 'related_items', 'read_item', 'search_knowledge', 'submit_result', 'update_plan']))
    expect(draft.state.tools[0]).not.toContain('ask_runner')
    expect(draft.state.tools[0]).not.toContain('ask_question')

    const [run] = await runsOf('workItemId', id)
    expect(run).toMatchObject({ kind: 'phase_plan', state: 'done', projectId: p })
    expect(run!.steps.filter((s) => s.label.startsWith('ตรวจแผนเฟส')).map((s) => s.status)).toEqual(['failed', 'done'])
    const log = (await call(sa, 'GET', `/work-items/${id}/step-run`)).json() as StepRunView
    expect(log).toMatchObject({ id: run!.id, kind: 'phase_plan', state: 'done' })
    expect((await call(outsider, 'GET', `/work-items/${id}/step-run`)).statusCode).toBe(404)
    expect((await call(nurse, 'GET', `/work-items/${id}/step-run`)).statusCode).toBe(403)
    // Its calls are logged under its feature (the cost report splits them).
    const db = await testDb()
    expect((await db.select().from(aiCalls).where(eq(aiCalls.feature, 'phase-plan'))).length).toBeGreaterThanOrEqual(1)
  }, 60_000)

  it('a planner stops it mid-work: the item goes on as one phase and says why; others may not stop it', async () => {
    const p = await project()
    const id = await planning(p)
    const codes: number[] = []
    draft.state.turns = [PLAN, toolCall('project_status', {}), toolCall('submit_result', GOOD_PLAN)]
    draft.state.before = async (n) => {
      if (n !== 2) return
      const [run] = await runsOf('workItemId', id)
      for (const who of [outsider, dev, sa]) codes.push((await call(who, 'POST', `/step-runs/${run!.id}/stop`)).statusCode)
    }
    await runPhasePlan(app.deps, { id })
    expect(codes).toEqual([404, 403, 200])
    const [run] = await runsOf('workItemId', id)
    expect(run!.state).toBe('cancelled')
    const v = await phasesOf(id)
    expect(v.plan).toMatchObject({ state: 'single' })
    expect(v.plan!.reason!.th).toContain('หยุด')
  }, 60_000)

  it('switched off for the project: the one call makes the plan, and the work log says why', async () => {
    const p = await project()
    expect((await call(pm, 'PATCH', `/projects/${p}`, { stepAgent: { phase_plan: { enabled: false } } })).statusCode).toBe(200)
    const id = await planning(p)
    draft.state.oneCall = JSON.stringify(GOOD_PLAN)
    await runPhasePlan(app.deps, { id })
    expect(draft.state.tools.every((t) => t.length === 0)).toBe(true)
    expect((await phasesOf(id)).plan).toMatchObject({ state: 'proposed' })
    expect(await runsOf('workItemId', id)).toMatchObject([{ kind: 'phase_plan', state: 'fell_back', fallback: 'switched_off' }])
  }, 60_000)

  it('the plan check: at least two phases with scope, acceptance and test cases; earlier dependencies only; a phase going live alone needs a flag', () => {
    expect(checkPhasePlan(GOOD_PLAN).problems).toEqual([])
    expect(checkPhasePlan({ split: false, phases: [], reasonTh: 'ไม่แบ่ง', reasonEn: 'one' }).problems).toEqual([])
    expect(checkPhasePlan({ ...GOOD_PLAN, phases: [PHASE('หนึ่ง')] }).problems).toContain('A split needs at least 2 phases; answer split false to build it as one.')
    const p = checkPhasePlan({ ...GOOD_PLAN, reasonEn: '', phases: [PHASE('หนึ่ง'), { ...PHASE('สอง'), scope: '', shipsSeparately: true, featureFlag: 'bad flag!' }] }).problems
    expect(p.some((x) => x.includes('reasonEn'))).toBe(true)
    expect(p.some((x) => x.includes('no scope'))).toBe(true)
    expect(p.some((x) => x.includes('featureFlag'))).toBe(true)
    expect(p.some((x) => x.includes('depends on a phase that does not'))).toBe(true)
  })
})

// ---------------------------------------------------------------------------------------------------------------

const DECK = (cite: string | null) => ({
  title: 'T-HIS mobile clinic',
  subtitle: 'ประชุมทีม IT',
  slides: [
    { layout: 'title', title: 'T-HIS mobile clinic', subtitle: 'โครงการ T-HIS' },
    { layout: 'bullets', title: 'ที่มา', bullets: [{ text: 'หน่วยแพทย์ไม่มีอินเทอร์เน็ต', source: 'S1' }] },
    { layout: 'bullets', title: 'สถานะโครงการตอนนี้', bullets: [{ text: 'มีงาน 1 งานกำลังทำ', source: cite }] },
    { layout: 'options', title: 'ทางเลือก', options: [{ title: 'PWA', pros: 'ง่าย', cons: 'พื้นที่จำกัด', cost: 'ต่ำ', risk: 'กลาง' }, { title: 'Native', pros: 'เสถียร', cons: 'นาน', cost: 'สูง', risk: 'ต่ำ' }] },
    { layout: 'decision', title: 'ขอมติ', bullets: [{ text: 'เลือกสถาปัตยกรรม', source: null }] },
    { layout: 'bullets', title: 'ขั้นตอนถัดไป', bullets: [{ text: 'ทำต้นแบบ' }] },
  ],
})

async function topic(projectId: string): Promise<Discussion> {
  const res = await call(dev, 'POST', '/discussions', {
    projectId,
    question: 'T-HIS mobile clinic (offline) ควรใช้สถาปัตยกรรมแบบไหน?',
    details: 'หน่วยแพทย์เคลื่อนที่ออกตรวจในพื้นที่ที่ไม่มีอินเทอร์เน็ต',
    requestBrief: false,
    options: [
      { key: 'a', title: 'PWA + IndexedDB', pros: 'ติดตั้งง่าย', cons: 'พื้นที่จำกัด' },
      { key: 'b', title: 'Native app + SQLite', pros: 'เสถียร', cons: 'พัฒนานาน' },
    ],
  })
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

const MEETING = '2099-01-15T09:00:00+07:00'

describe('agentic steps wave 2: the agenda deck', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    await seedWorkflow193(await testDb())
    await boot(['agenda-deck'])
  }, 60_000)
  afterEach(async () => {
    await queue.drain()
    await app.close()
  })

  it('pulls the current status with a tool, cites it, and is sent back for a source it was never given', async () => {
    const p = await project('T-HIS')
    const d = await topic(p)
    draft.state.turns = [
      toolCall('project_status', {}),
      // Asked twice: one source (review L4).
      toolCall('project_status', {}),
      (prompt) => toolCall('submit_result', { ...DECK(lastSource(prompt)), slides: [...DECK(lastSource(prompt)).slides.slice(0, 1), { layout: 'bullets', title: 'x', bullets: [{ text: 'y', source: 'S99' }] }, ...DECK(null).slides.slice(1)] }),
      (prompt) => toolCall('submit_result', DECK(lastSource(prompt))),
    ]
    const res = await call(pm, 'POST', `/discussions/${d.id}/agenda-items`, { newAgenda: { title: 'ประชุมสถาปัตยกรรม', meetingAt: MEETING } })
    expect(res.statusCode, res.body).toBe(201)
    const item = res.json() as AgendaItem
    await queue.drain()

    expect(draft.state.prompts[3]).toContain('S99, which you were not given')
    const deck = (await call(pm, 'GET', `/agenda-items/${item.id}/deck`)).json() as DeckResponse
    expect(deck).toMatchObject({ state: 'ready', origin: 'ai', version: 1 })
    const status = deck.deck!.slides.find((s) => s.title === 'สถานะโครงการตอนนี้')!
    const cited = deck.deck!.sources.find((s) => s.id === status.bullets[0]!.source)
    expect(cited).toMatchObject({ kind: 'project', title: 'T-HIS' })
    expect(deck.deck!.sources.filter((x) => x.kind === 'project')).toHaveLength(1)
    expect(draft.state.tools[0]).toEqual(expect.arrayContaining(['project_status', 'related_items', 'search_knowledge', 'submit_result']))

    const [run] = await runsOf('agendaItemId', item.id)
    expect(run).toMatchObject({ kind: 'deck', state: 'done' })
    expect((await call(pm, 'GET', `/agenda-items/${item.id}/step-run`)).json()).toMatchObject({ id: run!.id, kind: 'deck' })
    expect((await call(outsider, 'GET', `/agenda-items/${item.id}/step-run`)).statusCode).toBe(404)
  }, 60_000)

  it('an agenda editor stops it: the deck is marked stopped and the meeting still has the plain deck; a BA (not an editor) may not stop it', async () => {
    const p = await project('T-HIS')
    const d = await topic(p)
    const codes: number[] = []
    let itemId = ''
    draft.state.turns = [toolCall('project_status', {}), toolCall('submit_result', DECK(null))]
    draft.state.before = async (n) => {
      if (n !== 2) return
      const [run] = await runsOf('agendaItemId', itemId)
      for (const who of [ba, pm]) codes.push((await call(who, 'POST', `/step-runs/${run!.id}/stop`)).statusCode)
    }
    const res = await call(pm, 'POST', `/discussions/${d.id}/agenda-items`, { newAgenda: { title: 'ประชุมสถาปัตยกรรม', meetingAt: MEETING }, makeDeck: false })
    itemId = (res.json() as AgendaItem).id
    expect((await call(pm, 'POST', `/agenda-items/${itemId}/deck/generate`, {})).statusCode).toBeLessThan(300)
    await queue.drain()
    expect(codes).toEqual([403, 200])
    const deck = (await call(pm, 'GET', `/agenda-items/${itemId}/deck`)).json() as DeckResponse
    expect(deck).toMatchObject({ state: 'failed', reason: 'stopped', origin: 'plain' })
  }, 60_000)

  it('the deck check: 5 to 10 usable slides, the decision slide, only sources it was given', () => {
    const sources = [{ id: 'S1', kind: 'topic', title: 'x', attachmentId: null, entryId: null, department: false, image: false }] as const
    expect(checkDeck(DECK(null), [...sources]).problems).toEqual([])
    const noDecision = { ...DECK(null), slides: DECK(null).slides.filter((s) => s.layout !== 'decision') }
    expect(checkDeck(noDecision, [...sources]).problems.some((x) => x.includes('"decision" slide'))).toBe(true)
    expect(checkDeck(DECK('S7'), [...sources]).problems.some((x) => x.includes('S7, which you were not given'))).toBe(true)
    expect(checkDeck({ ...DECK(null), slides: DECK(null).slides.slice(0, 2) }, [...sources]).value).toBeNull()
  })
})

// ---------------------------------------------------------------------------------------------------------------

describe('agentic steps wave 2: ถาม AI', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    await seedWorkflow193(await testDb())
    // The web on (a search backend nobody answers: these tests only send queries the filter refuses).
    await boot([], { webEnabled: true, webSearchBackend: 'searxng', webSearxngUrl: 'http://127.0.0.1:9' })
  }, 60_000)
  afterEach(async () => {
    await queue.drain()
    await app.close()
  })

  /** A staff task (clarifying the requirements; a task the requester reads has no ถาม AI). */
  async function staffTask(p: string): Promise<string> {
    const res = await call(pm, 'POST', `/projects/${p}/work-items`, { title: 'เพิ่มรายงาน HbA1c', description: 'ต้องการรายงานใหม่', templateKey: 'software-change', requesterId: nurse.id })
    const id = (res.json() as WorkItemDetail).id
    await classicDesignStep(id) // These tests drive the SA step as before the design workspace (1.92.0, tested in design-workspace.test.ts).
    await drive(id, 'accept-intake', pm, approve)
    await drive(id, 'draft-requirements', ba, { text: 'ข้อกำหนด\n\n## คำถามถึงผู้ขอ\n1. ย้อนหลังกี่เดือน' })
    await drive(id, 'answer-questions', nurse, { text: '12 เดือน' })
    const t = (await latest(id, 'clarify-requirements'))!
    if (t.assigneeId !== ba.id) expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: ba.id })).statusCode).toBe(200)
    return t.id
  }

  it('looks things up, cites the knowledge it found, and shows its steps; the task draft log never shows it', async () => {
    const p = await project()
    const db = await testDb()
    const [entry] = await db
      .insert(knowledgeEntries)
      .values({ lineageId: crypto.randomUUID(), version: 1, scope: 'project', projectId: p, type: 'document', title: 'มาตรฐานรายงานแล็บ', body: 'รายงาน HbA1c ต้องแสดงย้อนหลัง 12 เดือน', status: 'confirmed', sourceKind: 'person' })
      .returning()
    const taskId = await staffTask(p)
    fast.state.turns = [
      toolCall('search_knowledge', { query: 'HbA1c' }),
      (prompt) => toolCall('submit_result', { answer: ['แสดงย้อนหลัง 12 เดือนตามมาตรฐานของทีม'], sources: [lastSource(prompt, 'search_knowledge')], handoff: false }),
    ]
    // An earlier ask lost to a crash (no log write for 10 minutes) is closed by the next one (review L7).
    const [lost] = await db.insert(aiStepRuns).values({ kind: 'ask', projectId: p, taskId, state: 'running', updatedAt: new Date(Date.now() - 600_000) }).returning()
    const res = await call(ba, 'POST', `/tasks/${taskId}/ask`, { question: 'รายงานต้องย้อนหลังกี่เดือน' })
    expect(res.statusCode, res.body).toBe(200)
    const a = res.json() as TaskAskResponse
    expect(a.answer).toEqual(['แสดงย้อนหลัง 12 เดือนตามมาตรฐานของทีม'])
    expect(a.sources).toMatchObject([{ kind: 'knowledge', entryId: entry!.id, title: 'มาตรฐานรายงานแล็บ' }])
    expect(a.steps.some((s) => s.kind === 'knowledge')).toBe(true)
    expect(a.runId).not.toBeNull()
    // The secretary's model, the project's tools; never a runner or a question.
    expect(draft.state.calls).toBe(0)
    expect(fast.state.tools[0]).toEqual(expect.arrayContaining(['search_knowledge', 'related_items', 'project_status', 'submit_result']))
    expect(fast.state.tools[0]).not.toContain('ask_runner')
    expect(fast.state.tools[0]).not.toContain('ask_question')

    expect(await runsOf('taskId', taskId)).toMatchObject([{ id: lost!.id, state: 'failed' }, { kind: 'ask', state: 'done' }])
    expect((await call(pm, 'GET', `/tasks/${taskId}/step-run`)).json()).toBeNull()
    expect((await call(admin, 'POST', `/step-runs/${a.runId}/stop`)).statusCode).toBe(404)
  }, 60_000)

  it('switched off for the project: one call answers from the task, recorded as switched off; a project may not turn it on above the department', async () => {
    const p = await project()
    const taskId = await staffTask(p)
    expect((await call(pm, 'PATCH', `/projects/${p}`, { stepAgent: { ask: false } })).statusCode).toBe(200)
    fast.state.oneCall = JSON.stringify({ answer: ['ตอบจากงาน'], sources: [], handoff: false })
    const a = (await call(ba, 'POST', `/tasks/${taskId}/ask`, { question: 'ทำอะไร' })).json() as TaskAskResponse
    expect(a).toMatchObject({ answer: ['ตอบจากงาน'], runId: null, steps: [] })
    expect(fast.state.tools.every((t) => t.length === 0)).toBe(true)
    expect(await runsOf('taskId', taskId)).toMatchObject([{ kind: 'ask', state: 'fell_back', fallback: 'switched_off' }])

    // Department off: a project may not turn it back on.
    const settings = (await call(admin, 'GET', '/admin/ai-settings')).json() as { stepAgent: Record<string, unknown> }
    expect(settings.stepAgent).toMatchObject({ ask: true, phase_plan: { maxSteps: 30, maxSeconds: 600, maxTokens: 800_000, checkRounds: 3 }, deck: { maxSteps: 20, maxSeconds: 480, maxTokens: 500_000, checkRounds: 2 } })
    const off = { ...settings.stepAgent, ask: false }
    delete (off as { noTools?: unknown }).noTools
    expect((await call(admin, 'PATCH', '/admin/ai-settings', { stepAgent: off })).statusCode).toBe(200)
    expect((await call(pm, 'PATCH', `/projects/${p}`, { stepAgent: { ask: true } })).json()).toMatchObject({ reason: 'above_department_limit' })
  }, 60_000)

  it('review M1, M2: its progress goes to the asker only, and its web lookups are logged as theirs', async () => {
    const p = await project()
    const taskId = await staffTask(p)
    const events: LiveEvent[] = []
    const off = bus.subscribe((e) => e.type === 'ai_step.progress' && events.push(e))
    fast.state.turns = [toolCall('web_search', { query: 'HN 4512345 allergy' }), toolCall('submit_result', { answer: ['ตอบ'], sources: [], handoff: false })]
    const res = await call(ba, 'POST', `/tasks/${taskId}/ask`, { question: 'ผู้ป่วยรายนี้แพ้อะไร' })
    off()
    expect(res.statusCode, res.body).toBe(200)
    expect(fast.state.tools[0]).toContain('web_search')
    const asks = events.filter((e) => (e.payload as { kind?: string }).kind === 'ask')
    expect(asks.length).toBeGreaterThan(0)
    expect(asks.every((e) => e.personId === ba.id)).toBe(true)
    const db = await testDb()
    const asStaff = (id: string) => ({ id, isStaff: true, isAdmin: false }) as never
    expect(await deliverable(db, asStaff(ba.id), asks[0]!)).toBe(true)
    expect(await deliverable(db, asStaff(pm.id), asks[0]!)).toBe(false)
    // The query never left (an id number), and the refusal names who asked.
    expect(await db.select().from(webLookups)).toMatchObject([{ ok: false, reason: 'id_number', personId: ba.id }])
  }, 60_000)

  it('review M3: stops when the person goes away (no fallback call), and works at most ASK_SECONDS_MAX seconds', async () => {
    const p = await project()
    const taskId = await staffTask(p)
    const gone = new AbortController()
    fast.state.turns = [toolCall('search_knowledge', { query: 'HbA1c' }), toolCall('submit_result', { answer: ['ตอบ'], sources: [], handoff: false })]
    fast.state.before = async (n) => {
      if (n === 2) gone.abort()
    }
    const db = await testDb()
    const [me] = await db.select().from(people).where(eq(people.id, ba.id))
    await expect(askTask(app.deps, { ...me!, isStaff: true, isAdmin: false } as never, taskId, { question: 'ทำอะไร', history: [] }, { signal: gone.signal })).rejects.toThrow()
    expect(fast.state.tools.every((t) => t.length > 0)).toBe(true)
    expect((await runsOf('taskId', taskId))[0]!.state).not.toBe('done')
    expect(ASK_SECONDS_MAX).toBeLessThan(60)
  }, 60_000)

  it('a "do not send to AI" project never runs it', async () => {
    const p = await project()
    const taskId = await staffTask(p)
    const db = await testDb()
    await db.update(projects).set({ noAi: true }).where(eq(projects.id, p))
    expect((await call(ba, 'POST', `/tasks/${taskId}/ask`, { question: 'ทำอะไร' })).statusCode).toBe(409)
    expect(fast.state.calls).toBe(0)
    expect(await runsOf('taskId', taskId)).toEqual([])
  }, 60_000)
})
