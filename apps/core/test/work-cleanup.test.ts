import { randomUUID } from 'node:crypto'
import type { Me } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { agentRuns, events, mergeRequests, people, projectMembers, projectRepos, projects, runners, tasks, workItemBranches, workItemRepos, workItems } from '../src/db/schema.js'
import { GitLabClient } from '../src/gitlab/client.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { claimTask, type RunnerCtx } from '../src/runners/claims.js'
import { checkPush, openMergeRequest, openMrFromRead, readMrTarget, recordAgentPush } from '../src/runners/merge-requests.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { masterKey, type MasterKeyLoad } from '../src/settings/crypto.js'
import { SettingsStore } from '../src/settings/store.js'
import { CLEANUP_RETRY_DAYS, recordYodaBranchUpdate, sweepWorkCleanup } from '../src/work/cleanup.js'
import { runWork } from '../src/work/context.js'
import { cancelWorkItem } from '../src/work/engine.js'
import { latestTemplate } from '../src/workflow/seed.js'
import type { FastifyInstance } from 'fastify'
import { startFakeGitHub, type FakeGitHub } from './fake-github.js'
import { startFakeGitLab, type FakeGitLab } from './fake-gitlab.js'
import { resetDb, testDb, testDeps } from './helpers.js'
import { signToken } from './jwt.js'
import { makeApp } from './support.js'

// 1.110.0: cancelling a work item cleans up on the code host: its open merge requests are closed, the branches Yoda
// created for it are deleted (only while their head is still the commit Yoda last pushed), everything else is kept
// with the reason on the timeline, and a runner still working its tasks is stopped first. Fake hosts only.

const GL_PROJECT = 42
const WED_10 = new Date('2026-11-25T03:00:00Z')
const SHA_A = 'a1'.repeat(20)
const SHA_B = 'b2'.repeat(20)
const SHA_C = 'c3'.repeat(20)

let deps: AppDeps & { now: () => Date }
let jobs: InlineJobQueue
let failures: string[]
let owner: Me
let projectId: string
let itemId: string
let implementId: string
let rc: RunnerCtx
let branch: string

const db = () => testDb()

async function person(username: string): Promise<Me> {
  const [p] = await (await db()).insert(people).values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true }).returning()
  return meFromPerson(p!)
}

async function runner(who: Me): Promise<RunnerCtx> {
  const { hash, prefix } = newRunnerToken()
  const [r] = await (await db())
    .insert(runners)
    .values({ name: `${who.username}-runner`, kind: 'server', ownerId: who.id, accountType: 'api-key', capabilities: ['code-change'], mode: 'unattended', tokenHash: hash, tokenPrefix: prefix, createdBy: who.id })
    .returning()
  return { runner: r!, owner: who }
}

async function makeDeps(over: Partial<AppDeps>): Promise<void> {
  failures = []
  jobs = new InlineJobQueue({
    onError: (_err, name, id) => void failures.push(`${name} ${id}`),
    ignore: ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-effect', 'gitlab-mr-reconcile', 'code-mr-health'],
  })
  deps = { ...(await testDeps({ jobs, ...over })), now: () => WED_10 }
}

/** A work item at its dev step with an AI implement task, its repository linked (`connectionId` null: the legacy GitLab). */
async function seedItem(repo: { externalId: number; path: string; webUrl: string; connectionId?: string | null }): Promise<string> {
  const d = await db()
  owner = await person('dev')
  const [p] = await d.insert(projects).values({ name: 'Lab', autonomy: 'auto-assign' }).returning()
  projectId = p!.id
  await d.insert(projectMembers).values({ projectId, personId: owner.id, roles: ['DEV'] })
  const templateId = (await latestTemplate(d, 'bug-fix'))!.id
  const [w] = await d.insert(workItems).values({ projectId, templateId, title: 'Fix lab report', ownerId: owner.id, requesterId: owner.id, currentStepKey: 'dev' }).returning()
  itemId = w!.id
  const [t] = await d
    .insert(tasks)
    .values({ workItemId: itemId, projectId, stepKey: 'dev', attempt: 1, type: 'ai', role: 'DEV', executor: 'ai', state: 'open', templateTaskKey: 'implement' })
    .returning()
  implementId = t!.id
  const [r] = await d
    .insert(projectRepos)
    .values({ projectId, externalId: repo.externalId, pathWithNamespace: repo.path, webUrl: repo.webUrl, defaultBranch: 'main', connectionId: repo.connectionId ?? null })
    .returning()
  await d.insert(workItemRepos).values({ workItemId: itemId, repoId: r!.id })
  rc = await runner(owner)
  branch = `yoda/${itemId.slice(0, 8)}-fix-lab-report`
  return r!.id
}

