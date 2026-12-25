import { adaptDefinition, libraryStep, STEP_LIBRARY, taskInputKeys, validateTemplate, workflowProblems, type AgentResult, type Task, type TaskWithContext, type WorkflowDetail, type WorkflowTemplateDef, type WorkItemDetail } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { agentSubmit, claimAgentTask, getAgentContextPack } from '../src/agent-tasks/runs.js'
import { cancelAgentTaskBySystem } from '../src/agent-tasks/service.js'
import { runDraft } from '../src/ai/drafter.js'
import { AiGateway } from '../src/ai/gateway.js'
import type { ModelSet } from '../src/ai/models.js'
import { agentTasks, defectReports, events, people, projectRepos, projects, runners, tasks, workItems } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import type { RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { secretarySweep } from '../src/secretary/sweep.js'
import { textStream } from './ai-mocks.js'
import { sampleReport } from './defect-fixtures.js'
import { mockModels, oneCallSteps, resetDb, testConfig, testDb } from './helpers.js'
import { acceptStepAdvance, auth, login, makeApp, type Who } from './support.js'

const STEP = 'added-data-check'
const KEY = 'added-data-check-check'
const REPORT = '# ผลตรวจผลกระทบต่อข้อมูล\n\nตาราง lab_result เพิ่มคอลัมน์ unit\n\n## สมมติฐาน\n- ไม่มี\n<!--meta {"confidence":"high","missing":[]}-->'

let app: FastifyInstance | undefined
let jobs: InlineJobQueue
let admin: Who
let pm: Who
let dev: Who
let qc: Who
let deep: { prompts: string[]; fail: boolean }
let draft: { prompts: string[] }

const name = (s: string) => ({ th: s, en: s })
const call = (who: Who, method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, payload?: unknown) =>
  app!.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

/** The app, with a deep model of its own when `withDeep`; the one-call path keeps the calls countable. */
async function boot(withDeep: boolean) {
  const db = await testDb()
  await resetDb(db)
  deep = { prompts: [], fail: false }
  draft = { prompts: [] }
  const model = (state: { prompts: string[]; fail?: boolean }, modelId: string) =>
    new MockLanguageModelV4({
      modelId,
      doStream: async (o) => {
        state.prompts.push(JSON.stringify(o.prompt))
        if (state.fail) throw new Error('provider down')
        return { stream: textStream(REPORT) }
      },
    })
  const base = mockModels({ draft: model(draft, 'claude-opus-5-5') })
  const models: ModelSet = withDeep ? { ...base, deep: model(deep, 'claude-opus-5-6'), ids: { ...base.ids, deep: 'anthropic:claude-opus-5-5' } } : base
  jobs = new InlineJobQueue({ onError: () => undefined, ignore: ['step-suggest', 'secretary-event'] })
  app = await makeApp({ jobs, ai: new AiGateway({ db, bus: new LiveBus(), models, config: testConfig() }) })
  await oneCallSteps(db)
  admin = await login(app!, 'boss')
  pm = await login(app!, 'pm', { staff: true })
  dev = await login(app!, 'dev', { staff: true })
  qc = await login(app!, 'qc', { staff: true })
}

afterEach(async () => {
  await app?.close()
  app = undefined
})

/** A project (with a repository and an agent runner when asked) and an item standing in "work", the check added after it. */
async function setup(o: { repo?: boolean; runner?: boolean; patch?: Partial<typeof projects.$inferInsert> } = {}) {
  const db = await testDb()
  const { id: projectId } = (await call(admin, 'POST', '/projects', { name: 'ระบบแล็บ' })).json() as { id: string }
  for (const [who, roles] of [[pm, ['PM']], [dev, ['DEV']], [qc, ['QC']]] as [Who, string[]][]) await call(admin, 'PUT', `/projects/${projectId}/members/${who.id}`, { roles })
  if (o.patch) await db.update(projects).set(o.patch).where(eq(projects.id, projectId))
  if (o.repo) await db.insert(projectRepos).values({ projectId, externalId: 42, pathWithNamespace: 'lab/report', webUrl: 'https://gitlab.example/lab/report', defaultBranch: 'main' })
  const rc = o.runner ? await runner() : null
  await call(pm, 'POST', '/workflows', { scope: 'project', projectId, key: 'x-light', name: name('งานแล็บ') })
  const d = (await call(pm, 'GET', '/workflows/x-light')).json() as WorkflowDetail
  await call(pm, 'PUT', '/workflows/x-light/draft', { definition: d.draft!.definition })
  expect((await call(pm, 'POST', '/workflows/x-light/publish')).statusCode).toBe(200)
  const res = await call(pm, 'POST', `/projects/${projectId}/work-items`, { title: 'เพิ่มหน่วยในผลแล็บ', description: 'เพิ่มคอลัมน์ unit', templateKey: 'x-light', requesterId: pm.id })
  expect(res.statusCode, res.body).toBe(201)
  const itemId = res.json().id as string
  await db.update(workItems).set({ adaptations: { added: [{ after: 'work', late: 'work', library: 'data-check', step: libraryStep('data-check')! }], skipped: [], autoSkipped: [] } }).where(eq(workItems.id, itemId))
  await drive(itemId, 'accept', pm, { text: 'รับเรื่อง', decision: 'approve' })
  return { projectId, itemId, rc }
}

async function runner(): Promise<RunnerCtx> {
  const db = await testDb()
  const { hash, prefix } = newRunnerToken()
  const [r] = await db
    .insert(runners)
    .values({ name: 'dev-runner', kind: 'dev-machine', ownerId: dev.id, accountType: 'api-key', capabilities: ['agent'], mode: 'unattended', maxConcurrent: 2, tokenHash: hash, tokenPrefix: prefix, createdBy: dev.id })
    .returning()
  const [p] = await db.select().from(people).where(eq(people.id, dev.id))
  return { runner: r!, owner: meFromPerson(p!) }
}

async function drive(itemId: string, key: string, who: Who, result: Record<string, unknown>) {
  const t = await taskOf(itemId, key)
  if (t.assigneeId !== who.id) expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: who.id })).statusCode).toBe(200)
  const sub = await call(who, 'POST', `/tasks/${t.id}/submit`, result)
  expect(sub.statusCode, sub.body).toBe(200)
  await acceptStepAdvance(app!, pm, itemId)
}
/** The "work" step done: the item reaches the check. */
const reachCheck = async (itemId: string) => {
  await drive(itemId, 'do', dev, { text: 'migration 0132 เพิ่มคอลัมน์ unit ใน lab_result' })
  await jobs.drain()
}
const detail = async (itemId: string) => (await call(pm, 'GET', `/work-items/${itemId}`)).json() as WorkItemDetail
const taskOf = async (itemId: string, key = KEY): Promise<Task> => (await detail(itemId)).tasks.filter((t) => t.templateTaskKey === key).at(-1)!
const agentRows = async (itemId: string) => (await testDb()).select().from(agentTasks).where(eq(agentTasks.workItemId, itemId))
const eventsOf = async (taskId: string, type: string) => (await testDb()).select().from(events).where(and(eq(events.taskId, taskId), eq(events.type, type)))
const deps = () => (app as unknown as { deps: AppDeps }).deps

