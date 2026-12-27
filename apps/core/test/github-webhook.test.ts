import { createHmac, randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { CodeHostConnection, Repo, SettingsTestResult, Task, WorkItemDetail } from '@yoda/shared'
import { and, eq, ne } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ensureLegacyConnection } from '../src/code-hosts/connections.js'
import { codeHostConnections, codeHostInstallations, deployEnvironments, events, knowledgeEntries, mergeRequests, notifications, reviewComments, workItemRepos } from '../src/db/schema.js'
import { GitLabClient } from '../src/gitlab/client.js'
import { PORTAL_NOTE_MARKER } from '../src/gitlab/issue-section.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { refreshMrHealth, sweepAwaitedMrs } from '../src/streams/health.js'
import { masterKey, type MasterKeyLoad } from '../src/settings/crypto.js'
import { SettingsStore } from '../src/settings/store.js'
import { startFakeGitHub, type FakeGitHub } from './fake-github.js'
import { startFakeGitLab, type FakeGitLab } from './fake-gitlab.js'
import { resetDb, testDb } from './helpers.js'
import { signToken } from './jwt.js'
import { acceptStepAdvance, auth, login, makeApp, type Who } from './support.js'

// Placeholder values only.
const KEY: MasterKeyLoad = { status: 'ok', key: masterKey(Buffer.alloc(32, 0x61)) }
const PAT = 'fake-github-pat-0001'
const GH_SECRET = 'github-webhook-secret-0001'
const GL_SECRET = 'gitlab-webhook-secret-0001'
const REPO_ID = 1_300_000_001

let app: FastifyInstance
let gh: FakeGitHub
let gl: FakeGitLab
let jobs: InlineJobQueue
let failures: string[]
let admin: Who
let pm: Who
let dev: Who
let projectId: string
let conn: CodeHostConnection

const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })
const approve = { text: '', decision: 'approve' }

function sign(body: string, secret = GH_SECRET) {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
}
async function ghHook(event: string, payload: unknown, opts: { secret?: string; id?: string; delivery?: string; type?: string } = {}) {
  const body = JSON.stringify(payload)
  const res = await app.inject({
    method: 'POST',
    url: `/webhooks/github/${opts.id ?? conn.id}`,
    headers: {
      'content-type': opts.type ?? 'application/json',
      'x-github-event': event,
      'x-github-delivery': opts.delivery ?? randomUUID(),
      'x-hub-signature-256': sign(body, opts.secret),
    },
    payload: body,
  })
  await jobs.drain()
  return res
}

const repository = { id: REPO_ID, full_name: 'acme/app', html_url: 'https://github.com/acme/app' }
const pull = (o: { number: number; branch: string; body?: string; state?: 'open' | 'closed'; merged?: boolean; draft?: boolean; sha?: string; headRepo?: number | null }) => ({
  number: o.number,
  html_url: `https://github.com/acme/app/pull/${o.number}`,
  title: `Fix ${o.number}`,
  body: o.body ?? '',
  state: o.state ?? 'open',
  merged: o.merged ?? false,
  merged_at: o.merged ? '2026-12-01T01:00:00Z' : null,
  draft: o.draft ?? false,
  head: { ref: o.branch, sha: o.sha ?? 'a'.repeat(40), repo: o.headRepo === null ? null : { id: o.headRepo ?? REPO_ID } },
  base: { ref: 'main', repo: { id: REPO_ID } },
})

