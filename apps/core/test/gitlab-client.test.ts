import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GitLabClient, GitLabError } from '../src/gitlab/client.js'
import { markerQuery, workItemMarker } from '../src/gitlab/issue-section.js'
import { startFakeGitLab, type FakeGitLab } from './fake-gitlab.js'

const TOKEN = 'glpat-SECRET-token-123'
let fake: FakeGitLab
let client: GitLabClient

beforeEach(async () => {
  fake = await startFakeGitLab()
  fake.requireToken(TOKEN)
  fake.addProject('group/sub/app', 42)
  client = new GitLabClient({ baseUrl: fake.url, policy: { allowLoopback: true }, token: TOKEN, retryBaseMs: 5, timeoutMs: 300 })
})
afterEach(() => fake.stop())

async function caught(p: Promise<unknown>): Promise<GitLabError> {
  try { await p } catch (e) { return e as GitLabError }
  throw new Error('expected rejection')
}

describe('GitLabClient', () => {
  it('gets a project by URL-encoded path', async () => {
    const p = await client.getProject('group/sub/app')
    expect(p).toMatchObject({ id: 42, path_with_namespace: 'group/sub/app', default_branch: 'main' })
    expect(fake.requests[0]!.path).toBe('/api/v4/projects/group%2Fsub%2Fapp')
    expect((await client.currentUser()).username).toBe('yoda-bot')
  })

  it('creates an issue, updates it, notes and imports it', async () => {
    const issue = await client.createIssue(42, { title: 'T', description: 'one' })
    expect(issue.iid).toBe(1)
    await client.updateIssue(42, issue.iid, { description: 'two' })
    await client.addIssueNote(42, issue.iid, 'changed')
    expect((await client.getIssue(42, 1)).description).toBe('two')
    expect(await client.importIssue(42, 1)).toMatchObject({ title: 'T', description: 'two', iid: 1 })
    expect(fake.notes.get('42/1')).toEqual(['changed'])
  })

  it('retries 500 twice then succeeds (3 requests)', async () => {
    fake.failNext(500, 2)
    await client.getProject(42)
    expect(fake.requests).toHaveLength(3)
  })

  it('honors Retry-After on 429', async () => {
    fake.failNext(429, 1, 0)
    await client.getProject(42)
    expect(fake.requests).toHaveLength(2)
  })

  it('does not retry POST on 5xx', async () => {
    fake.failNext(500, 2)
    expect(await caught(client.createIssue(42, { title: 'T', description: '' }))).toMatchObject({ code: 'unavailable', status: 500 })
    expect(fake.requests).toHaveLength(1)
  })

  it('retries POST on 429', async () => {
    fake.failNext(429, 1, 0)
    await client.addIssueNote(42, (await client.createIssue(42, { title: 'T', description: '' })).iid, 'n')
    expect(fake.requests.filter((r) => r.method === 'POST')).toHaveLength(3)
  })

  it('finds an issue by its marker token (GitLab-style word search) and ignores near-misses', async () => {
    const a = '0a1b2c3d-1111-4222-8333-444455556666'
    const b = '0a1b2c3d-1111-4222-8333-444455556667'
    fake.seedIssue(42, { title: 'a', description: `x ${workItemMarker(a)} y` })
    fake.seedIssue(42, { title: 'b', description: workItemMarker(b) })
    const hit = await client.findIssueByMarker(42, markerQuery(a))
    expect(hit).toMatchObject({ iid: 1 })
    expect(fake.requests.at(-1)!.path).toBe('/api/v4/projects/42/issues')
    expect(await client.findIssueByMarker(42, markerQuery('0a1b2c3d-1111-4222-8333-444455556668'))).toBeNull()
  })

  it('falls back to the bot\'s recent issues (old marker format, or search returning nothing)', async () => {
    const id = '0a1b2c3d-1111-4222-8333-444455556666'
    // The pre-token marker has no searchable word; only an issue the bot created counts.
    fake.seedIssue(42, { title: 'by someone else', description: `<!-- yoda:work-item:${id} -->` })
    expect(await client.findIssueByMarker(42, markerQuery(id))).toBeNull()
    fake.seedIssue(42, { title: 'by the bot', description: `<!-- yoda:work-item:${id} -->`, byBot: true })
    expect(await client.findIssueByMarker(42, markerQuery(id))).toMatchObject({ iid: 2 })
  })

  it('gives up after 3 attempts as unavailable', async () => {
    fake.failNext(503, 10)
    const e = await caught(client.getProject(42))
    expect(e).toMatchObject({ code: 'unavailable', status: 503 })
    expect(fake.requests).toHaveLength(3)
  })

  it('maps 401 to forbidden without retry', async () => {
    const bad = new GitLabClient({ baseUrl: fake.url, policy: { allowLoopback: true }, token: 'wrong-token-xyz', retryBaseMs: 5 })
    const e = await caught(bad.getProject(42))
    expect(e).toMatchObject({ code: 'forbidden', status: 401 })
    expect(fake.requests).toHaveLength(1)
  })

  it('maps 404 and 400', async () => {
    expect(await caught(client.getProject('nope/none'))).toMatchObject({ code: 'not_found', status: 404 })
    expect(await caught(client.createIssue(42, { title: '', description: '' }))).toMatchObject({ code: 'bad_request', status: 400 })
  })

  it('times out as unavailable', async () => {
    fake.delayNext(1000, 3)
    const e = await caught(client.getProject(42))
    expect(e).toMatchObject({ code: 'unavailable', status: null })
  })

  it('never leaks the token or URL in errors', async () => {
    const errs: GitLabError[] = []
    fake.failNext(500, 3)
    errs.push(await caught(client.getProject(42)))
    errs.push(await caught(new GitLabClient({ baseUrl: fake.url, policy: { allowLoopback: true }, token: TOKEN, fetch: () => Promise.reject(new Error(`boom ${fake.url}`)), retryBaseMs: 1 }).currentUser()))
    errs.push(await caught(new GitLabClient({ baseUrl: fake.url, policy: { allowLoopback: true }, token: 'other-token-abc' }).getProject(42)))
    fake.delayNext(1000, 3)
    errs.push(await caught(client.currentUser()))
    for (const e of errs) {
      for (const s of [e.message, String(e), JSON.stringify(e), e.stack ?? '']) {
        expect(s).not.toContain(TOKEN)
        expect(s).not.toContain('other-token-abc')
        expect(s).not.toContain(fake.url)
      }
    }
    expect(fake.requests.some((r) => JSON.stringify(r).includes(TOKEN))).toBe(false)
  })

  describe('outbound rules (the same safeFetch rules as the settings test)', () => {
    it('refuses loopback unless the policy allows it, without connecting or retrying', async () => {
      const strict = new GitLabClient({ baseUrl: fake.url, policy: {}, token: TOKEN, retryBaseMs: 1 })
      const e = await caught(strict.getProject(42))
      expect(e).toMatchObject({ code: 'unavailable', status: null })
      expect(e.message).toContain('blocked_address')
      expect(e.message).not.toContain(fake.url)
      expect(fake.requests).toHaveLength(0)
    })

    it('refuses cloud metadata and blocked addresses (core, compose services)', async () => {
      const metadata = new GitLabClient({ baseUrl: 'http://169.254.169.254', policy: { allowLoopback: true }, token: TOKEN, retryBaseMs: 1 })
      expect((await caught(metadata.currentUser())).message).toContain('blocked_address')
      const named = new GitLabClient({ baseUrl: 'http://metadata.google.internal', policy: { allowLoopback: true }, token: TOKEN, retryBaseMs: 1 })
      expect((await caught(named.currentUser())).message).toContain('blocked_host')
      const own = new GitLabClient({ baseUrl: fake.url, policy: { allowLoopback: true, blockedAddresses: new Set(['127.0.0.1']) }, token: TOKEN, retryBaseMs: 1 })
      expect((await caught(own.getProject(42))).message).toContain('blocked_address')
      expect(fake.requests).toHaveLength(0)
    })

    it('does not follow redirects', async () => {
      fake.failNext(302, 1)
      expect(await caught(client.getProject(42))).toMatchObject({ code: 'bad_request', status: 302 })
      expect(fake.requests).toHaveLength(1)
    })

    it('sends PUT bodies through the guard', async () => {
      const issue = await client.createIssue(42, { title: 'T', description: 'one' })
      await client.updateIssue(42, issue.iid, { description: 'two' })
      expect((await client.getIssue(42, issue.iid)).description).toBe('two')
      expect(fake.requests.map((r) => r.method)).toEqual(['POST', 'PUT', 'GET'])
    })
  })
})

describe('GitLabHost.commitContains (test environments)', () => {
  it('reads repository/merge_base: the commit is contained when it is the merge base (short ids too)', async () => {
    const { GitLabHost } = await import('../src/gitlab/host.js')
    const [a, b, c] = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)]
    fake.commits.set(a, new Set())
    fake.commits.set(b, new Set([a]))
    fake.commits.set(c, new Set())
    const host = new GitLabHost(client)
    const repo = { externalId: 42, path: 'group/sub/app', installationId: null }
    expect(await host.commitContains(repo, a, b)).toBe(true)
    expect(await host.commitContains(repo, a, a)).toBe(true)
    expect(await host.commitContains(repo, b, a)).toBe(false)
    expect((await caught(host.commitContains(repo, a, 'd'.repeat(40)))).code).toBe('not_found')
  })
})
