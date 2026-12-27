import type { DiscussionBrief, Me } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { agentRuns, attachments, discussions, events, taskDrafts, knowledgeEntries, mergeRequests, people, projectMembers, projectRepos, projects, runners, taskHandoffs, tasks, workItemRepos, workItems, workSessions } from '../src/db/schema.js'
import { GitLabClient } from '../src/gitlab/client.js'
import { HANDOFF_PROMPT, handoffBundle } from '../src/handoffs/bundle.js'
import { handoffTools } from '../src/handoffs/mcp.js'
import {
  authenticateHandoff,
  clearOutside,
  handBack,
  handBackText,
  issueHandoff,
  markOutside,
  outsideView,
  redeemHandoff,
  releaseHandoff,
  revokeHandoff,
  revokePersonHandoffs,
  type HandoffCtx,
} from '../src/handoffs/service.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { claimTask, type RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { runWork } from '../src/work/context.js'
import { assignTask } from '../src/work/engine.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { FakeGitLab, startFakeGitLab } from './fake-gitlab.js'
import { handoffLimits } from '../src/routes/handoffs.js'
import { addDraftFile, resetDb, testDb, testDeps } from './helpers.js'

const GL_PROJECT = 42
const NOW = new Date('2026-12-14T03:00:00Z')
const SHA = 'a'.repeat(40)

let fake: FakeGitLab
let deps: AppDeps & { now: () => Date }
let jobs: InlineJobQueue
let clock: Date
let pm: Me
let dev: Me
let other: Me
let projectId: string
let itemId: string
let repoId: string
let implementId: string
let branch: string

async function person(username: string): Promise<Me> {
  const db = await testDb()
  const [p] = await db.insert(people).values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true }).returning()
  return meFromPerson(p!)
}

async function runnerOf(who: Me): Promise<RunnerCtx> {
  const db = await testDb()
  const { hash, prefix } = newRunnerToken()
  const [r] = await db
    .insert(runners)
    .values({ name: `${who.username}-runner`, kind: 'server', ownerId: who.id, accountType: 'api-key', capabilities: ['code-change'], mode: 'unattended', tokenHash: hash, tokenPrefix: prefix, createdBy: who.id })
    .returning()
  return { runner: r!, owner: who }
}

const taskRow = async (id = implementId) => (await (await testDb()).select().from(tasks).where(eq(tasks.id, id)))[0]!
const handoffRow = async (id: string) => (await (await testDb()).select().from(taskHandoffs).where(eq(taskHandoffs.id, id)))[0]!
const eventTypes = async () => (await (await testDb()).select({ type: events.type }).from(events).where(eq(events.workItemId, itemId))).map((e) => e.type)

async function rejects(p: Promise<unknown>, statusCode: number, error: string, reason?: string): Promise<void> {
  await expect(p).rejects.toMatchObject({ statusCode, body: reason ? { error, reason } : { error } })
}

/** PM marks the code task for the developer, the developer issues and redeems: the CLI's context. */
async function started(): Promise<{ hc: HandoffCtx; token: string; handoffId: string }> {
  await markOutside(deps, pm, implementId, { mode: 'code_agent', reason: 'many failed rounds', assigneeId: dev.id })
  const issued = await issueHandoff(deps, dev, implementId, 'claude-code')
  const redeemed = await redeemHandoff(deps, issued.code, { ip: '127.0.0.1', version: '1.85.0' })
  expect(redeemed).not.toBeNull()
  const hc = await authenticateHandoff(deps, `Bearer ${redeemed!.token}`)
  expect(hc).not.toBeNull()
  return { hc: hc!, token: redeemed!.token, handoffId: issued.handoffId }
}

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  fake = await startFakeGitLab()
  fake.addProject('lab/report', GL_PROJECT)
  jobs = new InlineJobQueue({
    onError: (err, name, id) => console.warn(`test job ${name} ${id} failed`, err),
    ignore: ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-reconcile', 'code-mr-health'],
  })
  clock = NOW
  const base = await testDeps({ jobs, gitlab: new GitLabClient({ baseUrl: fake.url, policy: { allowLoopback: true }, token: 'fake-test-token', retryBaseMs: 1 }) })
  deps = { ...base, now: () => clock }
  pm = await person('pm')
  dev = await person('dev')
  other = await person('other')
  const [p] = await db.insert(projects).values({ name: 'Lab', autonomy: 'auto-assign' }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values([
    { projectId, personId: pm.id, roles: ['PM'] },
    { projectId, personId: dev.id, roles: ['DEV'] },
    { projectId, personId: other.id, roles: ['DEV'] },
  ])
  const templateId = (await latestTemplate(db, 'bug-fix'))!.id
  const [w] = await db.insert(workItems).values({ projectId, templateId, title: 'Fix lab report', ownerId: pm.id, requesterId: pm.id, currentStepKey: 'dev' }).returning()
  itemId = w!.id
  const [t] = await db
    .insert(tasks)
    .values({ workItemId: itemId, projectId, stepKey: 'dev', attempt: 1, type: 'ai', role: 'DEV', executor: 'ai', state: 'open', templateTaskKey: 'implement' })
    .returning()
  implementId = t!.id
  const [repo] = await db
    .insert(projectRepos)
    .values({ projectId, externalId: GL_PROJECT, pathWithNamespace: 'lab/report', webUrl: `${fake.url}/lab/report`, defaultBranch: 'main', devProfile: { test: 'pnpm test' } })
    .returning()
  repoId = repo!.id
  await db.insert(workItemRepos).values({ workItemId: itemId, repoId, issueIid: 7, issueUrl: `${fake.url}/lab/report/-/issues/7` })
  branch = `yoda/${itemId.slice(0, 8)}-fix-lab-report`
})