const RESULT: AgentResult = { summary: 'กระทบตาราง lab_result', report: 'รายงาน HbA1c ใช้ lab_result (lab/report/sql/a.sql:3)', confidence: 'high', evidence: [], patch: null } as unknown as AgentResult

describe('the library step', () => {
  const def = (tasksOf: unknown[]) => ({ key: 'x', name: name('x'), policyTags: [], weight: 1, steps: [{ key: 'a', name: name('a'), tasks: [{ key: 'a1', type: 'human', role: 'DEV', title: name('a'), instructions: name('a'), dependsOn: [] }, { key: 'a2', type: 'review', role: 'QC', title: name('a'), instructions: name('a'), dependsOn: ['a1'] }] }, { key: 'b', name: name('b'), tasks: tasksOf }, { key: 'c', name: name('c'), tasks: [{ key: 'c1', type: 'human', role: 'PM', title: name('c'), instructions: name('c'), dependsOn: [] }] }] }) as unknown as WorkflowTemplateDef

  it('is a valid read-only AI task; every library step keeps a workflow valid and holds no approval', () => {
    const base = def([{ key: 'b1', type: 'human', role: 'DEV', title: name('b'), instructions: name('b'), dependsOn: [] }])
    for (const { key } of STEP_LIBRARY) {
      const step = libraryStep(key)!
      const adapted = adaptDefinition(base, { added: [{ after: 'a', library: key, step }], skipped: [], autoSkipped: [] })
      expect(adapted.steps).toHaveLength(4)
      expect(validateTemplate(adapted)).toEqual([])
      expect(step.tasks.some((t) => t.type === 'approval')).toBe(false)
    }
    const [check] = libraryStep('data-check')!.tasks
    expect(check).toMatchObject({ key: KEY, type: 'ai', role: 'QC', capability: 'draft-text', runBy: 'deep-or-runner', agent: { preset: 'explore' } })
  })

  it('a step stored before 1.117.24 runs as the library has it now, reading what the earlier steps wrote', () => {
    const old = { key: STEP, name: name('ตรวจ'), tasks: [{ key: KEY, type: 'review', role: 'QC', title: name('ตรวจ'), instructions: name('ตรวจ'), dependsOn: [] }] } as unknown as NonNullable<ReturnType<typeof libraryStep>>
    const adapted = adaptDefinition(def([{ key: 'b1', type: 'human', role: 'DEV', title: name('b'), instructions: name('b'), dependsOn: [] }]), { added: [{ after: 'b', late: 'b', library: 'data-check', step: old }], skipped: [], autoSkipped: [] })
    expect(adapted.steps[2]!.tasks[0]).toMatchObject({ type: 'ai', runBy: 'deep-or-runner' })
    expect(taskInputKeys(adapted, STEP, KEY)).toEqual(['a1', 'b1'])
  })

  it('refuses runBy without an agent block, and an agent block on a plain draft', () => {
    const t = { key: 'b1', type: 'ai', role: 'QC', title: name('b'), instructions: name('b'), dependsOn: [], capability: 'draft-text' }
    const codes = (x: object) => workflowProblems(def([{ ...t, ...x }])).map((p) => p.code)
    expect(codes({ runBy: 'deep-or-runner' })).toContain('run_by_not_draft')
    expect(codes({ agent: { preset: 'explore', goal: name('g'), web: false } })).toContain('agent_block_not_agent')
    expect(codes({ runBy: 'deep-or-runner', agent: { preset: 'explore', goal: name('g'), web: false } })).toEqual([])
  })
})

