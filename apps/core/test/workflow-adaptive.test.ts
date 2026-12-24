import { addableSteps, adaptDefinition, floorApprovalKeys, keepsFloors, libraryStep, skippableSteps, type WorkflowDetail, type WorkflowReport, type WorkflowTemplateDef } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AiGateway } from '../src/ai/gateway.js'
import { notifications, proposals, stepSuggestions, tasks, workflowChoices, workItems } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { runWork } from '../src/work/context.js'
import { applySuggestion, STEP_SUGGEST_SYSTEM_PROMPT } from '../src/workflow/adaptive.js'
import { reorderAdaptedItems } from '../src/workflow/reorder.js'
import { autoApplyHold, calibrationOf, correctionExamples, projectWorkflows, SELECT_SYSTEM_PROMPT } from '../src/workflow/select.js'
import { textStream } from './ai-mocks.js'
import { mockModels, resetDb, testConfig, testDb } from './helpers.js'
import { acceptStepAdvance, auth, login, makeApp, timelineOf, type Who } from './support.js'

let app: FastifyInstance
let jobs: InlineJobQueue
let admin: Who
let pm: Who
let dev: Who
let otherPm: Who
let p1: string
/** What the step-suggestion model answers next, and every prompt it was asked. */
let stepAnswer: Record<string, unknown> = { action: 'none', target: '', confidence: 'low', reasonTh: '', reasonEn: '' }
let stepPrompts: string[] = []
let selectPrompts: string[] = []

const call = (who: Who, method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })
const name = (th: string) => ({ th, en: th })

async function project(nameTh: string, members: [Who, string[]][], patch: Record<string, unknown> = {}): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name: nameTh })).json() as { id: string }
  for (const [who, roles] of members) expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  if (Object.keys(patch).length) expect((await call(admin, 'PATCH', `/projects/${id}`, patch)).statusCode).toBe(200)
  return id
}

/** A project workflow from the starter with an optional "check" step before "close". */
async function lightWorkflow(projectId: string, key: string, skipWhen?: unknown[]) {
  expect((await call(pm, 'POST', '/workflows', { scope: 'project', projectId, key, name: name('งานห้องยา') })).statusCode).toBe(201)
  const d = (await call(pm, 'GET', `/workflows/${key}`)).json() as WorkflowDetail
  const def = structuredClone(d.draft!.definition)
  // intake → work → check (optional) → close: suggestions come as the item enters "work".
  def.steps.splice(2, 0, {
    key: 'check',
    name: name('ตรวจผล'),
    optional: true,
    ...(skipWhen ? { skipWhen: skipWhen as never } : {}),
    tasks: [{ key: 'check-it', type: 'review', role: 'DEV', title: name('ตรวจผล'), instructions: name('ตรวจผล'), dependsOn: [] }],
  } as never)
  expect((await call(pm, 'PUT', `/workflows/${key}/draft`, { definition: def })).statusCode).toBe(200)
  const pub = await call(pm, 'POST', `/workflows/${key}/publish`)
  expect(pub.statusCode, pub.body).toBe(200)
}

async function create(projectId: string, key: string, extra: Record<string, unknown> = {}) {
  const res = await call(pm, 'POST', `/projects/${projectId}/work-items`, { title: 'ปรับหน้ารายงานยา', templateKey: key, requesterId: pm.id, ...extra })
  expect(res.statusCode, res.body).toBe(201)
  await jobs.drain()
  return res.json().id as string
}

/** The PM passes the intake step (and confirms the advance in a `propose` project). */
async function passIntake(id: string) {
  const db = await testDb()
  const [intake] = await db.select().from(tasks).where(and(eq(tasks.workItemId, id), eq(tasks.templateTaskKey, 'accept')))
  if (intake!.state === 'proposed') expect((await call(pm, 'POST', `/tasks/${intake!.id}/confirm`)).statusCode).toBe(200)
  else await call(pm, 'POST', `/tasks/${intake!.id}/assign`, { personId: pm.id })
  await call(pm, 'POST', `/tasks/${intake!.id}/start`)
  expect((await call(pm, 'POST', `/tasks/${intake!.id}/submit`, { text: 'รับเรื่อง', decision: 'approve' })).statusCode).toBe(200)
  await acceptStepAdvance(app, pm, id)
  await jobs.drain()
}

