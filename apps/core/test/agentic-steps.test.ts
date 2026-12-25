import type { FastifyInstance } from 'fastify'
import type { Discussion, StepRunView, Task, WorkItemDetail, WorkflowTemplateDef } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { asc, eq, sql } from 'drizzle-orm'
import { requesterFacing } from '../src/ai/drafter.js'
import { AiFailed, AiGateway } from '../src/ai/gateway.js'
import type { ModelSet } from '../src/ai/models.js'
import { resumeStepRun } from '../src/ai/step-jobs.js'
import { stepTools } from '../src/ai/step-tools.js'
import { NO_TOOLS_HITS, noToolSupport, reclaimStaleRun, STALE_LOOP_MS, staleWaits, stepRules, trimStepLogs, typicalTokens } from '../src/ai/steps.js'
import { WEB_RULES } from '../src/web/tools.js'
import { agentTasks, aiStepRuns, departmentSettings, events, knowledgeEntries, projectRepos, projects, runners } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { turnStream } from './ai-mocks.js'
import { classicDesignStep, mockModels, resetDb, seedWorkflow193, testConfig, testDb } from './helpers.js'
import { acceptStepAdvance, auth, login, makeApp, type Who } from './support.js'

/** A requirements draft that passes every check (two acceptance criteria, Assumptions, the form and the meta note). */
const FIELDS = {
  view: 'requirements',
  version: 1,
  stories: [{ id: 'US-1', role: 'แพทย์', want: 'ดูค่า HbA1c ย้อนหลัง', so: 'ติดตามเบาหวาน', ac: [{ id: 'AC-1.1', text: 'แสดง 12 เดือน' }, { id: 'AC-1.2', text: 'เรียงจากใหม่ไปเก่า' }] }],
  outOfScope: [],
  openQuestions: [],
}
const BODY = '# ข้อกำหนด\n\n- GOOD-DRAFT-BODY\n\n## สมมติฐาน\n\n- ใช้ข้อมูลจากระบบแล็บเดิม'
const GOOD = `${BODY}\n\n<!--yoda-view ${JSON.stringify(FIELDS)}-->\n<!--meta {"confidence":"high","missing":[]}-->`
/** Misses the Assumptions section: the self-check sends it back. */
const NO_ASSUMPTIONS = `# ข้อกำหนด\n\n- FIRST-ROUND\n\n<!--yoda-view ${JSON.stringify(FIELDS)}-->\n<!--meta {"confidence":"high","missing":[]}-->`

type Turn = { text?: string; toolCalls?: { name: string; input: unknown }[] }

/**
 * The draft model: plays queued turns, then `fallback` (the good draft). Calls without tools (the one-call path) get
 * `oneCall`. Captures each call's prompt and the tools it was offered.
 */
function stepModel() {
  const state = {
    turns: [] as Turn[],
    fallback: { text: GOOD } as Turn,
    oneCall: GOOD,
    calls: 0,
    prompts: [] as string[],
    tools: [] as string[][],
    failWithTools: null as string | null,
    /** Runs before each call that offers tools (call number from 1): to stop a run mid-work. */
    before: null as ((n: number) => Promise<void>) | null,
  }
  const model = new MockLanguageModelV4({
    modelId: 'claude-opus-5-5',
    doStream: async (opts) => {
      state.calls++
      state.prompts.push(JSON.stringify(opts.prompt))
      const names = (opts.tools ?? []).map((t) => t.name)
      state.tools.push(names)
      if (!names.length) return { stream: turnStream({ text: state.oneCall }) }
      if (state.before) await state.before(state.calls)
      if (state.failWithTools) throw new Error(state.failWithTools)
      return { stream: turnStream(state.turns.shift() ?? state.fallback) }
    },
  })
  return { model, state }
}

let app: FastifyInstance
let queue: InlineJobQueue
let admin: Who
let pm: Who
let ba: Who
let sa: Who
let outsider: Who
let requester: Who
let bus: LiveBus

async function boot(models: ModelSet) {
  const db = await testDb()
  queue = new InlineJobQueue()
  bus = new LiveBus()
  app = await makeApp({ ai: new AiGateway({ db, bus, models, config: testConfig() }), jobs: queue, bus })
  admin = await login(app, 'boss', { staff: true })
  pm = await login(app, 'pm', { staff: true })
  ba = await login(app, 'ba', { staff: true })
  sa = await login(app, 'sa', { staff: true })
  outsider = await login(app, 'outsider', { staff: true })
  requester = await login(app, 'nurse')
}

const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

async function project(name = 'ระบบรายงานแล็บ'): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name })).json() as { id: string }
  for (const [who, roles] of [[pm, ['PM']], [ba, ['BA']], [sa, ['SA']]] as [Who, string[]][]) {
    expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  }
  return id
}

async function createItem(projectId: string): Promise<WorkItemDetail> {
  const res = await call(pm, 'POST', `/projects/${projectId}/work-items`, {
    title: 'เพิ่มรายงาน HbA1c',
    description: 'ต้องการรายงานใหม่',
    templateKey: 'software-change',
    requesterId: requester.id,
  })
  expect(res.statusCode).toBe(201)
  // These tests drive draft-design as a plain agentic AI draft (the design workspace has its own tests).
  await classicDesignStep((res.json() as WorkItemDetail).id)
  return res.json()
}

async function active(itemId: string, key: string): Promise<Task> {
  const d = (await call(pm, 'GET', `/work-items/${itemId}`)).json() as WorkItemDetail
  return d.tasks.filter((t) => t.templateTaskKey === key).at(-1)!
}

async function approveIntake(itemId: string) {
  const t = await active(itemId, 'accept-intake')
  if (t.assigneeId !== pm.id) expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: pm.id })).statusCode).toBe(200)
  expect((await call(pm, 'POST', `/tasks/${t.id}/submit`, { decision: 'approve', text: '' })).statusCode).toBe(200)
  expect(await acceptStepAdvance(app, pm, itemId)).toBe(true)
}

async function drive(itemId: string, key: string, who: Who, result: Record<string, unknown>) {
  const t = await active(itemId, key)
  if (t.assigneeId !== who.id) expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: who.id })).statusCode).toBe(200)
  expect((await call(who, 'POST', `/tasks/${t.id}/submit`, result)).statusCode).toBe(200)
  await acceptStepAdvance(app, pm, itemId)
}

/** Drafts the requirements (as queued), then drives the item to its AI design draft (draft-design, staff-facing). */
async function toDesign(itemId: string) {
  await approveIntake(itemId)
  await queue.drain()
  await drive(itemId, 'answer-questions', requester, { text: 'คำตอบ' })
  await drive(itemId, 'clarify-requirements', ba, { text: 'ข้อกำหนดฉบับสมบูรณ์' })
  await drive(itemId, 'approve-requirements', ba, { decision: 'approve', text: '' })
  // The runner's look at the existing code (an agent task when a repository is linked): the SA hands it in by hand.
  const explore = await active(itemId, 'explore-existing')
  if (explore && explore.state !== 'accepted') await drive(itemId, 'explore-existing', sa, { text: 'โครงสร้างเดิมอยู่ที่ src/reports' })
}