describe('the deep AI does the check', () => {
  it('runs on the deep model with the earlier results and the goal, and its result shows on the task', async () => {
    await boot(true)
    const { itemId } = await setup({ repo: true, runner: true })
    await reachCheck(itemId)
    expect(deep.prompts).toHaveLength(1)
    expect(draft.prompts).toHaveLength(0)
    expect(deep.prompts[0]).toContain('migration 0132')
    expect(deep.prompts[0]).toContain('Backup and rollback plan')
    const t = await taskOf(itemId)
    expect(t).toMatchObject({ state: 'accepted', type: 'ai', executor: 'ai' })
    expect(t.result?.text).toContain('lab_result')
    expect(await agentRows(itemId)).toHaveLength(0)
    // Showing the result is not the PM's decision: the step still waits for the advance to be confirmed.
    expect((await detail(itemId)).currentStepKey).toBe(STEP)
  })

  it("a project's own unusable deep model counts as none", async () => {
    await boot(true)
    const { itemId } = await setup({ repo: true, runner: true, patch: { aiModelDeep: 'gone:model' } })
    await reachCheck(itemId)
    expect(deep.prompts).toHaveLength(0)
    expect(await agentRows(itemId)).toHaveLength(1)
  })

  it('a deep model that keeps failing hands the check to a runner', async () => {
    await boot(true)
    deep.fail = true
    const a = await setup({ repo: true, runner: true })
    await reachCheck(a.itemId)
    expect(deep.prompts.length).toBeGreaterThan(0)
    expect(await agentRows(a.itemId)).toEqual([expect.objectContaining({ state: 'queued', origin: 'workflow' })])
  })

  it('failed with no runner to help: the PM retries and the result shows', async () => {
    await boot(true)
    deep.fail = true
    const { itemId } = await setup()
    await reachCheck(itemId)
    const t = await taskOf(itemId)
    expect(t).toMatchObject({ state: 'open', executor: 'ai', aiStatus: 'failed', aiFailReason: 'ai_failed' })
    deep.fail = false
    expect((await call(pm, 'POST', `/tasks/${t.id}/retry-ai`)).statusCode).toBeLessThan(300)
    await jobs.drain()
    expect((await taskOf(itemId)).state).toBe('accepted')
  })

  it('an AI budget that is used up sends the check to a runner, without a model call', async () => {
    await boot(true)
    const { itemId } = await setup({ repo: true, runner: true, patch: { aiBudgetUsd: '0' } })
    await reachCheck(itemId)
    expect(deep.prompts).toHaveLength(0)
    expect(await agentRows(itemId)).toHaveLength(1)
  })
})