afterEach(async () => {
  await jobs.drain()
  await fake.stop()
})

describe('the mark (ทำนอก Yoda / ทำในโค้ดเอเจนต์)', () => {
  it('1.117.15: a person\u2019s own runner does not start a task while files wait in their draft of it', async () => {
    const db = await testDb()
    await db.update(tasks).set({ executor: 'human', assigneeId: dev.id }).where(eq(tasks.id, implementId))
    const rc = await runnerOf(dev)
    const file = await addDraftFile(db, implementId, dev.id, 'notes.txt')
    await rejects(claimTask(deps, rc, implementId), 409, 'invalid_state', 'draft_changed')
    await db.delete(attachments).where(eq(attachments.id, file))
    expect((await claimTask(deps, rc, implementId)).run.taskId).toBe(implementId)
  })

  it('a PM marks the code task for a developer: a person task, the runner run released, runners refused', async () => {
    const rc = await runnerOf(other)
    const { run } = await claimTask(deps, rc, implementId)
    const view = await markOutside(deps, pm, implementId, { mode: 'code_agent', reason: 'T-HIS needs a strong agent', assigneeId: dev.id })
    expect(view.mark).toMatchObject({ mode: 'code_agent', by: pm.id, assigneeId: dev.id, reason: 'T-HIS needs a strong agent', source: 'person' })
    expect(view.expected).toMatchObject({ kind: 'code', outputs: [{ kind: 'repos', repos: [{ repoId, path: 'lab/report', planned: true }] }] })
    expect(await taskRow()).toMatchObject({ executor: 'human', assigneeId: dev.id })
    const db = await testDb()
    expect((await db.select().from(agentRuns).where(eq(agentRuns.id, run.id)))[0]).toMatchObject({ state: 'released' })
    expect(await eventTypes()).toEqual(expect.arrayContaining(['task.outside_marked', 'task.assigned', 'run.released']))
    // Even the developer's own runner may not take it: it is done outside.
    await rejects(claimTask(deps, await runnerOf(dev), implementId), 409, 'invalid_state', 'done_outside')
    // The developer may issue; the PM may not (not theirs).
    expect((await outsideView(deps, dev, implementId)).canIssue).toBe(true)
    expect((await outsideView(deps, pm, implementId)).canIssue).toBe(false)
  })

  it('a developer picks an unassigned task up for themselves; a non-member cannot', async () => {
    const view = await markOutside(deps, dev, implementId, { mode: 'code_agent' })
    expect(view.mark).toMatchObject({ assigneeId: dev.id, by: dev.id })
    const stranger = await person('stranger')
    await rejects(markOutside(deps, stranger, implementId, { mode: 'code_agent' }), 404, 'not_found')
  })

  it('refuses a code agent for a "do not send to AI" project and for a task that is not a code change', async () => {
    const db = await testDb()
    await db.update(projects).set({ noAi: true }).where(eq(projects.id, projectId))
    await rejects(markOutside(deps, pm, implementId, { mode: 'code_agent', assigneeId: dev.id }), 409, 'invalid_state', 'no_ai')
    // By hand is still fine (a brief for a person only, §14.5).
    await expect(markOutside(deps, pm, implementId, { mode: 'outside', assigneeId: dev.id })).resolves.toMatchObject({ mark: { mode: 'outside' } })
    const [qa] = await db
      .insert(tasks)
      .values({ workItemId: itemId, projectId, stepKey: 'dev', attempt: 1, type: 'ai', role: 'QC', executor: 'ai', state: 'open', templateTaskKey: 'draft-tests' })
      .returning()
    await db.update(projects).set({ noAi: false }).where(eq(projects.id, projectId))
    await rejects(markOutside(deps, pm, qa!.id, { mode: 'code_agent' }), 409, 'invalid_state', 'not_code')
  })

  it('giving it back returns an AI task to the runner queue and revokes the live handoff', async () => {
    const { token, handoffId } = await started()
    await clearOutside(deps, pm, implementId)
    expect(await taskRow()).toMatchObject({ executor: 'ai', assigneeId: null })
    expect(await handoffRow(handoffId)).toMatchObject({ state: 'revoked', revokeReason: 'given_back' })
    expect(await authenticateHandoff(deps, `Bearer ${token}`)).toBeNull()
    expect(await eventTypes()).toEqual(expect.arrayContaining(['task.outside_cleared', 'handoff.revoked']))
  })
})