const claim = async () => (await claimTask(deps, rc, implementId)).run.id
const cancel = async () => {
  await runWork(deps, { id: owner.id, kind: 'person' }, (ctx) => cancelWorkItem(ctx, owner, itemId))
  await jobs.drain()
}
const timeline = async (types: string[]) =>
  (await (await db()).select().from(events).where(eq(events.workItemId, itemId)).orderBy(events.createdAt)).filter((e) => types.includes(e.type))
type Payload = Record<string, unknown>
const cleanupEvents = async () =>
  (await timeline(['work_item.mr_closed', 'work_item.mr_close_failed', 'work_item.mr_left_open', 'work_item.branch_deleted', 'work_item.branch_kept', 'work_item.cleanup_abandoned'])).map((e) => ({ ...e, payload: e.payload as Payload }))
const pendingAt = async () => (await (await db()).select({ at: workItems.cleanupPendingAt }).from(workItems).where(eq(workItems.id, itemId)))[0]!.at
const marks = async () => (await db()).select().from(workItemBranches)
const mrState = async () => (await (await db()).select({ state: mergeRequests.state }).from(mergeRequests))[0]!.state

describe('cancelling a work item on GitLab', () => {
  let fake: FakeGitLab
  let repoId: string

  beforeEach(async () => {
    await resetDb(await db())
    fake = await startFakeGitLab()
    fake.addProject('lab/report', GL_PROJECT)
    await makeDeps({ gitlab: new GitLabClient({ baseUrl: fake.url, policy: { allowLoopback: true }, token: 'fake-test-token', retryBaseMs: 1 }) })
    repoId = await seedItem({ externalId: GL_PROJECT, path: 'lab/report', webUrl: `${fake.url}/lab/report` })
  })

  afterEach(async () => {
    await jobs.drain()
    await fake.stop()
  })

  /** A runner's run pushed the branch (making it, at `sha`) and opened its merge request through core. */
  async function pushed(sha = SHA_A, created = true): Promise<string> {
    const runId = await claim()
    fake.pushBranch(GL_PROJECT, branch)
    fake.branchShas.set(branch, sha)
    await openMergeRequest(deps, rc, { runId, repoId, sourceBranch: branch, title: 'Fix lab report', description: 'Changes the parser.', commit: sha, created })
    return runId
  }

  it('closes the merge request, deletes the branch Yoda made, and stops the run still working it first', async () => {
    const runId = await pushed()
    expect(await marks()).toEqual([expect.objectContaining({ workItemId: itemId, repoId, branch, lastPushedSha: SHA_A, state: 'live', runId })])
    await cancel()
    expect(failures).toEqual([])
    // The run was released in the cancelling transaction: the runner's check before any later push is refused.
    expect((await (await db()).select().from(agentRuns).where(eq(agentRuns.id, runId)))[0]!.state).toBe('released')
    const [released] = await timeline(['run.released'])
    expect(released).toMatchObject({ reason: 'work_item_cancelled', taskId: implementId })
    await expect(checkPush(deps, rc, { runId, repoId, branch })).rejects.toMatchObject({ statusCode: 409, body: { error: 'invalid_state', reason: 'run_not_active' } })
    // On the host: the merge request closed, then the branch deleted.
    expect(fake.mergeRequests.get(GL_PROJECT)![0]!.state).toBe('closed')
    expect(fake.deletedBranches).toEqual([`${GL_PROJECT}/${branch}`])
    const put = fake.requests.findIndex((r) => r.method === 'PUT')
    const del = fake.requests.findIndex((r) => r.method === 'DELETE')
    expect(put).toBeGreaterThan(-1)
    expect(del).toBeGreaterThan(put)
    expect(await mrState()).toBe('closed')
    expect((await marks())[0]).toMatchObject({ state: 'deleted' })
    expect((await cleanupEvents()).map((e) => [e.type, e.reason, e.payload])).toEqual([
      ['work_item.mr_closed', 'work_item_cancelled', expect.objectContaining({ repoPath: 'lab/report', mrIid: 1 })],
      ['work_item.branch_deleted', 'work_item_cancelled', expect.objectContaining({ repoPath: 'lab/report', branch, sha: SHA_A })],
    ])
    expect(await pendingAt()).toBeNull()
    // Again (the hourly sweep, a retried job): nothing more happens.
    expect(failures).toEqual([])
    await jobs.send('work-cleanup', { id: itemId })
    await jobs.drain()
    expect(await cleanupEvents()).toHaveLength(2)
  })

  it('keeps a branch someone pushed to after Yoda, and says which commits it expected and found', async () => {
    await pushed(SHA_A)
    // A person pushed on top of the runner's commit.
    fake.branchShas.set(branch, SHA_B)
    await cancel()
    expect(fake.mergeRequests.get(GL_PROJECT)![0]!.state).toBe('closed')
    expect(fake.deletedBranches).toEqual([])
    expect(fake.branches.get(GL_PROJECT)!.has(branch)).toBe(true)
    const kept = (await cleanupEvents()).find((e) => e.type === 'work_item.branch_kept')
    expect(kept?.payload).toMatchObject({ branch, why: 'moved', expected: SHA_A, found: SHA_B })
    expect((await marks())[0]).toMatchObject({ state: 'kept', keptReason: 'moved' })
  })

  it('the last commit Yoda pushed follows the agent\'s own pushes', async () => {
    const runId = await pushed(SHA_A)
    await recordAgentPush(deps, rc, { runId, repoId, branch, sha: SHA_B, before: SHA_A, forced: false })
    fake.branchShas.set(branch, SHA_B)
    await cancel()
    expect(fake.deletedBranches).toEqual([`${GL_PROJECT}/${branch}`])
  })

  it('Yoda\'s own "update from main" merge moves the recorded commit to the merge commit; a person\'s push before it does not', async () => {
    await pushed(SHA_A)
    const [repo] = await (await db()).select().from(projectRepos).where(eq(projectRepos.id, repoId))
    // A person pushed first: the update was made from their head, the record stays at Yoda's commit.
    await recordYodaBranchUpdate(deps, repo!, { workItemId: itemId, branch, before: SHA_B, after: SHA_C })
    expect((await marks())[0]!.lastPushedSha).toBe(SHA_A)
    // No merge commit reported (GitHub merges in the background, a fast-forward): the record stays.
    await recordYodaBranchUpdate(deps, repo!, { workItemId: itemId, branch, before: SHA_A, after: null })
    expect((await marks())[0]!.lastPushedSha).toBe(SHA_A)
    // From Yoda's own head: the merge commit the host reported is Yoda's.
    await recordYodaBranchUpdate(deps, repo!, { workItemId: itemId, branch, before: SHA_A, after: SHA_B })
    expect((await marks())[0]!.lastPushedSha).toBe(SHA_B)
    fake.branchShas.set(branch, SHA_B)
    await cancel()
    expect(fake.deletedBranches).toEqual([`${GL_PROJECT}/${branch}`])
  })

  it('a person\'s push right after Yoda\'s update from main is never taken for Yoda\'s (review M3)', async () => {
    await pushed(SHA_A)
    const [repo] = await (await db()).select().from(projectRepos).where(eq(projectRepos.id, repoId))
    // The update made merge commit B; a person pushed C on top before anything read the branch again.
    fake.branchShas.set(branch, SHA_C)
    await recordYodaBranchUpdate(deps, repo!, { workItemId: itemId, branch, before: SHA_A, after: SHA_B })
    expect((await marks())[0]!.lastPushedSha).toBe(SHA_B)
    await cancel()
    expect(fake.deletedBranches).toEqual([])
    expect((await cleanupEvents()).find((e) => e.type === 'work_item.branch_kept')?.payload).toMatchObject({ why: 'moved', expected: SHA_B, found: SHA_C })
  })

  it('opening the merge request again without the runner\'s commit never moves the record to the host\'s head (review B1)', async () => {
    const runId = await pushed(SHA_A)
    // A person pushed on top; an older runner (or a retry) opens the merge request again without `commit`.
    fake.branchShas.set(branch, SHA_B)
    await openMergeRequest(deps, rc, { runId, repoId, sourceBranch: branch, title: 'Fix lab report', description: 'Changes the parser.' })
    expect((await marks())[0]!.lastPushedSha).toBe(SHA_A)
    await cancel()
    expect(fake.deletedBranches).toEqual([])
    expect((await cleanupEvents()).find((e) => e.type === 'work_item.branch_kept')?.payload).toMatchObject({ why: 'moved', expected: SHA_A, found: SHA_B })
  })

  it('leaves open a merge request a person opened and linked to the item (review M1)', async () => {
    await pushed(SHA_A)
    // A person's merge request that closes the item's issue: linked to the item by the webhook, not opened by Yoda.
    fake.pushBranch(GL_PROJECT, 'feature/person-fix')
    const theirs = { project_id: GL_PROJECT, iid: 7, title: 'Person fix', web_url: `${fake.url}/lab/report/-/merge_requests/7`, state: 'opened', source_branch: 'feature/person-fix', target_branch: 'main', description: 'Closes #12', remove_source_branch: false }
    fake.mergeRequests.set(GL_PROJECT, [...fake.mergeRequests.get(GL_PROJECT)!, theirs])
    await (await db()).insert(mergeRequests).values({ repoId, workItemId: itemId, mrIid: 7, title: 'Person fix', url: theirs.web_url, state: 'opened', sourceBranch: 'feature/person-fix', targetBranch: 'main' })
    await cancel()
    await jobs.send('work-cleanup', { id: itemId })
    await jobs.drain()
    expect(failures).toEqual([])
    expect(theirs.state).toBe('opened')
    expect(fake.mergeRequests.get(GL_PROJECT)!.find((m) => m.iid === 1)!.state).toBe('closed')
    expect(fake.deletedBranches).toEqual([`${GL_PROJECT}/${branch}`])
    expect((await cleanupEvents()).map((e) => [e.type, e.payload.mrIid ?? null, e.payload.why ?? null])).toEqual([
      ['work_item.mr_left_open', 7, 'not_opened_by_yoda'],
      ['work_item.mr_closed', 1, null],
      ['work_item.branch_deleted', null, null],
    ])
  })

  it('a merge request opened while the item was cancelled is cleaned up too (review M2)', async () => {
    const runId = await claim()
    fake.pushBranch(GL_PROJECT, branch)
    fake.branchShas.set(branch, SHA_A)
    // Read before the cancel; the host is asked, and the result recorded, after the cancel and its cleanup ran.
    const d = await db()
    const [item] = await d.select().from(workItems).where(eq(workItems.id, itemId))
    const read = { ...(await readMrTarget(d as never, item!, implementId, repoId)), by: { runId, runnerId: rc.runner.id } }
    await cancel()
    expect(await pendingAt()).toBeNull()
    await openMrFromRead(deps, { id: owner.id, kind: 'ai' }, read, { sourceBranch: branch, title: 'Fix lab report', description: 'Late.', commit: SHA_A, created: true })
    await jobs.drain()
    expect(failures).toEqual([])
    expect(fake.mergeRequests.get(GL_PROJECT)![0]!.state).toBe('closed')
    expect(fake.deletedBranches).toEqual([`${GL_PROJECT}/${branch}`])
    expect(await pendingAt()).toBeNull()
  })

  it('keeps a branch the host has another open merge request into, one Yoda never heard of (review L2)', async () => {
    await pushed(SHA_A)
    fake.pushBranch(GL_PROJECT, 'fork-fix')
    fake.mergeRequests.set(GL_PROJECT, [
      ...fake.mergeRequests.get(GL_PROJECT)!,
      { project_id: GL_PROJECT, iid: 8, title: 'On top', web_url: `${fake.url}/lab/report/-/merge_requests/8`, state: 'opened', source_branch: 'fork-fix', target_branch: branch, description: '', remove_source_branch: false },
    ])
    await cancel()
    expect(fake.deletedBranches).toEqual([])
    expect((await cleanupEvents()).find((e) => e.type === 'work_item.branch_kept')?.payload).toMatchObject({ why: 'in_use', changeRequests: [8] })
  })

  it('gives up after two weeks: the mark is cleared and the timeline says so (review N2)', async () => {
    await pushed(SHA_A)
    fake.failNext(503, 10_000)
    await cancel()
    expect(await pendingAt()).not.toBeNull()
    await (await db()).update(workItems).set({ cleanupPendingAt: new Date(Date.now() - (CLEANUP_RETRY_DAYS + 1) * 86_400_000) }).where(eq(workItems.id, itemId))
    expect(await sweepWorkCleanup(deps)).toBe(0)
    expect(await pendingAt()).toBeNull()
    expect((await cleanupEvents()).map((e) => [e.type, e.payload])).toEqual([['work_item.cleanup_abandoned', { days: CLEANUP_RETRY_DAYS }]])
    fake.failNext(503, 0)
  })

  it('the sweep takes the least recently tried first (review L4)', async () => {
    const d = await db()
    const [other] = await d.insert(workItems).values({ projectId, templateId: (await latestTemplate(d, 'bug-fix'))!.id, title: 'Other', ownerId: owner.id, requesterId: owner.id, currentStepKey: 'dev', cleanupPendingAt: new Date(Date.now() - 3_600_000), cleanupTriedAt: new Date() }).returning()
    await d.update(workItems).set({ cleanupPendingAt: new Date(), cleanupTriedAt: null }).where(eq(workItems.id, itemId))
    const sent: string[] = []
    const spy = vi.spyOn(jobs, 'send').mockImplementation(async (_n, data) => void sent.push((data as { id: string }).id))
    await sweepWorkCleanup(deps)
    spy.mockRestore()
    expect(sent).toEqual([itemId, other!.id])
  })

  it('never deletes a branch Yoda did not record making (an older runner, a branch that was already there)', async () => {
    await pushed(SHA_A, false)
    expect(await marks()).toEqual([])
    await cancel()
    expect(fake.mergeRequests.get(GL_PROJECT)![0]!.state).toBe('closed')
    expect(fake.deletedBranches).toEqual([])
    expect((await cleanupEvents()).map((e) => [e.type, e.payload.why ?? null])).toEqual([
      ['work_item.mr_closed', null],
      ['work_item.branch_kept', 'not_created_by_yoda'],
    ])
  })

  it('says when the runner that pushed the branch is too old to report its push (1.113.1)', async () => {
    await (await db()).update(runners).set({ name: 'mac-runner', version: '1.105.0' }).where(eq(runners.id, rc.runner.id))
    const runId = await claim()
    fake.pushBranch(GL_PROJECT, branch)
    fake.branchShas.set(branch, SHA_A)
    // A runner older than 1.110.0: no `commit`, no `created`.
    await openMergeRequest(deps, rc, { runId, repoId, sourceBranch: branch, title: 'Fix lab report', description: 'Changes the parser.' })
    expect((await timeline(['code.mr_requested']))[0]!.payload).toMatchObject({ branchRecord: 'no_commit' })
    await cancel()
    expect(fake.mergeRequests.get(GL_PROJECT)![0]!.state).toBe('closed')
    expect(fake.deletedBranches).toEqual([])
    expect((await cleanupEvents()).find((e) => e.type === 'work_item.branch_kept')?.payload).toMatchObject({ branch, why: 'runner_not_upgraded', runner: 'mac-runner', runnerVersion: '1.105.0' })
  })

  it('a merge request opened before 1.113.1: the runner\'s version now decides what the timeline says', async () => {
    const runId = await claim()
    fake.pushBranch(GL_PROJECT, branch)
    await openMergeRequest(deps, rc, { runId, repoId, sourceBranch: branch, title: 'Fix lab report', description: 'Changes the parser.' })
    // As recorded before 1.113.1: no `branchRecord`.
    const d = await db()
    const [ev] = await timeline(['code.mr_requested'])
    const { branchRecord: _dropped, ...older } = ev!.payload as Payload
    await d.update(events).set({ payload: older }).where(eq(events.id, ev!.id))
    // An upgraded runner (it would have reported): Yoda has no record, nothing more is known.
    await d.update(runners).set({ version: '1.111.0' }).where(eq(runners.id, rc.runner.id))
    await cancel()
    expect((await cleanupEvents()).find((e) => e.type === 'work_item.branch_kept')?.payload).toMatchObject({ why: 'not_created_by_yoda' })
  })

  it('a branch that was already there when the run started is not recorded, and says so', async () => {
    await pushed(SHA_A, false)
    expect((await timeline(['code.mr_requested']))[0]!.payload).toMatchObject({ branchRecord: 'not_created' })
    await cancel()
    expect(fake.deletedBranches).toEqual([])
    expect((await cleanupEvents()).find((e) => e.type === 'work_item.branch_kept')?.payload).toMatchObject({ why: 'not_created_by_yoda' })
  })

  it('records the push on the merge request it opened (1.113.1)', async () => {
    await pushed(SHA_A)
    expect((await timeline(['code.mr_requested']))[0]!.payload).toMatchObject({ branchRecord: 'recorded' })
  })

  it('keeps a protected branch, and one another open merge request still uses', async () => {
    await pushed(SHA_A)
    fake.protectedBranches.set(`${GL_PROJECT}/${branch}`, { allow_force_push: false })
    await cancel()
    expect(fake.deletedBranches).toEqual([])
    expect((await cleanupEvents()).find((e) => e.type === 'work_item.branch_kept')?.payload).toMatchObject({ why: 'protected' })
  })

  it('keeps a branch another open merge request merges into', async () => {
    await pushed(SHA_A)
    // A person's merge request into the item branch (not the item's own).
    await (await db()).insert(mergeRequests).values({ repoId, mrIid: 90, title: 'fix on top', url: 'https://git.example.invalid/x', state: 'opened', sourceBranch: 'fix-on-top', targetBranch: branch })
    await cancel()
    expect(fake.deletedBranches).toEqual([])
    expect((await cleanupEvents()).find((e) => e.type === 'work_item.branch_kept')?.payload).toMatchObject({ why: 'in_use' })
  })

  it('a host that cannot be reached: nothing is lost, the item stays marked, and the hourly sweep finishes it', async () => {
    await pushed(SHA_A)
    fake.failNext(503, 10_000)
    await cancel()
    // The job and its retries failed; the merge request is still open and the branch is still there.
    expect(failures).toEqual([`work-cleanup ${itemId}`])
    expect(await mrState()).toBe('opened')
    expect(await pendingAt()).not.toBeNull()
    expect(await cleanupEvents()).toEqual([])
    fake.failNext(503, 0)
    await jobs.runScheduled('work-cleanup-sweep')
    await jobs.drain()
    expect(await mrState()).toBe('closed')
    expect(fake.deletedBranches).toEqual([`${GL_PROJECT}/${branch}`])
    expect(await pendingAt()).toBeNull()
  })

  it('a host that refuses to close the merge request: recorded once, and the branch it comes from is kept', async () => {
    await pushed(SHA_A)
    fake.stubs.push({ method: 'PUT', path: `/api/v4/projects/${GL_PROJECT}/merge_requests/1`, status: 403, body: { message: '403 Forbidden' } })
    await cancel()
    await jobs.send('work-cleanup', { id: itemId })
    await jobs.drain()
    expect(failures).toEqual([])
    expect((await cleanupEvents()).map((e) => [e.type, e.payload.error ?? e.payload.why])).toEqual([
      ['work_item.mr_close_failed', 'forbidden'],
      ['work_item.branch_kept', 'in_use'],
    ])
    expect(fake.deletedBranches).toEqual([])
  })
})

