import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { CodeHostConnection, Repo, RepoSearchResult, SettingsTestResult } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app.js'
import { codeHostAad, ensureLegacyConnection, hostKey, normaliseBaseUrl } from '../src/code-hosts/connections.js'
import { codeHostConnections, mergeRequests, projectRepos, settingsAudit } from '../src/db/schema.js'
import { GitLabClient } from '../src/gitlab/client.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { masterKey, type MasterKeyLoad } from '../src/settings/crypto.js'
import { SettingsStore } from '../src/settings/store.js'
import { startFakeGitLab, type FakeGitLab } from './fake-gitlab.js'
import { resetDb, testDb, testDeps } from './helpers.js'
import { signToken } from './jwt.js'
import { auth, login, type Who } from './support.js'

const KEY: MasterKeyLoad = { status: 'ok', key: masterKey(Buffer.alloc(32, 0x51)) }
const quiet = () => ({ warn: vi.fn(), info: vi.fn() })
const TOKEN_A = 'fake-legacy-token-aaaa'
const TOKEN_B = 'fake-second-token-bbbb'
const TOKEN_C = 'fake-group-token-cccc'
const SECRET_A = 'legacy-webhook-secret-aaaa'
const SECRET_B = 'second-webhook-secret-bbbb'
const SECRET_C = 'group-webhook-secret-cccc'

let app: FastifyInstance
let store: SettingsStore
let fakeA: FakeGitLab
let fakeB: FakeGitLab
let admin: Who
let pm: Who
let projectId: string

async function adminToken(authAgo = 30): Promise<Who> {
  const token = await signToken({ sub: 'sub-boss', preferred_username: 'boss', name: 'boss', groups: ['/it-dev'], auth_time: Math.floor(Date.now() / 1000) - authAgo })
  const me = (await app.inject({ url: '/me', headers: { authorization: `Bearer ${token}` } })).json() as { id: string }
  return { token, id: me.id }
}