async function runsOf(taskId: string) {
  const db = await testDb()
  return db.select().from(aiStepRuns).where(eq(aiStepRuns.taskId, taskId)).orderBy(asc(aiStepRuns.startedAt))
}

async function taskEvents(taskId: string) {
  const db = await testDb()
  return db.select().from(events).where(eq(events.taskId, taskId)).orderBy(asc(events.seq))
}

async function seedRunner(ownerId: string, lastSeenAt = new Date()) {
  const db = await testDb()
  const { hash, prefix } = newRunnerToken()
  const [r] = await db
    .insert(runners)
    .values({ name: `r-${prefix}`, kind: 'server', ownerId, accountType: 'api-key', capabilities: ['agent'], version: '1.63.0', mode: 'unattended', maxConcurrent: 2, tokenHash: hash, tokenPrefix: prefix, createdBy: ownerId, lastSeenAt })
    .returning()
  return r!
}

async function seedRepo(projectId: string) {
  const db = await testDb()
  const [repo] = await db
    .insert(projectRepos)
    .values({ projectId, externalId: 42, pathWithNamespace: 'lab/report', webUrl: 'https://gitlab.example.invalid/lab/report', defaultBranch: 'main' })
    .returning()
  return repo!
}

const GOOD_BRIEF = {
  context: 'ห้องแล็บต้องการรายงาน HbA1c ภายในไตรมาสนี้ ระบบเดิมรองรับรายงานแบบตารางได้ แต่การเพิ่มกราฟต้องแก้หลายส่วน ทีมมีคนสองคนในไตรมาสนี้ (BRIEF-CONTEXT)',
  options: [
    { title: 'ใช้ระบบเดิม', pros: 'เร็ว', cons: 'ขยายยาก' },
    { title: 'สร้างใหม่', pros: 'ยืดหยุ่น', cons: 'ช้า' },
  ],
  recommendation: 'แนะนำให้ใช้ระบบเดิมก่อน',
  recommendedKey: 'a',
}

const toolCall = (name: string, input: unknown): Turn => ({ toolCalls: [{ name, input }] })
const PLAN = toolCall('update_plan', {
  items: [
    { text: 'อ่านบริบท', status: 'done' },
    { text: 'ค้นความรู้', status: 'in_progress' },
    { text: 'ตรวจกับเกณฑ์งานเสร็จ', status: 'pending' },
  ],
})

