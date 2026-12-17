import type { FastifyInstance } from 'fastify'
import type { Task, TaskWithContext, WorkItemDetail } from '@yoda/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { and, eq, sql } from 'drizzle-orm'
import { agentRuns, runners, tasks, workSessions } from '../src/db/schema.js'
import { buildContextPack, renderContextPack } from '../src/knowledge/context-pack.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { runWork } from '../src/work/context.js'
import { progressWorkItem } from '../src/work/engine.js'
import { classicDesignStep, resetDb, seedWorkflow193, testDb, testDeps } from './helpers.js'
import { acceptStepAdvance, auth, login, makeApp, type Who } from './support.js'

let app: FastifyInstance
let admin: Who
let pm: Who
let ba: Who
let dev: Who
let qc: Who
let nurse: Who

const call = (who: Who, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

async function project(): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name: 'ระบบรายงานแล็บ' })).json() as { id: string }
  for (const [who, roles] of [[pm, ['PM']], [ba, ['BA']], [dev, ['DEV', 'SA']], [qc, ['QC']]] as const) {
    expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  }
  return id
}
const detail = async (id: string): Promise<WorkItemDetail> => (await call(pm, 'GET', `/work-items/${id}`)).json()
const active = async (itemId: string, key: string): Promise<Task | undefined> => (await detail(itemId)).tasks.filter((t) => t.templateTaskKey === key).at(-1)
const view = async (who: Who, id: string) => (await call(who, 'GET', `/tasks/${id}`)).json() as TaskWithContext
async function drive(itemId: string, key: string, who: Who, result: Record<string, unknown> = { text: 'ok' }) {
  const t = (await active(itemId, key))!
  expect(t, key).toBeDefined()
  if (t.assigneeId !== who.id) {
    const a = await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: who.id })
    expect(a.statusCode, `${key} assign: ${a.body}`).toBe(200)
  }
  const res = await call(who, 'POST', `/tasks/${t.id}/submit`, result)
  expect(res.statusCode, `${key}: ${res.body}`).toBe(200)
  await acceptStepAdvance(app, pm, itemId)
  return res.json() as TaskWithContext
}
const approve = { text: '', decision: 'approve' }

/** A software change driven to its dev step: the requirements and the design accepted. */
async function toDev(): Promise<string> {
  const p = await project()
  const res = await call(pm, 'POST', `/projects/${p}/work-items`, { title: 'เพิ่มรายงานแล็บ', templateKey: 'software-change', requesterId: nurse.id })
  expect(res.statusCode).toBe(201)
  const id = (res.json() as WorkItemDetail).id
  await classicDesignStep(id) // These tests drive the SA step as before the design workspace (1.92.0, tested in design-workspace.test.ts).
  await drive(id, 'accept-intake', pm, approve)
  await drive(id, 'draft-requirements', ba, { text: 'draft' })
  await drive(id, 'answer-questions', nurse, { text: 'รายวัน' })
  await drive(id, 'clarify-requirements', ba, { text: 'REQ: daily lab report' })
  await drive(id, 'approve-requirements', ba, approve)
  // The exploration needs a repository: without one it is skipped with a note.
  if ((await active(id, 'explore-existing'))?.state !== 'accepted') await drive(id, 'explore-existing', dev, { text: 'explored' })
  await drive(id, 'draft-design', dev, { text: 'DESIGN: one new endpoint' })
  await drive(id, 'approve-design', dev, approve)
  expect((await detail(id)).currentStepKey).toBe('dev')
  return id
}

const CASES = '- TC-1: the report lists today\'s results [UAT]\n- TC-2: no duplicates'

