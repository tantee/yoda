import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { CoordinatorView, PhasePlanView, Task, WorkItemDetail } from '@yoda/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { events, infraChanges, mergeRequests, projectRepos, workItemPhases } from '../src/db/schema.js'
import { GitLabClient } from '../src/gitlab/client.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { refreshMrHealth, sweepAwaitedMrs, sweepMrPipelines } from '../src/streams/health.js'
import { startFakeGitLab, type FakeGitLab } from './fake-gitlab.js'
import { classicDesignStep, resetDb, seedWorkflow193, testDb } from './helpers.js'
import { acceptStepAdvance, auth, login, makeApp, type Who } from './support.js'

// 1.128.5: a merge that no webhook reported is still seen, and the phase that waits for it starts.

const PATH = 'fin/pay'
const REPO = 41
const SECRET = 'fake-hook-secret'

let app: FastifyInstance
let fake: FakeGitLab
let jobs: InlineJobQueue
let sent: { name: string; id: string }[]
let admin: Who
let pm: Who
let dev: Who
let dev2: Who
let qc: Who
let ba: Who
let sa: Who
let nurse: Who
let outsider: Who
let projectId: string

const call = (who: Who, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) => app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })
const detail = async (id: string): Promise<WorkItemDetail> => (await call(pm, 'GET', `/work-items/${id}`)).json()
const latest = async (id: string, key: string): Promise<Task | undefined> => (await detail(id)).tasks.filter((t) => t.templateTaskKey === key).at(-1)
const phasesOf = async (id: string): Promise<PhasePlanView> => (await call(pm, 'GET', `/work-items/${id}/phases`)).json()
const drain = () => InlineJobQueue.drainAll()
const approve = { text: '', decision: 'approve' }

async function drive(id: string, key: string, who: Who, result: Record<string, unknown> = { text: 'ok' }): Promise<void> {
  const t = (await latest(id, key))!
  if (t.state === 'accepted') return
  if (t.assigneeId !== who.id) expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: who.id })).statusCode).toBe(200)
  const res = await call(who, 'POST', `/tasks/${t.id}/submit`, result)
  expect(res.statusCode, `${key}: ${res.body}`).toBe(200)
  await acceptStepAdvance(app, pm, id)
}

/** A work item in two phases; phase 1 is done with its merge request (!1) open, so phase 2 waits for the merge. */
async function waitingForMerge(): Promise<{ id: string; mrId: string; child: string }> {
  const res = await call(pm, 'POST', `/projects/${projectId}/work-items`, { title: 'ระบบชำระเงิน', templateKey: 'new-feature', requesterId: nurse.id })
  const id = (res.json() as WorkItemDetail).id
  await classicDesignStep(id)
  await drive(id, 'accept-intake', pm, approve)
  await drive(id, 'draft-requirements', ba)
  await drive(id, 'answer-questions', nurse)
  await drive(id, 'clarify-requirements', ba)
  await drive(id, 'signoff-scope', nurse, approve)
  await drain()
  await drive(id, 'draft-design', sa, { text: 'การออกแบบ: เฟส 1 API, เฟส 2 หน้าจอ' })
  await drive(id, 'review-feasibility', dev, approve)
  await drive(id, 'approve-design', sa, approve)
  await drain()
  await acceptStepAdvance(app, pm, id)
  const plan = await call(pm, 'PUT', `/work-items/${id}/phases`, { phases: [{ title: 'API', dependsOn: [] }, { title: 'หน้าจอ', dependsOn: [0] }] })
  expect(plan.statusCode, plan.body).toBe(200)
  const child = (plan.json() as PhasePlanView).phases[0]!.child!.id
  const branch = `yoda/${child.slice(0, 8)}-phase-1`
  fake.pushBranch(REPO, branch)
  const [repo] = await app.deps.db.select().from(projectRepos).where(eq(projectRepos.projectId, projectId))
  const host = new GitLabClient({ baseUrl: fake.url, policy: { allowLoopback: true }, token: 'fake-test-token', retryBaseMs: 1 })
  const mr = await host.createMergeRequest(REPO, { sourceBranch: branch, targetBranch: 'main', title: 'phase 1', description: '', removeSourceBranch: true })
  fake.mrPipelines.set(`${REPO}/${mr.iid}`, { status: 'success' })
  const [row] = await app.deps.db
    .insert(mergeRequests)
    .values({ repoId: repo!.id, mrIid: mr.iid, workItemId: child, title: 'phase 1', url: mr.webUrl, state: 'opened', sourceBranch: branch, targetBranch: 'main', headSha: mr.sha, pipeline: 'success', pipelineSha: mr.sha, pipelineShaAt: new Date(), pipelineCheckedAt: new Date() })
    .returning()
  await drive(child, 'implement', dev)
  await drive(child, 'draft-tests', qc)
  await drive(child, 'review-code', dev2, approve)
  await drain()
  const v = await phasesOf(id)
  expect(v.phases.map((p) => [p.state, p.wait])).toEqual([
    ['done', null],
    ['waiting', 'merge'],
  ])
  sent.length = 0
  return { id, mrId: row!.id, child }
}

