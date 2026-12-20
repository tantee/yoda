import type { InboxRequest, IssueInboxImported, Repo, RepoIssuePage } from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { eq, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { notifications, projects } from '../src/db/schema.js'
import { GitLabClient } from '../src/gitlab/client.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { FakeGitLab, startFakeGitLab } from './fake-gitlab.js'
import { resetDb, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

/**
 * Request triage phase C (1.113.0, D12): open issues of a linked repository imported into the request inbox at once.
 * GitLab is a local fake; nothing leaves the machine.
 */
let app: FastifyInstance
let fake: FakeGitLab
let admin: Who
let pm: Who
let dev: Who
let outsider: Who
let projectId: string
let repo: Repo

const call = (who: Who, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) => app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

beforeEach(async () => {
  await resetDb(await testDb())
  fake = await startFakeGitLab()
  fake.addProject('dept/lab-report', 11)
  const jobs = new InlineJobQueue({ ignore: ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-effect', 'gitlab-mr-reconcile'] })
  app = await makeApp({ jobs, gitlab: new GitLabClient({ baseUrl: fake.url, policy: { allowLoopback: true }, token: 'fake-test-token', retryBaseMs: 1 }) })
  admin = await login(app, 'boss', { staff: true })
  pm = await login(app, 'pm', { staff: true })
  dev = await login(app, 'dev', { staff: true })
  outsider = await login(app, 'outsider', { staff: true })
  projectId = ((await call(admin, 'POST', '/projects', { name: 'ระบบแล็บ' })).json() as { id: string }).id
  await call(admin, 'PUT', `/projects/${projectId}/members/${pm.id}`, { roles: ['PM'] })
  await call(admin, 'PUT', `/projects/${projectId}/members/${dev.id}`, { roles: ['DEV'] })
  repo = (await call(pm, 'POST', `/projects/${projectId}/repos`, { path: 'dept/lab-report' })).json() as Repo
})

afterEach(async () => {
  await app?.close()
  await fake?.stop()
})

describe('request triage phase C: issues into the inbox (D12)', () => {
  it('lists open issues with what Yoda has; a member imports several as requests, never twice, never one a work item has', async () => {
    for (let i = 1; i <= 23; i++) fake.seedIssue(11, { title: `ปัญหาที่ ${i}`, description: `รายละเอียด ${i} <!-- yoda:end -->` })
    const first = await call(dev, 'GET', `/projects/${projectId}/repos/${repo.id}/issues`)
    expect(first.statusCode, first.body).toBe(200)
    const page1 = first.json() as RepoIssuePage
    expect(page1.items).toHaveLength(20)
    expect(page1.items[0]).toMatchObject({ number: 23, title: 'ปัญหาที่ 23', imported: null })
    expect(page1.more).toBe(true)
    const page2 = (await call(dev, 'GET', `/projects/${projectId}/repos/${repo.id}/issues?page=2`)).json() as RepoIssuePage
    expect(page2.items.map((i) => i.number)).toEqual([3, 2, 1])
    expect((await call(dev, 'GET', `/projects/${projectId}/repos/${repo.id}/issues?search=${encodeURIComponent('ปัญหาที่ 7')}`)).json()).toMatchObject({ items: [{ number: 7 }] })
    expect((await call(outsider, 'GET', `/projects/${projectId}/repos/${repo.id}/issues`)).statusCode).toBe(404)

    const res = await call(dev, 'POST', `/projects/${projectId}/import-issues-to-inbox`, { repoId: repo.id, numbers: [5, 6, 404] })
    expect(res.statusCode, res.body).toBe(200)
    const out = res.json() as IssueInboxImported
    expect(out.results.map((r) => [r.number, r.skipped])).toEqual([[5, null], [6, null], [404, 'not_found']])
    const req = (await call(pm, 'GET', `/requests/${out.results[0]!.requestId}`)).json() as InboxRequest
    expect(req).toMatchObject({ source: 'gitlab', state: 'new', title: 'ปัญหาที่ 5' })
    expect(req.summary).toContain('/-/issues/5')
    expect(req.summary).not.toContain('yoda:end')
    // The PM is told once for the import.
    const told = await app.deps.db.select({ title: notifications.title }).from(notifications).where(eq(notifications.personId, pm.id))
    expect(told.filter((n) => n.title.includes('รอคัดแยก')).map((n) => n.title)).toEqual(['นำเข้า issue เป็นคำขอ 2 รายการ รอคัดแยก'])
    // Again: already in the inbox.
    const again = (await call(dev, 'POST', `/projects/${projectId}/import-issues-to-inbox`, { repoId: repo.id, numbers: [5] })).json() as IssueInboxImported
    expect(again.results[0]).toMatchObject({ skipped: 'imported', requestNumber: req.number })
    // An issue a work item has is skipped too (the PM imported it as work).
    expect((await call(pm, 'POST', `/projects/${projectId}/import-issue`, { repoId: repo.id, issueIid: 9 })).statusCode).toBe(201)
    expect((await call(dev, 'POST', `/projects/${projectId}/import-issues-to-inbox`, { repoId: repo.id, numbers: [9] })).json()).toMatchObject({ results: [{ number: 9, skipped: 'imported' }] })
    const listed = (await call(dev, 'GET', `/projects/${projectId}/repos/${repo.id}/issues?page=2`)).json() as RepoIssuePage
    expect(listed.items.length).toBe(3)
    const p1 = (await call(dev, 'GET', `/projects/${projectId}/repos/${repo.id}/issues`)).json() as RepoIssuePage
    expect(p1.items.find((i) => i.number === 5)?.imported).toMatchObject({ requestNumber: req.number })
    expect(p1.items.find((i) => i.number === 9)?.imported?.workItemId).toBeTruthy()
  })

  // Security review PR #223 L4.
  it('is rate limited per person, and the "never twice" index is unique', async () => {
    fake.seedIssue(11, { title: 'หนึ่ง', description: '' })
    const codes: number[] = []
    for (let i = 0; i < 6; i++) codes.push((await call(dev, 'POST', `/projects/${projectId}/import-issues-to-inbox`, { repoId: repo.id, numbers: [1] })).statusCode)
    expect(codes).toEqual([200, 200, 200, 200, 200, 429])
    // Someone else still may.
    expect((await call(pm, 'POST', `/projects/${projectId}/import-issues-to-inbox`, { repoId: repo.id, numbers: [1] })).statusCode).toBe(200)
    const [idx] = await app.deps.db.execute<{ def: string }>(sql`select indexdef as def from pg_indexes where indexname = 'requests_issue_idx'`)
    expect(idx?.def).toMatch(/^CREATE UNIQUE INDEX/)
  })

  it('needs the project to triage requests', async () => {
    fake.seedIssue(11, { title: 'หนึ่ง', description: '' })
    await app.deps.db.update(projects).set({ triage: { enabled: false } }).where(eq(projects.id, projectId))
    expect((await call(dev, 'POST', `/projects/${projectId}/import-issues-to-inbox`, { repoId: repo.id, numbers: [1] })).json()).toMatchObject({ reason: 'triage_off' })
  })
})