describe('agentic steps: task drafts', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    await seedWorkflow193(await testDb())
  })
  afterEach(async () => {
    await queue.drain()
    await app.close()
  })

  it('plans, gathers, fails the self-check once, revises and hands in; the work log and live progress show it', async () => {
    const m = stepModel()
    await boot(mockModels({ draft: m.model }))
    const live: { type: string; payload: unknown }[] = []
    bus.subscribe((e) => live.push(e as never))
    const p = await project()
    const db = await testDb()
    await db.insert(knowledgeEntries).values({ lineageId: crypto.randomUUID(), version: 1, scope: 'project', projectId: p, type: 'document', title: 'มาตรฐานรายงาน', body: 'KNOWLEDGE-HbA1c-RULE', status: 'confirmed', sourceKind: 'person' })
    m.state.turns = [PLAN, toolCall('search_knowledge', { query: 'HbA1c' }), { text: NO_ASSUMPTIONS }, { text: GOOD }]
    const wi = await createItem(p)
    await approveIntake(wi.id)
    await queue.drain()

    const draft = await active(wi.id, 'draft-requirements')
    expect(draft).toMatchObject({ state: 'accepted', executor: 'ai' })
    expect(draft.result!.text).toContain('GOOD-DRAFT-BODY')
    expect(draft.result!.data).toMatchObject({ view: 'requirements', stories: [{ id: 'US-1' }] })
    // Two chat calls: the first round (plan, search, a draft without assumptions), then the revision.
    expect(m.state.calls).toBe(4)
    expect(m.state.prompts[3]).toContain('SELF-CHECK')
    expect(m.state.prompts[3]).toContain('Assumptions')
    expect(m.state.prompts[2]).toContain('KNOWLEDGE-HbA1c-RULE')
    // A draft the requester reads: knowledge only, no runner (owner, 2026-12-08).
    expect(m.state.tools[0]!.sort()).toEqual(['ask_question', 'search_knowledge', 'update_plan'])

    const [run] = await runsOf(draft.id)
    expect(run).toMatchObject({ kind: 'draft', state: 'done', fallback: null, projectId: p })
    expect(run!.plan.map((x) => x.text)).toEqual(['อ่านบริบท', 'ค้นความรู้', 'ตรวจกับเกณฑ์งานเสร็จ'])
    expect(run!.stats).toMatchObject({ rounds: 2, model: 'claude-opus-5-5' })
    expect(run!.stats!.toolCalls).toBeGreaterThanOrEqual(2)
    expect(run!.steps.some((s) => s.kind === 'knowledge')).toBe(true)
    expect(run!.steps.filter((s) => s.kind === 'check').map((s) => s.status)).toEqual(['failed', 'done'])

    const view = (await call(pm, 'GET', `/tasks/${draft.id}/step-run`)).json() as StepRunView
    expect(view).toMatchObject({ id: run!.id, kind: 'draft', state: 'done', fallback: null })
    expect((await call(requester, 'GET', `/tasks/${draft.id}/step-run`)).statusCode).toBe(403)
    expect(live.filter((e) => e.type === 'ai_step.progress').at(-1)!.payload).toMatchObject({ runId: run!.id, taskId: draft.id, state: 'done' })
  }, 20_000)

  it('at the self-check limit the best draft goes in with low confidence and what is still wrong', async () => {
    const m = stepModel()
    m.state.fallback = { text: NO_ASSUMPTIONS }
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    const wi = await createItem(p)
    await approveIntake(wi.id)
    await queue.drain()

    // 1 round + 3 check rounds (the default), then the best draft is handed in; never a silent fallback.
    expect(m.state.calls).toBe(4)
    const draft = await active(wi.id, 'draft-requirements')
    expect(draft.state).toBe('accepted')
    expect(draft.result!.text).toContain('FIRST-ROUND')
    expect(draft.result).toMatchObject({ confidence: 'low' })
    expect(draft.result!.missing!.some((x) => x.startsWith('ยังไม่ผ่านการตรวจ') && x.includes('Assumptions'))).toBe(true)
    const [run] = await runsOf(draft.id)
    expect(run).toMatchObject({ state: 'done' })
    expect(run!.check.length).toBe(1)
  }, 20_000)

  it('a step limit reached mid-work hands in the best draft and says what is unfinished', async () => {
    const m = stepModel()
    await boot(mockModels({ draft: m.model }))
    expect((await call(admin, 'PATCH', '/admin/ai-settings', { stepAgent: { draft: { enabled: true, maxSteps: 2, maxSeconds: 900, maxTokens: 1_000_000, checkRounds: 3 }, brief: { enabled: true, maxSteps: 30, maxSeconds: 600, maxTokens: 800_000, checkRounds: 3 }, runners: true, logDays: 180 } })).statusCode).toBe(200)
    m.state.turns = [PLAN, toolCall('search_knowledge', { query: 'HbA1c' }), { text: GOOD }]
    const p = await project()
    const wi = await createItem(p)
    await approveIntake(wi.id)
    await queue.drain()

    const draft = await active(wi.id, 'draft-requirements')
    expect(draft.state).toBe('accepted')
    expect(draft.result).toMatchObject({ confidence: 'low' })
    expect(draft.result!.missing!.some((x) => x.startsWith('AI ทำไม่เสร็จ (ใช้ขั้นตอนครบตามที่กำหนด)') && x.includes('ค้นความรู้'))).toBe(true)
    const [run] = await runsOf(draft.id)
    expect(run!.unfinished[0]).toContain('ยังเหลือ')
  }, 20_000)

  it('one question at most: the second is refused, the first goes with the draft', async () => {
    const m = stepModel()
    await boot(mockModels({ draft: m.model }))
    m.state.turns = [toolCall('ask_question', { question: 'ต้องแสดงย้อนหลังกี่เดือน?', choices: ['6', '12'] }), toolCall('ask_question', { question: 'อีกคำถามหนึ่ง?' }), { text: GOOD }]
    const p = await project()
    const wi = await createItem(p)
    await approveIntake(wi.id)
    await queue.drain()
    const draft = await active(wi.id, 'draft-requirements')
    expect(m.state.prompts[2]).toContain('One question only')
    expect(draft.result).toMatchObject({ confidence: 'low' })
    expect(draft.result!.missing![0]).toBe('คำถาม: ต้องแสดงย้อนหลังกี่เดือน? (6 / 12)')
    const [run] = await runsOf(draft.id)
    expect(run!.question).toEqual({ text: 'ต้องแสดงย้อนหลังกี่เดือน?', choices: ['6', '12'] })
  }, 20_000)

  it('fallbacks: switched off, budget too low for the loop, no tool support (remembered), the loop failing', async () => {
    const m = stepModel()
    await boot(mockModels({ draft: m.model }))
    const db = await testDb()
    const p = await project()

    // Switched off by an admin: the one-call path, recorded in the work log.
    const settings = (await call(admin, 'GET', '/admin/ai-settings')).json() as { stepAgent: Record<string, unknown> }
    const off = { ...settings.stepAgent, draft: { ...(settings.stepAgent.draft as object), enabled: false } }
    delete (off as { noTools?: unknown }).noTools
    expect((await call(admin, 'PATCH', '/admin/ai-settings', { stepAgent: off })).statusCode).toBe(200)
    const a = await createItem(p)
    await approveIntake(a.id)
    await queue.drain()
    const da = await active(a.id, 'draft-requirements')
    expect(da.state).toBe('accepted')
    expect(m.state.tools.every((t) => t.length === 0)).toBe(true)
    expect(await runsOf(da.id)).toMatchObject([{ state: 'fell_back', fallback: 'switched_off' }])
    delete (settings.stepAgent as { noTools?: unknown }).noTools
    expect((await call(admin, 'PATCH', '/admin/ai-settings', { stepAgent: settings.stepAgent })).statusCode).toBe(200)

    // A budget that cannot cover the loop (but still covers one call): the one-call path, not a failure.
    await db.update(projects).set({ aiBudgetUsd: '1.00' }).where(eq(projects.id, p))
    const b = await createItem(p)
    await approveIntake(b.id)
    await queue.drain()
    const dbb = await active(b.id, 'draft-requirements')
    expect(dbb.state).toBe('accepted')
    expect(await runsOf(dbb.id)).toMatchObject([{ state: 'fell_back', fallback: 'budget_low' }])
    await db.update(projects).set({ aiBudgetUsd: null }).where(eq(projects.id, p))

    // A model that cannot call tools: the one-call path; the department remembers it only on the second hit (review #7).
    m.state.failWithTools = 'This model does not support tool use'
    expect(NO_TOOLS_HITS).toBe(2)
    for (let hit = 1; hit <= NO_TOOLS_HITS; hit++) {
      const c = await createItem(p)
      await approveIntake(c.id)
      await queue.drain()
      const dc = await active(c.id, 'draft-requirements')
      expect(dc.state).toBe('accepted')
      expect((await runsOf(dc.id)).at(-1)).toMatchObject({ fallback: 'no_tools' })
      const [now] = await db.select().from(departmentSettings)
      if (hit < NO_TOOLS_HITS) expect((now?.stepAgent as { noTools?: unknown } | undefined)?.noTools ?? null).toBeNull()
    }
    const [dept] = await db.select().from(departmentSettings)
    expect((dept!.stepAgent as { noTools: { model: string } }).noTools.model).toContain('claude-opus-5-5')
    // 1.91.0 re-review R3: kept beside any other model found (a project's own deep model).
    expect(Object.keys((dept!.stepAgent as { noToolsModels: Record<string, string> }).noToolsModels)).toEqual([(dept!.stepAgent as { noTools: { model: string } }).noTools.model])
    const calls = m.state.calls
    const d = await createItem(p)
    await approveIntake(d.id)
    await queue.drain()
    const dd = await active(d.id, 'draft-requirements')
    expect(m.state.calls).toBe(calls + 1)
    expect(await runsOf(dd.id)).toMatchObject([{ state: 'fell_back', fallback: 'no_tools' }])
    // Saving the step settings again clears it.
    expect((await call(admin, 'PATCH', '/admin/ai-settings', { stepAgent: settings.stepAgent })).statusCode).toBe(200)
    m.state.failWithTools = null

    // The loop never hands in anything usable (only notes): the one-call path makes the draft.
    m.state.fallback = { text: '<!--meta {"confidence":"high","missing":[]}-->' }
    const e = await createItem(p)
    await approveIntake(e.id)
    await queue.drain()
    const de = await active(e.id, 'draft-requirements')
    expect(de.state).toBe('accepted')
    expect(de.result!.text).toContain('GOOD-DRAFT-BODY')
    expect((await runsOf(de.id)).at(-1)).toMatchObject({ fallback: 'loop_failed' })
  }, 40_000)

  it('ask_runner: a staff draft hands heavy work to an online runner, waits, then resumes with the report', async () => {
    const m = stepModel()
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    await seedRepo(p)
    await seedRunner(sa.id)
    const wi = await createItem(p)
    await toDesign(wi.id)
    m.state.turns = [PLAN, toolCall('ask_runner', { kind: 'explore', goal: 'อ่านโครงสร้างโมดูลรายงานใน repository ทั้งหมด', why: 'ต้องรู้ว่ารายงานเดิมทำอย่างไร', expected: 'สรุปไฟล์และจุดที่ต้องแก้' })]
    await queue.drain()

    const design = await active(wi.id, 'draft-design')
    expect(design).toMatchObject({ state: 'open', executor: 'ai' })
    // Staff draft: the project's items, topics, repository and a runner.
    const offered = m.state.tools.at(-1)!
    expect(offered).toEqual(expect.arrayContaining(['ask_runner', 'related_items', 'read_item', 'related_discussions', 'past_decisions', 'search_knowledge']))
    const [run] = await runsOf(design.id)
    expect(run).toMatchObject({ state: 'waiting_runner' })
    const db = await testDb()
    const [agent] = await db.select().from(agentTasks).where(eq(agentTasks.id, run!.waitingFor!))
    expect(agent).toMatchObject({ origin: 'step', stepRunId: run!.id, taskId: design.id, presetKey: 'explore', createdBy: null })
    expect(agent!.goal).toContain('Read only')
    const view = (await call(sa, 'GET', `/tasks/${design.id}/step-run`)).json() as StepRunView
    expect(view).toMatchObject({ state: 'waiting_runner', waitingFor: agent!.id })

    // The runner hands its report in; the step continues with it.
    const callsBefore = m.state.calls
    await db
      .update(agentTasks)
      .set({ state: 'submitted', result: { summary: 'RUNNER-SUMMARY', report: 'RUNNER-REPORT รายงานอยู่ที่ src/reports', evidence: [], confidence: 'high', partial: false } as never })
      .where(eq(agentTasks.id, agent!.id))
    m.state.turns = [{ text: GOOD }]
    await resumeStepRun(app.deps, run!.id, { isFinalAttempt: true })
    expect(m.state.calls).toBe(callsBefore + 1)
    expect(m.state.prompts.at(-1)).toContain('RUNNER-SUMMARY')
    const after = await active(wi.id, 'draft-design')
    expect(after.state).toBe('accepted')
    const [done] = await runsOf(design.id)
    expect(done).toMatchObject({ state: 'done', runnerTaskIds: [agent!.id], waitingFor: null, saved: null })
    // A second resume (a late event) does nothing.
    await resumeStepRun(app.deps, run!.id, { isFinalAttempt: true })
    expect(m.state.calls).toBe(callsBefore + 1)
  }, 40_000)

  it('ask_runner with no runner online is refused and noted; a project can switch runner delegation off', async () => {
    const m = stepModel()
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    await seedRepo(p)
    await seedRunner(sa.id, new Date(Date.now() - 60 * 60_000))
    const wi = await createItem(p)
    await toDesign(wi.id)
    m.state.turns = [toolCall('ask_runner', { kind: 'explore', goal: 'อ่านโครงสร้างโมดูลรายงานใน repository ทั้งหมด', why: 'ต้องรู้ว่ารายงานเดิมทำอย่างไร', expected: 'สรุปไฟล์และจุดที่ต้องแก้' }), { text: GOOD }]
    await queue.drain()
    const design = await active(wi.id, 'draft-design')
    expect(design.state).toBe('accepted')
    expect(design.result).toMatchObject({ confidence: 'low' })
    expect(design.result!.missing!.some((x) => x.startsWith('ไม่มี runner ที่พร้อมทำ'))).toBe(true)
    const db = await testDb()
    expect(await db.select().from(agentTasks).where(eq(agentTasks.origin, 'step'))).toHaveLength(0)

    // The PM switches runner delegation off for the project: the next design draft is not offered ask_runner.
    expect((await call(pm, 'PATCH', `/projects/${p}`, { stepAgent: { draft: {}, brief: {}, runners: false } })).statusCode).toBe(200)
    await drive(wi.id, 'approve-design', sa, { decision: 'changes', text: 'เพิ่ม sequence diagram' })
    await queue.drain()
    expect(m.state.tools.at(-1)).not.toContain('ask_runner')
    expect(m.state.tools.at(-1)).toContain('related_items')
  }, 40_000)

  it('stop: a PM or lead stops a run waiting for a runner; its runner task is cancelled and the task goes back to people', async () => {
    const m = stepModel()
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    await seedRepo(p)
    await seedRunner(sa.id)
    const wi = await createItem(p)
    await toDesign(wi.id)
    m.state.turns = [toolCall('ask_runner', { kind: 'explore', goal: 'อ่านโครงสร้างโมดูลรายงานใน repository ทั้งหมด', why: 'ต้องรู้ว่ารายงานเดิมทำอย่างไร', expected: 'สรุปไฟล์และจุดที่ต้องแก้' })]
    await queue.drain()
    const design = await active(wi.id, 'draft-design')
    const [run] = await runsOf(design.id)
    expect(run!.state).toBe('waiting_runner')

    expect((await call(outsider, 'POST', `/step-runs/${run!.id}/stop`)).statusCode).toBe(404)
    expect((await call(ba, 'POST', `/step-runs/${run!.id}/stop`)).statusCode).toBe(403)
    const res = await call(pm, 'POST', `/step-runs/${run!.id}/stop`)
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ state: 'cancelled' })
    const db = await testDb()
    const [agent] = await db.select().from(agentTasks).where(eq(agentTasks.id, run!.waitingFor!))
    expect(agent!.state).toBe('cancelled')
    const failed = (await taskEvents(design.id)).filter((e) => e.type === 'ai.failed')
    expect(failed.at(-1)).toMatchObject({ reason: 'ai_stopped' })
    expect((await call(pm, 'POST', `/step-runs/${run!.id}/stop`)).statusCode).toBe(409)
    // The cancelled agent task queues a resume, which leaves the stopped run alone.
    await queue.drain()
    expect((await runsOf(design.id))[0]!.state).toBe('cancelled')
  }, 40_000)
})