async function setup() {
  gh = await startFakeGitHub()
  gh.tokens.set(PAT, { id: 4242, login: 'yoda-bot-gh' })
  gh.addRepo('acme/app', REPO_ID)
  gl = await startFakeGitLab()
  gl.addProject('dept/lab-report', 11)
  failures = []
  jobs = new InlineJobQueue({
    onError: (err, name, id) => {
      failures.push(`${name} ${id}`)
      console.warn(err)
    },
    ignore: ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief'],
  })
  const store = await SettingsStore.open({ db: await testDb(), env: {}, masterKey: KEY, log: { warn: vi.fn(), info: vi.fn() }, channel: `settings_test_${randomUUID().slice(0, 8)}` })
  app = await makeApp({
    jobs,
    gitlab: new GitLabClient({ baseUrl: gl.url, policy: { allowLoopback: true }, token: 'fake-test-token', retryBaseMs: 1 }),
    settings: store,
    outbound: { allowLoopback: true },
    githubApiUrl: gh.url,
  })
  app.deps.config.gitlabWebhookSecret = GL_SECRET
  app.deps.config.gitlabUrl = gl.url
  await ensureLegacyConnection(app.deps)
  const token = await signToken({ sub: 'sub-boss', preferred_username: 'boss', name: 'boss', groups: ['/it-dev'], auth_time: Math.floor(Date.now() / 1000) - 30 })
  admin = { token, id: ((await app.inject({ url: '/me', headers: { authorization: `Bearer ${token}` } })).json() as { id: string }).id }
  pm = await login(app, 'pm', { staff: true })
  dev = await login(app, 'dev', { staff: true })
  const created = await call(admin, 'POST', '/admin/code-hosts', { type: 'github', name: 'GitHub (acme)', slug: 'acme', token: PAT, webhookSecret: GH_SECRET })
  expect(created.statusCode).toBe(201)
  conn = created.json() as CodeHostConnection
  projectId = ((await call(admin, 'POST', '/projects', { name: 'ระบบแล็บ' })).json() as { id: string }).id
  await call(admin, 'PUT', `/projects/${projectId}/members/${pm.id}`, { roles: ['PM'] })
  await call(admin, 'PUT', `/projects/${projectId}/members/${dev.id}`, { roles: ['DEV', 'QC'] })
}

const detail = async (id: string) => (await call(pm, 'GET', `/work-items/${id}`)).json() as WorkItemDetail
const latest = async (id: string, key: string): Promise<Task | undefined> => (await detail(id)).tasks.filter((t) => t.templateTaskKey === key).at(-1)
async function submit(id: string, key: string, who: Who, result: Record<string, unknown>) {
  const t = (await latest(id, key))!
  if (t.assigneeId !== who.id) expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: who.id })).statusCode).toBe(200)
  expect((await call(who, 'POST', `/tasks/${t.id}/submit`, result)).statusCode).toBe(200)
}
async function itemInDev(): Promise<string> {
  const res = await call(pm, 'POST', `/projects/${projectId}/work-items`, { title: 'แก้รายงานแล็บ', description: 'ผลแล็บไม่แสดง', templateKey: 'bug-fix' })
  const id = (res.json() as { id: string }).id
  await submit(id, 'accept-bug', pm, approve)
  await acceptStepAdvance(app, pm, id)
  await jobs.drain()
  expect((await detail(id)).currentStepKey).toBe('dev')
  return id
}
const accepted = async (workItemId: string, reason: string) =>
  app.deps.db.select().from(events).where(and(eq(events.workItemId, workItemId), eq(events.type, 'task.accepted'), eq(events.reason, reason)))

beforeEach(async () => {
  await resetDb(await testDb())
  await setup()
})
afterEach(async () => {
  await jobs?.drain()
  await app?.close()
  await gh?.stop()
  await gl?.stop()
  expect(failures).toEqual([])
})

