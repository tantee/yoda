import type { Me } from '@yoda/shared'
import { and, asc, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { agentTasks, events, mergeRequests, reviewComments, people, projectMembers, projectRepos, projects, runners, tasks, taskAiDrafts, workItemPhases, workItemRepos, workItems } from '../src/db/schema.js'
import { GitLabClient } from '../src/gitlab/client.js'
import { authenticateHandoff, clearOutside, handBack, issueHandoff, markOutside, outsideView, redeemHandoff } from '../src/handoffs/service.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { claimTask, listAvailableTasks, type RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { runWork } from '../src/work/context.js'
import { acceptTaskAsSystem, advanceWorkItem, assignTask, reopenWorkItem, submitTask } from '../src/work/engine.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { sendToRunner } from '../src/handoffs/to-runner.js'
import { runCode } from '../src/runners/work.js'
import { sendReviewComments } from '../src/work/followups.js'
import { reviewGateHolds } from '../src/coordinator/gate.js'
import { FakeGitLab, startFakeGitLab } from './fake-gitlab.js'
import { addDraftFile, resetDb, testDb, testDeps } from './helpers.js'

// 1.128.1: a task a review sent back can go to a runner in its next round, however the round before was done.

const GL_PROJECT = 42
const SHA = 'a'.repeat(40)
const WHY = 'Rounding is wrong for negative results.'

let fake: FakeGitLab
let deps: AppDeps
let jobs: InlineJobQueue
let pm: Me
let dev: Me
let projectId: string
let itemId: string
let repoId: string
let branch: string

async function person(username: string): Promise<Me> {
  const [p] = await (await testDb()).insert(people).values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true }).returning()
  return meFromPerson(p!)
}

async function runnerOf(who: Me, mode: 'unattended' | 'on-demand' = 'unattended', capabilities = ['code-change', 'agent']): Promise<RunnerCtx> {
  const { hash, prefix } = newRunnerToken()
  const [r] = await (await testDb())
    .insert(runners)
    .values({ name: `${who.username}-${mode}`, kind: 'server', ownerId: who.id, accountType: 'api-key', capabilities, mode, version: '1.128.0', maxConcurrent: 2, tokenHash: hash, tokenPrefix: prefix, createdBy: who.id, lastSeenAt: new Date() })
    .returning()
  return { runner: r!, owner: who }
}

const work = <T>(who: Me, fn: Parameters<typeof runWork<T>>[2]) => runWork(deps, { id: who.id, kind: 'person' }, fn)
const attempts = async (key: string) => (await testDb()).select().from(tasks).where(and(eq(tasks.workItemId, itemId), eq(tasks.templateTaskKey, key))).orderBy(asc(tasks.attempt))
const latest = async (key: string) => (await attempts(key)).at(-1)!
const listed = async (rc: RunnerCtx) => (await listAvailableTasks(deps, rc, { files: true })).map((t) => t.taskId)

/** The merge request a round opened, as the code host's webhook records it. */
async function mergeRequest(sourceBranch = branch, headSha = SHA) {
  await (await testDb()).insert(mergeRequests).values({ repoId, workItemId: itemId, mrIid: 5, url: `${fake.url}/lab/report/-/merge_requests/5`, title: 'Fix lab report', state: 'opened', sourceBranch, targetBranch: 'main', headSha }).onConflictDoNothing()
}

/** Round `n` on a runner: claimed, its merge request opened, the code task accepted. */
async function roundOnRunner(rc: RunnerCtx): Promise<string> {
  const t = await latest('implement')
  await claimTask(deps, rc, t.id)
  await mergeRequest()
  await runWork(deps, { id: null, kind: 'system' }, (ctx) => acceptTaskAsSystem(ctx, t.id, { text: 'Merge request !5', attachmentIds: [] }, { reason: 'runner_result' }))
  return t.id
}