const call = (who: Who, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

const hook = (url: string, token: string, payload: unknown) =>
  app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-gitlab-token': token, 'x-gitlab-event-uuid': randomUUID() }, payload: JSON.stringify(payload) })

const mrHook = (project: number, iid: number) => ({
  object_kind: 'merge_request',
  project: { id: project },
  object_attributes: { iid, title: `MR ${iid}`, url: `http://gitlab.example.test/x/-/merge_requests/${iid}`, state: 'opened', source_branch: 'fix', description: '', source_project_id: project },
})

async function boot() {
  fakeA = await startFakeGitLab()
  fakeA.requireToken(TOKEN_A)
  fakeA.addProject('dept/lab-report', 42)
  fakeB = await startFakeGitLab()
  fakeB.requireToken(TOKEN_B)
  fakeB.addProject('team/app', 42)
  fakeB.addProject('team/api', 43)
  store = await SettingsStore.open({ db: await testDb(), env: {}, masterKey: KEY, log: quiet(), channel: `settings_test_${randomUUID().slice(0, 8)}` })
  const deps = await testDeps()
  app = await buildApp({
    ...deps,
    jobs: new InlineJobQueue(),
    config: { ...deps.config, bootstrapAdmins: ['boss'], gitlabUrl: fakeA.url, gitlabToken: TOKEN_A, gitlabWebhookSecret: SECRET_A },
    gitlab: new GitLabClient({ baseUrl: fakeA.url, token: TOKEN_A, policy: { allowLoopback: true }, retryBaseMs: 1 }),
    settings: store,
    outbound: { allowLoopback: true },
  })
  // As server.ts does at boot.
  await ensureLegacyConnection(app.deps)
  admin = await adminToken()
  pm = await login(app, 'pm', { staff: true })
  projectId = ((await call(admin, 'POST', '/projects', { name: 'lab' })).json() as { id: string }).id
  await call(admin, 'PUT', `/projects/${projectId}/members/${pm.id}`, { roles: ['PM'] })
}

const list = async () => (await call(admin, 'GET', '/admin/code-hosts')).json() as CodeHostConnection[]
const create = (body: Record<string, unknown>, who = admin) => call(who, 'POST', '/admin/code-hosts', { type: 'gitlab', credentialType: 'access_token', ...body })
async function addB(extra: Record<string, unknown> = {}): Promise<CodeHostConnection> {
  const res = await create({ name: 'gitlab.com', slug: 'gitlab-com', baseUrl: `${fakeB.url}/`, token: TOKEN_B, webhookSecret: SECRET_B, ...extra })
  expect(res.statusCode).toBe(201)
  return res.json() as CodeHostConnection
}

beforeEach(async () => {
  await resetDb(await testDb())
  await boot()
})
afterEach(async () => {
  await app?.close()
  await fakeA?.stop()
  await fakeB?.stop()
})

describe('urls', () => {
  it('normalises base URLs and groups hosts by origin', () => {
    expect(normaliseBaseUrl('https://GitLab.Example.org/')).toBe('https://gitlab.example.org')
    expect(normaliseBaseUrl('https://gitlab.example.org/gitlab/')).toBe('https://gitlab.example.org/gitlab')
    expect(normaliseBaseUrl('https://user:pw@gitlab.example.org')).toBeNull()
    expect(normaliseBaseUrl('https://gitlab.example.org/?x=1')).toBeNull()
    expect(normaliseBaseUrl('ftp://gitlab.example.org')).toBeNull()
    expect(hostKey('https://gitlab.example.org')).toBe(hostKey('https://gitlab.example.org:443/gitlab'))
    expect(hostKey('https://gitlab.example.org')).not.toBe(hostKey('http://gitlab.example.org'))
  })
})

describe('code host connections', () => {
  it('turns the 1.8.x GitLab into the legacy default connection, once', async () => {
    const [legacy] = await list()
    expect(legacy).toMatchObject({ slug: 'gitlab', legacy: true, isDefault: true, enabled: true, baseUrl: fakeA.url, tokenSet: true, webhookSecretSet: true })
    expect(legacy!.legacyWebhookPath).toBe('/api/gitlab/webhook')
    expect(legacy!.webhookPath).toBe(`/api/webhooks/gitlab/${legacy!.id}`)
    expect(await ensureLegacyConnection(app.deps)).toBe(legacy!.id)
    expect(await list()).toHaveLength(1)
    // A repo linked before 1.9.0 (no connection) is put on it.
    const [row] = await app.deps.db
      .insert(projectRepos)
      .values({ projectId, externalId: 7, pathWithNamespace: 'old/repo', webUrl: `${fakeA.url}/old/repo` })
      .returning()
    await ensureLegacyConnection(app.deps)
    const [after] = await app.deps.db.select().from(projectRepos).where(eq(projectRepos.id, row!.id))
    expect(after!.connectionId).toBe(legacy!.id)
  })

  it('adds a connection with write-only, sealed secrets, audited by fingerprint', async () => {
    expect((await create({ name: 'x', slug: 'x', baseUrl: fakeB.url, token: TOKEN_B, webhookSecret: SECRET_B }, await adminToken(3600))).json()).toEqual({ error: 'reauth_required' })
    expect((await create({ name: 'x', slug: 'x', baseUrl: fakeB.url, token: TOKEN_B, webhookSecret: SECRET_B }, pm)).statusCode).toBe(403)
    const b = await addB()
    expect(b).toMatchObject({ slug: 'gitlab-com', baseUrl: fakeB.url, legacy: false, isDefault: false, tokenSet: true, webhookSecretSet: true, secretUnreadable: false })
    const raw = JSON.stringify(await list())
    expect(raw).not.toContain(TOKEN_B)
    expect(raw).not.toContain(SECRET_B)
    const [row] = await app.deps.db.select().from(codeHostConnections).where(eq(codeHostConnections.id, b.id))
    expect(row!.tokenBlob!.toString('latin1')).not.toContain(TOKEN_B)
    // Bound to its connection and field: the token blob does not open as another connection's.
    expect(store.open(codeHostAad(b.id, 'token'), row!.tokenBlob!, row!.tokenKeyId!)).toBe(TOKEN_B)
    expect(store.open(codeHostAad(randomUUID(), 'token'), row!.tokenBlob!, row!.tokenKeyId!)).toBeNull()
    expect(store.open(codeHostAad(b.id, 'webhook_secret'), row!.tokenBlob!, row!.tokenKeyId!)).toBeNull()
    const audit = await app.deps.db.select().from(settingsAudit).where(eq(settingsAudit.action, 'code_host.created'))
    expect(audit).toHaveLength(1)
    expect(JSON.stringify(audit)).not.toContain(TOKEN_B)
    expect((audit[0]!.newValue as { tokenFp: string }).tokenFp).toMatch(/^[\w-]{20,}$/)
    // Slugs are unique.
    expect((await create({ name: 'y', slug: 'gitlab-com', baseUrl: fakeB.url, token: TOKEN_B, webhookSecret: SECRET_B })).statusCode).toBe(422)
  })

  it('links repos through their own connection and calls each GitLab with its own token', async () => {
    const b = await addB()
    const viaA = await call(pm, 'POST', `/projects/${projectId}/repos`, { path: 'dept/lab-report' })
    expect(viaA.statusCode).toBe(201)
    expect((viaA.json() as Repo).connection).toMatchObject({ slug: 'gitlab', type: 'gitlab' })
    // The same GitLab project id on another GitLab is another repo.
    const viaB = await call(pm, 'POST', `/projects/${projectId}/repos`, { connectionId: b.id, path: 'team/app' })
    expect(viaB.statusCode).toBe(201)
    expect((viaB.json() as Repo).connection).toMatchObject({ id: b.id, slug: 'gitlab-com' })
    // By URL: the host picks the connection.
    const byUrl = await call(pm, 'POST', `/projects/${projectId}/repos`, { url: `${fakeB.url}/team/api/-/tree/main?ref_type=heads#readme` })
    expect(byUrl.statusCode).toBe(201)
    expect(byUrl.json()).toMatchObject({ pathWithNamespace: 'team/api', connection: { id: b.id } })
    expect((await call(pm, 'POST', `/projects/${projectId}/repos`, { url: 'https://unknown.example.org/a/b' })).json()).toEqual({ error: 'no_connection_for_host' })
    // A path never climbs out of the host's repo API.
    expect((await call(pm, 'POST', `/projects/${projectId}/repos`, { connectionId: b.id, path: 'team/../../users/x' })).statusCode).toBe(400)
    // Each fake saw only its own token (requireToken answers 401 otherwise) and its own projects.
    expect(fakeB.requests.some((r) => r.path === '/api/v4/projects/team%2Fapp')).toBe(true)
    expect(fakeA.requests.some((r) => r.path.includes('team'))).toBe(false)
    const repos = (await call(pm, 'GET', `/projects/${projectId}/repos`)).json() as Repo[]
    expect(repos.map((r) => [r.pathWithNamespace, r.connection?.slug])).toEqual([
      ['dept/lab-report', 'gitlab'],
      ['team/api', 'gitlab-com'],
      ['team/app', 'gitlab-com'],
    ])
    expect((await list()).find((c) => c.id === b.id)!.repoCount).toBe(2)
  })

  it('refuses the same project twice on one host, also through a second token', async () => {
    const b = await addB()
    const c = (await create({ name: 'group', slug: 'group', baseUrl: fakeB.url, token: TOKEN_C, webhookSecret: SECRET_C })).json() as CodeHostConnection
    expect(c.host).toBe(b.host)
    expect((await call(pm, 'POST', `/projects/${projectId}/repos`, { connectionId: b.id, path: 'team/app' })).statusCode).toBe(201)
    fakeB.requireToken(TOKEN_C)
    expect((await call(pm, 'POST', `/projects/${projectId}/repos`, { connectionId: c.id, path: 'team/app' })).statusCode).toBe(409)
  })

  it('scopes webhooks to their connection\'s host; a second token on the same host shares them', async () => {
    const b = await addB()
    const c = (await create({ name: 'group', slug: 'group', baseUrl: fakeB.url, token: TOKEN_C, webhookSecret: SECRET_C })).json() as CodeHostConnection
    const legacyId = (await list()).find((x) => x.legacy)!.id
    const repoA = (await call(pm, 'POST', `/projects/${projectId}/repos`, { path: 'dept/lab-report' })).json() as Repo
    const repoB = (await call(pm, 'POST', `/projects/${projectId}/repos`, { connectionId: b.id, path: 'team/app' })).json() as Repo
    const mrs = async () => (await app.deps.db.select().from(mergeRequests)).map((m) => [m.repoId, m.mrIid]).sort()

    // B's webhook, project id 42: B's repo only, never the legacy GitLab's project 42.
    expect((await hook(`/webhooks/gitlab/${b.id}`, SECRET_B, mrHook(42, 1))).statusCode).toBe(200)
    expect(await mrs()).toEqual([[repoB.id, 1]])
    // The 1.8.x URL with the legacy secret: the legacy repo only.
    expect((await hook('/gitlab/webhook', SECRET_A, mrHook(42, 2))).statusCode).toBe(200)
    // The legacy connection also answers on its own new URL.
    expect((await hook(`/webhooks/gitlab/${legacyId}`, SECRET_A, mrHook(42, 3))).statusCode).toBe(200)
    expect(await mrs()).toEqual([[repoA.id, 2], [repoA.id, 3], [repoB.id, 1]].sort())
    // C (same host as B, its own secret) reaches B's repo.
    expect((await hook(`/webhooks/gitlab/${c.id}`, SECRET_C, mrHook(42, 4))).statusCode).toBe(200)
    expect((await mrs()).filter(([r]) => r === repoB.id)).toHaveLength(2)
    const seen = await app.deps.db.select({ id: codeHostConnections.id, at: codeHostConnections.lastWebhookAt }).from(codeHostConnections)
    expect(seen.every((s) => s.at !== null)).toBe(true)

    // Wrong secret, another connection's secret, an unknown or malformed id, a disabled connection: the same 401.
    for (const [url, secret] of [
      [`/webhooks/gitlab/${b.id}`, 'wrong-secret-0000000000'],
      [`/webhooks/gitlab/${b.id}`, SECRET_A],
      [`/webhooks/gitlab/${randomUUID()}`, SECRET_B],
      ['/webhooks/gitlab/not-a-uuid', SECRET_B],
      ['/gitlab/webhook', SECRET_B],
    ] as const) {
      const res = await hook(url, secret, mrHook(42, 9))
      expect(res.statusCode, url).toBe(401)
      expect(res.json()).toEqual({ error: 'unauthorized' })
    }
    const v = (await list()).find((x) => x.id === b.id)!
    expect((await call(admin, 'PATCH', `/admin/code-hosts/${b.id}`, { version: v.version, enabled: false })).statusCode).toBe(200)
    expect((await hook(`/webhooks/gitlab/${b.id}`, SECRET_B, mrHook(42, 10))).statusCode).toBe(401)
    // The first connection disabled: its 1.8.x URL refuses too.
    const legacy = (await list()).find((x) => x.legacy)!
    await call(admin, 'PATCH', `/admin/code-hosts/${legacy.id}`, { version: legacy.version, enabled: false })
    expect((await hook('/gitlab/webhook', SECRET_A, mrHook(42, 11))).statusCode).toBe(401)
  })

  it('searches a connection\'s repos for the link dialog', async () => {
    const b = await addB()
    await call(pm, 'POST', `/projects/${projectId}/repos`, { connectionId: b.id, path: 'team/app' })
    const res = await call(pm, 'GET', `/projects/${projectId}/repo-search?connectionId=${b.id}&search=team`)
    expect(res.statusCode).toBe(200)
    const body = res.json() as RepoSearchResult
    expect(body.items.map((i) => [i.path, i.linked])).toEqual([
      ['team/app', true],
      ['team/api', false],
    ])
    expect(body.more).toBe(false)
    const nurse = await login(app, 'nurse')
    expect((await call(nurse, 'GET', `/projects/${projectId}/repo-search?connectionId=${b.id}`)).statusCode).toBe(403)
  })

  it('tests saved and draft connections; a saved token never goes to a new URL', async () => {
    const b = await addB()
    const ok = (await call(admin, 'POST', '/admin/code-hosts/test', { id: b.id })).json() as SettingsTestResult
    expect(ok.ok).toBe(true)
    expect(ok.checks.map((c) => c.id)).toEqual(['user', 'scopes'])
    const after = (await list()).find((x) => x.id === b.id)!
    expect(after).toMatchObject({ lastTestOk: true, botLogin: 'yoda-bot' })
    const moved = (await call(admin, 'POST', '/admin/code-hosts/test', { id: b.id, baseUrl: fakeA.url })).json() as SettingsTestResult
    expect(moved.ok).toBe(false)
    expect(moved.checks[0]).toMatchObject({ id: 'user', ok: false, code: 'secret_required' })
    expect(fakeA.requests.some((r) => r.path === '/api/v4/user')).toBe(false)
    const draft = (await call(admin, 'POST', '/admin/code-hosts/test', { baseUrl: fakeB.url, token: 'fake-wrong-token' })).json() as SettingsTestResult
    expect(draft.ok).toBe(false)
  })

  it('edits with versions; a new URL clears the token unless one comes with it', async () => {
    const b = await addB()
    const stale = await call(admin, 'PATCH', `/admin/code-hosts/${b.id}`, { version: b.version + 5, name: 'x' })
    expect(stale.statusCode).toBe(409)
    const moved = (await call(admin, 'PATCH', `/admin/code-hosts/${b.id}`, { version: b.version, baseUrl: 'https://gitlab.example.org' })).json() as CodeHostConnection
    expect(moved).toMatchObject({ baseUrl: 'https://gitlab.example.org', tokenSet: false, webhookSecretSet: true, version: b.version + 1 })
    // The legacy connection's URL and secrets are System settings → GitLab.
    const legacy = (await list()).find((x) => x.legacy)!
    expect((await call(admin, 'PATCH', `/admin/code-hosts/${legacy.id}`, { version: legacy.version, token: 'x' })).statusCode).toBe(422)
    expect((await call(admin, 'PATCH', `/admin/code-hosts/${legacy.id}`, { version: legacy.version, name: 'Hospital GitLab' })).json()).toMatchObject({ name: 'Hospital GitLab' })
  })

  it('moves the default, and deletes only unused, non-legacy connections', async () => {
    const b = await addB()
    const legacy = (await list()).find((x) => x.legacy)!
    expect((await call(admin, 'POST', `/admin/code-hosts/${b.id}/default`)).json()).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: b.id, isDefault: true }), expect.objectContaining({ id: legacy.id, isDefault: false })]),
    )
    // A bare path now links through the default (B).
    expect((await call(pm, 'POST', `/projects/${projectId}/repos`, { path: 'team/app' })).json()).toMatchObject({ connection: { id: b.id } })
    expect((await call(admin, 'DELETE', `/admin/code-hosts/${b.id}`)).json()).toEqual({ error: 'connection_in_use', reason: 'repos' })
    expect((await call(admin, 'DELETE', `/admin/code-hosts/${legacy.id}`)).json()).toEqual({ error: 'connection_in_use', reason: 'legacy' })
    const c = (await create({ name: 'spare', slug: 'spare', baseUrl: fakeB.url, token: TOKEN_C, webhookSecret: SECRET_C })).json() as CodeHostConnection
    expect((await call(admin, 'DELETE', `/admin/code-hosts/${c.id}`)).statusCode).toBe(204)
  })
})