describe('agentic steps: scoping and settings', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    await seedWorkflow193(await testDb())
  })
  afterEach(async () => {
    await queue.drain()
    await app.close()
  })

  it('requesterFacing: the AI task of a requester, a requester view, or a requester task working on it', () => {
    const def = {
      steps: [
        {
          key: 'ba',
          tasks: [
            { key: 'draft', role: 'BA', dependsOn: [] },
            { key: 'ask', role: 'REQUESTER', dependsOn: ['draft'] },
            { key: 'design', role: 'SA', dependsOn: [] },
            { key: 'review', role: 'SA', dependsOn: ['design'] },
            { key: 'accept', role: 'PM', view: 'acceptance', dependsOn: ['notes'] },
            { key: 'notes', role: 'DEV', dependsOn: [] },
            { key: 'tests', role: 'QA', dependsOn: [] },
          ],
        },
        // A later step's requester task reads 'tests' (review #8: a template's `inputs`, not only the same step).
        { key: 'uat', tasks: [{ key: 'try', role: 'REQUESTER', dependsOn: [], inputs: ['tests'] }] },
      ],
    } as unknown as WorkflowTemplateDef
    expect(requesterFacing(def, { role: 'BA', stepKey: 'ba', templateTaskKey: 'draft' })).toBe(true)
    expect(requesterFacing(def, { role: 'SA', stepKey: 'ba', templateTaskKey: 'design' })).toBe(false)
    expect(requesterFacing(def, { role: 'DEV', stepKey: 'ba', templateTaskKey: 'notes' })).toBe(true)
    expect(requesterFacing(def, { role: 'REQUESTER', stepKey: 'x', templateTaskKey: 'y' })).toBe(true)
    expect(requesterFacing(def, { role: 'QA', stepKey: 'ba', templateTaskKey: 'tests' })).toBe(true)
    expect(requesterFacing(null, { role: 'BA', stepKey: 'ba', templateTaskKey: 'draft' })).toBe(false)
  })

  it('step tools: knowledge only for requester-facing steps; never another project, a no-AI project or a withheld item', async () => {
    const m = stepModel()
    await boot(mockModels({ draft: m.model }))
    const db = await testDb()
    const p = await project()
    const other = await project('ระบบอื่น')
    const mine = await createItem(p)
    const theirs = await createItem(other)
    const deps = app.deps
    const scope = { projectId: p, workItemId: mine.id, requesterFacing: false, billing: { projectId: p }, repoReads: 5 }
    const run = (t: unknown, input: unknown) => (t as { execute: (i: unknown, o: unknown) => Promise<unknown> }).execute(input, { toolCallId: 'x', messages: [] })

    const facing = await stepTools(deps, { ...scope, requesterFacing: true })
    expect(Object.keys(facing.tools)).toEqual(['search_knowledge'])

    const staff = await stepTools(deps, scope)
    expect(Object.keys(staff.tools)).toEqual(expect.arrayContaining(['search_knowledge', 'past_decisions', 'related_items', 'read_item', 'related_discussions']))
    expect(Object.keys(staff.tools)).not.toContain('read_file')
    expect(await run(staff.tools.read_item, { workItemId: theirs.id })).toEqual({ error: 'No such work item in this project.' })
    expect(await run(staff.tools.read_item, { workItemId: mine.id })).toMatchObject({ title: 'เพิ่มรายงาน HbA1c' })
    // related_items never lists the step's own item, nor another project's.
    expect(await run(staff.tools.related_items, { query: 'HbA1c' })).toEqual([])

    // A repository linked: the repository tools, scoped to the step's project.
    await seedRepo(p)
    const withRepo = await stepTools(deps, scope)
    expect(Object.keys(withRepo.tools)).toContain('read_file')

    // The project flagged "do not send to AI" mid-run: every tool refuses.
    await db.update(projects).set({ noAi: true }).where(eq(projects.id, p))
    for (const [name, input] of [
      ['search_knowledge', { query: 'HbA1c' }],
      ['past_decisions', { query: 'HbA1c' }],
      ['related_items', { query: 'HbA1c' }],
      ['read_item', { workItemId: mine.id }],
      ['related_discussions', { query: 'HbA1c' }],
    ] as const) {
      expect(await run(staff.tools[name], input), name).toMatchObject({ refused: expect.stringContaining('does not send data') })
    }
    await db.update(projects).set({ noAi: false }).where(eq(projects.id, p))

  }, 20_000)

  it('a no-AI project never runs a step', async () => {
    const m = stepModel()
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    const db = await testDb()
    await db.update(projects).set({ noAi: true }).where(eq(projects.id, p))
    const wi = await createItem(p)
    await approveIntake(wi.id)
    await queue.drain()
    expect(m.state.calls).toBe(0)
    expect(await db.select().from(aiStepRuns)).toHaveLength(0)
  })

  it('settings: admins set the limits within bounds; a project may only lower them', async () => {
    const m = stepModel()
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    const got = (await call(admin, 'GET', '/admin/ai-settings')).json() as { stepAgent: { draft: { maxSteps: number; maxSeconds: number; maxTokens: number; checkRounds: number }; logDays: number } }
    expect(got.stepAgent.draft).toMatchObject({ enabled: true, maxSteps: 40, maxSeconds: 900, maxTokens: 1_000_000, checkRounds: 3 })
    expect(got.stepAgent.logDays).toBe(180)
    const bad = { ...got.stepAgent, draft: { ...got.stepAgent.draft, maxSteps: 500 } }
    delete (bad as { noTools?: unknown }).noTools
    expect((await call(admin, 'PATCH', '/admin/ai-settings', { stepAgent: bad })).statusCode).toBe(400)
    expect((await call(pm, 'PATCH', '/admin/ai-settings', { stepAgent: { ...bad, draft: got.stepAgent.draft } })).statusCode).toBe(403)

    expect((await call(pm, 'PATCH', `/projects/${p}`, { stepAgent: { draft: { maxSteps: 60 }, brief: {}, runners: null } })).json()).toMatchObject({ reason: 'above_department_limit' })
    expect((await call(pm, 'PATCH', `/projects/${p}`, { stepAgent: { draft: { maxSteps: 20, checkRounds: 1 }, brief: { enabled: false }, runners: null } })).statusCode).toBe(200)
    const proj = (await call(pm, 'GET', `/projects/${p}`)).json() as { stepAgent: { draft: { maxSteps: number } } }
    expect(proj.stepAgent.draft.maxSteps).toBe(20)
    expect((await call(sa, 'PATCH', `/projects/${p}`, { stepAgent: { draft: {}, brief: {}, runners: false } })).statusCode).toBe(403)
  })

  it('retention: runs ended longer ago than the department keeps keep only their numbers', async () => {
    const m = stepModel()
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    const wi = await createItem(p)
    await approveIntake(wi.id)
    await queue.drain()
    const draft = await active(wi.id, 'draft-requirements')
    const [run] = await runsOf(draft.id)
    expect(run!.steps.length).toBeGreaterThan(0)
    const db = await testDb()

    expect(await trimStepLogs(db, new Date(Date.now() + 179 * 86_400_000))).toBe(0)
    expect(await trimStepLogs(db, new Date(Date.now() + 181 * 86_400_000))).toBe(1)
    const [after] = await runsOf(draft.id)
    expect(after).toMatchObject({ trimmed: true, plan: [], steps: [], reasoning: null, check: [], unfinished: [] })
    expect(after!.stats).toEqual(run!.stats)
    expect(await trimStepLogs(db, new Date(Date.now() + 400 * 86_400_000))).toBe(0)
    // A running run whose log is still written is never trimmed; one left 'running' for 6 hours is closed as failed
    // at its last write (review #11), and trimmed once that is older than the department keeps.
    const [live] = await db.insert(aiStepRuns).values({ kind: 'draft', taskId: draft.id, projectId: p, state: 'running', startedAt: new Date(Date.now() - 400 * 86_400_000) }).returning()
    expect(await trimStepLogs(db)).toBe(0)
    expect((await db.select().from(aiStepRuns).where(eq(aiStepRuns.id, live!.id)))[0]).toMatchObject({ state: 'running', trimmed: false })
    const lastWrite = new Date(Date.now() - 7 * 3600_000)
    await db.update(aiStepRuns).set({ updatedAt: lastWrite }).where(eq(aiStepRuns.id, live!.id))
    expect(await trimStepLogs(db)).toBe(0)
    const [closed] = await db.select().from(aiStepRuns).where(eq(aiStepRuns.id, live!.id))
    expect(closed).toMatchObject({ state: 'failed', trimmed: false, saved: null })
    expect(closed!.endedAt!.getTime()).toBe(lastWrite.getTime())
    expect(await trimStepLogs(db, new Date(Date.now() + 181 * 86_400_000))).toBe(1)
  })
})