describe('the handoff code and token', () => {
  it('a code works once, within 15 minutes, and only for the assignee of a marked task', async () => {
    await rejects(issueHandoff(deps, dev, implementId, 'claude-code'), 409, 'invalid_state', 'not_marked')
    await markOutside(deps, pm, implementId, { mode: 'code_agent', assigneeId: dev.id })
    await rejects(issueHandoff(deps, other, implementId, 'codex'), 403, 'forbidden')
    const issued = await issueHandoff(deps, dev, implementId, 'orca')
    expect(issued.code).toMatch(/^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/)
    expect(issued.command).toBe(`yoda-runner take ${issued.code} --url http://localhost:3000/api --agent orca`)
    const db = await testDb()
    const [row] = await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, issued.handoffId))
    // Only hashes are stored.
    expect(row).toMatchObject({ state: 'issued', kind: 'code', channel: 'cli', personId: dev.id, agentKind: 'orca', tokenHash: null })
    expect(JSON.stringify(row)).not.toContain(issued.code.replace('-', ''))
    // Too late.
    clock = new Date(NOW.getTime() + 16 * 60_000)
    expect(await redeemHandoff(deps, issued.code, { ip: null, version: null })).toBeNull()
    clock = NOW
    const again = await issueHandoff(deps, dev, implementId, 'orca')
    expect(again.handoffId).toBe(issued.handoffId)
    const redeemed = await redeemHandoff(deps, again.code.toLowerCase(), { ip: '10.0.0.5', version: '1.85.0' })
    expect(redeemed?.token).toMatch(/^yoda_ht_[A-Za-z0-9_-]{43}$/)
    expect(await redeemHandoff(deps, again.code, { ip: null, version: null })).toBeNull()
    expect(await handoffRow(issued.handoffId)).toMatchObject({ state: 'open', lastIp: '10.0.0.5', cliVersion: '1.85.0' })
    expect(await taskRow()).toMatchObject({ state: 'in_progress' })
    expect(await eventTypes()).toEqual(expect.arrayContaining(['handoff.issued', 'handoff.started']))
  })

  it('the token ends when the task is reassigned, when the idle limit passes, and on revoke', async () => {
    const first = await started()
    await runWork(deps, { id: pm.id, kind: 'person' }, (ctx) => assignTask(ctx, pm, implementId, other.id))
    expect(await authenticateHandoff(deps, `Bearer ${first.token}`)).toBeNull()
    expect(await handoffRow(first.handoffId)).toMatchObject({ state: 'revoked', revokeReason: 'task_unavailable' })

    await runWork(deps, { id: pm.id, kind: 'person' }, (ctx) => assignTask(ctx, pm, implementId, dev.id))
    const issued = await issueHandoff(deps, dev, implementId, 'codex')
    const r = await redeemHandoff(deps, issued.code, { ip: null, version: null })
    clock = new Date(NOW.getTime() + 9 * 3_600_000)
    expect(await authenticateHandoff(deps, `Bearer ${r!.token}`)).toBeNull()
    expect(await handoffRow(issued.handoffId)).toMatchObject({ state: 'expired' })

    clock = new Date(NOW.getTime() + 10 * 3_600_000)
    const third = await issueHandoff(deps, dev, implementId, 'codex')
    const r3 = await redeemHandoff(deps, third.code, { ip: null, version: null })
    await rejects(revokeHandoff(deps, other, third.handoffId), 403, 'forbidden')
    await revokeHandoff(deps, pm, third.handoffId)
    expect(await authenticateHandoff(deps, `Bearer ${r3!.token}`)).toBeNull()
    expect(await handoffRow(third.handoffId)).toMatchObject({ state: 'revoked', revokedBy: pm.id, revokeReason: 'by_planner' })
  })

  it('a runner token or a malformed token is not a handoff token', async () => {
    expect(await authenticateHandoff(deps, `Bearer ${newRunnerToken().token}`)).toBeNull()
    expect(await authenticateHandoff(deps, 'Bearer yoda_ht_short')).toBeNull()
    expect(await authenticateHandoff(deps, undefined)).toBeNull()
  })
})

