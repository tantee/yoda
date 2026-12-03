import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HostError } from '../src/code-hosts/host.js'
import { CORE_PERMISSIONS, CORE_PERMISSIONS_MINIMAL, GitHubClient, githubApiUrl } from '../src/github/client.js'
import { aggregateChecks, GitHubHost } from '../src/github/host.js'
import { startFakeGitHub, type FakeGitHub } from './fake-github.js'

const PAT = 'fake-github-pat-0001'
let fake: FakeGitHub

const patHost = (token = PAT, policy = { allowLoopback: true }) =>
  new GitHubHost(new GitHubClient({ apiUrl: fake.url, auth: { kind: 'token', token }, policy, retryBaseMs: 1 }))
const appHost = () =>
  new GitHubHost(new GitHubClient({ apiUrl: fake.url, auth: { kind: 'app', appId: fake.app.id, privateKey: fake.keys.privateKey }, policy: { allowLoopback: true }, retryBaseMs: 1 }), {
    appSlug: fake.app.slug,
    installations: [77],
  })
const ref = (id: number, path: string, installationId: number | null = null) => ({ externalId: id, path, installationId })

beforeEach(async () => {
  fake = await startFakeGitHub()
  fake.tokens.set(PAT, { id: 4242, login: 'somchai-dev' })
  fake.addRepo('acme/app', 1_300_000_001, { installation: 77 })
  fake.addRepo('acme/api', 1_300_000_002, { installation: 77 })
  fake.addRepo('other/lib', 1_300_000_003)
  fake.installations.set(77, { account: 'acme', type: 'Organization' })
})
afterEach(() => fake.stop())

async function caught(p: Promise<unknown>): Promise<HostError> {
  try {
    await p
  } catch (e) {
    return e as HostError
  }
  throw new Error('expected rejection')
}

describe('GitHub API base', () => {
  it('is api.github.com for github.com, /api/v3 for Enterprise Server', () => {
    expect(githubApiUrl('https://github.com')).toBe('https://api.github.com')
    expect(githubApiUrl('https://github.example.org/')).toBe('https://github.example.org/api/v3')
  })
})

describe('checks aggregation (§4.4)', () => {
  const run = (status: string, conclusion: string | null = null) => ({ status, conclusion })
  it('reads check runs and commit statuses as one pipeline state', () => {
    expect(aggregateChecks([], [])).toBe('none')
    expect(aggregateChecks([run('queued')], [])).toBe('pending')
    expect(aggregateChecks([run('in_progress'), run('completed', 'success')], [])).toBe('running')
    expect(aggregateChecks([run('completed', 'success'), run('completed', 'skipped'), run('completed', 'neutral')], [{ state: 'success' }])).toBe('success')
    expect(aggregateChecks([run('completed', 'success')], [{ state: 'pending' }])).toBe('pending')
    expect(aggregateChecks([run('in_progress'), run('completed', 'failure')], [])).toBe('failed')
    expect(aggregateChecks([run('completed', 'success')], [{ state: 'error' }])).toBe('failed')
    expect(aggregateChecks([run('completed', 'cancelled'), run('completed', 'success')], [])).toBe('canceled')
    expect(aggregateChecks([run('completed', 'timed_out')], [])).toBe('failed')
  })
})