describe('agentic steps: discussion briefs', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    await seedWorkflow193(await testDb())
  })
  afterEach(async () => {
    await queue.drain()
    await app.close()
  })

  it('a brief is handed in with submit_result; a brief the check sends back is fixed first', async () => {
    const m = stepModel()
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    const wi = await createItem(p)
    const short = { context: 'สั้นไป', options: [{ title: 'ใช้ระบบเดิม', pros: 'เร็ว', cons: '' }, { title: 'สร้างใหม่', pros: 'ยืดหยุ่น', cons: 'ช้า' }], recommendation: 'ใช้ระบบเดิม', recommendedKey: 'a' }
    m.state.turns = [PLAN, toolCall('submit_result', short), toolCall('submit_result', GOOD_BRIEF)]
    const res = await call(pm, 'POST', '/discussions', { workItemId: wi.id, question: 'ควรใช้ระบบเดิมหรือสร้างใหม่สำหรับ HbA1c?', details: 'รายละเอียด' })
    expect(res.statusCode, res.body).toBe(201)
    const d = res.json() as Discussion
    await queue.drain()

    // One chat: plan, a brief sent back, the fixed brief accepted (the loop ends there, no answer step).
    expect(m.state.calls).toBe(3)
    expect(m.state.prompts[2]).toContain('has no cons')
    expect(m.state.tools[0]).toContain('related_items')
    const after = (await call(pm, 'GET', `/discussions/${d.id}`)).json() as Discussion
    expect(after.brief).toMatchObject({ status: 'ready', source: 'ai', recommendedKey: 'a' })
    expect(after.brief!.context).toContain('BRIEF-CONTEXT')
    const db = await testDb()
    const [run] = await db.select().from(aiStepRuns).where(eq(aiStepRuns.discussionId, d.id))
    expect(run).toMatchObject({ kind: 'brief', state: 'done' })
    expect(run!.steps.filter((s) => s.label.startsWith('ตรวจบรีฟ')).map((s) => s.status)).toEqual(['failed', 'done'])
    expect((await call(pm, 'GET', `/discussions/${d.id}/step-run`)).json()).toMatchObject({ id: run!.id, kind: 'brief', state: 'done' })
  }, 20_000)

  it('briefs never ask a runner or a question', async () => {
    const m = stepModel()
    m.state.fallback = toolCall('submit_result', GOOD_BRIEF)
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    await seedRepo(p)
    await seedRunner(pm.id)
    const wi = await createItem(p)
    const res = await call(pm, 'POST', '/discussions', { workItemId: wi.id, question: 'ควรใช้ระบบเดิมหรือสร้างใหม่สำหรับ HbA1c?', details: 'รายละเอียด' })
    expect(res.statusCode).toBe(201)
    await queue.drain()
    expect(m.state.tools[0]).not.toContain('ask_runner')
    expect(m.state.tools[0]).not.toContain('ask_question')
    expect(m.state.tools[0]).toContain('submit_result')
  }, 20_000)
})