/** A DEV does the "work" step's task (advance confirmed in a `propose` project). */
async function doWork(id: string) {
  const db = await testDb()
  const [t] = await db.select().from(tasks).where(and(eq(tasks.workItemId, id), eq(tasks.templateTaskKey, 'do')))
  if (t!.state === 'proposed') expect((await call(pm, 'POST', `/tasks/${t!.id}/confirm`)).statusCode).toBe(200)
  else if (!t!.assigneeId) await call(pm, 'POST', `/tasks/${t!.id}/assign`, { personId: dev.id })
  expect((await call(dev, 'POST', `/tasks/${t!.id}/start`)).statusCode).toBeLessThan(300)
  const sub = await call(dev, 'POST', `/tasks/${t!.id}/submit`, { text: 'เสร็จแล้ว' })
  expect(sub.statusCode, sub.body).toBe(200)
  await acceptStepAdvance(app, pm, id)
  await jobs.drain()
}

const itemOf = async (id: string) => (await (await testDb()).select().from(workItems).where(eq(workItems.id, id)))[0]!
const suggestionsOf = async (id: string) => (await testDb()).select().from(stepSuggestions).where(eq(stepSuggestions.workItemId, id))
async function pendingAdapt(id: string) {
  const list = (await call(pm, 'GET', '/proposals?state=pending')).json() as { id: string; workItemId: string; kind: string; summary: string }[]
  return list.find((p) => p.workItemId === id && p.kind === 'adapt_steps')
}

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  stepAnswer = { action: 'none', target: '', confidence: 'low', reasonTh: '', reasonEn: '' }
  stepPrompts = []
  selectPrompts = []
  // One model for every fast job: the step suggestion answers `stepAnswer`, everything else a plain "ok".
  const model = new MockLanguageModelV4({
    modelId: 'claude-haiku-5-5',
    doStream: async (options) => {
      const text = JSON.stringify(options.prompt)
      if (text.includes(STEP_SUGGEST_SYSTEM_PROMPT.slice(0, 60))) {
        stepPrompts.push(text)
        return { stream: textStream(JSON.stringify(stepAnswer)) }
      }
      if (text.includes(SELECT_SYSTEM_PROMPT.slice(0, 60))) selectPrompts.push(text)
      return { stream: textStream('ok') }
    },
  })
  jobs = new InlineJobQueue({ onError: (err, n, id) => console.warn(`job ${n} ${id} failed`, err), ignore: ['draft-task'] })
  const ai = new AiGateway({ db, bus: new LiveBus(), models: mockModels({ fast: model }), config: testConfig() })
  app = await makeApp({ jobs, ai })
  admin = await login(app, 'boss')
  pm = await login(app, 'pm', { staff: true, name: 'คุณพีเอ็ม' })
  dev = await login(app, 'dev', { staff: true, name: 'คุณเดฟ' })
  otherPm = await login(app, 'pm2', { staff: true, name: 'คุณพีเอ็มสอง' })
  p1 = await project('ระบบห้องยา', [[pm, ['PM']], [dev, ['DEV', 'SA']]])
})

afterEach(async () => {
  await app.close()
})

describe('the step library and adapted definitions', () => {
  it('adds library steps at their place in the workflow, never after the last step, and keeps every floor', async () => {
    const sc = ((await call(pm, 'GET', '/workflows/software-change')).json() as WorkflowDetail).published!
    const step = libraryStep('security-review')!
    expect(step.key).toBe('added-security-review')
    expect(step.tasks.every((t) => t.type === 'review' || t.type === 'human')).toBe(true)
    const adapted = adaptDefinition(sc, { added: [{ after: 'sa', library: 'security-review', step }, { after: 'close', library: 'documentation', step: libraryStep('documentation')! }], skipped: [], autoSkipped: [] })
    expect(adapted.steps.map((s) => s.key)).toEqual(['intake', 'ba', 'sa', 'dev', 'added-security-review', 'qc', 'added-documentation', 'close'])
    expect(keepsFloors(sc, adapted)).toBe(true)
    expect([...floorApprovalKeys(adapted)].sort()).toEqual([...floorApprovalKeys(sc)].sort())
    // Nothing to add from the last step, and a step added once is not offered again.
    expect(addableSteps(adapted, 'close')).toEqual([])
    expect(addableSteps(adapted, 'dev')).not.toContain('security-review')
  })

  it('offers only optional steps ahead that hold no floor approval for skipping', () => {
    const def = {
      key: 'x',
      name: name('x'),
      policyTags: [],
      weight: 1,
      steps: [
        { key: 'a', name: name('a'), tasks: [{ key: 'a1', type: 'human', role: 'PM', title: name('a'), instructions: name('a'), dependsOn: [] }] },
        { key: 'b', name: name('b'), optional: true, tasks: [{ key: 'b1', type: 'human', role: 'DEV', title: name('b'), instructions: name('b'), dependsOn: [] }] },
        { key: 'c', name: name('c'), tasks: [{ key: 'c1', type: 'human', role: 'DEV', title: name('c'), instructions: name('c'), dependsOn: [] }] },
        { key: 'd', name: name('d'), optional: true, tasks: [{ key: 'd1', type: 'human', role: 'DEV', title: name('d'), instructions: name('d'), dependsOn: [] }] },
      ],
    } as unknown as WorkflowTemplateDef
    expect(skippableSteps(def, 'a')).toEqual(['b'])
    expect(skippableSteps(def, 'b')).toEqual([])
  })
})