describe('GitHub connections', () => {
  it('adds a token connection, tests it, links a repo by URL and syncs the issue to GitHub', async () => {
    expect(conn).toMatchObject({ type: 'github', baseUrl: 'https://github.com', credentialType: 'classic_pat', tokenSet: true, appSlug: null, installations: [] })
    const test = (await call(admin, 'POST', '/admin/code-hosts/test', { id: conn.id })).json() as SettingsTestResult
    expect(test).toMatchObject({ ok: true })
    expect(test.checks[0]).toMatchObject({ id: 'user', ok: true, detail: { username: 'yoda-bot-gh' } })
    const [row] = await app.deps.db.select().from(codeHostConnections).where(eq(codeHostConnections.id, conn.id))
    expect(row).toMatchObject({ botUserId: '4242', botLogin: 'yoda-bot-gh', lastTestOk: true })
    // Only github.com in 1.10.
    expect((await call(admin, 'PATCH', `/admin/code-hosts/${conn.id}`, { version: row!.version, baseUrl: 'https://github.example.org' })).statusCode).toBe(422)

    const linked = await call(pm, 'POST', `/projects/${projectId}/repos`, { url: 'https://github.com/acme/app/tree/main/src' })
    expect(linked.statusCode).toBe(201)
    expect(linked.json()).toMatchObject({ pathWithNamespace: 'acme/app', externalId: REPO_ID, connection: { id: conn.id, type: 'github' } })
    expect((await call(pm, 'POST', `/projects/${projectId}/repos`, { path: 'dept/lab-report' })).statusCode).toBe(201)

    const id = await itemInDev()
    const issues = gh.issues.get(REPO_ID)!
    expect(issues).toHaveLength(1)
    expect(issues[0]!.body).toContain(id)
    const links = await app.deps.db.select().from(workItemRepos).where(eq(workItemRepos.workItemId, id))
    expect(links.map((l) => l.syncStatus).sort()).toEqual(['synced', 'synced'])
  })

  it('verifies the HMAC signature over the raw body; every refusal is the same 401', async () => {
    const legacyId = (await app.deps.db.select().from(codeHostConnections).where(eq(codeHostConnections.legacy, true)))[0]!.id
    expect((await ghHook('ping', { zen: 'x' })).json()).toEqual({ ok: true })
    for (const opts of [{ secret: 'wrong-secret-000000000' }, { id: randomUUID() }, { id: legacyId }, { id: 'not-a-uuid' }]) {
      const res = await ghHook('ping', { zen: 'x' }, opts)
      expect(res.statusCode, JSON.stringify(opts)).toBe(401)
      expect(res.json()).toEqual({ error: 'unauthorized' })
    }
    // A body changed after signing.
    const body = JSON.stringify({ zen: 'x' })
    const tampered = await app.inject({
      method: 'POST',
      url: `/webhooks/github/${conn.id}`,
      headers: { 'content-type': 'application/json', 'x-github-event': 'ping', 'x-github-delivery': randomUUID(), 'x-hub-signature-256': sign(body) },
      payload: body.replace('x', 'y'),
    })
    expect(tampered.statusCode).toBe(401)
    expect((await ghHook('ping', { zen: 'x' }, { type: 'application/x-www-form-urlencoded' })).statusCode).toBe(415)
    const d = randomUUID()
    expect((await ghHook('ping', {}, { delivery: d })).json()).toEqual({ ok: true })
    expect((await ghHook('ping', {}, { delivery: d })).json()).toEqual({ ok: true, duplicate: true })
    const [row] = await app.deps.db.select().from(codeHostConnections).where(eq(codeHostConnections.id, conn.id))
    expect(row!.lastWebhookAt).not.toBeNull()
  })
})