describe('no deep AI: a runner does the check', () => {
  it('queues one read-only task, and the result shows on the step at once', async () => {
    await boot(false)
    const { itemId, rc } = await setup({ repo: true, runner: true })
    await reachCheck(itemId)
    // The draft model never stands in for the deep one.
    expect(draft.prompts).toHaveLength(0)
    const [a] = await agentRows(itemId)
    expect(a).toMatchObject({ state: 'queued', origin: 'workflow', route: 'runner', presetKey: 'explore', exec: false, web: false, outputs: ['report'], writeRepoId: null, createdBy: null })
    expect(a!.repoIds).toHaveLength(1)
    expect(a!.goal).toContain('แผนสำรองและย้อนกลับ')
    const waiting = await taskOf(itemId)
    expect(waiting).toMatchObject({ state: 'open', executor: 'ai', capability: 'agent', aiStatus: null })
    // Once per attempt: another job does nothing, and there is nothing to retry while a runner has it.
    await runDraft(deps(), waiting.id)
    expect(await agentRows(itemId)).toHaveLength(1)
    expect((await call(pm, 'POST', `/tasks/${waiting.id}/retry-ai`)).statusCode).toBe(409)

    const claim = await claimAgentTask(deps(), rc!, a!.id)
    const brief = JSON.stringify(await getAgentContextPack(deps(), rc!, claim.runId))
    expect(brief).toContain('Check the data impact')
    expect(brief).toContain('migration 0132')
    await agentSubmit(deps(), rc!, { runId: claim.runId, text: 'x', agent: RESULT })
    const done = await taskOf(itemId)
    expect(done.state).toBe('accepted')
    expect(done.result?.text).toContain('lab/report/sql/a.sql:3')
    expect((await agentRows(itemId))[0]).toMatchObject({ state: 'accepted', decidedBy: null })
  })

  it('a low-confidence result says so on the task', async () => {
    await boot(false)
    const { itemId, rc } = await setup({ repo: true, runner: true })
    await reachCheck(itemId)
    const claim = await claimAgentTask(deps(), rc!, (await agentRows(itemId))[0]!.id)
    await agentSubmit(deps(), rc!, { runId: claim.runId, text: 'x', agent: { ...RESULT, confidence: 'low' } })
    expect((await taskOf(itemId)).result?.confidence).toBe('low')
  })

  it('a cancelled run hands the task back; a retry queues another', async () => {
    await boot(false)
    const { itemId } = await setup({ repo: true, runner: true })
    await reachCheck(itemId)
    await cancelAgentTaskBySystem(deps(), (await agentRows(itemId))[0]!.id, 'cancelled')
    const t = await taskOf(itemId)
    expect(t).toMatchObject({ aiStatus: 'failed', aiFailReason: 'agent_cancelled' })
    expect((await call(pm, 'POST', `/tasks/${t.id}/retry-ai`)).statusCode).toBeLessThan(300)
    await jobs.drain()
    expect((await agentRows(itemId)).filter((x) => x.state === 'queued')).toHaveLength(1)
  })

  it('a person who took the task over keeps it: the late result stays a draft beside it', async () => {
    await boot(false)
    const { itemId, rc } = await setup({ repo: true, runner: true })
    await reachCheck(itemId)
    const claim = await claimAgentTask(deps(), rc!, (await agentRows(itemId))[0]!.id)
    expect((await call(pm, 'POST', `/tasks/${(await taskOf(itemId)).id}/assign`, { personId: qc.id })).statusCode).toBe(200)
    await agentSubmit(deps(), rc!, { runId: claim.runId, text: 'x', agent: RESULT })
    expect(await taskOf(itemId)).toMatchObject({ state: 'open', assigneeId: qc.id, result: null })
    expect((await agentRows(itemId))[0]!.state).toBe('submitted')
  })
})