describe('adaptive steps (D10)', () => {
  it('a propose project gets a skip as a proposal; accepted, the item passes the step by', async () => {
    await lightWorkflow(p1, 'x-light')
    stepAnswer = { action: 'skip', target: 'check', confidence: 'high', reasonTh: 'งานนี้แค่แก้ข้อความ ไม่ต้องตรวจเพิ่ม', reasonEn: 'Text only' }
    const id = await create(p1, 'x-light')
    // Nothing at creation: suggestions come at a step advance (§8.2).
    expect(stepPrompts).toHaveLength(0)
    await passIntake(id)
    expect(stepPrompts).toHaveLength(1)
    // The request text is passed as data, fenced.
    expect(stepPrompts[0]).toContain('<work-item>')
    const [s] = await suggestionsOf(id)
    expect(s).toMatchObject({ stepKey: 'work', action: 'skip', target: 'check', outcome: 'proposed', noAi: false, sensitive: false })
    const prop = await pendingAdapt(id)
    expect(prop?.summary).toContain('ข้ามขั้น')
    expect((await call(pm, 'POST', `/proposals/${prop!.id}/decide`, { decision: 'accept' })).statusCode).toBe(200)
    expect((await suggestionsOf(id))[0]!.outcome).toBe('accepted')
    // Still in "work": the step is skipped as the item reaches it.
    expect((await itemOf(id)).currentStepKey).toBe('work')
    await doWork(id)
    expect((await itemOf(id)).currentStepKey).toBe('close')
    const timeline = await timelineOf(app, pm, id)
    expect(timeline.find((e) => e.type === 'work_item.step_skipped')?.payload).toMatchObject({ step: 'check', to: 'close', by: 'pm' })
    // One suggestion per item and step; entering "close" offers nothing (nothing ahead).
    expect(await suggestionsOf(id)).toHaveLength(1)
  })

  it('a rejected skip is recorded and the item keeps its steps', async () => {
    await lightWorkflow(p1, 'x-light')
    stepAnswer = { action: 'skip', target: 'check', confidence: 'medium', reasonTh: 'อาจไม่ต้องตรวจ', reasonEn: 'Maybe' }
    const id = await create(p1, 'x-light')
    await passIntake(id)
    const prop = await pendingAdapt(id)
    expect((await call(pm, 'POST', `/proposals/${prop!.id}/decide`, { decision: 'reject', note: 'ต้องตรวจด้วย' })).statusCode).toBe(200)
    expect((await suggestionsOf(id))[0]).toMatchObject({ outcome: 'rejected', decidedById: pm.id })
    stepAnswer = { action: 'none', target: '', confidence: 'low', reasonTh: '', reasonEn: '' }
    await doWork(id)
    expect((await itemOf(id)).currentStepKey).toBe('check')
  })

  it('an addition applies at once with a notice, and its tasks open when the item gets there', async () => {
    await lightWorkflow(p1, 'x-light')
    stepAnswer = { action: 'add', target: 'security-review', confidence: 'high', reasonTh: 'งานแตะสิทธิ์การเข้าถึง', reasonEn: 'Touches permissions' }
    const id = await create(p1, 'x-light')
    await passIntake(id)
    const item = await itemOf(id)
    expect(item.adaptations.added.map((a) => a.step.key)).toEqual(['added-security-review'])
    expect((await suggestionsOf(id))[0]!.outcome).toBe('applied')
    expect(await pendingAdapt(id)).toBeUndefined()
    const db = await testDb()
    const notes = await db.select().from(notifications).where(eq(notifications.personId, pm.id))
    expect(notes.some((n) => n.title.includes('เพิ่มขั้น "ตรวจความปลอดภัย"'))).toBe(true)
    const timeline = await timelineOf(app, pm, id)
    expect(timeline.find((e) => e.type === 'work_item.step_added')?.payload).toMatchObject({ step: 'added-security-review', after: 'work' })
    const detail = (await call(pm, 'GET', `/work-items/${id}`)).json() as { steps: { key: string }[] }
    expect(detail.steps.map((s) => s.key)).toEqual(['intake', 'work', 'added-security-review', 'check', 'close'])
    // After the work, the added step opens its SA review.
    stepAnswer = { action: 'none', target: '', confidence: 'low', reasonTh: '', reasonEn: '' }
    await doWork(id)
    expect((await itemOf(id)).currentStepKey).toBe('added-security-review')
    const rows = await db.select().from(tasks).where(eq(tasks.workItemId, id))
    expect(rows.find((t) => t.templateTaskKey === 'added-security-review-check')).toMatchObject({ type: 'review', role: 'SA' })
  })

  it('auto-assign skips on its own only when the step rule holds; otherwise it asks', async () => {
    const auto = await project('ระบบคลังยา', [[pm, ['PM']], [dev, ['DEV']]], { autonomy: 'auto-assign' })
    await lightWorkflow(auto, 'x-auto-light', [{ fact: 'priority', in: ['high'] }])
    stepAnswer = { action: 'skip', target: 'check', confidence: 'high', reasonTh: 'ไม่ต้องตรวจ', reasonEn: 'No check' }
    // Rule does not hold (normal priority): a proposal even in auto-assign.
    const a = await create(auto, 'x-auto-light')
    await passIntake(a)
    expect((await suggestionsOf(a))[0]!.outcome).toBe('proposed')
    expect(await pendingAdapt(a)).toBeDefined()
    // Rule holds: applied on its own.
    const b = await create(auto, 'x-auto-light', { title: 'อีกงาน', priority: 'high' })
    await passIntake(b)
    expect((await suggestionsOf(b))[0]!.outcome).toBe('applied')
    expect((await itemOf(b)).adaptations.autoSkipped).toEqual(['check'])
    // Reached with the rule still holding: skipped, recorded as auto-assign's (not a PM's).
    stepAnswer = { action: 'none', target: '', confidence: 'low', reasonTh: '', reasonEn: '' }
    await doWork(b)
    expect((await itemOf(b)).currentStepKey).toBe('close')
    const timeline = await timelineOf(app, pm, b)
    expect(timeline.find((e) => e.type === 'work_item.step_skipped')?.payload).toMatchObject({ step: 'check', by: 'auto-assign', rule: { fact: 'priority' } })
  })

  it('an automatic skip is checked again when the step is reached: changed facts keep the step', async () => {
    const auto = await project('ระบบคลังยา', [[pm, ['PM']], [dev, ['DEV']]], { autonomy: 'auto-assign' })
    await lightWorkflow(auto, 'x-auto-light', [{ fact: 'priority', in: ['high'] }])
    stepAnswer = { action: 'skip', target: 'check', confidence: 'high', reasonTh: 'ไม่ต้องตรวจ', reasonEn: 'No check' }
    const id = await create(auto, 'x-auto-light', { priority: 'high' })
    await passIntake(id)
    expect((await itemOf(id)).adaptations.autoSkipped).toEqual(['check'])
    // The priority drops before the item gets there: the rule no longer holds, so the check runs.
    await (await testDb()).update(workItems).set({ priority: 'normal' }).where(eq(workItems.id, id))
    stepAnswer = { action: 'none', target: '', confidence: 'low', reasonTh: '', reasonEn: '' }
    await doWork(id)
    expect((await itemOf(id)).currentStepKey).toBe('check')
    expect((await timelineOf(app, pm, id)).some((e) => e.type === 'work_item.step_skipped')).toBe(false)
  })

  it('the calibration hold stops automatic skips too (§9.2)', async () => {
    const auto = await project('ระบบคลังยา', [[pm, ['PM']], [dev, ['DEV']]], { autonomy: 'auto-assign' })
    await lightWorkflow(auto, 'x-auto-light', [{ fact: 'priority', in: ['high'] }])
    const db = await testDb()
    const row = { projectId: auto, source: 'create', suggestedKey: 'quick-change', confidence: 'high', chosenBy: 'person', noAi: false, sensitive: false }
    await db.insert(workflowChoices).values([
      ...Array.from({ length: 8 }, () => ({ ...row, chosenKey: 'quick-change' })),
      ...Array.from({ length: 2 }, () => ({ ...row, chosenKey: 'bug-fix', corrected: true })),
    ])
    stepAnswer = { action: 'skip', target: 'check', confidence: 'high', reasonTh: 'ไม่ต้องตรวจ', reasonEn: 'No check' }
    const id = await create(auto, 'x-auto-light', { priority: 'high' })
    await passIntake(id)
    expect((await suggestionsOf(id))[0]!.outcome).toBe('proposed')
    expect((await itemOf(id)).adaptations.autoSkipped).toEqual([])
    expect(await pendingAdapt(id)).toBeDefined()
  })

  it('records a "none" answer, so the same step entry is never asked twice', async () => {
    await lightWorkflow(p1, 'x-light')
    const id = await create(p1, 'x-light')
    await passIntake(id)
    expect(stepPrompts).toHaveLength(1)
    expect(await suggestionsOf(id)).toEqual([expect.objectContaining({ stepKey: 'work', action: 'none', outcome: 'none' })])
    await jobs.send('step-suggest', { id })
    await jobs.drain()
    expect(stepPrompts).toHaveLength(1)
    // Not a pending suggestion, not in the report's counts.
    expect(await pendingAdapt(id)).toBeUndefined()
    const r = (await call(pm, 'GET', `/workflows/report?projectId=${p1}`)).json() as WorkflowReport
    expect(r.stepSuggestions).toEqual({ skip: {}, add: {} })
  })

  it('leaves out of the examples a decided suggestion whose item has since become sensitive', async () => {
    await lightWorkflow(p1, 'x-light')
    stepAnswer = { action: 'skip', target: 'check', confidence: 'medium', reasonTh: 'อาจไม่ต้องตรวจ', reasonEn: 'Maybe' }
    const first = await create(p1, 'x-light', { title: 'ปรับสีปุ่มหน้ายา' })
    await passIntake(first)
    const prop = await pendingAdapt(first)
    expect((await call(pm, 'POST', `/proposals/${prop!.id}/decide`, { decision: 'reject', note: 'ต้องตรวจ' })).statusCode).toBe(200)
    // The example shows while the item is plain.
    const second = await create(p1, 'x-light', { title: 'งานที่สอง' })
    await passIntake(second)
    expect(stepPrompts.at(-1)).toContain('ปรับสีปุ่มหน้ายา')
    // The first item now asks for patient data: its decided suggestion is no longer read, and stays excluded.
    const db = await testDb()
    await db.update(workItems).set({ description: 'ขอข้อมูลรายชื่อผู้ป่วยเบาหวานพร้อม HN เป็นไฟล์ excel' }).where(eq(workItems.id, first))
    const third = await create(p1, 'x-light', { title: 'งานที่สาม' })
    await passIntake(third)
    expect(stepPrompts.at(-1)).not.toContain('ปรับสีปุ่มหน้ายา')
    expect((await suggestionsOf(first))[0]!.sensitive).toBe(true)
  })

  it('never suggests for a "do not send to AI" project', async () => {
    const quiet = await project('ระบบลับ', [[pm, ['PM']], [dev, ['DEV']]], { noAi: true })
    await lightWorkflow(quiet, 'x-quiet-light')
    stepAnswer = { action: 'skip', target: 'check', confidence: 'high', reasonTh: 'x', reasonEn: 'x' }
    const id = await create(quiet, 'x-quiet-light')
    await passIntake(id)
    expect(stepPrompts).toHaveLength(0)
    expect(await suggestionsOf(id)).toHaveLength(0)
  })

  it('refuses a target it was not offered, and a switch drops the adaptations', async () => {
    await lightWorkflow(p1, 'x-light')
    stepAnswer = { action: 'skip', target: 'close', confidence: 'high', reasonTh: 'x', reasonEn: 'x' }
    const id = await create(p1, 'x-light')
    await passIntake(id)
    // Recorded as "none" (nothing applied or proposed), so it is not asked again.
    expect(await suggestionsOf(id)).toEqual([expect.objectContaining({ action: 'none', outcome: 'none' })])
    expect(await pendingAdapt(id)).toBeUndefined()

    // Not offered yet: the item has not reached testing ("check").
    stepAnswer = { action: 'add', target: 'documentation', confidence: 'high', reasonTh: 'ต้องมีคู่มือ', reasonEn: 'Needs a guide' }
    const early = await create(p1, 'x-light', { title: 'งานที่ยังไม่ทดสอบ' })
    await passIntake(early)
    expect((await itemOf(early)).adaptations.added).toEqual([])
    expect(stepPrompts.at(-1)).toContain('security-review:')
    expect(stepPrompts.at(-1)).not.toContain('documentation:')
    expect(stepPrompts.at(-1)).not.toContain('right after the current step')

    stepAnswer = { action: 'add', target: 'security-review', confidence: 'high', reasonTh: 'แตะสิทธิ์', reasonEn: 'Permissions' }
    const other = await create(p1, 'x-light', { title: 'งานที่สอง' })
    await passIntake(other)
    expect((await itemOf(other)).adaptations.added).toHaveLength(1)
    const sw = await call(pm, 'POST', `/work-items/${other}/switch-workflow`, { templateKey: 'bug-fix', reason: 'เป็นบั๊ก' })
    expect(sw.statusCode, sw.body).toBe(200)
    expect((await itemOf(other)).adaptations).toEqual({ added: [], skipped: [], autoSkipped: [] })
  })
})