describe('cancelling a work item on GitHub', () => {
  const KEY: MasterKeyLoad = { status: 'ok', key: masterKey(Buffer.alloc(32, 0x62)) }
  const PAT = ['ghp', 'cleanuptesttoken0001'].join('_')
  const REPO_ID = 1_300_000_077
  let gh: FakeGitHub
  let app: FastifyInstance
  let repoId: string

  beforeEach(async () => {
    await resetDb(await db())
    gh = await startFakeGitHub()
    gh.tokens.set(PAT, { id: 4242, login: 'yoda-bot-gh' })
    gh.addRepo('acme/app', REPO_ID)
    const settings = await SettingsStore.open({ db: await db(), env: {}, masterKey: KEY, log: { warn: vi.fn(), info: vi.fn() }, channel: `settings_test_${randomUUID().slice(0, 8)}` })
    failures = []
    jobs = new InlineJobQueue({
      onError: (_err, name, id) => void failures.push(`${name} ${id}`),
      ignore: ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-effect', 'gitlab-mr-reconcile', 'code-mr-health', 'code-checks-refresh'],
    })
    app = await makeApp({ jobs, settings, outbound: { allowLoopback: true }, githubApiUrl: gh.url })
    deps = { ...(app as unknown as { deps: AppDeps }).deps, now: () => WED_10 }
    const token = await signToken({ sub: 'sub-boss', preferred_username: 'boss', name: 'boss', groups: ['/it-dev'], auth_time: Math.floor(Date.now() / 1000) - 30 })
    await app.inject({ url: '/me', headers: { authorization: `Bearer ${token}` } })
    const created = await app.inject({ method: 'POST', url: '/admin/code-hosts', headers: { authorization: `Bearer ${token}` }, payload: { type: 'github', name: 'GitHub (acme)', slug: 'acme', token: PAT, webhookSecret: 'github-webhook-secret-0077' } })
    expect(created.statusCode, created.body).toBe(201)
    const conn = created.json() as { id: string }
    repoId = await seedItem({ externalId: REPO_ID, path: 'acme/app', webUrl: 'https://github.example.com/acme/app', connectionId: conn.id })
  })

  afterEach(async () => {
    await jobs.drain()
    await app.close()
    await gh.stop()
  })

  it('closes the pull request and deletes the branch Yoda made; a moved one is kept', async () => {
    const runId = await claim()
    gh.branchHeads.set(`${REPO_ID}/${branch}`, SHA_A)
    await openMergeRequest(deps, rc, { runId, repoId, sourceBranch: branch, title: 'Fix lab report', description: 'Changes the parser.', commit: SHA_A, created: true })
    const [pull] = gh.pulls.get(REPO_ID)!
    expect(pull).toMatchObject({ head: branch, state: 'open' })
    await cancel()
    expect(failures).toEqual([])
    expect(pull!.state).toBe('closed')
    expect(gh.deletedBranches).toEqual([`${REPO_ID}/${branch}`])
    expect((await cleanupEvents()).map((e) => e.type)).toEqual(['work_item.mr_closed', 'work_item.branch_deleted'])
  })

  it('keeps the branch when its head is not the commit Yoda pushed', async () => {
    const runId = await claim()
    gh.branchHeads.set(`${REPO_ID}/${branch}`, SHA_A)
    await openMergeRequest(deps, rc, { runId, repoId, sourceBranch: branch, title: 'Fix lab report', description: 'Changes the parser.', commit: SHA_A, created: true })
    gh.branchHeads.set(`${REPO_ID}/${branch}`, SHA_B)
    await cancel()
    expect(gh.pulls.get(REPO_ID)![0]!.state).toBe('closed')
    expect(gh.deletedBranches).toEqual([])
    expect((await cleanupEvents()).find((e) => e.type === 'work_item.branch_kept')?.payload).toMatchObject({ why: 'moved', found: SHA_B })
  })
})