describe('neither can: a person checks', () => {
  it.each([
    ['no repository', { runner: true }, 'no_deep_ai_no_repo'],
    ['no runner', { repo: true }, 'no_deep_ai_no_agent_runner'],
    ['no runner minutes left', { repo: true, runner: true, patch: { runnerMinutesFollowDefault: false, runnerMinutesBudget: 0 } }, 'no_deep_ai_runner_minutes'],
  ] as const)('%s: proposed to QC with the reason', async (_n, o, reason) => {
    await boot(false)
    const { itemId } = await setup(o as Parameters<typeof setup>[0])
    await reachCheck(itemId)
    const t = await taskOf(itemId)
    expect(t).toMatchObject({ state: 'proposed', executor: 'human', proposedAssigneeId: qc.id, byHandReason: reason, attempt: 1 })
    expect(await agentRows(itemId)).toHaveLength(0)
    expect((await call(pm, 'POST', `/tasks/${t.id}/confirm`)).statusCode).toBe(200)
    expect(((await call(qc, 'GET', `/tasks/${t.id}`)).json() as TaskWithContext).byHandReason).toBe(reason)
    expect((await call(qc, 'POST', `/tasks/${t.id}/submit`, { text: 'ตรวจแล้ว ไม่กระทบ' })).statusCode).toBe(200)
    expect((await taskOf(itemId)).state).toBe('accepted')
  })

  it('a "no AI" project: nothing is sent to a model or a runner', async () => {
    await boot(true)
    const { itemId } = await setup({ repo: true, runner: true, patch: { noAi: true } })
    await reachCheck(itemId)
    expect(await taskOf(itemId)).toMatchObject({ state: 'proposed', executor: 'human', proposedAssigneeId: qc.id, byHandReason: 'no_ai' })
    expect(deep.prompts).toHaveLength(0)
    expect(await agentRows(itemId)).toHaveLength(0)
  })

  it('a sensitive defect is checked by a person', async () => {
    await boot(true)
    const { itemId, projectId } = await setup({ repo: true, runner: true })
    const db = await testDb()
    await db.insert(defectReports).values({ workItemId: itemId, kind: 'defect', severity: 'major', steps: [], pageUrl: 'https://app.example.org/', backendBuilds: [], client: sampleReport(projectId).client, capturedAt: new Date(), reportedBy: pm.id, sensitive: true })
    await reachCheck(itemId)
    expect(await taskOf(itemId)).toMatchObject({ executor: 'human', byHandReason: 'sensitive_data' })
    expect(deep.prompts).toHaveLength(0)
  })

  it('a project archived meanwhile: no model call, no runner', async () => {
    await boot(true)
    const { itemId, projectId } = await setup({ repo: true, runner: true })
    await drive(itemId, 'do', dev, { text: 'เสร็จ' }).catch(() => undefined)
    await jobs.drain()
    const db = await testDb()
    const t = await taskOf(itemId)
    deep.prompts = []
    await db.update(tasks).set({ state: 'open', result: null }).where(eq(tasks.id, t.id))
    await db.update(projects).set({ status: 'archived' }).where(eq(projects.id, projectId))
    await runDraft(deps(), t.id)
    expect(deep.prompts).toHaveLength(0)
    expect(await agentRows(itemId)).toHaveLength(0)
    expect((await eventsOf(t.id, 'ai.failed')).at(-1)?.reason).toBe('project_archived')
  })
})

describe('checks added before 1.117.24', () => {
  /** The task as it was: a review waiting for QC. */
  async function oldCheck(o: Parameters<typeof setup>[0], state: 'proposed' | 'in_progress') {
    const s = await setup(o)
    await reachCheck(s.itemId)
    const db = await testDb()
    const t = await taskOf(s.itemId)
    deep.prompts = []
    await db.delete(events).where(eq(events.taskId, t.id))
    await db
      .update(tasks)
      .set({ type: 'review', executor: 'human', result: null, state, ...(state === 'proposed' ? { proposedAssigneeId: qc.id } : { assigneeId: qc.id }) })
      .where(eq(tasks.id, t.id))
    return { ...s, taskId: t.id }
  }

  it('one nobody began becomes automatic at the next sweep, once', async () => {
    await boot(true)
    const { itemId, taskId } = await oldCheck({ repo: true, runner: true }, 'proposed')
    await secretarySweep(deps())
    await jobs.drain()
    expect(await taskOf(itemId)).toMatchObject({ state: 'accepted', type: 'ai', executor: 'ai', assigneeId: null })
    expect(deep.prompts).toHaveLength(1)
    expect(await eventsOf(taskId, 'task.unassigned')).toEqual([expect.objectContaining({ reason: 'automatic_check' })])
    await secretarySweep(deps())
    await jobs.drain()
    expect(deep.prompts).toHaveLength(1)
  })

  it('one a person began stays theirs, still a review with a decision', async () => {
    await boot(true)
    const { itemId, taskId } = await oldCheck({}, 'in_progress')
    await secretarySweep(deps())
    await jobs.drain()
    expect(await taskOf(itemId)).toMatchObject({ state: 'in_progress', type: 'review', assigneeId: qc.id, view: 'approval' })
    expect(deep.prompts).toHaveLength(0)
    expect((await call(qc, 'POST', `/tasks/${taskId}/submit`, { decision: 'approve', text: 'ผ่าน' })).statusCode).toBe(200)
  })
})
