import { randomUUID } from 'node:crypto'
import type { DefectReportCreate, DefectReportCreated, ExtensionMappings, ExtensionTokenResponse, Repo, Task, WorkItemDetail, WorkItemTestEnvironment } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { events, mergeRequests, notifications, workItemTestStatus } from '../src/db/schema.js'
import { GitLabClient } from '../src/gitlab/client.js'
import { legacyVia } from '../src/code-hosts/connections.js'
import { handleWebhook } from '../src/gitlab/webhook.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { connectExtension, defectBody, makeProject, sampleReport } from './defect-fixtures.js'
import { FakeGitLab, startFakeGitLab } from './fake-gitlab.js'
import { resetDb, testDb } from './helpers.js'
import { acceptStepAdvance, auth, login, makeApp, type Who } from './support.js'

/** Test environments, phase 1 (docs/superpowers/plans/2026-12-02-test-environments-phase-1.md). */

let app: FastifyInstance
let fake: FakeGitLab
let jobs: InlineJobQueue
let admin: Who
let pm: Who
let dev: Who
let qc: Who
let projectId: string
let repo: Repo

const PROD_SHA = 'b'.repeat(40)
const MERGE = 'c'.repeat(40)
const HEAD = 'd'.repeat(40)
const OLD_DEPLOY = 'e'.repeat(40)
const NEW_DEPLOY = 'f'.repeat(40)
const TEST_URL = 'https://test.example.org'

const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

/** A GitLab `deployment` webhook for the shared test environment. */
const deployment = (sha: string, at: string) => ({
  object_kind: 'deployment',
  status: 'success',
  status_changed_at: at,
  deployment_id: 30,
  environment: 'test',
  environment_tier: 'staging',
  environment_external_url: `${TEST_URL}/opd`,
  project: { id: 11 },
  ref: 'main',
  short_sha: sha.slice(0, 8),
  commit_url: `https://gitlab.example.org/dept/opd-web/-/commit/${sha}`,
})