describe('the bundle and the agent tools', () => {
  it('the bundle carries the instructions, the context pack, the repositories and the expected result', async () => {
    const { hc } = await started()
    const b = await handoffBundle(deps, hc)
    expect(b).toMatchObject({ taskId: implementId, workItemId: itemId, kind: 'code', branch, mcpUrl: 'http://localhost:3000/api/mcp' })
    expect(b.repos).toEqual([expect.objectContaining({ repoId, path: 'lab/report', folder: 'report', planned: true, cloneUrl: `${fake.url}/lab/report.git`, devProfile: { test: 'pnpm test' } })])
    const paths = b.files.map((f) => f.path)
    expect(paths).toEqual(['AGENTS.md', 'CLAUDE.md', '.yoda/CONTEXT.md', '.yoda/ROUNDS.md', '.yoda/REPOS.md', '.yoda/EXPECTED.md', '.yoda/HANDBACK.md'])
    const file = (p: string) => b.files.find((f) => f.path === p)!.content
    expect(file('AGENTS.md')).toContain(`\`${branch}\``)
    expect(file('.yoda/CONTEXT.md')).toContain('Fix lab report')
    expect(file('.yoda/REPOS.md')).toContain('`pnpm test`')
    expect(file('.yoda/EXPECTED.md')).toContain('YODA-NO-CHANGE')
    // No token anywhere in the files.
    expect(JSON.stringify(b)).not.toContain('yoda_ht_')
  })

  it('post_progress, ask_human, write_knowledge (at most 10) and draft_hand_back act on the task as the developer', async () => {
    const { hc, handoffId } = await started()
    const tools = handoffTools(deps, hc)
    await tools.post_progress.run({ note: 'Parser rewritten; tests next.' })
    const q = (await tools.ask_human.run({ question: 'Round half up or half even?', details: 'The lab rounds results.', options: ['half up', { title: 'another way', needsDetail: true }] })) as { discussionId: string }
    expect(q.discussionId).toBeTruthy()
    const [asked] = await (await testDb()).select().from(discussions).where(eq(discussions.id, q.discussionId))
    expect((asked!.brief as DiscussionBrief).options).toEqual([
      { key: 'a', title: 'half up', pros: '', cons: '', by: 'ai' },
      { key: 'b', title: 'another way', pros: '', cons: '', needsDetail: true, by: 'ai' },
    ])
    for (let i = 0; i < 10; i++) await tools.write_knowledge.run({ type: 'fact', title: `Fact ${i}`, body: 'The parser reads HL7 v2.' })
    await rejects(tools.write_knowledge.run({ type: 'fact', title: 'One too many', body: 'x' }), 409, 'invalid_state', 'knowledge_limit')
    await tools.draft_hand_back.run({ summary: 'Rewrote the parser and added tests.', digest: { decided: 'half up', tried: '', open: '' } })
    expect(await handoffRow(handoffId)).toMatchObject({ knowledgeWrites: 10, draft: { summary: 'Rewrote the parser and added tests.' } })
    const got = (await tools.get_handoff.run({})) as { questions: { question: string; state: string }[] }
    expect(got.questions).toEqual([expect.objectContaining({ question: 'Round half up or half even?' })])
    const db = await testDb()
    const progress = await db.select().from(knowledgeEntries).where(and(eq(knowledgeEntries.workItemId, itemId), eq(knowledgeEntries.type, 'progress')))
    expect(progress).toEqual([expect.objectContaining({ body: 'Parser rewritten; tests next.', status: 'draft', createdBy: dev.id })])
    expect(await eventTypes()).toContain('handoff.progress')
    expect(await taskRow()).toMatchObject({ parkedDiscussionId: null })
    // A released handoff's tools stop.
    await releaseHandoff(deps, hc)
    await rejects(tools.post_progress.run({ note: 'late' }), 409, 'invalid_state', 'handoff_closed')
  })
})