describe('added steps in their place (1.117.26)', () => {
  type Added = [after: string, library: string]
  const stored = (list: Added[]) => ({ added: list.map(([after, library]) => ({ after, library, step: libraryStep(library)! })), skipped: [], autoSkipped: [] })
  const deps = () => app.deps as Parameters<typeof reorderAdaptedItems>[0]
  const stepsOf = async (id: string) => ((await call(pm, 'GET', `/work-items/${id}`)).json() as WorkflowDetail & { steps: { key: string; status: string }[] }).steps
  const tasksOf = async (id: string) => (await testDb()).select().from(tasks).where(eq(tasks.workItemId, id))

  /** A new-feature item standing in `at`, every task of the steps before it (`passed`) accepted. */
  async function itemAt(at: string, passed: string[], added: Added[] = [], autonomy = 'auto-assign') {
    const db = await testDb()
    const project1 = await project('ระบบนัดหมาย', [[pm, ['PM']], [dev, ['DEV', 'SA', 'BA', 'QC']]], { autonomy })
    const id = await create(project1, 'new-feature')
    const adaptations = stored(added)
    const nf = ((await call(pm, 'GET', '/workflows/new-feature')).json() as WorkflowDetail).published!
    const steps = [...nf.steps, ...adaptations.added.map((a) => a.step)]
    await db.delete(tasks).where(eq(tasks.workItemId, id))
    const rows = passed.flatMap((k) => steps.find((s) => s.key === k)!.tasks.map((t) => ({ k, t })))
    await db.insert(tasks).values(rows.map(({ k, t }) => ({ workItemId: id, projectId: project1, stepKey: k, templateTaskKey: t.key, attempt: 1, type: t.type, role: t.role, executor: t.type === 'ai' ? 'ai' : 'human', state: 'accepted', result: { text: 'เสร็จ', attachmentIds: [] } })))
    await db.update(workItems).set({ currentStepKey: at, adaptations }).where(eq(workItems.id, id))
    return { id, projectId: project1 }
  }
  const openTask = async (item: { id: string; projectId: string }, stepKey: string, key: string, role: string, type = 'human') =>
    (await (await testDb()).insert(tasks).values({ workItemId: item.id, projectId: item.projectId, stepKey, templateTaskKey: key, attempt: 1, type, role, executor: type === 'ai' ? 'ai' : 'human', state: 'open', assigneeId: pm.id }).returning())[0]!

  it("the owner's item, previewed before development, goes on at development with nothing skipped", async () => {
    const item = await itemAt(
      'added-requester-preview',
      ['intake', 'ba', 'sa', 'added-data-check'],
      [['sa', 'security-review'], ['sa', 'requester-preview'], ['sa', 'data-check']],
    )
    const early = await openTask(item, 'added-requester-preview', 'added-requester-preview-try', 'REQUESTER')
    expect(await reorderAdaptedItems(deps())).toBe(1)
    await jobs.drain()

    expect((await stepsOf(item.id)).map((s) => `${s.key}:${s.status}`)).toEqual([
      'intake:done', 'ba:done', 'sa:done', 'added-data-check:done', 'dev:current', 'added-security-review:pending', 'qc:pending', 'added-requester-preview:pending', 'release:pending', 'close:pending',
    ])
    const rows = await tasksOf(item.id)
    // The early preview is closed, development opens, and everything done stays done.
    expect(rows.find((t) => t.id === early.id)).toMatchObject({ state: 'rejected', supersededAt: expect.any(Date) })
    expect(rows.find((t) => t.templateTaskKey === 'implement')).toMatchObject({ stepKey: 'dev', attempt: 1 })
    expect(rows.filter((t) => ['intake', 'ba', 'sa', 'added-data-check'].includes(t.stepKey)).every((t) => t.state === 'accepted' && !t.supersededAt)).toBe(true)
    expect((await timelineOf(app, pm, item.id)).find((e) => e.type === 'work_item.steps_reordered')?.payload).toMatchObject({ from: 'added-requester-preview', to: 'dev' })
    const list = (await call(pm, 'GET', `/projects/${item.projectId}/work-items`)).json() as { id: string; adaptedSteps?: { key: string }[] }[]
    expect(list.find((w) => w.id === item.id)?.adaptedSteps?.map((s) => s.key)).toEqual((await stepsOf(item.id)).map((s) => s.key))
    // Once is enough.
    expect(await reorderAdaptedItems(deps())).toBe(0)

    // Each later step is entered in its turn; the preview opens again for the requester after testing.
    const db = await testDb()
    const seen: string[] = []
    for (const next of ['added-security-review', 'qc', 'added-requester-preview', 'release']) {
      const at = (await itemOf(item.id)).currentStepKey!
      const nf = ((await call(pm, 'GET', '/workflows/new-feature')).json() as WorkflowDetail).published!
      const step = nf.steps.find((s) => s.key === at) ?? libraryStep(at.slice('added-'.length))!
      await db.delete(tasks).where(and(eq(tasks.workItemId, item.id), eq(tasks.stepKey, at), eq(tasks.state, 'open')))
      await db.delete(tasks).where(and(eq(tasks.workItemId, item.id), eq(tasks.stepKey, at), eq(tasks.state, 'proposed')))
      await db.insert(tasks).values(step.tasks.map((t) => ({ workItemId: item.id, projectId: item.projectId, stepKey: at, templateTaskKey: t.key, attempt: 9, type: t.type, role: t.role, executor: t.type === 'ai' ? 'ai' : 'human', state: 'accepted', result: { text: 'เสร็จ', attachmentIds: [] } })))
      const adv = await call(pm, 'POST', `/work-items/${item.id}/advance`)
      expect(adv.statusCode, `${at} ${adv.body}`).toBeLessThan(300)
      await jobs.drain()
      seen.push((await itemOf(item.id)).currentStepKey!)
      expect(seen.at(-1)).toBe(next)
      if (next === 'added-requester-preview') {
        expect((await tasksOf(item.id)).find((t) => t.templateTaskKey === 'added-requester-preview-try' && !t.supersededAt)).toMatchObject({ attempt: 2 })
      }
    }
  })

  it('a finished early preview stays done and its waiting proposal is replaced', async () => {
    const item = await itemAt('added-requester-preview', ['intake', 'ba', 'sa', 'added-requester-preview'], [['sa', 'requester-preview']], 'propose')
    const db = await testDb()
    const [old] = await db.insert(proposals).values({ projectId: item.projectId, workItemId: item.id, kind: 'step_advance', createdByKind: 'system', summary: '', reason: '', payload: { fromStep: 'added-requester-preview', toStep: 'dev' } }).returning()
    await reorderAdaptedItems(deps())
    expect((await itemOf(item.id)).currentStepKey).toBe('dev')
    expect((await db.select().from(proposals).where(eq(proposals.id, old!.id)))[0]!.state).toBe('superseded')
    expect((await tasksOf(item.id)).find((t) => t.stepKey === 'added-requester-preview')).toMatchObject({ state: 'accepted', supersededAt: null })
  })

  it('an item in development keeps its work; a check added too late runs next', async () => {
    const item = await itemAt('dev', ['intake', 'ba', 'sa'], [['dev', 'data-check']])
    const code = await openTask(item, 'dev', 'implement', 'DEV', 'ai')
    await reorderAdaptedItems(deps())
    expect((await stepsOf(item.id)).map((s) => s.key)).toEqual(['intake', 'ba', 'sa', 'dev', 'added-data-check', 'qc', 'release', 'close'])
    expect((await itemOf(item.id)).currentStepKey).toBe('dev')
    expect((await tasksOf(item.id)).find((t) => t.id === code.id)!.state).toBe('open')
  })

  it('adds each step in its phase only, and records where it went', async () => {
    const item = await itemAt('sa', ['intake', 'ba'])
    const db = await testDb()
    const add = (stepKey: string, target: string) =>
      runWork(deps(), { id: null, kind: 'ai' }, (ctx) =>
        applySuggestion(ctx, { workItemId: item.id, stepKey, action: 'add', target, confidence: 'high', reason: name('จำเป็น') }))
    const at = (key: string) => db.update(workItems).set({ currentStepKey: key }).where(eq(workItems.id, item.id))
    for (const early of ['security-review', 'requester-preview', 'documentation']) expect(await add('sa', early)).toBeNull()
    expect(await add('sa', 'data-check')).toBe('applied')
    await at('dev')
    expect(await add('dev', 'requester-preview')).toBeNull()
    expect(await add('dev', 'security-review')).toBe('applied')
    await at('qc')
    expect(await add('qc', 'documentation')).toBe('applied')
    await at('added-documentation')
    expect(await add('added-documentation', 'requester-preview')).toBeNull()
    expect((await itemOf(item.id)).adaptations.added.map((a) => [a.library, a.after])).toEqual([['data-check', 'sa'], ['security-review', 'dev'], ['documentation', 'qc']])
    expect((await stepsOf(item.id)).map((s) => s.key)).toEqual(['intake', 'ba', 'sa', 'added-data-check', 'dev', 'added-security-review', 'qc', 'added-documentation', 'release', 'close'])
    expect(await reorderAdaptedItems(deps())).toBe(0)
  })
})