/** A person merges (or closes) !1 on the host. Nothing tells Yoda. */
function onHost(state: 'merged' | 'closed', extra: Record<string, unknown> = { merge_commit_sha: 'c'.repeat(40) }): void {
  Object.assign(fake.mergeRequests.get(REPO)![0]!, { state }, state === 'merged' ? extra : {})
}
/** A merge request webhook of !1 (late, or a duplicate). */
async function hook(state: 'opened' | 'merged'): Promise<void> {
  const mr = fake.mergeRequests.get(REPO)![0]! as unknown as { iid: number; web_url: string; source_branch: string; sha: string }
  const res = await app.inject({
    method: 'POST',
    url: '/gitlab/webhook',
    headers: { 'x-gitlab-token': SECRET, 'x-gitlab-event-uuid': randomUUID() },
    payload: {
      object_kind: 'merge_request',
      project: { id: REPO, path_with_namespace: PATH },
      object_attributes: { iid: mr.iid, title: 'phase 1', url: mr.web_url, state, source_branch: mr.source_branch, source_project_id: REPO, description: '', last_commit: { id: mr.sha }, ...(state === 'merged' ? { merge_commit_sha: 'c'.repeat(40) } : {}) },
    },
  })
  expect(res.json()).toEqual({ ok: true })
  await drain()
}
const mrRow = async (id: string) => (await app.deps.db.select().from(mergeRequests).where(eq(mergeRequests.id, id)))[0]!
const eventsOf = async (type: string) => app.deps.db.select().from(events).where(and(eq(events.projectId, projectId), eq(events.type, type)))

beforeEach(async () => {
  await resetDb(await testDb())
  await seedWorkflow193(await testDb())
  fake = await startFakeGitLab()
  fake.addProject(PATH, REPO)
  jobs = new InlineJobQueue({
    onError: (err, name, id) => console.warn(`test job ${name} ${id} failed`, err),
    ignore: ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-reconcile', 'phase-plan', 'code-mr-health'],
  })
  sent = []
  const send = jobs.send.bind(jobs)
  jobs.send = async (name, data, opts) => {
    sent.push({ name, id: data.id })
    return send(name, data, opts)
  }
  app = await makeApp({ jobs, gitlab: new GitLabClient({ baseUrl: fake.url, policy: { allowLoopback: true }, token: 'fake-test-token', retryBaseMs: 1 }) })
  app.deps.config.gitlabWebhookSecret = SECRET
  admin = await login(app, 'boss')
  pm = await login(app, 'pm', { staff: true })
  dev = await login(app, 'dev', { staff: true })
  dev2 = await login(app, 'dev2', { staff: true })
  qc = await login(app, 'qc', { staff: true })
  ba = await login(app, 'ba', { staff: true })
  sa = await login(app, 'sa', { staff: true })
  outsider = await login(app, 'outsider', { staff: true })
  nurse = await login(app, 'nurse1')
  projectId = ((await call(admin, 'POST', '/projects', { name: 'ระบบการเงิน' })).json() as { id: string }).id
  for (const [who, roles] of [[pm, ['PM']], [dev, ['DEV']], [dev2, ['DEV']], [qc, ['QC']], [ba, ['BA']], [sa, ['SA']]] as [Who, string[]][]) await call(admin, 'PUT', `/projects/${projectId}/members/${who.id}`, { roles })
  const linked = await call(pm, 'POST', `/projects/${projectId}/repos`, { path: PATH })
  expect(linked.statusCode, linked.body).toBe(201)
}, 60_000)
afterEach(async () => {
  await drain()
  await app.close()
  await fake.stop()
})