describe('hand back', () => {
  const stubBranch = (sha: string | null) => {
    fake.stubs.push({
      method: 'GET',
      path: /\/api\/v4\/projects\/42\/repository\/branches\//,
      status: sha ? 200 : 404,
      body: sha ? { name: branch, commit: { id: sha } } : { message: '404 Branch Not Found' },
    })
  }

  it('checks the pushed head, opens the merge request with the bot, submits the task and ends the token', async () => {
    const { hc, token, handoffId } = await started()
    fake.pushBranch(GL_PROJECT, branch)
    fake.branchShas.set(branch, SHA)
    stubBranch(SHA)
    const out = await handBack(deps, hc, {
      repos: [{ repoId, branch, headSha: SHA }],
      summary: 'Rewrote the lab report parser; rounding is half up as the SA answered.',
      checks: [{ repoId, name: 'test', command: 'pnpm test', exitCode: 0, output: 'ok', sandboxed: false }],
      digest: { decided: 'Round half up.', tried: 'A regex parser first.', open: 'Nothing.' },
      confirmFailing: false,
    })
    expect(out.outcome).toBe('submitted')
    const [mr] = fake.mergeRequests.get(GL_PROJECT)!
    expect(mr).toMatchObject({ source_branch: branch, target_branch: 'main', title: 'Fix lab report' })
    expect(mr!.description).toContain('Closes #7')
    expect(out.mergeRequests).toEqual([{ repoId, path: 'lab/report', url: mr!.web_url, mrIid: mr!.iid }])
    await jobs.drain()
    expect((await taskRow()).state).toBe('accepted')
    expect(await handoffRow(handoffId)).toMatchObject({ state: 'handed_back', repos: [{ repoId, branch, headSha: SHA }], bundle: { summary: expect.stringContaining('half up') } })
    expect(await authenticateHandoff(deps, `Bearer ${token}`)).toBeNull()
    const db = await testDb()
    const [ws] = await db.select().from(workSessions).where(eq(workSessions.workItemId, itemId))
    expect(ws).toMatchObject({ runnerId: null, sessionId: `handoff:${handoffId}`, branch, digest: { decided: 'Round half up.' } })
    const [requested] = await db.select().from(events).where(eq(events.type, 'code.mr_requested'))
    expect(requested).toMatchObject({ actorId: dev.id, actorKind: 'person', payload: expect.objectContaining({ handoffId }) })
    expect((await db.select().from(mergeRequests))[0]).toMatchObject({ workItemId: itemId, sourceBranch: branch })
    expect(await eventTypes()).toContain('handoff.handed_back')
  })

  it('refuses a branch that is not pushed or not at the given head, failing checks without confirmation, and another branch', async () => {
    const { hc } = await started()
    const input = { repos: [{ repoId, branch, headSha: SHA }], summary: 'A summary long enough.', checks: [], confirmFailing: false }
    stubBranch(null)
    await rejects(handBack(deps, hc, input), 409, 'invalid_state', 'branch_not_pushed')
    fake.stubs.length = 0
    stubBranch('b'.repeat(40))
    await rejects(handBack(deps, hc, input), 409, 'invalid_state', 'head_mismatch')
    await rejects(
      handBack(deps, hc, { ...input, checks: [{ name: 'test', command: 'pnpm test', exitCode: 1, output: 'FAIL', sandboxed: false }] }),
      409,
      'invalid_state',
      'checks_failing',
    )
    await rejects(handBack(deps, hc, { ...input, repos: [{ repoId, branch: 'main', headSha: SHA }] }), 422, 'invalid_branch')
    expect(fake.mergeRequests.get(GL_PROJECT) ?? []).toEqual([])
  })
})