describe('learning from corrections (D13)', () => {
  async function choice(projectId: string, over: Partial<typeof workflowChoices.$inferInsert> = {}) {
    const db = await testDb()
    await db.insert(workflowChoices).values({
      projectId,
      source: 'create',
      suggestedKey: 'quick-change',
      confidence: 'high',
      chosenKey: 'quick-change',
      chosenBy: 'person',
      noAi: false,
      sensitive: false,
      ...over,
    })
  }

  it('reads only the project own learnable corrections as examples', async () => {
    const p2 = await project('ระบบการเงิน', [[otherPm, ['PM']]])
    const id = await create(p1, 'quick-change')
    await choice(p1, { workItemId: id, chosenKey: 'bug-fix', corrected: true })
    const hidden = await create(p1, 'quick-change')
    await choice(p1, { workItemId: hidden, chosenKey: 'data-request', corrected: true, sensitive: true })
    const quiet = await create(p1, 'quick-change')
    await choice(p1, { workItemId: quiet, chosenKey: 'research', corrected: true, noAi: true })
    await choice(p2, { chosenKey: 'document', corrected: true })
    const examples = await correctionExamples(await testDb(), p1)
    expect(examples).toHaveLength(1)
    expect(examples[0]).toContain('the team chose bug-fix')

    // The workflow suggestion sends them (the create dialog's suggest call).
    const res = await call(pm, 'POST', `/projects/${p1}/workflow-suggestion`, { title: 'ปุ่มพิมพ์กดไม่ได้', description: '' })
    expect(res.statusCode, res.body).toBe(200)
    expect(selectPrompts.at(-1)).toContain('the team chose bug-fix')
    expect(selectPrompts.at(-1)).not.toContain('the team chose data-request')
    expect(selectPrompts.at(-1)).not.toContain('the team chose research')
    expect(selectPrompts.at(-1)).not.toContain('the team chose document')
  })

  it('holds auto-apply while too many confident picks were corrected (calibration)', async () => {
    const db = await testDb()
    for (let i = 0; i < 8; i++) await choice(p1)
    for (let i = 0; i < 2; i++) await choice(p1, { chosenKey: 'bug-fix', corrected: true })
    // Rows that are not learnable or not confident never count.
    await choice(p1, { chosenKey: 'bug-fix', corrected: true, sensitive: true })
    await choice(p1, { chosenKey: 'bug-fix', corrected: true, confidence: 'medium' })
    const cal = await calibrationOf(db, p1)
    expect(cal).toMatchObject({ decided: 10, corrected: 2, held: true })
    const pw = await projectWorkflows(db, p1)
    const s = { key: 'software-change', confidence: 'high', source: 'ai', replaced: null, requiredTags: [] }
    expect(autoApplyHold(pw, s, 'change')).toBe('calibration')
    // Below the threshold, or with too few decided, nothing is held.
    await db.update(workflowChoices).set({ corrected: false }).where(eq(workflowChoices.chosenKey, 'bug-fix'))
    expect((await calibrationOf(db, p1)).held).toBe(false)
    expect(autoApplyHold(await projectWorkflows(db, p1), s, 'change')).toBeNull()
  })
})