describe('workflow task inputs', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    await seedWorkflow193(await testDb())
    app = await makeApp()
    admin = await login(app, 'boss')
    pm = await login(app, 'pm', { staff: true })
    ba = await login(app, 'ba', { staff: true })
    dev = await login(app, 'dev', { staff: true })
    qc = await login(app, 'qc', { staff: true })
    nurse = await login(app, 'nurse1')
  })
  afterEach(async () => {
    await app.close()
  })

  it('the code task reads the requirements and the design, and the test cases once accepted; its pack labels them', async () => {
    const id = await toDev()
    const impl = (await active(id, 'implement'))!
    let inputs = (await view(pm, impl.id)).inputs
    expect(inputs.map((i) => [i.templateTaskKey, i.kind])).toEqual([
      ['clarify-requirements', 'requirements'],
      ['draft-design', 'design'],
      ...(inputs.some((i) => i.templateTaskKey === 'explore-existing') ? [['explore-existing', null]] : []),
    ])
    // The test cases are drafted beside it (no wait); once accepted the code task reads them.
    await drive(id, 'draft-tests', qc, { text: CASES })
    inputs = (await view(pm, impl.id)).inputs
    expect(inputs.at(-1)).toMatchObject({ templateTaskKey: 'draft-tests', kind: 'test-cases', result: { text: CASES } })
    const deps = await testDeps()
    const { pack } = await buildContextPack({ db: deps.db }, impl.id)
    const md = renderContextPack(pack)
    expect(md).toContain('### Clarify requirements (requirements)')
    expect(md).toContain('(design)')
    expect(md).toContain('(test cases: the acceptance checklist)')
    expect(md).toContain('TC-2: no duplicates')
  })

  it('the reviewer and the tester read the test cases; the verify result carries the checklist', async () => {
    const id = await toDev()
    await drive(id, 'draft-tests', qc, { text: CASES })
    await drive(id, 'implement', dev, { text: 'done' })
    const review = (await active(id, 'review-code'))!
    expect((await view(pm, review.id)).inputs.map((i) => i.templateTaskKey)).toEqual(['implement', 'draft-design', 'draft-tests'])
    await drive(id, 'review-code', dev, approve)
    if ((await active(id, 'deploy-test'))?.state !== 'accepted') await drive(id, 'deploy-test', dev, { text: 'on test' })
    const verify = (await active(id, 'verify'))!
    expect((await view(pm, verify.id)).inputs.map((i) => [i.templateTaskKey, i.kind])).toEqual([
      ['deploy-test', null],
      ['draft-tests', 'test-cases'],
      ['clarify-requirements', 'requirements'],
    ])
    const cases = [
      { id: 'TC-1', title: 'the report lists today\'s results', status: 'pass', note: '' },
      { id: 'TC-2', title: 'no duplicates', status: 'fail', note: 'two rows' },
    ]
    const done = await drive(id, 'verify', qc, { text: '| TC-1 | Pass |', cases })
    expect(done.result).toMatchObject({ cases: [{ id: 'TC-1', status: 'pass' }, { id: 'TC-2', status: 'fail', note: 'two rows' }] })
  })

  it('the requester reads the requirements on delivery, never the staff notes', async () => {
    const id = await toDev()
    await drive(id, 'draft-tests', qc, { text: CASES })
    await drive(id, 'implement', dev, { text: 'internal code notes' })
    await drive(id, 'review-code', dev, approve)
    if ((await active(id, 'deploy-test'))?.state !== 'accepted') await drive(id, 'deploy-test', dev, { text: 'on test' })
    await drive(id, 'verify', qc, { text: 'QC internal verify notes', cases: [{ id: 'TC-1', status: 'pass' }] })
    await drive(id, 'approve-release', qc, approve)
    const accept = (await active(id, 'accept-delivery'))!
    expect(accept.assigneeId).toBe(nurse.id)
    const mine = await view(nurse, accept.id)
    expect(mine.inputs.map((i) => i.templateTaskKey)).toEqual(['clarify-requirements'])
    const body = JSON.stringify(mine)
    for (const secret of ['internal code notes', 'QC internal verify notes', 'TC-1']) expect(body).not.toContain(secret)
  })

  it('test cases accepted after the runner started the code go back to its session as a follow-up, once', async () => {
    const id = await toDev()
    await drive(id, 'implement', dev, { text: 'done' })
    const impl = (await active(id, 'implement'))!
    expect(['proposed', 'open']).toContain((await active(id, 'review-code'))!.state)
    // As if a runner wrote it: an AI attempt whose run started now, after the requirements and design, before the test cases.
    const db = await testDb()
    await db.update(tasks).set({ executor: 'ai' }).where(eq(tasks.id, impl.id))
    const { hash, prefix } = newRunnerToken()
    const [r] = await db
      .insert(runners)
      .values({ name: 'dev-runner', kind: 'dev-machine', ownerId: dev.id, accountType: 'api-key', capabilities: ['code-change'], mode: 'unattended', maxConcurrent: 1, tokenHash: hash, tokenPrefix: prefix, createdBy: dev.id })
      .returning()
    await db.insert(workSessions).values({ workItemId: id, templateTaskKey: 'implement', runnerId: r!.id, sessionId: 'claude-session-1' })
    await db.insert(agentRuns).values({ taskId: impl.id, runnerId: r!.id, ownerId: dev.id, state: 'succeeded', startedAt: sql`now()`, leaseExpiresAt: new Date(Date.now() + 600_000) })

    await drive(id, 'draft-tests', qc, { text: CASES })
    const rows = await db.select().from(tasks).where(and(eq(tasks.workItemId, id), eq(tasks.templateTaskKey, 'implement')))
    expect(rows.map((x) => [x.attempt, x.state]).sort()).toEqual([[1, 'accepted'], [2, expect.any(String)]])
    const second = rows.find((x) => x.attempt === 2)!
    expect(second).toMatchObject({ executor: 'ai' })
    expect(second.feedback).toContain('New input accepted after this change was written: "Draft test cases"')
    expect(second.homeRunnerId).toBe(r!.id)
    const review = (await detail(id)).tasks.filter((t) => t.templateTaskKey === 'review-code')
    expect(review.map((t) => t.state)).toEqual(['rejected'])

    // Idempotent: progressing again sends nothing more.
    const deps = await testDeps()
    await runWork(deps, { id: null, kind: 'system' }, (ctx) => progressWorkItem(ctx, id))
    expect((await db.select().from(tasks).where(and(eq(tasks.workItemId, id), eq(tasks.templateTaskKey, 'implement')))).length).toBe(2)
  })

  it('test cases accepted before the run started are not a follow-up', async () => {
    const id = await toDev()
    await drive(id, 'draft-tests', qc, { text: CASES })
    await drive(id, 'implement', dev, { text: 'done' })
    const impl = (await active(id, 'implement'))!
    const db = await testDb()
    await db.update(tasks).set({ executor: 'ai' }).where(eq(tasks.id, impl.id))
    const { hash, prefix } = newRunnerToken()
    const [r] = await db
      .insert(runners)
      .values({ name: 'dev-runner', kind: 'dev-machine', ownerId: dev.id, accountType: 'api-key', capabilities: ['code-change'], mode: 'unattended', maxConcurrent: 1, tokenHash: hash, tokenPrefix: prefix, createdBy: dev.id })
      .returning()
    await db.insert(agentRuns).values({ taskId: impl.id, runnerId: r!.id, ownerId: dev.id, state: 'succeeded', startedAt: new Date(Date.now() + 60_000), leaseExpiresAt: new Date(Date.now() + 120_000) })
    const deps = await testDeps()
    await runWork(deps, { id: null, kind: 'system' }, (ctx) => progressWorkItem(ctx, id))
    expect((await db.select().from(tasks).where(and(eq(tasks.workItemId, id), eq(tasks.templateTaskKey, 'implement')))).length).toBe(1)
    expect(['proposed', 'open']).toContain((await active(id, 'review-code'))!.state)
  })
})