describe('GitHubHost with a personal access token', () => {
  it('reads how production is protected: branch protection and the environment\'s required reviewers (infra D7)', async () => {
    const h = patHost()
    const r = ref(1_300_000_001, 'acme/app')
    const input = { environment: 'production', branch: 'main' }
    expect(await h.productionProtection(r, input)).toEqual({ branchProtected: false, environmentProtected: false, requiredApprovals: 0 })
    fake.branchProtection.set('1300000001/main', { allow_force_pushes: { enabled: true } })
    fake.environmentRules.set('1300000001/production', [{ type: 'wait_timer' }])
    expect(await h.productionProtection(r, input)).toEqual({ branchProtected: false, environmentProtected: true, requiredApprovals: 0 })
    fake.branchProtection.set('1300000001/main', { allow_force_pushes: { enabled: false } })
    fake.environmentRules.set('1300000001/production', [{ type: 'required_reviewers', reviewers: [{ type: 'Team' }] }])
    expect(await h.productionProtection(r, input)).toEqual({ branchProtected: true, environmentProtected: true, requiredApprovals: 1 })
  })

  it('reads the user, repos, and searches the repos it can see', async () => {
    const h = patHost()
    expect(await h.whoami()).toEqual({ id: 4242, login: 'somchai-dev' })
    expect(await h.getRepo('acme/app')).toMatchObject({ externalId: 1_300_000_001, path: 'acme/app', defaultBranch: 'main', installationId: null })
    expect(await h.getRepo(1_300_000_003)).toMatchObject({ path: 'other/lib' })
    const found = await h.searchRepos({ search: 'acme', page: 1 })
    expect(found.items.map((r) => r.path).sort()).toEqual(['acme/api', 'acme/app'])
    expect(fake.requests.every((r) => r.auth === PAT.slice(0, 12))).toBe(true)
  })

  it('creates, reads, updates and comments on issues; a pull request number is not an issue', async () => {
    const h = patHost()
    const r = ref(1_300_000_001, 'acme/app')
    const i = await h.createIssue(r, { title: 'Lab report', body: 'one <!-- yoda:wi:abc -->' })
    expect(i).toMatchObject({ number: 1, title: 'Lab report' })
    await h.updateIssueBody(r, i.number, 'two <!-- yoda:wi:abc -->')
    await h.addIssueComment(r, i.number, 'changed')
    expect((await h.getIssue(r, i.number)).body).toContain('two')
    expect(fake.comments.get('1300000001/1')).toEqual(['changed'])
    expect(await h.findIssueByMarker(r, { search: 'abc', contains: 'yoda:wi:abc' })).toMatchObject({ number: 1 })
    expect(await h.findIssueByMarker(r, { search: 'zzz', contains: 'yoda:wi:zzz' })).toBeNull()
    fake.addIssue(1_300_000_001, { title: 'A PR', body: '', login: 'x', pull: true })
    expect(await caught(h.getIssue(r, 2))).toMatchObject({ code: 'not_found' })
  })

  it('opens a pull request once per branch and finds the ones an issue is referenced from', async () => {
    const h = patHost()
    const r = ref(1_300_000_001, 'acme/app')
    const input = { sourceBranch: 'yoda/abcd1234-fix', targetBranch: 'main', title: 'Fix', body: 'Closes #1' }
    const a = await h.openChangeRequest(r, input)
    const b = await h.openChangeRequest(r, input)
    expect(b).toEqual(a)
    expect(a).toMatchObject({ number: 1, state: 'opened' })
    fake.timeline.set('1300000001/5', [
      { event: 'cross-referenced', source: { issue: { number: a.number, pull_request: {}, repository: { id: 1_300_000_001 } } } },
      { event: 'cross-referenced', source: { issue: { number: 9, pull_request: {}, repository: { id: 1_300_000_009 } } } },
      { event: 'labeled' },
    ])
    fake.addIssue(1_300_000_001, { number: 5, title: 'x', body: '', login: 'somchai-dev' })
    const related = await h.relatedChangeRequests(r, 5)
    expect(related).toEqual([expect.objectContaining({ number: a.number, sourceBranch: 'yoda/abcd1234-fix', repoExternalId: 1_300_000_001, sourceRepoExternalId: 1_300_000_001, state: 'opened' })])
    fake.pulls.get(1_300_000_001)![0]!.merged = true
    fake.pulls.get(1_300_000_001)![0]!.state = 'closed'
    expect((await h.getChangeRequest(r, a.number)).state).toBe('merged')
  })

  it('reads checks and environments with their last successful deployment', async () => {
    const h = patHost()
    const r = ref(1_300_000_001, 'acme/app')
    fake.checkRuns.set('f'.repeat(40), [{ status: 'completed', conclusion: 'success' }])
    fake.statuses.set('f'.repeat(40), [{ state: 'failure' }])
    expect(await h.checksStatus(r, 'f'.repeat(40))).toBe('failed')
    fake.environments.set(1_300_000_001, [
      {
        name: 'production',
        deployments: [
          { id: 2, ref: 'main', sha: 'c'.repeat(40), production: true, created_at: '2026-11-30T10:00:00Z', status: 'failure', url: null },
          { id: 1, ref: 'main', sha: 'b'.repeat(40), production: true, created_at: '2026-11-29T10:00:00Z', status: 'success', url: 'https://opd.example.org' },
        ],
      },
      { name: 'review', deployments: [] },
    ])
    const envs = await h.listEnvironments(r)
    expect(envs).toEqual([
      { key: 'production', name: 'production', externalUrl: 'https://opd.example.org', tier: 'production' },
      { key: 'review', name: 'review', externalUrl: null, tier: null },
    ])
    expect(await h.lastDeployment(r, envs![0]!)).toMatchObject({ ref: 'main', sha: 'b'.repeat(40), status: 'success' })
    expect(await h.lastDeployment(r, envs![1]!)).toBeNull()
  })

  it('maps errors without the token or URL, and goes through the outbound rules', async () => {
    const bad = await caught(patHost('wrong-token-000').whoami())
    expect(bad).toMatchObject({ code: 'forbidden', status: 401 })
    const strict = await caught(patHost(PAT, {} as never).whoami())
    expect(strict.message).toContain('blocked_address')
    for (const e of [bad, strict]) {
      expect(e.message).not.toContain(PAT)
      expect(e.message).not.toContain(fake.url)
    }
    fake.failNext = { status: 502, count: 2 }
    expect(await patHost().getRepo('acme/app')).toMatchObject({ path: 'acme/app' })
  })
})