describe('the workflow report (§9.3)', () => {
  it('shows cycle times, step times and corrected picks to admins and the project PMs only', async () => {
    await lightWorkflow(p1, 'x-light')
    const id = await create(p1, 'x-light')
    await passIntake(id)
    const db = await testDb()
    await db.insert(workflowChoices).values([
      { projectId: p1, workItemId: id, source: 'create', suggestedKey: 'x-light', confidence: 'high', chosenKey: 'x-light', chosenBy: 'person', noAi: false, sensitive: false },
      { projectId: p1, source: 'create', suggestedKey: 'x-light', confidence: 'high', chosenKey: 'bug-fix', chosenBy: 'person', corrected: true, noAi: false, sensitive: false },
    ])

    const res = await call(pm, 'GET', `/workflows/report?projectId=${p1}&days=30`)
    expect(res.statusCode, res.body).toBe(200)
    const r = res.json() as WorkflowReport
    const w = r.workflows.find((x) => x.key === 'x-light')!
    expect(w).toMatchObject({ started: 1, done: 0, picks: { suggested: 2, decided: 2, corrected: 1 } })
    expect(w.steps.find((s) => s.key === 'intake')).toMatchObject({ passed: 1, skipped: 0 })
    expect(w.steps.find((s) => s.key === 'intake')!.durations.count).toBe(1)
    expect(r.projects).toEqual([expect.objectContaining({ projectId: p1, decided: 2, corrected: 1 })])
    expect(r.unused.map((u) => u.key)).toContain('incident')

    // Everyone else: a PM of no project, a DEV, and another project's PM for this one.
    expect((await call(dev, 'GET', '/workflows/report')).statusCode).toBe(403)
    expect((await call(otherPm, 'GET', `/workflows/report?projectId=${p1}`)).statusCode).toBe(403)
    const all = (await call(admin, 'GET', '/workflows/report')).json() as WorkflowReport
    expect(all.projects.map((p) => p.projectId)).toContain(p1)
    expect((await call(admin, 'GET', '/workflows/report?days=3')).statusCode).toBe(400)
    // Pending proposals are untouched by reading it.
    expect(await db.select().from(proposals).where(eq(proposals.kind, 'adapt_steps'))).toHaveLength(0)
  })
})