/** A round in the developer's own code agent, handed back with a merge request. */
async function roundOutside(): Promise<string> {
  const t = await latest('implement')
  const view = await outsideView(deps, dev, t.id)
  if (!view.mark) await markOutside(deps, pm, t.id, { mode: 'code_agent', assigneeId: dev.id })
  const issued = await issueHandoff(deps, dev, t.id, 'claude-code')
  const { token } = (await redeemHandoff(deps, issued.code, { ip: null, version: '1.128.0' }))!
  const hc = (await authenticateHandoff(deps, `Bearer ${token}`))!
  fake.pushBranch(GL_PROJECT, branch)
  fake.branchShas.set(branch, SHA)
  fake.stubs.push({ method: 'GET', path: /\/api\/v4\/projects\/42\/repository\/branches\//, status: 200, body: { name: branch, commit: { id: SHA } } })
  const out = await handBack(deps, hc, { repos: [{ repoId, branch, headSha: SHA }], summary: 'Rewrote the parser; rounding is half up.', checks: [], confirmFailing: false })
  expect(out.outcome).toBe('submitted')
  return t.id
}

/** The code review asks for changes; returns the code task's next attempt. */
async function rejected(why = WHY) {
  const review = await latest('review-code')
  if (review.assigneeId !== pm.id) await work(pm, (ctx) => assignTask(ctx, pm, review.id, pm.id))
  await work(pm, (ctx) => submitTask(ctx, pm, review.id, { text: why, decision: 'changes', attachmentIds: [] }))
  return latest('implement')
}

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  fake = await startFakeGitLab()
  fake.addProject('lab/report', GL_PROJECT)
  jobs = new InlineJobQueue({ include: [] as never, ignore: ['draft-task', 'task-ai-draft', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-reconcile', 'code-mr-health'] })
  deps = await testDeps({ jobs, gitlab: new GitLabClient({ baseUrl: fake.url, policy: { allowLoopback: true }, token: 'fake-test-token', retryBaseMs: 1 }) })
  pm = await person('pm')
  dev = await person('dev')
  const [p] = await db.insert(projects).values({ name: 'Lab', autonomy: 'auto-assign' }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values([
    { projectId, personId: pm.id, roles: ['PM', 'DEV'] },
    { projectId, personId: dev.id, roles: ['DEV'] },
  ])
  const templateId = (await latestTemplate(db, 'bug-fix'))!.id
  const [w] = await db.insert(workItems).values({ projectId, templateId, title: 'Fix lab report', ownerId: pm.id, requesterId: pm.id, currentStepKey: 'dev' }).returning()
  itemId = w!.id
  await db.insert(tasks).values({ workItemId: itemId, projectId, stepKey: 'dev', attempt: 1, type: 'ai', role: 'DEV', executor: 'ai', state: 'open', templateTaskKey: 'implement' })
  const [repo] = await db.insert(projectRepos).values({ projectId, externalId: GL_PROJECT, pathWithNamespace: 'lab/report', webUrl: `${fake.url}/lab/report`, defaultBranch: 'main' }).returning()
  repoId = repo!.id
  await db.insert(workItemRepos).values({ workItemId: itemId, repoId, issueIid: 7, issueUrl: `${fake.url}/lab/report/-/issues/7` })
  branch = `yoda/${itemId.slice(0, 8)}-fix-lab-report`
})

afterEach(async () => {
  await jobs.drain()
  await fake.stop()
})

describe('the next round', () => {
  it('B: round 1 on a runner, sent back: round 2 starts on an unattended runner, and on demand by id', async () => {
    const rc = await runnerOf(dev)
    await roundOnRunner(rc)
    const next = await rejected()
    expect(next).toMatchObject({ attempt: 2, executor: 'ai', state: 'open', assigneeId: null })
    expect(next.feedback).toContain(WHY)
    expect(await listed(rc)).toEqual([next.id])
    const od = await runnerOf(pm, 'on-demand')
    await expect(claimTask(deps, od, next.id)).resolves.toMatchObject({ run: { taskId: next.id } })
  })

  it('A: round 1 outside, sent back: given back to runners after the code was taken, a runner can take it', async () => {
    const rc = await runnerOf(dev)
    await roundOutside()
    const next = await rejected()
    expect(next).toMatchObject({ attempt: 2, executor: 'human', assigneeId: dev.id })
    // The developer opens it in the code agent again, then changes their mind.
    const issued = await issueHandoff(deps, dev, next.id, 'claude-code')
    await redeemHandoff(deps, issued.code, { ip: null, version: '1.128.0' })
    await clearOutside(deps, dev, next.id)
    expect(await latest('implement')).toMatchObject({ executor: 'ai', assigneeId: null, state: 'open' })
    expect(await listed(rc)).toEqual([next.id])
  })

  it('A: the step redone (a reopen) keeps the choice: never a runner task runners refuse', async () => {
    await roundOutside()
    await work(pm, (ctx) => reopenWorkItem(ctx, pm, itemId, 'intake'))
    const intake = await latest('accept-bug')
    if (intake.assigneeId !== pm.id) await work(pm, (ctx) => assignTask(ctx, pm, intake.id, pm.id))
    await work(pm, (ctx) => submitTask(ctx, pm, intake.id, { text: '', decision: 'approve', attachmentIds: [] }))
    if ((await (await testDb()).select().from(workItems).where(eq(workItems.id, itemId)))[0]!.currentStepKey === 'intake') await work(pm, (ctx) => advanceWorkItem(ctx, pm, itemId))
    expect(await latest('implement')).toMatchObject({ attempt: 2, executor: 'human', assigneeId: dev.id })
  })

  it('A: sent back twice in an auto-assign project, the task waits for the PM: the PM still has the choice', async () => {
    await roundOutside()
    await rejected()
    await roundOutside()
    const third = await rejected()
    expect(third).toMatchObject({ attempt: 3, state: 'proposed' })
    expect(await outsideView(deps, pm, third.id)).toMatchObject({ canMark: true })
  })
})

const offer = async (who: Me, taskId: string) => (await outsideView(deps, who, taskId)).runner
const send = (who: Me, taskId: string, drop?: string[]) => sendToRunner(deps as never, who, taskId, drop)
const refused = (p: Promise<unknown>, reason: string) => expect(p).rejects.toMatchObject({ body: { reason } })
const typesOf = async (taskId: string) => (await (await testDb()).select().from(events).where(eq(events.taskId, taskId)).orderBy(asc(events.seq))).map((e) => e.type)

describe('sending it to a runner', () => {
  it('after a round in a code agent: the choice, the review comments, the same branch; nothing starts by itself', async () => {
    const rc = await runnerOf(dev)
    await roundOutside()
    const next = await rejected()
    expect(await listed(rc)).toEqual([])
    expect(await offer(dev, next.id)).toEqual({ kind: 'do', round: 2, last: 'outside', can: true, blocked: null, waits: [], running: false })
    expect(await outsideView(deps, dev, next.id)).toMatchObject({ canIssue: true })

    // The title changed since: the merge request's branch is still the one the runner continues.
    const db = await testDb()
    await db.update(workItems).set({ title: 'Lab report, rounding' }).where(eq(workItems.id, itemId))
    await send(dev, next.id)
    const now = await latest('implement')
    expect(now).toMatchObject({ id: next.id, attempt: 2, executor: 'ai', assigneeId: null, state: 'open' })
    expect(now.feedback).toContain(WHY)
    expect(await listed(rc)).toEqual([next.id])
    expect((await claimTask(deps, rc, next.id)).run.taskId).toBe(next.id)
    const [item] = await db.select().from(workItems).where(eq(workItems.id, itemId))
    expect(item!.outsideTasks).toEqual({})
    expect((await runCode(db, item!, { taskId: next.id })).branch).toBe(branch)
    // A runner has it: nothing more to offer, and it is not sent twice.
    expect(await offer(dev, next.id)).toBeNull()
    await refused(send(dev, next.id), 'not_for_runner')
  })

  it('while the code agent has it: its access ends and a runner can take the task', async () => {
    const rc = await runnerOf(dev)
    await roundOutside()
    const next = await rejected()
    const issued = await issueHandoff(deps, dev, next.id, 'claude-code')
    const token = (await redeemHandoff(deps, issued.code, { ip: null, version: '1.128.0' }))!.token
    expect((await latest('implement')).state).toBe('in_progress')
    await send(pm, next.id)
    expect(await authenticateHandoff(deps, `Bearer ${token}`)).toBeNull()
    expect(await listed(rc)).toEqual([next.id])
  })

  it('after a person took it over (never marked): the same choice, and the timeline says so', async () => {
    const rc = await runnerOf(dev)
    const first = await latest('implement')
    await work(pm, (ctx) => assignTask(ctx, pm, first.id, dev.id))
    await mergeRequest()
    await work(dev, (ctx) => submitTask(ctx, dev, first.id, { text: 'Done by hand', attachmentIds: [] }))
    const next = await rejected()
    expect(next).toMatchObject({ executor: 'human', assigneeId: dev.id })
    expect(await offer(dev, next.id)).toMatchObject({ last: 'person', can: true })
    await send(dev, next.id)
    expect(await listed(rc)).toEqual([next.id])
    expect(await typesOf(next.id)).toContain('task.unassigned')
  })

  it('a task stuck since before: marked for outside but the AI\'s, or left started with nobody on it', async () => {
    const rc = await runnerOf(dev)
    const db = await testDb()
    const t = await latest('implement')
    await db.update(workItems).set({ outsideTasks: { implement: { mode: 'code_agent', by: pm.id, at: new Date().toISOString(), reason: null, source: 'person', assigneeId: dev.id } } }).where(eq(workItems.id, itemId))
    expect(await listed(rc)).toEqual([])
    expect(await offer(pm, t.id)).toMatchObject({ can: true })
    await send(pm, t.id)
    expect(await listed(rc)).toEqual([t.id])
    await db.update(tasks).set({ state: 'in_progress' }).where(eq(tasks.id, t.id))
    expect(await listed(rc)).toEqual([])
    expect(await offer(pm, t.id)).toMatchObject({ can: true })
    await send(pm, t.id)
    expect(await listed(rc)).toEqual([t.id])
  })

  it('who may: the assignee or a planner; one that waits for the planner, or that runners gave up on, is a planner\'s', async () => {
    const rc = await runnerOf(dev)
    const other = await person('other')
    await (await testDb()).insert(projectMembers).values({ projectId, personId: other.id, roles: ['DEV'] })
    await roundOutside()
    const second = await rejected()
    expect(await offer(other, second.id)).toMatchObject({ can: false, blocked: 'not_yours' })
    await expect(send(other, second.id)).rejects.toMatchObject({ statusCode: 403 })
    await roundOutside()
    const third = await rejected()
    expect(third.state).toBe('proposed')
    expect(await offer(dev, third.id)).toMatchObject({ can: false, blocked: 'needs_pm' })
    await refused(send(dev, third.id), 'needs_pm')
    await refused(markOutside(deps, dev, third.id, { mode: 'code_agent' }), 'needs_pm')
    await send(pm, third.id)
    expect(await listed(rc)).toEqual([third.id])

    // The runners gave up on it and the developer took it.
    await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
      const { failAiTask } = await import('../src/work/engine.js')
      await failAiTask(ctx, third.id, 'runner_failed')
    })
    await work(pm, (ctx) => assignTask(ctx, pm, third.id, dev.id))
    expect(await offer(dev, third.id)).toMatchObject({ can: false, blocked: 'attempts' })
    await refused(send(dev, third.id), 'attempts')
    await send(pm, third.id)
    expect(await listed(rc)).toEqual([third.id])
  })

  it('the planner may also give a proposed round to the code agent again: the person proposed gets it', async () => {
    await roundOutside()
    await rejected()
    await roundOutside()
    const third = await rejected()
    await markOutside(deps, pm, third.id, { mode: 'code_agent' })
    expect(await latest('implement')).toMatchObject({ state: 'open', assigneeId: dev.id, executor: 'human' })
  })

  it('says what stops it: no AI, a spent budget, no runner, one by hand', async () => {
    const db = await testDb()
    await roundOutside()
    const next = await rejected()
    expect(await offer(dev, next.id)).toMatchObject({ can: true, waits: [{ code: 'no_runner' }] })
    const od = await runnerOf(dev, 'on-demand')
    expect(await offer(dev, next.id)).toMatchObject({ can: true, waits: [{ code: 'runner_on_demand', runner: 'dev-on-demand' }] })
    await db.update(projects).set({ noAi: true }).where(eq(projects.id, projectId))
    expect(await offer(dev, next.id)).toMatchObject({ can: false, blocked: 'no_ai' })
    await refused(send(dev, next.id), 'no_ai')
    await db.update(projects).set({ noAi: false, aiBudgetUsd: '0' }).where(eq(projects.id, projectId))
    expect(await offer(dev, next.id)).toMatchObject({ can: true, waits: [{ code: 'ai_budget' }] })
    await db.update(projects).set({ aiBudgetUsd: null }).where(eq(projects.id, projectId))
    await send(dev, next.id)
    expect((await claimTask(deps, od, next.id)).run.taskId).toBe(next.id)
  })

  it('files waiting in the person\'s own draft are asked about, never dropped unseen', async () => {
    const db = await testDb()
    await roundOutside()
    const next = await rejected()
    const file = await addDraftFile(db, next.id, dev.id, 'notes.txt')
    await refused(send(dev, next.id), 'draft_changed')
    expect(await latest('implement')).toMatchObject({ executor: 'human', assigneeId: dev.id })
    await send(dev, next.id, [file])
    expect(await latest('implement')).toMatchObject({ executor: 'ai' })
  })

  it('other AI steps too: an agent step gets its runner task again, a drafted one its draft', async () => {
    const rc = await runnerOf(dev)
    const db = await testDb()
    const [inv] = await db.insert(tasks).values({ workItemId: itemId, projectId, stepKey: 'dev', attempt: 2, type: 'ai', role: 'DEV', executor: 'human', state: 'open', assigneeId: dev.id, templateTaskKey: 'investigate', feedback: WHY }).returning()
    const [tests] = await db.insert(tasks).values({ workItemId: itemId, projectId, stepKey: 'dev', attempt: 2, type: 'ai', role: 'QC', executor: 'human', state: 'open', assigneeId: pm.id, templateTaskKey: 'draft-tests' }).returning()
    expect(await offer(dev, inv!.id)).toMatchObject({ kind: 'do', can: true })
    await send(dev, inv!.id)
    const [a] = await db.select().from(agentTasks).where(eq(agentTasks.taskId, inv!.id))
    expect(a).toMatchObject({ state: 'queued', origin: 'workflow' })
    expect(a!.goal).toContain(WHY)
    expect(await offer(pm, tests!.id)).toMatchObject({ kind: 'draft', can: true })
    await send(pm, tests!.id)
    expect(await latest('draft-tests')).toMatchObject({ executor: 'ai', assigneeId: null })
    // Without a runner for agent work the step stays with the person: it is never passed over as skipped.
    await db.update(tasks).set({ executor: 'human', assigneeId: dev.id }).where(eq(tasks.id, inv!.id))
    await db.update(runners).set({ capabilities: ['code-change'] }).where(eq(runners.id, rc.runner.id))
    expect(await offer(dev, inv!.id)).toMatchObject({ can: false, blocked: 'no_agent_runner' })
    await refused(send(dev, inv!.id), 'no_agent_runner')
    expect(await latest('investigate')).toMatchObject({ executor: 'human', assigneeId: dev.id })
  })

  it('a phase a person took over keeps its work until it is given back; a person\'s own task has no such choice', async () => {
    const db = await testDb()
    await roundOutside()
    const next = await rejected()
    const [parent] = await db.insert(workItems).values({ projectId, templateId: (await latestTemplate(db, 'bug-fix'))!.id, title: 'Parent', ownerId: pm.id, currentStepKey: 'dev' }).returning()
    await db.insert(workItemPhases).values({ workItemId: parent!.id, childItemId: itemId, position: 1, title: 'P1', state: 'running', manualAt: new Date() } as never)
    expect(await offer(pm, next.id)).toMatchObject({ can: false, blocked: 'phase_taken_over' })
    const [person_] = await db.insert(tasks).values({ workItemId: itemId, projectId, stepKey: 'dev', attempt: 1, type: 'human', role: 'DEV', executor: 'human', state: 'open', assigneeId: dev.id, templateTaskKey: 'extra' }).returning()
    expect(await offer(dev, person_!.id)).toBeNull()
  })

  it('"send to AI to fix" works on code a person or a code agent made; nothing else starts a runner on it', async () => {
    const rc = await runnerOf(dev)
    await roundOutside()
    const db = await testDb()
    const [mr] = await db.select().from(mergeRequests).where(eq(mergeRequests.workItemId, itemId))
    const [c] = await db.insert(reviewComments).values({ mergeRequestId: mr!.id, workItemId: itemId, externalId: '1', author: 'reviewer', body: 'Use a constant' }).returning()
    const out = await work(dev, (ctx) => sendReviewComments(ctx, dev, itemId, { comments: [{ id: c!.id, version: c!.version }] } as never))
    expect(await latest('implement')).toMatchObject({ id: out.taskId, attempt: 2, executor: 'ai', assigneeId: null })
    expect(await listed(rc)).toEqual([out.taskId])
  })
})

describe('the review of code', () => {
  const online = async (over: Partial<typeof runners.$inferInsert> = {}) => {
    const rc = await runnerOf(dev)
    const poll = { at: new Date().toISOString(), repos: ['lab/report', `${new URL(fake.url).host}/lab/report`], tools: [], write: false, files: true, unanchored: true }
    await (await testDb()).update(runners).set({ lastPoll: poll, ...over }).where(eq(runners.id, rc.runner.id))
    return rc
  }
  async function secondReview() {
    await roundOutside()
    await rejected()
    await roundOutside()
    const review = await latest('review-code')
    expect(review.attempt).toBe(2)
    if (review.assigneeId !== pm.id) await work(pm, (ctx) => assignTask(ctx, pm, review.id, pm.id))
    return latest('review-code')
  }

  it('in its second round a runner can read the merge request again, for whoever reviews', async () => {
    const review = await secondReview()
    // Nothing had read it: no runner was online when the review opened.
    await (await testDb()).delete(taskAiDrafts).where(eq(taskAiDrafts.taskId, review.id))
    expect(await offer(pm, review.id)).toMatchObject({ kind: 'review', can: false, blocked: 'no_runner_online' })
    await refused(send(pm, review.id), 'no_runner_online')
    await online()
    expect(await offer(pm, review.id)).toMatchObject({ kind: 'review', round: 2, can: true, blocked: null })
    await send(pm, review.id)
    expect(await offer(pm, review.id)).toMatchObject({ can: false, running: true })
    const { runTaskAiDraft } = await import('../src/work/ai-draft.js')
    await runTaskAiDraft(deps as never, review.id)
    const [a] = await (await testDb()).select().from(agentTasks).where(eq(agentTasks.taskId, review.id))
    expect(a).toMatchObject({ state: 'queued', presetKey: 'explore', repoIds: [repoId], merges: expect.objectContaining({ required: true }) })
    // The decision is still the person's.
    expect(await latest('review-code')).toMatchObject({ id: review.id, state: 'open', assigneeId: pm.id })
  })

  it('says which limit stops it: the day\'s runs, an old runner, one without the repository, no merge request', async () => {
    const db = await testDb()
    const review = await secondReview()
    await db.delete(taskAiDrafts).where(eq(taskAiDrafts.taskId, review.id))
    const rc = await online({ version: '1.120.0' })
    expect(await offer(pm, review.id)).toMatchObject({ blocked: 'runner_old' })
    await db.update(runners).set({ version: '1.128.0', lastPoll: { ...(rc.runner.lastPoll ?? { at: '', tools: [], write: false, files: true, unanchored: true }), repos: [] } }).where(eq(runners.id, rc.runner.id))
    expect(await offer(pm, review.id)).toMatchObject({ blocked: 'runner_repo' })
    await db.insert(taskAiDrafts).values({ taskId: review.id, state: 'skipped', reason: 'no_helper', runs: 3, day: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date()), requestedAt: new Date() })
    expect(await offer(pm, review.id)).toMatchObject({ blocked: 'review_limit' })
    await db.delete(taskAiDrafts)
    await db.update(mergeRequests).set({ state: 'closed' })
    expect(await offer(pm, review.id)).toMatchObject({ blocked: 'no_mr' })
  })

  it('a phase\'s code handed back from a code agent waits for the independent review as a runner\'s does', async () => {
    const db = await testDb()
    const code = { id: (await latest('implement')).id, state: 'accepted', executor: 'human', templateTaskKey: 'implement' }
    const [parent] = await db.insert(workItems).values({ projectId, templateId: (await latestTemplate(db, 'bug-fix'))!.id, title: 'Parent', ownerId: pm.id, currentStepKey: 'dev' }).returning()
    await db.insert(workItemPhases).values({ workItemId: parent!.id, childItemId: itemId, position: 1, title: 'P1', state: 'running' } as never)
    await db.update(projects).set({ coordinator: { enabled: true } as never }).where(eq(projects.id, projectId))
    const holds = (outsideTasks: object) => runWork(deps, { id: null, kind: 'system' }, (ctx) => reviewGateHolds(ctx, { id: itemId, projectId, parentId: parent!.id, outsideTasks: outsideTasks as never }, code))
    expect(await holds({})).toBe(false)
    expect(await holds({ implement: { mode: 'code_agent' } })).toBe(true)
  })
})