describe('GitHubHost as a GitHub App', () => {
  it('signs a JWT for App endpoints only; core\'s tokens are narrowed to one repo and never carry contents: write', async () => {
    const h = appHost()
    // The bot's id is read with an installation token (GitHub refuses the App JWT on /users).
    expect(await h.whoami()).toEqual({ id: fake.app.botId, login: 'yoda-acme[bot]' })
    const repo = await h.getRepo('acme/app')
    expect(repo).toMatchObject({ externalId: 1_300_000_001, installationId: 77 })
    // Not installed there: GitHub's 404.
    expect(await caught(h.getRepo('other/lib'))).toMatchObject({ code: 'not_found' })
    // Finding repos and the bot: metadata only, the installation's repos.
    expect([...fake.issued.values()]).toEqual([{ installation: 77, repositoryIds: null, permissions: { metadata: 'read' } }])
    // A repo call: a token for that one repository with core's permissions (contents read, never write).
    const r = ref(1_300_000_001, 'acme/app', 77)
    await h.createIssue(r, { title: 't', body: 'b' })
    await h.createIssue(r, { title: 't2', body: 'b' })
    const repoTokens = [...fake.issued.values()].filter((t) => t.repositoryIds)
    expect(repoTokens).toEqual([{ installation: 77, repositoryIds: [1_300_000_001], permissions: CORE_PERMISSIONS }])
    expect(repoTokens[0]!.permissions!.contents).toBe('read')
    // That token reaches no other repository of the installation.
    const other = [...fake.issued.entries()].find(([, t]) => t.repositoryIds)![0]
    expect(fake.issued.get(other)!.repositoryIds).not.toContain(1_300_000_002)
    expect((await h.searchRepos({ search: '', page: 1 })).items.map((x) => [x.path, x.installationId]).sort()).toEqual([
      ['acme/api', 77],
      ['acme/app', 77],
    ])
    for (const t of fake.issued.values()) expect(t.permissions?.contents ?? 'none').not.toBe('write')
  })

  it('falls back to issues and pull requests only when core\'s permissions are refused, and otherwise fails closed', async () => {
    fake.refusePermission = 'actions'
    const r = ref(1_300_000_001, 'acme/app', 77)
    await appHost().createIssue(r, { title: 't', body: 'b' })
    expect([...fake.issued.values()]).toEqual([{ installation: 77, repositoryIds: [1_300_000_001], permissions: CORE_PERMISSIONS_MINIMAL }])
    // Refused even then: no token at all, never one without a permissions field.
    fake.refusePermission = 'issues'
    fake.issued.clear()
    expect(await caught(appHost().createIssue(r, { title: 't', body: 'b' }))).toMatchObject({ status: 422 })
    expect(fake.issued.size).toBe(0)
  })

  it('drops a cached installation token GitHub revoked and gets a new one', async () => {
    const h = appHost()
    const r = ref(1_300_000_001, 'acme/app', 77)
    await h.createIssue(r, { title: 'a', body: 'b' })
    // Suspended and unsuspended, or reinstalled: GitHub revokes the tokens it issued.
    fake.issued.clear()
    await h.createIssue(r, { title: 'c', body: 'd' })
    expect(fake.issued.size).toBe(1)
    expect(fake.issues.get(1_300_000_001)!.map((i) => i.title)).toEqual(['a', 'c'])
  })

  it('refuses repo paths that would climb out of /repos/, before calling GitHub', async () => {
    for (const path of ['acme/app/../../users/x', '../acme', 'acme/..', 'a/b/c']) {
      fake.requests.length = 0
      expect(await caught(appHost().getRepo(path)), path).toMatchObject({ code: 'not_found' })
      expect(fake.requests, path).toEqual([])
    }
  })

  it('refuses a repo call without an installation, and a broken key without echoing it', async () => {
    expect(await caught(appHost().getIssue(ref(1_300_000_001, 'acme/app'), 1))).toMatchObject({ code: 'forbidden' })
    const broken = new GitHubHost(new GitHubClient({ apiUrl: fake.url, auth: { kind: 'app', appId: fake.app.id, privateKey: 'not-a-key' }, policy: { allowLoopback: true } }))
    const e = await caught(broken.whoami())
    expect(e.message).not.toContain('not-a-key')
  })
})