/** The security review of #139: each test names the finding it covers. */
describe('agentic steps: review fixes', () => {
  const ASK = toolCall('ask_runner', { kind: 'explore', goal: 'อ่านโครงสร้างโมดูลรายงานใน repository ทั้งหมด', why: 'ต้องรู้ว่ารายงานเดิมทำอย่างไร', expected: 'สรุปไฟล์และจุดที่ต้องแก้' })
  const ASK_TOO = toolCall('ask_runner', { kind: 'explore', goal: 'อ่านโครงสร้างฐานข้อมูลของรายงานทั้งหมด', why: 'ต้องรู้ตารางที่ใช้', expected: 'สรุปตาราง' })

  beforeEach(async () => {
    await resetDb(await testDb())
    await seedWorkflow193(await testDb())
  })
  afterEach(async () => {
    const db = await testDb()
    await db.execute(sql`drop trigger if exists yoda_test_step_trigger on agent_tasks`)
    await db.execute(sql`drop function if exists yoda_test_step_fn()`)
    await queue.drain()
    await app.close()
  })

  /** A design draft (staff-facing, a repository and a runner online) that asks a runner with `turns`. */
  async function designAsking(m: ReturnType<typeof stepModel>, turns: Turn[]) {
    const p = await project()
    await seedRepo(p)
    await seedRunner(sa.id)
    const wi = await createItem(p)
    await toDesign(wi.id)
    m.state.turns = turns
    await queue.drain()
    const design = await active(wi.id, 'draft-design')
    return { p, wi, design }
  }

  /** A test-only trigger on agent tasks: what happens between ask_runner and the run saying it waits. */
  async function onAgentTask(when: 'before insert' | 'after update of step_run_id', body: string) {
    const db = await testDb()
    await db.execute(sql.raw(`create or replace function yoda_test_step_fn() returns trigger language plpgsql as $$ begin ${body}; return new; end $$`))
    await db.execute(sql.raw(`create trigger yoda_test_step_trigger ${when} on agent_tasks for each row when (new.origin = 'step') execute function yoda_test_step_fn()`))
  }

  it('#1 (blocking): a transient error on resume puts the run back to waiting with its conversation; the retry resumes with the report', async () => {
    const m = stepModel()
    await boot(mockModels({ draft: m.model }))
    const { wi, design } = await designAsking(m, [PLAN, ASK])
    const [run] = await runsOf(design.id)
    expect(run).toMatchObject({ state: 'waiting_runner' })
    const db = await testDb()
    const agentId = run!.waitingFor!
    await db
      .update(agentTasks)
      .set({ state: 'submitted', result: { summary: 'RUNNER-SUMMARY', report: 'RUNNER-REPORT', evidence: [], confidence: 'high', partial: false } as never })
      .where(eq(agentTasks.id, agentId))

    m.state.failWithTools = 'socket hang up'
    await expect(resumeStepRun(app.deps, run!.id, { isFinalAttempt: false })).rejects.toThrow()
    const [back] = await runsOf(design.id)
    expect(back).toMatchObject({ state: 'waiting_runner', waitingFor: agentId })
    expect(back!.saved).not.toBeNull()
    expect((await active(wi.id, 'draft-design')).state).toBe('open')

    // The job's retry: the run is claimed again and the runner's report is not lost.
    m.state.failWithTools = null
    m.state.turns = [{ text: GOOD }]
    await resumeStepRun(app.deps, run!.id, { isFinalAttempt: true })
    expect(m.state.prompts.at(-1)).toContain('RUNNER-SUMMARY')
    expect((await active(wi.id, 'draft-design')).state).toBe('accepted')
    expect((await runsOf(design.id))[0]).toMatchObject({ state: 'done', saved: null, waitingFor: null })
  }, 40_000)

  it('re-review A: a resumed run whose process died mid-loop is taken over by its retry; a live one never is', async () => {
    const m = stepModel()
    await boot(mockModels({ draft: m.model }))
    const { wi, design } = await designAsking(m, [PLAN, ASK])
    const [run] = await runsOf(design.id)
    const db = await testDb()
    const agentId = run!.waitingFor!
    await db
      .update(agentTasks)
      .set({ state: 'submitted', result: { summary: 'RUNNER-SUMMARY', report: 'RUNNER-REPORT', evidence: [], confidence: 'high', partial: false } as never })
      .where(eq(agentTasks.id, agentId))
    // The resume claimed the run, then the process died: 'running', no waitingFor, the saved conversation kept.
    await db.update(aiStepRuns).set({ state: 'running', waitingFor: null }).where(eq(aiStepRuns.id, run!.id))
    const calls = m.state.calls

    // Written to moments ago (a loop on another instance still beats): left alone, and not swept.
    await resumeStepRun(app.deps, run!.id, { isFinalAttempt: false })
    expect(m.state.calls).toBe(calls)
    expect((await runsOf(design.id))[0]).toMatchObject({ state: 'running' })
    expect(await staleWaits(db)).not.toContain(run!.id)

    // No heartbeat for longer than STALE_LOOP_MS: the daily sweep lists it, and two takeovers never both win.
    const lastWrite = new Date(Date.now() - STALE_LOOP_MS - 60_000)
    await db.update(aiStepRuns).set({ updatedAt: lastWrite }).where(eq(aiStepRuns.id, run!.id))
    expect(await staleWaits(db)).toContain(run!.id)
    const [stale] = await runsOf(design.id)
    expect(await reclaimStaleRun(db, stale!)).toMatchObject({ state: 'waiting_runner', waitingFor: agentId })
    expect(await reclaimStaleRun(db, stale!)).toBeNull()
    await db.update(aiStepRuns).set({ state: 'running', waitingFor: null, updatedAt: lastWrite }).where(eq(aiStepRuns.id, run!.id))
    // Six hours on, retention does not close it as failed: it is still resumable.
    await trimStepLogs(db, new Date(Date.now() + 7 * 3600_000))
    expect((await runsOf(design.id))[0]).toMatchObject({ state: 'running' })
    expect((await runsOf(design.id))[0]!.saved).not.toBeNull()

    // The job's retry takes it over and continues with the runner's report.
    m.state.turns = [{ text: GOOD }]
    await resumeStepRun(app.deps, run!.id, { isFinalAttempt: false })
    expect(m.state.calls).toBe(calls + 1)
    expect(m.state.prompts.at(-1)).toContain('RUNNER-SUMMARY')
    expect((await active(wi.id, 'draft-design')).state).toBe('accepted')
    expect((await runsOf(design.id))[0]).toMatchObject({ state: 'done', saved: null, waitingFor: null })
  }, 40_000)

  it('re-review B: a resumed run whose next runner ends before the job returns goes on in the same job', async () => {
    const m = stepModel()
    await boot(mockModels({ draft: m.model }))
    const { wi, design } = await designAsking(m, [PLAN, ASK])
    const [run] = await runsOf(design.id)
    const db = await testDb()
    await db
      .update(agentTasks)
      .set({ state: 'submitted', result: { summary: 'RUNNER-SUMMARY', report: 'RUNNER-REPORT', evidence: [], confidence: 'high', partial: false } as never })
      .where(eq(agentTasks.id, run!.waitingFor!))
    // The queue keeps one step-resume per run, so every resume sent while this job runs is dropped (as pg-boss does).
    const opts = (queue as unknown as { opts: { ignore?: string[] } }).opts
    opts.ignore = [...(opts.ignore ?? []), 'step-resume']
    // The second runner ends as soon as it is made.
    await onAgentTask('before insert', `new.state := 'failed'`)
    m.state.turns = [ASK_TOO, { text: GOOD }]
    await resumeStepRun(app.deps, run!.id, { isFinalAttempt: true })
    expect((await active(wi.id, 'draft-design')).state).toBe('accepted')
    const [done] = await runsOf(design.id)
    expect(done).toMatchObject({ state: 'done' })
    expect(done!.runnerTaskIds).toHaveLength(2)
  }, 40_000)

  it('#2: two ask_runner calls in one turn make one runner task', async () => {
    const m = stepModel()
    await boot(mockModels({ draft: m.model }))
    const { design } = await designAsking(m, [PLAN, { toolCalls: [...ASK.toolCalls!, ...ASK_TOO.toolCalls!] }])
    const db = await testDb()
    expect(await db.select().from(agentTasks).where(eq(agentTasks.origin, 'step'))).toHaveLength(1)
    const [run] = await runsOf(design.id)
    expect(run).toMatchObject({ state: 'waiting_runner' })
    expect(run!.runnerTaskIds).toHaveLength(1)
  }, 40_000)

  it('#3: a runner task that ended before the run said it waits resumes the run at once', async () => {
    const m = stepModel()
    await boot(mockModels({ draft: m.model }))
    // The runner task ends as it is made (its end event finds the run still running and does nothing).
    await onAgentTask('before insert', `new.state := 'failed'`)
    const { wi, design } = await designAsking(m, [PLAN, ASK, { text: GOOD }])
    // No daily sweep: the resume queued by the wait itself finishes the draft.
    expect((await active(wi.id, 'draft-design')).state).toBe('accepted')
    const [run] = await runsOf(design.id)
    expect(run).toMatchObject({ state: 'done', waitingFor: null })
    expect(run!.runnerTaskIds).toHaveLength(1)
  }, 40_000)

  it('#4: a stop that lands between ask_runner and the wait wins; its runner task is cancelled, a late resume does nothing', async () => {
    const m = stepModel()
    await boot(mockModels({ draft: m.model }))
    // A Stop (on another instance) right after the runner task is made, before the run writes that it waits.
    await onAgentTask('after update of step_run_id', `update ai_step_runs set state = 'cancelled', saved = null, ended_at = now() where id = new.step_run_id`)
    const { wi, design } = await designAsking(m, [PLAN, ASK])
    const [run] = await runsOf(design.id)
    expect(run).toMatchObject({ state: 'cancelled', saved: null })
    const db = await testDb()
    const [agent] = await db.select().from(agentTasks).where(eq(agentTasks.origin, 'step'))
    expect(agent!.state).toBe('cancelled')
    expect((await taskEvents(design.id)).filter((e) => e.type === 'ai.failed').at(-1)).toMatchObject({ reason: 'ai_stopped' })
    expect((await active(wi.id, 'draft-design')).state).not.toBe('accepted')
    const calls = m.state.calls
    await resumeStepRun(app.deps, run!.id, { isFinalAttempt: true })
    expect(m.state.calls).toBe(calls)
    expect((await runsOf(design.id))[0]!.state).toBe('cancelled')
  }, 40_000)

  it('#5: the step rules carry the web rules when the step has web tools, and only then', () => {
    const p = { kind: 'draft' as const, output: { mode: 'text' as const }, question: true, runner: null }
    const limits = { enabled: true, maxSteps: 40, maxSeconds: 900, maxTokens: 1_000_000, checkRounds: 3, runners: true }
    const withWeb = stepRules(p as never, limits, ['search_knowledge', 'web_search', 'fetch_url'])
    for (const r of WEB_RULES) expect(withWeb).toContain(r)
    const without = stepRules(p as never, limits, ['search_knowledge'])
    expect(without).not.toContain(WEB_RULES[0]!)
  })

  it('#6: stop decides from the row it changed: a run that started waiting after the page read it still cancels its runner task', async () => {
    const m = stepModel()
    await boot(mockModels({ draft: m.model }))
    const { design } = await designAsking(m, [PLAN, ASK])
    const db = await testDb()
    const [run] = await runsOf(design.id)
    // The state the stop's own update sees decides (here 'running' with a runner task, the moment suspend wrote it).
    await db.update(aiStepRuns).set({ state: 'running' }).where(eq(aiStepRuns.id, run!.id))
    const res = await call(pm, 'POST', `/step-runs/${run!.id}/stop`)
    expect(res.statusCode, res.body).toBe(200)
    const [agent] = await db.select().from(agentTasks).where(eq(agentTasks.id, run!.waitingFor!))
    expect(agent!.state).toBe('cancelled')
    expect((await taskEvents(design.id)).filter((e) => e.type === 'ai.failed').at(-1)).toMatchObject({ reason: 'ai_stopped' })
  }, 40_000)

  it('#10: ask_runner is refused when the runner minutes of the month are used up', async () => {
    const m = stepModel()
    await boot(mockModels({ draft: m.model }))
    const db = await testDb()
    const p = await project()
    await seedRepo(p)
    await seedRunner(sa.id)
    await db.update(projects).set({ runnerMinutesFollowDefault: false, runnerMinutesBudget: 0 } as never).where(eq(projects.id, p))
    const wi = await createItem(p)
    await toDesign(wi.id)
    m.state.turns = [ASK, { text: GOOD }]
    await queue.drain()
    const design = await active(wi.id, 'draft-design')
    expect(design.state).toBe('accepted')
    expect(design.result!.missing!.some((x) => x.includes('นาทีของ runner เดือนนี้หมดแล้ว'))).toBe(true)
    expect(await db.select().from(agentTasks).where(eq(agentTasks.origin, 'step'))).toHaveLength(0)
  }, 40_000)

  it('#7 and #9: only a no-tools wording counts; the budget check uses typical runs, not the full limit', async () => {
    const m = stepModel()
    await boot(mockModels({ draft: m.model }))
    for (const yes of ['This model does not support tool use', 'tools are not supported for this model', 'Unsupported parameter: tools', 'No endpoints found that support tool use'])
      expect(noToolSupport(new AiFailed('provider_error', yes)), yes).toBe(true)
    for (const no of ['Invalid schema for function search_knowledge', 'tool input did not match the schema', 'rate limited', 'Invalid tool_choice argument'])
      expect(noToolSupport(new AiFailed('provider_error', no)), no).toBe(false)
    expect(noToolSupport(new Error('This model does not support tool use'))).toBe(false)

    const db = await testDb()
    expect(await typicalTokens(db, 'draft', 1_000_000)).toBe(250_000)
    const p = await project()
    const wi = await createItem(p)
    await approveIntake(wi.id)
    await queue.drain()
    // That draft's own run counts too: start from no finished runs.
    await db.delete(aiStepRuns)
    for (const n of [10_000, 20_000, 30_000])
      await db.insert(aiStepRuns).values({ kind: 'draft', taskId: (await active(wi.id, 'draft-requirements')).id, projectId: p, state: 'done', endedAt: new Date(), stats: { steps: 3, toolCalls: 1, rounds: 1, inputTokens: n, outputTokens: 0, ms: 1000, model: 'm', stop: 'answered' } as never })
    expect(await typicalTokens(db, 'draft', 1_000_000)).toBe(40_000)
    expect(await typicalTokens(db, 'draft', 30_000)).toBe(30_000)
  })
})