describe('a merge that no webhook reported (1.128.5)', { timeout: 60_000 }, () => {
  it('is recorded when the host is asked, and the next phase starts', async () => {
    const { id, mrId } = await waitingForMerge()
    onHost('merged')
    await refreshMrHealth(app.deps, { id: mrId })
    await drain()
    expect(await mrRow(mrId)).toMatchObject({ state: 'merged', mergeCommitSha: 'c'.repeat(40) })
    expect((await phasesOf(id)).phases.map((p) => p.state)).toEqual(['done', 'running'])
    expect(await eventsOf('code.mr_merged')).toHaveLength(1)
    expect(sent.filter((j) => j.name === 'gitlab-mr-effect')).toEqual([{ name: 'gitlab-mr-effect', id: mrId }])

    // Its webhook arrives after all, twice, and an older one of the open merge request: nothing changes.
    const before = await mrRow(mrId)
    sent.length = 0
    await hook('merged')
    await hook('merged')
    await hook('opened')
    expect(await mrRow(mrId)).toMatchObject({ state: 'merged', mergeCommitSha: before.mergeCommitSha, headSha: before.headSha })
    expect(await eventsOf('code.mr_merged')).toHaveLength(1)
    expect(sent.filter((j) => j.name === 'gitlab-mr-effect')).toEqual([])
    expect((await phasesOf(id)).phases.map((p) => p.state)).toEqual(['done', 'running'])
    // Asked again: known as merged, the host is not called.
    const calls = fake.requests.length
    await refreshMrHealth(app.deps, { id: mrId })
    expect(fake.requests.length).toBe(calls)
  })

  it('a fast-forward merge is recorded with its head as the commit that landed', async () => {
    const { mrId } = await waitingForMerge()
    onHost('merged', {})
    await refreshMrHealth(app.deps, { id: mrId })
    const row = await mrRow(mrId)
    expect(row).toMatchObject({ state: 'merged', mergeCommitSha: row.headSha })
  })

  it('closed on the host is recorded, unless a webhook reopened it while the host was asked; merged always is', async () => {
    const { mrId } = await waitingForMerge()
    onHost('closed')
    const touched = (at: Date) => app.deps.db.update(mergeRequests).set({ updatedAt: at }).where(eq(mergeRequests.id, mrId))
    // Something newer than the read came (a webhook): the older "closed" does not overwrite it.
    await touched(new Date(Date.now() + 60_000))
    await refreshMrHealth(app.deps, { id: mrId })
    expect((await mrRow(mrId)).state).toBe('opened')
    expect(await eventsOf('code.mr_closed')).toHaveLength(0)
    await touched(new Date(Date.now() - 60_000))
    await refreshMrHealth(app.deps, { id: mrId })
    expect((await mrRow(mrId)).state).toBe('closed')
    expect(await eventsOf('code.mr_closed')).toHaveLength(1)
    // A merge is final on the host, whatever came meanwhile.
    await app.deps.db.update(mergeRequests).set({ state: 'opened', updatedAt: new Date(Date.now() + 60_000) }).where(eq(mergeRequests.id, mrId))
    onHost('merged')
    await refreshMrHealth(app.deps, { id: mrId })
    expect((await mrRow(mrId)).state).toBe('merged')
  })

  it('keeps the fork rule: a merge from another project is never recorded', async () => {
    const { id, mrId } = await waitingForMerge()
    onHost('merged')
    Object.assign(fake.mergeRequests.get(REPO)![0]!, { source_project_id: 999 })
    await refreshMrHealth(app.deps, { id: mrId })
    await drain()
    expect((await mrRow(mrId)).state).toBe('opened')
    expect(await eventsOf('code.mr_fork_ignored')).toHaveLength(1)
    expect((await phasesOf(id)).phases[1]!.wait).toBe('merge')
  })

  it('moves the infra change the merge request carries, with the merged head and commit', async () => {
    const { mrId } = await waitingForMerge()
    const row = await mrRow(mrId)
    const [change] = await app.deps.db
      .insert(infraChanges)
      .values({
        projectId,
        environment: 'test',
        level: 'code',
        state: 'approved',
        goal: 'x',
        assetIds: [randomUUID()],
        repoId: row.repoId,
        urgent: true,
        mergeRequest: { url: row.url, iid: row.mrIid, path: PATH, commit: row.headSha! } as never,
        approvals: [{ personId: pm.id, commit: row.headSha!, auto: false, at: new Date().toISOString() } as never],
      })
      .returning()
    onHost('merged')
    await refreshMrHealth(app.deps, { id: mrId })
    const [after] = await app.deps.db.select().from(infraChanges).where(eq(infraChanges.id, change!.id))
    expect(after).toMatchObject({ state: 'applying', reason: null, mergeRequest: { mergeCommit: 'c'.repeat(40) } })
  })

  it('the sweep asks about it although its pipeline is settled, backs off, and leaves alone what nothing waits for', async () => {
    const { id, mrId, child } = await waitingForMerge()
    const queued: string[] = []
    const deps = { db: app.deps.db, jobs: { send: async (_n: string, d: { id: string }) => void queued.push(d.id) } }
    const sweep = async () => {
      queued.length = 0
      await sweepAwaitedMrs(deps)
      return [...queued]
    }
    const set = (v: Partial<typeof mergeRequests.$inferInsert>) => app.deps.db.update(mergeRequests).set(v).where(eq(mergeRequests.id, mrId))
    const doneAt = (at: Date) => app.deps.db.update(workItemPhases).set({ updatedAt: at }).where(eq(workItemPhases.childItemId, child))
    const ago = (min: number) => new Date(Date.now() - min * 60_000)
    const row = await mrRow(mrId)
    // Nobody waits for these: no work item, or one that is finished and holds no phase.
    await app.deps.db.insert(mergeRequests).values({ repoId: row.repoId, mrIid: 90, title: 'x', url: 'https://git.example.invalid/90', state: 'opened', sourceBranch: 'x' })
    // The pipeline sweep skips it (its pipeline is known and green): why the merge was never seen before 1.128.5.
    expect(await sweepMrPipelines(deps)).toBe(0)
    // Never asked (recorded before the upgrade): due at once, however old.
    await set({ hostAskedAt: null, updatedAt: ago(30 * 24 * 60) })
    await doneAt(ago(30 * 24 * 60))
    expect(await sweep()).toEqual([mrId])
    // Within a day of the phase being done: every 10 minutes; a week: hourly; then every 6 hours.
    for (const [quietMin, due, notDue] of [[60, 10, 5], [2 * 24 * 60, 60, 30], [10 * 24 * 60, 360, 120]] as const) {
      await doneAt(ago(quietMin))
      await set({ updatedAt: ago(40 * 24 * 60), hostAskedAt: ago(notDue) })
      expect(await sweep(), `quiet ${quietMin}`).toEqual([])
      await set({ hostAskedAt: ago(due) })
      expect(await sweep(), `quiet ${quietMin}`).toEqual([mrId])
    }
    // A host that does not answer counts as asked, so it backs off too.
    fake.failNext(500, 10)
    await expect(refreshMrHealth(app.deps, { id: mrId })).rejects.toThrow()
    fake.failNext(500, 0)
    expect(await sweep()).toEqual([])
    // The next phase started (or was cancelled): nothing waits any more.
    await set({ hostAskedAt: null })
    const next = (await phasesOf(id)).phases[1]!
    expect((await call(pm, 'POST', `/work-items/${id}/phases/${next.id}/cancel`, { reason: 'ไม่ทำแล้ว' })).statusCode).toBe(200)
    expect(await sweep()).toEqual([])
  })

  it('the job at start and every 10 minutes finds a merge from before the upgrade by itself', async () => {
    const { id, mrId } = await waitingForMerge()
    onHost('merged')
    expect((await mrRow(mrId)).hostAskedAt).toBeNull()
    await jobs.send('code-mr-pipeline-sweep', { id: 'start' })
    await drain()
    const asked = sent.filter((j) => j.name === 'code-mr-health')
    expect(asked).toEqual([{ name: 'code-mr-health', id: mrId }])
    // This file's queue holds `code-mr-health` back: run what the sweep queued.
    await refreshMrHealth(app.deps, { id: asked[0]!.id })
    await drain()
    expect((await phasesOf(id)).phases.map((p) => p.state)).toEqual(['done', 'running'])
  })

  it('a person who plans the item checks now; others may not, and not twice in a row', async () => {
    const { id, mrId } = await waitingForMerge()
    const check = (who: Who) => call(who, 'POST', `/merge-requests/${mrId}/check`)
    expect((await check(outsider)).statusCode).toBe(404)
    expect((await check(qc)).statusCode).toBe(403)
    expect((await check(nurse)).statusCode).toBe(403)
    const first = await check(dev)
    expect(first.statusCode, first.body).toBe(200)
    expect(first.json()).toEqual({ state: 'opened' })
    const again = await check(pm)
    expect(again.statusCode).toBe(429)
    expect(again.json()).toMatchObject({ error: 'rate_limited', reason: 'mr_checked_recently' })
    const past = () => app.deps.db.update(mergeRequests).set({ hostAskedAt: new Date(Date.now() - 11_000) }).where(eq(mergeRequests.id, mrId))
    // The host does not answer: said so, nothing recorded.
    await past()
    fake.failNext(500, 10)
    const down = await check(pm)
    expect([down.statusCode, down.json().reason]).toEqual([409, 'mr_host_unavailable'])
    fake.failNext(500, 0)
    await past()
    onHost('merged')
    // However recently the sweep would ask again: a person's check does not wait for the back-off.
    expect(await sweepAwaitedMrs({ db: app.deps.db, jobs: { send: async () => undefined } })).toBe(0)
    // The queue stands still: the next phase has started by the time of the answer.
    const send = jobs.send
    jobs.send = async () => undefined
    expect((await check(sa)).json()).toEqual({ state: 'merged' })
    expect((await phasesOf(id)).phases.map((p) => p.state)).toEqual(['done', 'running'])
    jobs.send = send
    expect(await eventsOf('code.mr_merged')).toHaveLength(1)
    // Merged: answered from what Yoda knows, no limit.
    expect((await check(pm)).json()).toEqual({ state: 'merged' })
  })

  it('the coordinator names the merge request a phase waits for', async () => {
    const { id, mrId } = await waitingForMerge()
    expect((await call(pm, 'PUT', `/projects/${projectId}/coordinator`, { enabled: true, capUsd: null, capRunnerMinutes: null })).statusCode).toBe(200)
    const v = (await call(pm, 'GET', `/work-items/${id}/coordinator`)).json() as CoordinatorView
    expect(v.phases[0]!.mr).toMatchObject({ id: mrId, state: 'opened' })
    expect(v.phases[1]).toMatchObject({ wait: 'merge', dependsOn: [1] })
  })
})