describe('commitContains (test environments)', () => {
  it('reads GitHub compare: identical or ahead contains the commit; behind, diverged or unknown does not', async () => {
    const [a, b, c] = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)]
    fake.commits.set(a, new Set())
    fake.commits.set(b, new Set([a]))
    fake.commits.set(c, new Set())
    const host = patHost()
    const repo = ref(1_300_000_001, 'acme/app')
    expect(await host.commitContains(repo, a, a)).toBe(true)
    expect(await host.commitContains(repo, a, b)).toBe(true)
    expect(await host.commitContains(repo, b, a)).toBe(false)
    expect(await host.commitContains(repo, a, c)).toBe(false)
    expect((await caught(host.commitContains(repo, a, 'd'.repeat(40)))).code).toBe('not_found')
  })
})

describe('code search (chat repository tools)', () => {
  it('sends the words as one quoted phrase scoped to the repo, and keeps only hits of that repository', async () => {
    fake.searchItems = [
      { path: 'src/a.ts', repository: { full_name: 'acme/app' }, text_matches: [{ fragment: 'const a = 1' }] },
      { path: 'src/leak.ts', repository: { full_name: 'other/lib' }, text_matches: [{ fragment: 'secret stuff' }] },
      { path: 'src/b.ts', repository: { full_name: 'ACME/App' } },
    ]
    const hits = await patHost().searchCode!(ref(1_300_000_001, 'acme/app'), 'foo repo:other/lib OR "bar"', 10)
    expect(hits.map((h) => h.path)).toEqual(['src/a.ts', 'src/b.ts'])
    expect(fake.searches.at(-1)).toBe('"foo repo:other/lib OR bar" repo:acme/app')
  })
})