describe('agentic steps: stopping a brief (review #12)', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    await seedWorkflow193(await testDb())
  })
  afterEach(async () => {
    await queue.drain()
    await app.close()
  })

  it("the brief's raiser stops it mid-work; the brief fails with ai_stopped; others may not", async () => {
    const m = stepModel()
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    const wi = await createItem(p)
    const db = await testDb()
    const codes: number[] = []
    m.state.turns = [PLAN, toolCall('search_knowledge', { query: 'HbA1c' }), toolCall('submit_result', GOOD_BRIEF)]
    m.state.before = async (n) => {
      if (n !== 2) return
      const [run] = await db.select().from(aiStepRuns).where(eq(aiStepRuns.kind, 'brief'))
      for (const who of [outsider, sa, pm]) codes.push((await call(who, 'POST', `/step-runs/${run!.id}/stop`)).statusCode)
    }
    const res = await call(pm, 'POST', '/discussions', { workItemId: wi.id, question: 'ควรใช้ระบบเดิมหรือสร้างใหม่สำหรับ HbA1c?', details: 'รายละเอียด' })
    expect(res.statusCode, res.body).toBe(201)
    const d = res.json() as Discussion
    await queue.drain()
    expect(codes).toEqual([404, 403, 200])
    const [run] = await db.select().from(aiStepRuns).where(eq(aiStepRuns.discussionId, d.id))
    expect(run!.state).toBe('cancelled')
    const after = (await call(pm, 'GET', `/discussions/${d.id}`)).json() as Discussion
    expect(after.brief).toMatchObject({ status: 'failed' })
    expect(JSON.stringify(after.brief)).toContain('ai_stopped')
  }, 30_000)
})