describe('pull requests drive the steps like merge requests', () => {
  beforeEach(async () => {
    expect((await call(pm, 'POST', `/projects/${projectId}/repos`, { url: 'https://github.com/acme/app' })).statusCode).toBe(201)
    expect((await call(pm, 'POST', `/projects/${projectId}/repos`, { path: 'dept/lab-report' })).statusCode).toBe(201)
  })

  it('opened accepts implement; merged on GitHub and GitLab (every repo) approves the review', async () => {
    const id = await itemInDev()
    const ghIssue = gh.issues.get(REPO_ID)![0]!.number
    const branch = `yoda/${id.slice(0, 8)}-fix`
    await ghHook('pull_request', { action: 'opened', repository, pull_request: pull({ number: 7, branch, body: `Closes #${ghIssue}` }) })
    expect((await latest(id, 'implement'))!.state).toBe('accepted')
    expect(await accepted(id, 'mr_opened_in_gitlab')).toHaveLength(1)
    const review = (await latest(id, 'review-code'))!
    await submit(id, 'draft-tests', dev, { text: 'กรณีทดสอบ' })

    // GitHub merged, GitLab not yet: the review waits.
    await ghHook('pull_request', { action: 'closed', repository, pull_request: pull({ number: 7, branch, state: 'closed', merged: true }) })
    expect((await latest(id, 'review-code'))!.state).not.toBe('accepted')
    const res = await app.inject({
      method: 'POST',
      url: '/gitlab/webhook',
      headers: { 'content-type': 'application/json', 'x-gitlab-token': GL_SECRET, 'x-gitlab-event-uuid': randomUUID() },
      payload: JSON.stringify({
        object_kind: 'merge_request',
        project: { id: 11 },
        object_attributes: { iid: 3, title: 'Fix', url: `${gl.url}/dept/lab-report/-/merge_requests/3`, state: 'merged', source_branch: `yoda/${id.slice(0, 8)}-gl`, description: '', source_project_id: 11 },
      }),
    })
    expect(res.statusCode).toBe(200)
    await jobs.drain()
    const approved = (await latest(id, 'review-code'))!
    expect(approved.id).toBe(review.id)
    expect(approved.state).toBe('accepted')
    const mrs = await app.deps.db.select().from(mergeRequests)
    expect(mrs.map((m) => [m.mrIid, m.state, m.headSha]).sort()).toEqual([
      [3, 'merged', null],
      [7, 'merged', 'a'.repeat(40)],
    ])
    expect((await app.deps.db.select().from(events).where(and(eq(events.workItemId, id), eq(events.type, 'code.mr_merged')))).length).toBe(2)
  })

  it('1.128.5: a pull request merged on GitHub is recorded without its webhook, with the same effects', async () => {
    const id = await itemInDev()
    const branch = `yoda/${id.slice(0, 8)}-fix`
    await ghHook('pull_request', { action: 'opened', repository, pull_request: pull({ number: 7, branch }) })
    const [mr] = await app.deps.db.select().from(mergeRequests)
    const onGitHub = gh.addPull(REPO_ID, { number: 7, title: 'Fix 7', body: '', state: 'open', merged: false, draft: false, head: branch, sha: 'a'.repeat(40), headRepo: REPO_ID })
    // The review of its code is a task under way: hourly, so a merge there is found too.
    await app.deps.db.update(mergeRequests).set({ hostAskedAt: new Date(Date.now() - 61 * 60_000) })
    const queued: string[] = []
    await sweepAwaitedMrs({ db: app.deps.db, jobs: { send: async (_n, d) => void queued.push(d.id) } })
    expect(queued).toEqual([mr!.id])
    await refreshMrHealth(app.deps, { id: mr!.id })
    expect((await app.deps.db.select().from(mergeRequests))[0]!.state).toBe('opened')
    Object.assign(onGitHub, { state: 'closed', merged: true, mergeSha: 'e'.repeat(40), mergedAt: new Date().toISOString() })
    await refreshMrHealth(app.deps, { id: mr!.id })
    await jobs.drain()
    const merges = () => app.deps.db.select().from(events).where(and(eq(events.workItemId, id), eq(events.type, 'code.mr_merged')))
    expect((await app.deps.db.select().from(mergeRequests))[0]).toMatchObject({ state: 'merged', mergeCommitSha: 'e'.repeat(40) })
    expect(await merges()).toHaveLength(1)
    await ghHook('pull_request', { action: 'closed', repository, pull_request: pull({ number: 7, branch, state: 'closed', merged: true }) })
    expect(await merges()).toHaveLength(1)
  })

  it('1.128.5: a merge seen late accepts no code review opened after it merged; one opened before it is approved', async () => {
    // The one repository of the item, so its merge alone may approve the review.
    const id = await itemInDev()
    const gitlabRepo = (await app.deps.db.select().from(workItemRepos).where(eq(workItemRepos.workItemId, id)))
    const branch = `yoda/${id.slice(0, 8)}-fix`
    await ghHook('pull_request', { action: 'opened', repository, pull_request: pull({ number: 7, branch }) })
    const [mr] = await app.deps.db.select().from(mergeRequests)
    await app.deps.db.delete(workItemRepos).where(and(eq(workItemRepos.workItemId, id), ne(workItemRepos.repoId, mr!.repoId)))
    expect(gitlabRepo).toHaveLength(2)
    const review = (await latest(id, 'review-code'))!
    const onGitHub = gh.addPull(REPO_ID, { number: 7, title: 'Fix 7', body: '', state: 'closed', merged: true, mergedAt: new Date(Date.now() - 60 * 60_000).toISOString(), draft: false, head: branch, sha: 'a'.repeat(40), headRepo: REPO_ID })
    await refreshMrHealth(app.deps, { id: mr!.id })
    await jobs.drain()
    // Merged an hour before this review existed: recorded, but the review stays for a person.
    expect((await app.deps.db.select().from(mergeRequests))[0]!.state).toBe('merged')
    expect((await latest(id, 'review-code'))!.state).toBe(review.state)
    // The same, merged after the review opened.
    await app.deps.db.delete(events).where(and(eq(events.workItemId, id), eq(events.type, 'code.mr_merged')))
    await app.deps.db.update(mergeRequests).set({ state: 'opened' })
    onGitHub.mergedAt = new Date().toISOString()
    await refreshMrHealth(app.deps, { id: mr!.id })
    await jobs.drain()
    expect((await latest(id, 'review-code'))!.state).toBe('accepted')
  })

  it('never links a pull request from a fork; a draft does not accept the code task until it is ready (1.42)', async () => {
    const id = await itemInDev()
    const branch = `yoda/${id.slice(0, 8)}-fork`
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await ghHook('pull_request', { action: 'opened', repository, pull_request: pull({ number: 8, branch, headRepo: 999 }) })
      await ghHook('pull_request', { action: 'opened', repository, pull_request: pull({ number: 9, branch, headRepo: null }) })
    } finally {
      warn.mockRestore()
    }
    expect(await app.deps.db.select().from(mergeRequests)).toHaveLength(0)
    expect((await app.deps.db.select().from(events).where(eq(events.type, 'code.mr_fork_ignored'))).length).toBe(2)
    expect((await latest(id, 'implement'))!.state).not.toBe('accepted')
    await ghHook('pull_request', { action: 'opened', repository, pull_request: pull({ number: 10, branch: `yoda/${id.slice(0, 8)}-draft`, draft: true }) })
    expect((await app.deps.db.select().from(mergeRequests))[0]).toMatchObject({ mrIid: 10, draft: true, workItemId: id })
    expect((await latest(id, 'implement'))!.state).not.toBe('accepted')
    await ghHook('pull_request', { action: 'ready_for_review', repository, pull_request: pull({ number: 10, branch: `yoda/${id.slice(0, 8)}-draft`, draft: false }) })
    expect((await app.deps.db.select().from(mergeRequests))[0]).toMatchObject({ mrIid: 10, draft: false })
    expect((await latest(id, 'implement'))!.state).toBe('accepted')
  })

  it('aggregates checks on the head commit and notifies the implementer once on failure', async () => {
    const id = await itemInDev()
    const t = (await latest(id, 'implement'))!
    await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: dev.id })
    const sha = 'c'.repeat(40)
    await ghHook('pull_request', { action: 'opened', repository, pull_request: pull({ number: 11, branch: `yoda/${id.slice(0, 8)}-ci`, sha }) })
    gh.checkRuns.set(sha, [{ status: 'in_progress', conclusion: null }])
    await ghHook('check_suite', { repository, check_suite: { head_sha: sha } })
    expect((await app.deps.db.select().from(mergeRequests))[0]!.pipeline).toBe('running')
    gh.checkRuns.set(sha, [{ status: 'completed', conclusion: 'failure' }])
    await ghHook('check_run', { repository, check_run: { head_sha: sha } })
    await ghHook('status', { repository, sha })
    expect((await app.deps.db.select().from(mergeRequests))[0]!.pipeline).toBe('failed')
    expect((await app.deps.db.select().from(events).where(and(eq(events.workItemId, id), eq(events.type, 'code.pipeline')))).length).toBe(1)
    const notes = await app.deps.db.select().from(notifications).where(eq(notifications.personId, dev.id))
    expect(notes.filter((n) => n.kind === 'work_item_stuck')).toHaveLength(1)
    // A check event for a commit no open pull request is on: nothing.
    expect((await ghHook('check_suite', { repository, check_suite: { head_sha: 'd'.repeat(40) } })).json()).toEqual({ ok: true, ignored: true })
  })

  it('records pull request reviews and review comments (D10); a failed check sends the AI code task back with its output', async () => {
    const id = await itemInDev()
    const sha = 'e'.repeat(40)
    const branch = `yoda/${id.slice(0, 8)}-rv`
    // GitHub knows the pull request too (a rework re-reads the open ones).
    gh.pulls.set(REPO_ID, [{ number: 12, title: 'Fix 12', body: '', state: 'open', merged: false, draft: false, head: branch, sha, headRepo: REPO_ID }])
    await ghHook('pull_request', { action: 'opened', repository, pull_request: pull({ number: 12, branch, sha }) })
    expect((await latest(id, 'implement'))!.state).toBe('accepted')
    const user = { id: 7, login: 'somchai-dev' }
    await ghHook('pull_request_review_comment', { action: 'created', repository, pull_request: { number: 12 }, comment: { id: 71, body: 'ใช้ index', path: 'src/a.ts', line: 8, html_url: 'https://github.com/acme/app/pull/12#discussion_r71', user } })
    await ghHook('pull_request_review', { action: 'submitted', repository, pull_request: { number: 12 }, review: { id: 81, body: 'Needs a test for weekends', html_url: 'https://github.com/acme/app/pull/12#pullrequestreview-81', user } })
    await ghHook('pull_request_review', { action: 'submitted', repository, pull_request: { number: 12 }, review: { id: 82, body: '', user } })
    await ghHook('issue_comment', { action: 'created', repository, issue: { number: 12, pull_request: {} }, comment: { id: 91, body: 'Any news?', user } })
    const rows = (await app.deps.db.select().from(reviewComments).where(eq(reviewComments.workItemId, id))).sort((a, b) => a.externalId.localeCompare(b.externalId))
    expect(rows.map((r) => [r.externalId, r.body, r.path, r.line])).toEqual([
      ['71', 'ใช้ index', 'src/a.ts', 8],
      ['comment:91', 'Any news?', null, null],
      ['review:81', 'Needs a test for weekends', null, null],
    ])
    // An edit of the conversation comment updates it and bumps its version (review of #112).
    await ghHook('issue_comment', { action: 'edited', repository, issue: { number: 12, pull_request: {} }, comment: { id: 91, body: 'Any news on the weekend case?', user } })
    const [edited] = await app.deps.db.select().from(reviewComments).where(eq(reviewComments.externalId, 'comment:91'))
    expect(edited).toMatchObject({ body: 'Any news on the weekend case?', version: 2 })
    expect(edited!.editedAt).not.toBeNull()
    // The implement task is the AI's: a failed check sends it back once, with what failed.
    gh.checkRuns.set(sha, [{ status: 'completed', conclusion: 'failure', name: 'unit tests', html_url: 'https://github.com/acme/app/runs/5', output: { title: '2 failed', summary: 'booking.test.ts: weekend' } }])
    await ghHook('check_run', { repository, check_run: { head_sha: sha } })
    const fix = (await latest(id, 'implement'))!
    expect(fix.attempt).toBe(2)
    expect(fix.state).toBe('open')
    expect(fix.feedback).toContain('## unit tests (https://github.com/acme/app/runs/5)')
    expect(fix.feedback).toContain('booking.test.ts: weekend')
    expect((await app.deps.db.select().from(events).where(and(eq(events.workItemId, id), eq(events.type, 'code.auto_fix')))).length).toBe(1)
  })

  it('keeps issue comments as unreviewed, no-AI drafts (the token owner\'s too); ignores the portal\'s and pull request conversations', async () => {
    const id = await itemInDev()
    const issue = gh.issues.get(REPO_ID)![0]!.number
    const comment = (cid: number, body: string, user = { id: 7, login: 'somchai-dev' }, pr = false) => ({
      action: 'created',
      repository,
      issue: { number: issue, ...(pr ? { pull_request: {} } : {}) },
      comment: { id: cid, body, user },
    })
    await ghHook('issue_comment', comment(1, 'ลองใช้ index ใหม่'))
    await ghHook('issue_comment', comment(1, 'ลองใช้ index ใหม่'))
    // A personal access token belongs to a person: their own comments count (the test cached their id). The
    // portal's own comments (its marker) and a pull request's conversation are ignored.
    await call(admin, 'POST', '/admin/code-hosts/test', { id: conn.id })
    await ghHook('issue_comment', comment(2, 'from the token owner', { id: 4242, login: 'yoda-bot-gh' }))
    await ghHook('issue_comment', comment(4, `Updated from the portal\n\n${PORTAL_NOTE_MARKER}`, { id: 4242, login: 'yoda-bot-gh' }))
    await ghHook('issue_comment', comment(3, 'on a PR', undefined, true))
    const entries = await app.deps.db.select().from(knowledgeEntries).where(eq(knowledgeEntries.workItemId, id))
    const fromGitHub = entries.filter((e) => e.sourceKind === 'github').sort((a, b) => a.title.localeCompare(b.title))
    expect(fromGitHub.map((e) => e.title)).toEqual([`GitHub acme/app#${issue}: @somchai-dev`, `GitHub acme/app#${issue}: @yoda-bot-gh`])
    expect(fromGitHub[0]).toMatchObject({ status: 'draft', noAi: true })
    expect((await app.deps.db.select().from(events).where(and(eq(events.workItemId, id), eq(events.type, 'code.note')))).length).toBe(2)
  })

  it('records successful deployments for Yoda Reporter\'s URL mapping; follows a renamed repo', async () => {
    const dep = (state: string, env = 'production') => ({
      repository: { ...repository, full_name: 'acme/app-renamed', html_url: 'https://github.com/acme/app-renamed' },
      deployment_status: { state, environment_url: 'https://opd.example.org', created_at: '2026-12-01T02:00:00Z' },
      deployment: { ref: 'main', sha: 'e'.repeat(40), environment: env, production_environment: true },
    })
    expect((await ghHook('deployment_status', dep('failure'))).json()).toEqual({ ok: true, ignored: true })
    await ghHook('deployment_status', dep('success'))
    const envs = await app.deps.db.select().from(deployEnvironments)
    expect(envs).toEqual([expect.objectContaining({ name: 'production', externalUrl: 'https://opd.example.org', tier: 'production', sha: 'e'.repeat(40) })])
    await ghHook('pull_request', { action: 'opened', repository: { ...repository, full_name: 'acme/app-renamed', html_url: 'https://github.com/acme/app-renamed' }, pull_request: pull({ number: 12, branch: 'feature' }) })
    const repos = (await call(pm, 'GET', `/projects/${projectId}/repos`)).json() as Repo[]
    expect(repos.find((r) => r.externalId === REPO_ID)).toMatchObject({ pathWithNamespace: 'acme/app-renamed', webUrl: 'https://github.com/acme/app-renamed' })
    // A link that is not https (a `javascript:` URL) never becomes a portal link: the event is refused as malformed.
    const bad = await ghHook('pull_request', { action: 'opened', repository: { ...repository, full_name: 'acme/evil', html_url: 'javascript:alert(1)' }, pull_request: pull({ number: 13, branch: 'x' }) })
    expect(bad.json()).toEqual({ ok: true, ignored: true })
    const after = (await call(pm, 'GET', `/projects/${projectId}/repos`)).json() as Repo[]
    expect(after.find((r) => r.externalId === REPO_ID)).toMatchObject({ pathWithNamespace: 'acme/app-renamed', webUrl: 'https://github.com/acme/app-renamed' })
  })
})