describe('security review (1.85.0)', () => {
  async function addTask(o: { type: 'ai' | 'human' | 'review' | 'approval'; role: string; key: string }): Promise<string> {
    const db = await testDb()
    const [t] = await db
      .insert(tasks)
      .values({ workItemId: itemId, projectId, stepKey: 'dev', attempt: 1, type: o.type, role: o.role, executor: o.type === 'ai' ? 'ai' : 'human', state: 'open', templateTaskKey: o.key })
      .returning()
    return t!.id
  }

  it('M1: a member picks up only an unassigned task of their own role, never a review or approval; only planners reassign', async () => {
    const db = await testDb()
    const qc = await person('qc')
    await db.insert(projectMembers).values({ projectId, personId: qc.id, roles: ['QC'] })
    // Not their role.
    await rejects(markOutside(deps, qc, implementId, { mode: 'code_agent' }), 403, 'forbidden')
    expect(await outsideView(deps, qc, implementId)).toMatchObject({ canMark: false, canTake: false })
    // A review of the item: no self-pickup, even with the role (no self-review).
    const review = await addTask({ type: 'review', role: 'DEV', key: 'review-code' })
    await rejects(markOutside(deps, dev, review, { mode: 'outside' }), 403, 'forbidden')
    expect(await outsideView(deps, dev, review)).toMatchObject({ canMark: false })
    // The planner may give it to someone.
    expect((await markOutside(deps, pm, review, { mode: 'outside', assigneeId: other.id })).mark).toMatchObject({ assigneeId: other.id })

    // The assignee cannot hand the task to someone else.
    await markOutside(deps, dev, implementId, { mode: 'code_agent' })
    await rejects(markOutside(deps, dev, implementId, { mode: 'code_agent', assigneeId: other.id }), 403, 'forbidden')
    expect((await taskRow()).assigneeId).toBe(dev.id)
    // A planner reassigning drops the previous person's unsent draft.
    await db.insert(taskDrafts).values({ taskId: implementId, personId: dev.id, text: 'half done' })
    await markOutside(deps, pm, implementId, { mode: 'code_agent', assigneeId: other.id })
    expect((await taskRow()).assigneeId).toBe(other.id)
    expect(await db.select().from(taskDrafts).where(eq(taskDrafts.taskId, implementId))).toEqual([])
  })

  it('M1: an OWNER task goes only to an independent owner', async () => {
    const db = await testDb()
    const owner = await person('owner')
    await db.insert(projectMembers).values({ projectId, personId: owner.id, roles: ['OWNER'] })
    const approve = await addTask({ type: 'approval', role: 'OWNER', key: 'approve-release' })
    await rejects(markOutside(deps, owner, approve, { mode: 'outside' }), 403, 'forbidden')
    await rejects(markOutside(deps, pm, approve, { mode: 'outside', assigneeId: dev.id }), 403, 'forbidden', 'owner_role_required')
    // The PM drives the item (its owner): not independent.
    await db.update(projectMembers).set({ roles: ['PM', 'OWNER'] }).where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.personId, pm.id)))
    await rejects(markOutside(deps, pm, approve, { mode: 'outside', assigneeId: pm.id }), 403, 'forbidden', 'owner_not_independent')
    expect((await markOutside(deps, pm, approve, { mode: 'outside', assigneeId: owner.id })).mark).toMatchObject({ assigneeId: owner.id })
  })

  it('L5: at most 50 progress notes and 10 questions per handoff', async () => {
    const { hc } = await started()
    const tools = handoffTools(deps, hc)
    for (let i = 0; i < 50; i++) await tools.post_progress.run({ note: `step ${i}` })
    await rejects(tools.post_progress.run({ note: 'one too many' }), 409, 'invalid_state', 'progress_limit')
    for (let i = 0; i < 10; i++) await tools.ask_human.run({ question: `Q${i}?`, details: 'details' })
    await rejects(tools.ask_human.run({ question: 'Q11?', details: 'details' }), 409, 'invalid_state', 'question_limit')
    expect((await eventTypes()).filter((t) => t === 'handoff.asked')).toHaveLength(10)
  })

  it('L9: the token ends when the person is no longer staff; failed codes across addresses are watched (N2: never refused)', async () => {
    const { token, handoffId } = await started()
    const db = await testDb()
    await db.update(people).set({ lastSeenStaff: false }).where(eq(people.id, dev.id))
    expect(await authenticateHandoff(deps, `Bearer ${token}`)).toBeNull()
    expect(await handoffRow(handoffId)).toMatchObject({ state: 'revoked' })

    const limits = handoffLimits()
    for (let i = 0; i < 2000; i++) limits.allFailures.take('all')
    expect(limits.allFailures.check('all').ok).toBe(false)
    expect(limits.allFailuresAlert.take('all').ok).toBe(true)
  })

  it('1.105.0 R1: an account turned off in Admin → People loses its token, and its live handoffs end at once', async () => {
    const { token, handoffId } = await started()
    const db = await testDb()
    // Turned off behind the handoff's back (the flag only): the next use is refused and revokes it.
    await db.update(people).set({ accountDisabledAt: new Date() }).where(eq(people.id, dev.id))
    expect(await authenticateHandoff(deps, `Bearer ${token}`)).toBeNull()
    expect(await handoffRow(handoffId)).toMatchObject({ state: 'revoked' })
    // The disable itself ends every live handoff of the person, without waiting for a use.
    await db.update(people).set({ accountDisabledAt: null }).where(eq(people.id, dev.id))
    const again = await started()
    const ended = await runWork(deps, { id: pm.id, kind: 'person' }, (ctx) => revokePersonHandoffs(ctx, dev.id, 'account_disabled', pm.id))
    expect(ended).toBe(1)
    expect(await handoffRow(again.handoffId)).toMatchObject({ state: 'revoked', revokeReason: 'account_disabled', revokedBy: pm.id })
    expect(await authenticateHandoff(deps, `Bearer ${again.token}`)).toBeNull()
  })

  it('G1: a check the stored dev profile leaves out is named in the bundle and on the task', async () => {
    const db = await testDb()
    await db.update(projectRepos).set({ devProfile: { test: 'pnpm test', lint: 'eslint\t .' } }).where(eq(projectRepos.id, repoId))
    const { hc } = await started()
    const b = await handoffBundle(deps, hc)
    expect(b.repos[0]).toMatchObject({ devProfile: { test: 'pnpm test' }, devProfileLeftOut: ['lint'] })
    expect(JSON.stringify(b.files)).toContain("lint was skipped: the stored command needs a fix on the project's dev profile page")
    fake.pushBranch(GL_PROJECT, branch)
    fake.branchShas.set(branch, SHA)
    fake.stubs.push({ method: 'GET', path: /\/api\/v4\/projects\/42\/repository\/branches\//, status: 200, body: { name: branch, commit: { id: SHA } } })
    await handBack(deps, hc, {
      repos: [{ repoId, branch, headSha: SHA }],
      summary: 'Fixed the parser.',
      checks: [{ repoId, name: 'test', command: 'pnpm test', exitCode: 0, output: 'ok', sandboxed: false }],
      confirmFailing: false,
    })
    // The task's text, or the item's progress entry when the merge request accepted the task first.
    const entries = await db.select({ body: knowledgeEntries.body }).from(knowledgeEntries).where(eq(knowledgeEntries.workItemId, itemId))
    expect(JSON.stringify([await taskRow(), entries])).toContain("lint was skipped (lab/report): the stored command needs a fix on the project's dev profile page")
  })

  it('L1, L4, L7: checks read as reported by the machine, an unverified head is said, and the first prompt is constant', async () => {
    const text = handBackText(
      { repos: [{ repoId, branch, headSha: SHA }], summary: 'Fixed the parser.', checks: [{ repoId, name: 'test', command: 'pnpm test', exitCode: 0, output: '', sandboxed: false }], confirmFailing: true },
      'claude-code',
      '',
      ['lab/report'],
    )
    expect(text).toContain("reported by the developer's machine, not run by Yoda")
    expect(text).toContain('reported pass test')
    expect(text).not.toContain('✅')
    expect(text).toContain('handed back with failing checks, confirmed')
    expect(text).toContain('head not verified on the code host: lab/report')

    const { hc } = await started()
    const b = await handoffBundle(deps, hc)
    expect(b.prompt).toBe(HANDOFF_PROMPT)
    expect(b.prompt).not.toContain('Fix lab report')
  })
})