beforeEach(async () => {
  await resetDb(await testDb())
  fake = await startFakeGitLab()
  fake.addProject('dept/opd-web', 11)
  fake.environments.set(11, [
    {
      id: 1,
      name: 'production',
      external_url: 'https://opd.example.org',
      tier: 'production',
      last_deployment: { ref: 'main', sha: PROD_SHA, status: 'success', created_at: '2026-11-27T01:00:00Z', updated_at: '2026-11-27T01:06:00Z', deployable: { finished_at: '2026-11-27T01:05:00Z' } },
    },
  ])
  // NEW_DEPLOY contains the merge commit; OLD_DEPLOY does not.
  fake.commits.set(MERGE, new Set())
  fake.commits.set(OLD_DEPLOY, new Set())
  fake.commits.set(NEW_DEPLOY, new Set([OLD_DEPLOY, MERGE]))
  jobs = new InlineJobQueue({ ignore: ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-effect', 'gitlab-mr-reconcile', 'embed-entry'] as never })
  app = await makeApp({ jobs, gitlab: new GitLabClient({ baseUrl: fake.url, policy: { allowLoopback: true }, token: 'fake-test-token', retryBaseMs: 1 }) })
  admin = await login(app, 'boss', { staff: true })
  pm = await login(app, 'pm', { staff: true })
  dev = await login(app, 'dev', { staff: true })
  qc = await login(app, 'qc', { staff: true })
  projectId = await makeProject(app, admin, 'OPD', [
    [pm, ['PM']],
    [dev, ['DEV']],
    [qc, ['QC']],
  ])
  const linked = await call(pm, 'POST', `/projects/${projectId}/repos`, { path: 'dept/opd-web' })
  expect(linked.statusCode, linked.body).toBe(201)
  repo = linked.json()
  await jobs.drain()
})
afterEach(async () => {
  await jobs.drain()
  await app.close()
  await fake.stop()
})

const putEnv = (who: Who, url: string | null) => call(who, 'PUT', `/projects/${projectId}/test-environment`, { url })

async function createItem(): Promise<string> {
  const res = await call(pm, 'POST', `/projects/${projectId}/work-items`, { title: 'แก้รายงานแล็บ', templateKey: 'bug-fix' })
  expect(res.statusCode, res.body).toBe(201)
  return (res.json() as WorkItemDetail).id
}

const detail = async (id: string): Promise<WorkItemDetail> => (await call(pm, 'GET', `/work-items/${id}`)).json()

async function latest(id: string, key: string): Promise<Task | undefined> {
  return (await detail(id)).tasks.filter((t) => t.templateTaskKey === key).at(-1)
}

/** Hands the task to `who` when needed and submits it; accepts a pending step advance. Returns the response. */
async function submit(id: string, key: string, who: Who, result: Record<string, unknown> = { text: 'ok' }) {
  const t = await latest(id, key)
  expect(t, key).toBeDefined()
  if (t!.assigneeId !== who.id) {
    const res = await call(pm, 'POST', `/tasks/${t!.id}/assign`, { personId: who.id })
    expect(res.statusCode, res.body).toBe(200)
  }
  const res = await call(who, 'POST', `/tasks/${t!.id}/submit`, result)
  if (res.statusCode === 200) await acceptStepAdvance(app, pm, id)
  return res
}

async function drive(id: string, key: string, who: Who, result: Record<string, unknown> = { text: 'ok' }) {
  const res = await submit(id, key, who, result)
  expect(res.statusCode, res.body).toBe(200)
}

const approve = { text: '', decision: 'approve' }

/** Walks a bug-fix item to the QC step. */
async function toQc(id: string) {
  await drive(id, 'accept-bug', pm, approve)
  await drive(id, 'implement', dev)
  await drive(id, 'draft-tests', qc)
  await drive(id, 'review-code', dev, approve)
  expect((await detail(id)).currentStepKey).toBe('qc')
}

async function itemEvents(id: string) {
  return (await testDb()).select().from(events).where(eq(events.workItemId, id))
}

async function mergedMr(workItemId: string) {
  await (await testDb()).insert(mergeRequests).values({
    repoId: repo.id,
    mrIid: 5,
    workItemId,
    title: 'Fix the lab report',
    url: 'https://gitlab.example.org/dept/opd-web/-/merge_requests/5',
    state: 'merged',
    sourceBranch: 'fix/lab',
    headSha: HEAD,
    mergeCommitSha: MERGE,
    pipeline: 'success',
  })
}

const deploy = async (sha: string, at: string) => {
  expect(await handleWebhook(app.deps, randomUUID(), deployment(sha, at), null, await legacyVia(app.deps))).toEqual({ ok: true })
  await jobs.drain()
}

const testEnv = async (id: string): Promise<WorkItemTestEnvironment> => {
  const res = await call(qc, 'GET', `/work-items/${id}/test-environment`)
  expect(res.statusCode, res.body).toBe(200)
  return res.json()
}

describe('project test environment', () => {
  it('PM sets and clears it; members read it; a production URL is refused', async () => {
    expect((await call(qc, 'GET', `/projects/${projectId}/test-environment`)).json()).toEqual({ environment: null })
    expect((await putEnv(qc, TEST_URL)).statusCode).toBe(403)

    // The production environment synced from GitLab, and an Application URL marked production.
    const prod = await putEnv(pm, 'https://opd.example.org/lab')
    expect(prod.statusCode).toBe(422)
    expect(prod.json()).toMatchObject({ error: 'bad_request', reason: 'production_url' })
    await call(pm, 'PUT', `/projects/${projectId}/app-urls`, { urls: [{ pattern: 'https://his.example.org/*', production: true }] })
    expect((await putEnv(pm, 'https://his.example.org')).json()).toMatchObject({ reason: 'production_url' })
    expect((await putEnv(pm, 'ftp://test.example.org')).statusCode).toBe(400)
    expect((await putEnv(pm, 'https://user:pw@test.example.org')).statusCode).toBe(400)

    const ok = await putEnv(pm, TEST_URL)
    expect(ok.statusCode, ok.body).toBe(200)
    expect(ok.json()).toMatchObject({ environment: { url: TEST_URL } })
    expect((await call(qc, 'GET', `/projects/${projectId}/test-environment`)).json()).toMatchObject({ environment: { url: TEST_URL } })

    expect((await putEnv(pm, null)).json()).toEqual({ environment: null })
  })
})

describe('the "ready for test" gate', () => {
  it('without a test environment the gate is skipped at once and testing opens', async () => {
    const id = await createItem()
    await toQc(id)
    const gate = (await latest(id, 'deploy-test'))!
    expect(gate).toMatchObject({ state: 'accepted', gate: 'test-deployment' })
    expect(await latest(id, 'verify')).toBeDefined()
    const ev = (await itemEvents(id)).find((e) => e.type === 'task.accepted' && e.taskId === gate.id)
    // Skipped in the same transaction as the step advance, so the actor is whoever finished the Dev step.
    expect(ev).toMatchObject({ reason: 'no_test_environment' })
    expect(await (await testDb()).select().from(workItemTestStatus)).toEqual([])
  })

  it('waits for a deployment that contains the merged change, then the system accepts it and the tester is told the URL', async () => {
    await putEnv(pm, TEST_URL)
    // auto-assign: the tester is assigned (and told) directly.
    expect((await call(pm, 'PATCH', `/projects/${projectId}`, { autonomy: 'auto-assign' })).statusCode).toBe(200)
    const id = await createItem()
    await mergedMr(id)
    await toQc(id)
    expect(await latest(id, 'deploy-test')).toMatchObject({ state: 'open', gate: 'test-deployment' })
    expect(await latest(id, 'verify')).toBeUndefined()
    await jobs.drain()
    expect(await testEnv(id)).toMatchObject({ url: TEST_URL, state: 'untracked', readyAt: null })

    // A deployment of an older commit: the item waits.
    await deploy(OLD_DEPLOY, '2026-12-01 10:00:00 +0700')
    const waiting = await testEnv(id)
    expect(waiting).toMatchObject({ state: 'waiting' })
    expect(waiting.details).toEqual([
      expect.objectContaining({ repo: 'dept/opd-web', mrIid: 5, commit: MERGE, environment: 'test', contained: false }),
    ])
    expect(await latest(id, 'deploy-test')).toMatchObject({ state: 'open' })

    // The deployment that carries the merge commit: ready, gate accepted, verify opens with the test URL.
    await deploy(NEW_DEPLOY, '2026-12-01 11:00:00 +0700')
    const ready = await testEnv(id)
    expect(ready).toMatchObject({ state: 'ready', url: TEST_URL })
    expect(ready.readyAt).not.toBeNull()
    expect(ready.details[0]).toMatchObject({ deployedSha: NEW_DEPLOY, contained: true })
    expect(ready.pipeline).toBe('success')
    const gate = (await latest(id, 'deploy-test'))!
    expect(gate.state).toBe('accepted')
    const ev = (await itemEvents(id)).find((e) => e.type === 'task.accepted' && e.taskId === gate.id)
    expect(ev).toMatchObject({ reason: 'deployed_to_test', actorKind: 'system', payload: { url: TEST_URL } })

    const verify = (await latest(id, 'verify'))!
    expect(verify.assigneeId).toBe(qc.id)
    const told = await (await testDb()).select().from(notifications).where(and(eq(notifications.personId, qc.id), eq(notifications.kind, 'task_assigned')))
    expect(told.find((n) => n.body.includes(TEST_URL))).toBeDefined()
    // The gate's own assignment told nobody.
    const devTold = await (await testDb()).select().from(notifications).where(and(eq(notifications.personId, dev.id), eq(notifications.kind, 'task_assigned')))
    expect(devTold.filter((n) => n.link?.includes(gate.id))).toEqual([])
  })

  it('a DEV may complete the gate by hand (tested elsewhere)', async () => {
    await putEnv(pm, TEST_URL)
    const id = await createItem()
    await toQc(id)
    await drive(id, 'deploy-test', dev, { text: 'ทดสอบบนเครื่องอื่นแล้ว' })
    expect(await latest(id, 'verify')).toBeDefined()
  })

  it('removing the test environment releases items waiting at the gate', async () => {
    await putEnv(pm, TEST_URL)
    const id = await createItem()
    await toQc(id)
    expect(await latest(id, 'deploy-test')).toMatchObject({ state: 'proposed' })
    await putEnv(pm, null)
    await jobs.drain()
    expect(await latest(id, 'deploy-test')).toMatchObject({ state: 'accepted' })
    expect(await latest(id, 'verify')).toBeDefined()
  })
})

describe('extension mappings', () => {
  let tokens: ExtensionTokenResponse
  beforeEach(async () => {
    tokens = await connectExtension(app, qc)
  })

  it('the test URL is an app_url rule listing the items on test, ready first', async () => {
    await putEnv(pm, TEST_URL)
    const a = await createItem()
    const b = await createItem()
    await mergedMr(a)
    await toQc(a)
    await toQc(b)
    await deploy(NEW_DEPLOY, '2026-12-01 11:00:00 +0700')

    const res = await app.inject({ url: '/extension/mappings', headers: { authorization: `Bearer ${tokens.accessToken}` } })
    expect(res.statusCode, res.body).toBe(200)
    const rule = (res.json() as ExtensionMappings).rules.find((r) => r.pattern === `${TEST_URL}/*`)
    expect(rule).toMatchObject({ projectId, environment: 'test', production: false, source: 'app_url' })
    expect(rule!.workItems!.map((w) => [w.id, w.state])).toEqual([
      [a, 'ready'],
      [b, 'untracked'],
    ])
  })
})

describe('defects found while testing (D9)', () => {
  let tokens: ExtensionTokenResponse
  beforeEach(async () => {
    tokens = await connectExtension(app, qc)
  })

  async function report(o: Partial<DefectReportCreate>): Promise<DefectReportCreated> {
    const body = await defectBody(sampleReport(projectId, o), [])
    const res = await app.inject({
      method: 'POST',
      url: '/extension/defects',
      headers: { ...body.headers, authorization: `Bearer ${tokens.accessToken}`, 'idempotency-key': randomUUID() },
      payload: body.payload,
    })
    expect(res.statusCode, res.body).toBe(201)
    return res.json()
  }

  async function toApproval(): Promise<string> {
    const id = await createItem()
    await toQc(id)
    await drive(id, 'verify', qc)
    return id
  }

  it('a critical defect holds approve-release until it is closed; the tested item records defect.found', async () => {
    const id = await toApproval()
    const found = await report({ severity: 'critical', testingWorkItemId: id })
    const defect = await detail(found.workItemId)
    expect(defect.defect).toMatchObject({ testingWorkItem: { id, title: 'แก้รายงานแล็บ' }, blocksRelease: false })
    expect((await itemEvents(id)).find((e) => e.type === 'defect.found')).toMatchObject({
      payload: { defectWorkItemId: found.workItemId, severity: 'critical', blocking: true },
    })
    expect((await testEnv(id)).defects).toEqual([expect.objectContaining({ workItemId: found.workItemId, severity: 'critical', blocking: true, state: 'active' })])

    const held = await submit(id, 'approve-release', qc, approve)
    expect(held.statusCode).toBe(409)
    expect(held.json()).toMatchObject({ error: 'invalid_state', reason: 'blocking_defects', count: 1 })
    // Asking for changes is still possible; approving after the defect is closed works.
    expect((await call(pm, 'POST', `/work-items/${found.workItemId}/cancel`)).statusCode).toBe(200)
    await drive(id, 'approve-release', qc, approve)
    expect((await detail(id)).currentStepKey).toBe('close')
  })

  it('a minor defect does not hold the release unless the tester marks it as blocking', async () => {
    const id = await toApproval()
    await report({ severity: 'minor', testingWorkItemId: id })
    const blocking = await report({ severity: 'minor', testingWorkItemId: id, blocksRelease: true })
    expect((await submit(id, 'approve-release', qc, approve)).json()).toMatchObject({ reason: 'blocking_defects', count: 1 })
    await call(pm, 'POST', `/work-items/${blocking.workItemId}/cancel`)
    await drive(id, 'approve-release', qc, approve)
  })

  it('a testing work item of another project is dropped', async () => {
    const other = await makeProject(app, admin, 'Lab', [[pm, ['PM']]])
    const res = await call(pm, 'POST', `/projects/${other}/work-items`, { title: 'อื่น', templateKey: 'bug-fix' })
    const found = await report({ severity: 'critical', testingWorkItemId: (res.json() as WorkItemDetail).id })
    expect((await detail(found.workItemId)).defect).toMatchObject({ testingWorkItem: null })
  })
})