describe('GitHub App', () => {
  it('manifest flow: a signed, single-use state; the code is exchanged; installations come by webhook and refresh', async () => {
    const form = (await call(admin, 'POST', '/admin/code-hosts/github/manifest', { name: 'GitHub (acme org)', slug: 'acme-org', appName: 'Yoda acme', owner: { type: 'org', login: 'acme' } })).json() as {
      action: string
      manifest: string
      state: string
    }
    expect(form.action).toMatch(/^https:\/\/github\.com\/organizations\/acme\/settings\/apps\/new\?state=/)
    const manifest = JSON.parse(form.manifest) as { hook_attributes: { url: string }; default_permissions: Record<string, string>; redirect_url: string }
    expect(manifest.hook_attributes.url).toMatch(/\/api\/webhooks\/github\/[0-9a-f-]{36}$/)
    expect(manifest.redirect_url).toMatch(/\/admin\/code-hosts\/github\/callback$/)
    expect(manifest.default_permissions).toMatchObject({ contents: 'write', issues: 'write', pull_requests: 'write', checks: 'read' })
    // GitHub's side of the exchange: the App's id, slug, key and webhook secret.
    gh.conversion = { id: Number(gh.app.id), slug: gh.app.slug, client_id: 'Iv1.placeholder', client_secret: 'dropped', pem: gh.keys.privateKey, webhook_secret: 'app-webhook-secret-0001' }
    // A tampered state, or another admin's, is refused.
    expect((await call(admin, 'POST', '/admin/code-hosts/github/manifest/complete', { code: 'abc123', state: `${form.state}x` })).statusCode).toBe(422)
    const done = await call(admin, 'POST', '/admin/code-hosts/github/manifest/complete', { code: 'abc123', state: form.state })
    expect(done.statusCode).toBe(201)
    const body = done.json() as { connection: CodeHostConnection; installUrl: string }
    expect(body.installUrl).toBe(`https://github.com/apps/${gh.app.slug}/installations/new`)
    expect(body.connection).toMatchObject({ type: 'github', credentialType: 'app', appSlug: gh.app.slug, tokenSet: true, webhookSecretSet: true })
    expect(manifest.hook_attributes.url.endsWith(body.connection.id)).toBe(true)
    expect(JSON.stringify(body)).not.toContain('BEGIN RSA')
    // Single use.
    expect((await call(admin, 'POST', '/admin/code-hosts/github/manifest/complete', { code: 'abc123', state: form.state })).statusCode).toBe(409)

    // The installation webhook, signed with the App's secret.
    gh.installations.set(77, { account: 'acme', type: 'Organization' })
    gh.repos[0]!.installation = 77
    const appConn = body.connection
    const inst = await ghHook('installation', { action: 'created', installation: { id: 77, account: { login: 'acme', type: 'Organization' }, repository_selection: 'selected' } }, { id: appConn.id, secret: 'app-webhook-secret-0001' })
    expect(inst.statusCode).toBe(200)
    expect(await app.deps.db.select().from(codeHostInstallations)).toEqual([expect.objectContaining({ installationId: 77, accountLogin: 'acme' })])
    gh.installations.set(78, { account: 'acme-labs', type: 'Organization' })
    const refreshed = (await call(admin, 'POST', `/admin/code-hosts/${appConn.id}/installations/refresh`)).json() as CodeHostConnection
    expect(refreshed.installations.map((i) => i.accountLogin)).toEqual(['acme', 'acme-labs'])

    // Repos through the App: found with their installation, searched across installations.
    const search = (await call(pm, 'GET', `/projects/${projectId}/repo-search?connectionId=${appConn.id}&search=acme`)).json() as { items: { path: string }[] }
    expect(search.items.map((i) => i.path)).toEqual(['acme/app'])
    const linked = await call(pm, 'POST', `/projects/${projectId}/repos`, { connectionId: appConn.id, path: 'acme/app' })
    expect(linked.statusCode).toBe(201)
    const test = (await call(admin, 'POST', '/admin/code-hosts/test', { id: appConn.id })).json() as SettingsTestResult
    expect(test).toMatchObject({ ok: true })
    expect(test.checks[0]!.detail).toEqual({ username: `${gh.app.slug}[bot]` })
    // The bot's id, read with an installation token, is kept so webhooks skip the App's own comments.
    const [row] = await app.deps.db.select().from(codeHostConnections).where(eq(codeHostConnections.id, appConn.id))
    expect(row).toMatchObject({ botUserId: String(gh.app.botId), botLogin: `${gh.app.slug}[bot]` })

    // Issue sync through the App: the Dev step creates the issue as the App's bot, with a token for that repo only.
    const id = await itemInDev()
    const issues = gh.issues.get(REPO_ID)!
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({ login: `${gh.app.slug}[bot]` })
    expect(issues[0]!.body).toContain(id)
    const repoTokens = [...gh.issued.values()].filter((t) => t.repositoryIds)
    expect(repoTokens.length).toBeGreaterThan(0)
    for (const t of repoTokens) expect(t).toMatchObject({ repositoryIds: [REPO_ID], permissions: expect.objectContaining({ contents: 'read' }) })
  })
})
