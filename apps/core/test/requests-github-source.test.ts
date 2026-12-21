import { randomUUID } from 'node:crypto'
import type { IssueInboxImported } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { projectRepos, requests } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { masterKey, type MasterKeyLoad } from '../src/settings/crypto.js'
import { SettingsStore } from '../src/settings/store.js'
import { startFakeGitHub, type FakeGitHub } from './fake-github.js'
import { resetDb, testDb } from './helpers.js'
import { signToken } from './jwt.js'
import { makeApp } from './support.js'

/**
 * 1.113.2 (re-review of PR #223, N3 and N2): a GitHub issue imported as work or into the inbox is recorded with source
 * `github`; national IDs in an imported issue are masked. GitHub is a local fake; nothing leaves the machine.
 */
const KEY: MasterKeyLoad = { status: 'ok', key: masterKey(Buffer.alloc(32, 0x63)) }
const PAT = ['ghp', 'sourcetesttoken0001'].join('_')
const REPO_ID = 1_300_000_123
/** A made-up number whose check digit holds. */
const THAI_ID = '1101700203450'

let gh: FakeGitHub
let app: FastifyInstance
let jobs: InlineJobQueue
let auth: { authorization: string }
let projectId: string
let repoId: string

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  gh = await startFakeGitHub()
  gh.tokens.set(PAT, { id: 4242, login: 'yoda-bot-gh' })
  gh.addRepo('acme/app', REPO_ID)
  const settings = await SettingsStore.open({ db, env: {}, masterKey: KEY, log: { warn: vi.fn(), info: vi.fn() }, channel: `settings_test_${randomUUID().slice(0, 8)}` })
  jobs = new InlineJobQueue({ ignore: ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-effect', 'gitlab-mr-reconcile', 'code-mr-health', 'code-checks-refresh', 'request-suggest'] })
  app = await makeApp({ jobs, settings, outbound: { allowLoopback: true }, githubApiUrl: gh.url })
  const token = await signToken({ sub: 'sub-boss', preferred_username: 'boss', name: 'boss', groups: ['/it-dev'], auth_time: Math.floor(Date.now() / 1000) - 30 })
  auth = { authorization: `Bearer ${token}` }
  const meId = ((await app.inject({ url: '/me', headers: auth })).json() as { id: string }).id
  const created = await app.inject({ method: 'POST', url: '/admin/code-hosts', headers: auth, payload: { type: 'github', name: 'GitHub (acme)', slug: 'acme', token: PAT, webhookSecret: 'github-webhook-secret-0123' } })
  expect(created.statusCode, created.body).toBe(201)
  const conn = created.json() as { id: string }
  projectId = ((await app.inject({ method: 'POST', url: '/projects', headers: auth, payload: { name: 'แอป' } })).json() as { id: string }).id
  expect((await app.inject({ method: 'PUT', url: `/projects/${projectId}/members/${meId}`, headers: auth, payload: { roles: ['PM'] } })).statusCode).toBe(200)
  const [repo] = await db
    .insert(projectRepos)
    .values({ projectId, externalId: REPO_ID, pathWithNamespace: 'acme/app', webUrl: 'https://github.example.com/acme/app', defaultBranch: 'main', connectionId: conn.id })
    .returning({ id: projectRepos.id })
  repoId = repo!.id
})

afterEach(async () => {
  await jobs.drain()
  await app.close()
  await gh.stop()
})

describe('GitHub issues: the request source and national IDs', () => {
  it('an issue imported as work records the request as from GitHub (N3)', async () => {
    const issue = gh.addIssue(REPO_ID, { title: 'ปุ่มบันทึกค้าง', body: 'กดแล้วไม่ตอบ', login: 'someone' })
    const res = await app.inject({ method: 'POST', url: `/projects/${projectId}/import-issue`, headers: auth, payload: { repoId, issueIid: issue.number } })
    expect(res.statusCode, res.body).toBe(201)
    const { id } = res.json() as { id: string }
    const [r] = await (await testDb()).select({ source: requests.source }).from(requests).where(eq(requests.workItemId, id))
    expect(r?.source).toBe('github')
  })

  it('issues imported into the inbox are from GitHub, with national IDs masked (N2)', async () => {
    const issue = gh.addIssue(REPO_ID, { title: `ผู้ป่วย ${THAI_ID} เข้าระบบไม่ได้`, body: `เลขบัตร ${THAI_ID.replace(/^(\d)(\d{4})(\d{5})(\d{2})(\d)$/, '$1-$2-$3-$4-$5')}; HN อื่น 1234567890123`, login: 'someone' })
    const res = await app.inject({ method: 'POST', url: `/projects/${projectId}/import-issues-to-inbox`, headers: auth, payload: { repoId, numbers: [issue.number] } })
    expect(res.statusCode, res.body).toBe(200)
    const out = res.json() as IssueInboxImported
    expect(out.results[0]).toMatchObject({ skipped: null, maskedIds: 2 })
    const [r] = await (await testDb()).select({ source: requests.source, title: requests.title, summary: requests.summary }).from(requests).where(eq(requests.id, out.results[0]!.requestId!))
    expect(r?.source).toBe('github')
    expect(`${r?.title} ${r?.summary}`).not.toContain(THAI_ID)
    expect(r?.summary).not.toContain('1-1017-00203-45-0')
    expect(r?.title).toContain('XXXXXXXXXXXXX')
    // Thirteen digits whose check digit fails are not an ID: left as written.
    expect(r?.summary).toContain('1234567890123')
  })
})
