import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GitHubClient } from '../src/github/client.js'
import { GitHubHost } from '../src/github/host.js'
import { GitLabClient } from '../src/gitlab/client.js'
import { GitLabHost } from '../src/gitlab/host.js'
import { startFakeGitHub, type FakeGitHub } from './fake-github.js'
import { startFakeGitLab, type FakeGitLab } from './fake-gitlab.js'

// Large projects phase C on the code hosts: branch health, "update from main" (D4), and Yoda's merges, branches and tags
// (D6). GitLab has no "merge the target in" call: a temporary merge request from the target into the item branch.

const TOKEN = ['glpat', 'phasec', 'test', 'token'].join('-')
const PAT = ['ghp', 'phasectesttoken0001'].join('_')

describe('GitLabHost', () => {
  let fake: FakeGitLab
  let host: GitLabHost
  const repo = { externalId: 42, path: 'group/app', installationId: null }
  const mr = (o: Record<string, unknown> = {}) => ({ iid: 5, state: 'opened', target_branch: 'main', source_branch: 'yoda/x', sha: 'abc', has_conflicts: false, detailed_merge_status: 'mergeable', diverged_commits_count: 3, ...o })
  const calls = (method: string, path: string) => fake.requests.filter((r) => r.method === method && r.path === path)

  beforeEach(async () => {
    fake = await startFakeGitLab()
    fake.requireToken(TOKEN)
    fake.addProject('group/app', 42)
    host = new GitLabHost(new GitLabClient({ baseUrl: fake.url, policy: { allowLoopback: true }, token: TOKEN, retryBaseMs: 1, timeoutMs: 500 }))
    host.pollMs = 0
  })
  afterEach(() => fake.stop())

  it('reads the target, the commits behind it and conflicts; "still checking" is not known yet', async () => {
    fake.stubs.push({ method: 'GET', path: '/api/v4/projects/42/merge_requests/5', status: 200, body: mr() })
    expect(await host.changeRequestHealth(repo, 5)).toEqual({ targetBranch: 'main', behindBy: 3, conflicts: false, headSha: 'abc', state: 'opened' })
    fake.stubs[0]!.body = mr({ detailed_merge_status: 'checking' })
    expect((await host.changeRequestHealth(repo, 5)).conflicts).toBeNull()
    fake.stubs[0]!.body = mr({ has_conflicts: true, detailed_merge_status: 'conflict' })
    expect((await host.changeRequestHealth(repo, 5)).conflicts).toBe(true)
  })

  it('updates a branch through a temporary merge request into it, and closes that one on a conflict', async () => {
    fake.stubs.push(
      { method: 'POST', path: '/api/v4/projects/42/merge_requests', status: 201, body: { iid: 90 } },
      { method: 'GET', path: '/api/v4/projects/42/merge_requests/90', status: 200, body: mr({ iid: 90, diverged_commits_count: 0 }) },
      { method: 'PUT', path: '/api/v4/projects/42/merge_requests/90/merge', status: 200, body: { state: 'merged', merge_commit_sha: 'ABC123' } },
      { method: 'PUT', path: '/api/v4/projects/42/merge_requests/90', status: 200, body: {} },
    )
    // 1.108.0: without the head it was made from, the merge commit is not reported as Yoda's.
    expect(await host.updateChangeRequestBranch(repo, 5, { sourceBranch: 'yoda/x', targetBranch: 'main' })).toEqual({ updated: true, conflicts: false, sha: null })
    expect(calls('POST', '/api/v4/projects/42/merge_requests')[0]!.body).toMatchObject({ source_branch: 'main', target_branch: 'yoda/x', remove_source_branch: false })
    expect(calls('PUT', '/api/v4/projects/42/merge_requests/90/merge')[0]!.body).toMatchObject({ should_remove_source_branch: false, squash: false })

    fake.stubs[1]!.body = mr({ iid: 90, has_conflicts: true, detailed_merge_status: 'conflict' })
    expect(await host.updateChangeRequestBranch(repo, 5, { sourceBranch: 'yoda/x', targetBranch: 'main' })).toEqual({ updated: false, conflicts: true })
    expect(calls('PUT', '/api/v4/projects/42/merge_requests/90')[0]!.body).toEqual({ state_event: 'close' })
    expect(calls('PUT', '/api/v4/projects/42/merge_requests/90/merge')).toHaveLength(1)
  })

  it('reports the merge commit only when its first parent is the head the update was made from (1.108.0)', async () => {
    let parents = ['abc', 'f00']
    fake.stubs.push(
      { method: 'GET', path: '/api/v4/projects/42/merge_requests/5', status: 200, body: mr({ sha: 'abc' }) },
      { method: 'POST', path: '/api/v4/projects/42/merge_requests', status: 201, body: { iid: 90 } },
      { method: 'GET', path: '/api/v4/projects/42/merge_requests/90', status: 200, body: mr({ iid: 90, diverged_commits_count: 0 }) },
      { method: 'PUT', path: '/api/v4/projects/42/merge_requests/90/merge', status: 200, body: { state: 'merged', merge_commit_sha: 'M1' } },
      { method: 'GET', path: '/api/v4/projects/42/repository/commits/m1', status: 200, body: () => ({ id: 'm1', parent_ids: parents }) },
    )
    const input = { sourceBranch: 'yoda/x', targetBranch: 'main', headSha: 'ABC' }
    expect(await host.updateChangeRequestBranch(repo, 5, input)).toEqual({ updated: true, conflicts: false, sha: 'm1' })
    // A person pushed in the round trip before the merge: it merged on top of their commit, so it is not Yoda's alone.
    parents = ['person', 'f00']
    expect(await host.updateChangeRequestBranch(repo, 5, input)).toEqual({ updated: true, conflicts: false, sha: null })
  })

  it('with the head it read: nothing opens when the branch moved, and nothing merges when it moves meanwhile', async () => {
    // The item's merge request (!5) is at abc; the temporary one (!90) checks clean.
    let heads = ['abc', 'abc']
    fake.stubs.push(
      { method: 'GET', path: '/api/v4/projects/42/merge_requests/5', status: 200, body: () => mr({ sha: heads.shift() ?? 'abc' }) },
      { method: 'POST', path: '/api/v4/projects/42/merge_requests', status: 201, body: { iid: 90 } },
      { method: 'GET', path: '/api/v4/projects/42/merge_requests/90', status: 200, body: mr({ iid: 90, diverged_commits_count: 0 }) },
      { method: 'PUT', path: '/api/v4/projects/42/merge_requests/90/merge', status: 200, body: { state: 'merged' } },
      { method: 'PUT', path: '/api/v4/projects/42/merge_requests/90', status: 200, body: {} },
    )
    const input = { sourceBranch: 'yoda/x', targetBranch: 'main', headSha: 'ABC' }
    expect(await host.updateChangeRequestBranch(repo, 5, input)).toEqual({ updated: true, conflicts: false, sha: null })
    expect(calls('PUT', '/api/v4/projects/42/merge_requests/90/merge')).toHaveLength(1)
    // Someone pushed before it started: no temporary merge request at all.
    heads = ['def']
    expect(await host.updateChangeRequestBranch(repo, 5, input)).toEqual({ updated: false, conflicts: false, moved: true })
    expect(calls('POST', '/api/v4/projects/42/merge_requests')).toHaveLength(1)
    // Someone pushed while the temporary one was checked: it is closed, never merged.
    heads = ['abc', 'def']
    expect(await host.updateChangeRequestBranch(repo, 5, input)).toEqual({ updated: false, conflicts: false, moved: true })
    expect(calls('POST', '/api/v4/projects/42/merge_requests')).toHaveLength(2)
    expect(calls('PUT', '/api/v4/projects/42/merge_requests/90/merge')).toHaveLength(1)
    expect(calls('PUT', '/api/v4/projects/42/merge_requests/90').map((c) => c.body)).toEqual([{ state_event: 'close' }])
  })

  it('merges at the head it was shown, creates branches (an existing one counts), tags and releases', async () => {
    fake.stubs.push(
      { method: 'PUT', path: '/api/v4/projects/42/merge_requests/5/merge', status: 200, body: { state: 'merged', merge_commit_sha: 'm1' } },
      { method: 'POST', path: '/api/v4/projects/42/repository/branches', status: 400, body: { message: 'Branch already exists' } },
      { method: 'GET', path: '/api/v4/projects/42/repository/branches/stream%2Fbilling', status: 200, body: { name: 'stream/billing' } },
      { method: 'POST', path: '/api/v4/projects/42/repository/tags', status: 201, body: { name: 'v1.2.0', commit: { id: 't1' } } },
      { method: 'POST', path: '/api/v4/projects/42/releases', status: 201, body: { tag_name: 'v1.2.0', _links: { self: 'https://code.example/group/app/-/releases/v1.2.0' } } },
      { method: 'GET', path: '/api/v4/projects/42/repository/tags/v1.1.9', status: 200, body: { name: 'v1.1.9', commit: { id: 'old' } } },
    )
    expect(await host.mergeChangeRequest(repo, 5, 'abc')).toEqual({ sha: 'm1' })
    expect(calls('PUT', '/api/v4/projects/42/merge_requests/5/merge')[0]!.body).toMatchObject({ sha: 'abc' })
    expect(await host.createBranch(repo, 'stream/billing', 'main')).toEqual({ created: false })
    expect(await host.createTag(repo, 'v1.2.0', 'release/1.2', 'v1.2.0')).toEqual({ sha: 't1' })
    expect(calls('POST', '/api/v4/projects/42/repository/tags')[0]!.body).toEqual({ tag_name: 'v1.2.0', ref: 'release/1.2', message: 'v1.2.0' })
    expect(await host.createRelease(repo, 'v1.2.0', 'ธันวาคม', 'notes')).toEqual({ url: 'https://code.example/group/app/-/releases/v1.2.0' })
    expect(await host.tagCommit(repo, 'v1.1.9')).toBe('old')
  })

  it('reads a branch head and whether the project is public (security review of #113: pinned tags, public notes)', async () => {
    fake.stubs.push(
      { method: 'GET', path: '/api/v4/projects/42/repository/branches/release%2F1.2', status: 200, body: { name: 'release/1.2', commit: { id: 'r12' } } },
      { method: 'GET', path: '/api/v4/projects/42', status: 200, body: { id: 42, path_with_namespace: 'group/app', visibility: 'internal' } },
    )
    expect(await host.branchHead(repo, 'release/1.2')).toBe('r12')
    expect(await host.repoIsPublic(repo)).toBe(false)
    fake.stubs[1]!.body = { id: 42, path_with_namespace: 'group/app', visibility: 'public' }
    expect(await host.repoIsPublic(repo)).toBe(true)
  })
})

describe('phase D on the hosts: the resolution diff, closing a rejected resolution', () => {
  it('GitLab: the straight compare of the item and resolve commits, capped; close by state_event', async () => {
    const fake = await startFakeGitLab()
    try {
      fake.requireToken(TOKEN)
      fake.addProject('group/app', 42)
      const client = new GitLabClient({ baseUrl: fake.url, policy: { allowLoopback: true }, token: TOKEN, retryBaseMs: 1, timeoutMs: 500 })
      const host = new GitLabHost(client)
      const repo = { externalId: 42, path: 'group/app', installationId: null }
      fake.stubs.push(
        {
          method: 'GET',
          path: '/api/v4/projects/42/repository/compare',
          status: 200,
          body: {
            commits: [{ id: 'ABC', author_email: 'Dev2@Example.test', committer_email: 'dev2@example.test' }],
            diffs: [
              { old_path: 'src/a.ts', new_path: 'src/a.ts', diff: '@@ -1 +1 @@\n-x\n+y' },
              { old_path: 'old.ts', new_path: 'new.ts', renamed_file: true, diff: '' },
              { old_path: 'gone.ts', new_path: 'gone.ts', deleted_file: true, diff: '-z' },
            ],
          },
        },
        { method: 'PUT', path: '/api/v4/projects/42/merge_requests/900', status: 200, body: {} },
      )
      const out = await host.compareDiff(repo, 'i1', 'r1', 2)
      expect(out).toEqual({
        files: [
          { path: 'src/a.ts', oldPath: null, status: 'modified', diff: '@@ -1 +1 @@\n-x\n+y' },
          { path: 'new.ts', oldPath: 'old.ts', status: 'renamed', diff: '' },
        ],
        truncated: true,
        commits: [{ sha: 'abc', emails: ['dev2@example.test'], title: '', author: null }],
        commitsTruncated: false,
      })
      // Against the merge base (the target's own side): not straight.
      const spy = vi.spyOn(client, 'compare')
      await host.compareDiff(repo, 'i1', 't1', 10, { mergeBase: true })
      expect(spy).toHaveBeenCalledWith(42, 'i1', 't1', false)
      await host.closeChangeRequest(repo, 900)
      expect(fake.requests.filter((r) => r.method === 'PUT' && r.path === '/api/v4/projects/42/merge_requests/900')[0]!.body).toEqual({ state_event: 'close' })
    } finally {
      await fake.stop()
    }
  })

  it('GitHub: the compare files with their patches; a pull request closed by PATCH state', async () => {
    const fake = await startFakeGitHub()
    try {
      fake.tokens.set(PAT, { id: 4242, login: 'somchai-dev' })
      fake.addRepo('acme/app', 1_300_000_001)
      const host = new GitHubHost(new GitHubClient({ apiUrl: fake.url, auth: { kind: 'token', token: PAT }, policy: { allowLoopback: true }, retryBaseMs: 1 }))
      const repo = { externalId: 1_300_000_001, path: 'acme/app', installationId: null }
      fake.stubs.push(
        {
          method: 'GET',
          path: '/repos/acme/app/compare/i1...r1',
          status: 200,
          body: {
            files: [{ filename: 'src/a.ts', status: 'modified', patch: '@@' }, { filename: 'b.ts', status: 'removed' }],
            commits: [{ sha: 'DEF', author: { login: 'lead', id: 31 }, commit: { author: { email: 'lead@example.test' }, committer: { email: 'noreply@github.com' } } }],
            total_commits: 2,
          },
        },
        { method: 'PATCH', path: '/repos/acme/app/pulls/900', status: 200, body: { number: 900, state: 'closed' } },
      )
      expect(await host.compareDiff(repo, 'i1', 'r1', 100)).toEqual({
        files: [
          { path: 'src/a.ts', oldPath: null, status: 'modified', diff: '@@' },
          { path: 'b.ts', oldPath: null, status: 'deleted', diff: '' },
        ],
        truncated: false,
        commits: [{ sha: 'def', emails: ['lead@example.test', 'noreply@github.com'], title: '', author: 'lead', authorLogin: 'lead', authorId: 31 }],
        // GitHub said two commits and listed one.
        commitsTruncated: true,
      })
      await host.closeChangeRequest(repo, 900)
      expect(fake.requests.filter((r) => r.method === 'PATCH' && r.path === '/repos/acme/app/pulls/900')[0]!.body).toEqual({ state: 'closed' })
    } finally {
      await fake.stop()
    }
  })
})

describe('GitHubHost', () => {
  let fake: FakeGitHub
  let host: GitHubHost
  const repo = { externalId: 1_300_000_001, path: 'acme/app', installationId: null }
  const calls = (method: string, path: string) => fake.requests.filter((r) => r.method === method && r.path === path)
  const pull = (o: Record<string, unknown> = {}) => ({ number: 5, state: 'open', merged_at: null, html_url: 'https://github.example/acme/app/pull/5', title: 'x', body: '', draft: false, head: { ref: 'yoda/x', sha: 'h1' }, base: { ref: 'main' }, mergeable: true, mergeable_state: 'clean', ...o })

  beforeEach(async () => {
    fake = await startFakeGitHub()
    fake.tokens.set(PAT, { id: 4242, login: 'somchai-dev' })
    fake.addRepo('acme/app', 1_300_000_001)
    host = new GitHubHost(new GitHubClient({ apiUrl: fake.url, auth: { kind: 'token', token: PAT }, policy: { allowLoopback: true }, retryBaseMs: 1 }))
  })
  afterEach(() => fake.stop())

  it('reads health from the pull request and the compare; updates the branch; a conflict is not an error', async () => {
    fake.stubs.push(
      { method: 'GET', path: '/repos/acme/app/pulls/5', status: 200, body: pull() },
      { method: 'GET', path: '/repos/acme/app/compare/main...h1', status: 200, body: { behind_by: 2 } },
      { method: 'PUT', path: '/repos/acme/app/pulls/5/update-branch', status: 202, body: { message: 'Updating pull request branch.' } },
    )
    expect(await host.changeRequestHealth(repo, 5)).toEqual({ targetBranch: 'main', behindBy: 2, conflicts: false, headSha: 'h1', state: 'open' })
    fake.stubs[0]!.body = pull({ mergeable: null, mergeable_state: 'unknown' })
    expect((await host.changeRequestHealth(repo, 5)).conflicts).toBeNull()
    expect(await host.updateChangeRequestBranch(repo, 5, { headSha: 'h1' })).toEqual({ updated: true, conflicts: false })
    expect(calls('PUT', '/repos/acme/app/pulls/5/update-branch')[0]!.body).toEqual({ expected_head_sha: 'h1' })
    fake.stubs[2] = { method: 'PUT', path: '/repos/acme/app/pulls/5/update-branch', status: 422, body: { message: 'merge conflict between base and head' } }
    expect(await host.updateChangeRequestBranch(repo, 5, { headSha: 'h1' })).toEqual({ updated: false, conflicts: true })
    fake.stubs[2] = { method: 'PUT', path: '/repos/acme/app/pulls/5/update-branch', status: 422, body: { message: 'expected head sha didn’t match current head ref.' } }
    expect(await host.updateChangeRequestBranch(repo, 5, { headSha: 'h1' })).toEqual({ updated: false, conflicts: false, moved: true })
  })

  it('merges with a merge commit, creates a branch and a tag at the ref’s commit, and the release', async () => {
    const sha = 'c'.repeat(40)
    fake.stubs.push(
      { method: 'PUT', path: '/repos/acme/app/pulls/5/merge', status: 200, body: { merged: true, sha: 'm9' } },
      { method: 'GET', path: '/repos/acme/app/commits/main', status: 200, body: { sha } },
      { method: 'POST', path: '/repos/acme/app/git/refs', status: 201, body: { ref: 'x' } },
      { method: 'POST', path: '/repos/acme/app/releases', status: 201, body: { html_url: 'https://github.example/acme/app/releases/tag/v1.0.0' } },
      { method: 'GET', path: '/repos/acme/app/git/ref/tags/v1.0.0', status: 200, body: { object: { sha: 'tagobj', type: 'tag' } } },
      { method: 'GET', path: '/repos/acme/app/git/tags/tagobj', status: 200, body: { object: { sha: 'commit1' } } },
    )
    expect(await host.mergeChangeRequest(repo, 5, 'h1')).toEqual({ sha: 'm9' })
    expect(calls('PUT', '/repos/acme/app/pulls/5/merge')[0]!.body).toEqual({ merge_method: 'merge', sha: 'h1' })
    expect(await host.createBranch(repo, 'stream/billing', 'main')).toEqual({ created: true })
    expect(await host.createTag(repo, 'v1.0.0', 'main')).toEqual({ sha })
    expect(calls('POST', '/repos/acme/app/git/refs').map((r) => r.body)).toEqual([{ ref: 'refs/heads/stream/billing', sha }, { ref: 'refs/tags/v1.0.0', sha }])
    expect(await host.createRelease(repo, 'v1.0.0', 'v1.0.0', 'notes')).toEqual({ url: 'https://github.example/acme/app/releases/tag/v1.0.0' })
    expect(await host.tagCommit(repo, 'v1.0.0')).toBe('commit1')
  })

  it('reads a branch head and whether the repository is public', async () => {
    fake.stubs.push(
      { method: 'GET', path: '/repos/acme/app/git/ref/heads/release/1.0', status: 200, body: { object: { sha: 'r10' } } },
      { method: 'GET', path: '/repos/acme/app', status: 200, body: { id: 1_300_000_001, full_name: 'acme/app', private: true } },
    )
    expect(await host.branchHead(repo, 'release/1.0')).toBe('r10')
    expect(await host.repoIsPublic(repo)).toBe(false)
    fake.stubs[1]!.body = { id: 1_300_000_001, full_name: 'acme/app', private: false }
    expect(await host.repoIsPublic(repo)).toBe(true)
  })
  it('asks a GitHub App installation for contents: write only on the phase C writes, for that one repository', async () => {
    fake.addRepo('acme/app', 1_300_000_001, { installation: 77 })
    fake.installations.set(77, { account: 'acme', type: 'Organization' })
    const app = new GitHubHost(new GitHubClient({ apiUrl: fake.url, auth: { kind: 'app', appId: fake.app.id, privateKey: fake.keys.privateKey }, policy: { allowLoopback: true }, retryBaseMs: 1 }), { appSlug: fake.app.slug, installations: [77] })
    const appRepo = { ...repo, installationId: 77 }
    fake.stubs.push(
      { method: 'GET', path: '/repos/acme/app/pulls/5', status: 200, body: pull() },
      { method: 'GET', path: '/repos/acme/app/compare/main...h1', status: 200, body: { behind_by: 0 } },
      { method: 'POST', path: '/repos/acme/app/git/refs', status: 201, body: { ref: 'x' } },
    )
    await app.changeRequestHealth(appRepo, 5)
    await app.createBranch(appRepo, 'stream/billing', 'c'.repeat(40))
    const perms = [...fake.issued.values()].map((t) => ({ repos: t.repositoryIds, contents: t.permissions?.contents }))
    expect(perms).toEqual([{ repos: [1_300_000_001], contents: 'read' }, { repos: [1_300_000_001], contents: 'write' }])
  })
})

describe('imports on the hosts (1.47.0)', () => {
  it('GitLab: a merge request with its author, target and pipeline; the open one of a branch, own repo only; the branch, its protection and head; branch search; comments without system notes', async () => {
    const fake = await startFakeGitLab()
    try {
      fake.requireToken(TOKEN)
      fake.addProject('group/app', 42)
      const host = new GitLabHost(new GitLabClient({ baseUrl: fake.url, policy: { allowLoopback: true }, token: TOKEN, retryBaseMs: 1, timeoutMs: 500 }))
      const repo = { externalId: 42, path: 'group/app', installationId: null }
      const full = (o: Record<string, unknown> = {}) => ({ iid: 12, project_id: 42, source_project_id: 42, title: 'CSV export', web_url: 'https://code.example/group/app/-/merge_requests/12', state: 'opened', source_branch: 'feature/csv', target_branch: 'main', description: 'Adds CSV', sha: 'h1', draft: true, author: { username: 'somchai' }, head_pipeline: { status: 'failed' }, ...o })
      fake.stubs.push(
        { method: 'GET', path: '/api/v4/projects/42/merge_requests/12', status: 200, body: full() },
        { method: 'GET', path: '/api/v4/projects/42/merge_requests', status: 200, body: [full({ iid: 11, state: 'closed' }), full({ iid: 13, source_project_id: 77 }), full()] },
        { method: 'GET', path: '/api/v4/projects/42/repository/branches/feature%2Fcsv', status: 200, body: { name: 'feature/csv', protected: false, commit: { id: 'h1', author_name: 'Somchai' } } },
        { method: 'GET', path: '/api/v4/projects/42/repository/branches', status: 200, body: [{ name: 'feature/csv' }, { name: 'feature/pdf' }] },
        {
          method: 'GET',
          path: '/api/v4/projects/42/merge_requests/12/notes',
          status: 200,
          body: [
            { id: 1, body: 'added 2 commits', system: true, author: { id: 5, username: 'somchai' } },
            { id: 2, body: 'Please add a header row', system: false, author: { id: 6, username: 'malee' }, position: { new_path: 'src/csv.ts', new_line: 10 } },
          ],
        },
      )
      expect(await host.readChangeRequest(repo, 12)).toMatchObject({ number: 12, author: 'somchai', targetBranch: 'main', pipeline: 'failed', draft: true, headSha: 'h1', body: 'Adds CSV' })
      // 1.79.2 (security re-review L1): GitLab leaves head_pipeline out for a token that cannot read pipelines: unknown, not "none".
      fake.stubs.unshift({ method: 'GET', path: '/api/v4/projects/42/merge_requests/14', status: 200, body: (({ head_pipeline: _p, ...rest }) => ({ ...rest, iid: 14 }))(full()) })
      expect((await host.readChangeRequest(repo, 14)).pipeline).toBeNull()
      fake.stubs.unshift({ method: 'GET', path: '/api/v4/projects/42/merge_requests/15', status: 200, body: full({ iid: 15, head_pipeline: null }) })
      expect((await host.readChangeRequest(repo, 15)).pipeline).toBe('none')
      expect(await host.changeRequestForBranch(repo, 'feature/csv')).toMatchObject({ number: 12, state: 'opened' })
      expect(await host.branchInfo(repo, 'feature/csv')).toEqual({ name: 'feature/csv', sha: 'h1', protected: false, author: 'Somchai' })
      expect(await host.listBranches(repo, 'feat', 20)).toEqual(['feature/csv', 'feature/pdf'])
      expect(await host.changeRequestComments(repo, 12, 50)).toEqual([{ id: '2', body: 'Please add a header row', author: { id: 6, login: 'malee' }, path: 'src/csv.ts', line: 10, url: null }])
    } finally {
      await fake.stop()
    }
  })

  it('GitHub: the pull request of a branch (own repo, open first), the branch and its protection, branch names filtered, and comments with the webhook ids', async () => {
    const fake = await startFakeGitHub()
    try {
      fake.tokens.set(PAT, { id: 4242, login: 'somchai-dev' })
      fake.addRepo('acme/app', 1_300_000_001)
      const host = new GitHubHost(new GitHubClient({ apiUrl: fake.url, auth: { kind: 'token', token: PAT }, policy: { allowLoopback: true }, retryBaseMs: 1 }))
      const repo = { externalId: 1_300_000_001, path: 'acme/app', installationId: null }
      const pull = (o: Record<string, unknown> = {}) => ({ number: 5, state: 'open', merged_at: null, html_url: 'https://github.example/acme/app/pull/5', title: 'CSV', body: '', draft: false, user: { login: 'somchai' }, head: { ref: 'feature/csv', sha: 'h1', repo: { id: 1_300_000_001 } }, base: { ref: 'main', repo: { id: 1_300_000_001 } }, ...o })
      fake.stubs.push(
        { method: 'GET', path: '/repos/acme/app/pulls', status: 200, body: [pull({ number: 4, state: 'closed' }), pull({ number: 6, head: { ref: 'feature/csv', sha: 'f1', repo: { id: 99 } } }), pull()] },
        { method: 'GET', path: '/repos/acme/app/branches/feature/csv', status: 200, body: { name: 'feature/csv', protected: true, commit: { sha: 'h1', author: { login: 'somchai' } } } },
        { method: 'GET', path: '/repos/acme/app/branches', status: 200, body: [{ name: 'main' }, { name: 'feature/CSV-2' }, { name: 'fix/x' }] },
        { method: 'GET', path: '/repos/acme/app/issues/5/comments', status: 200, body: [{ id: 31, body: 'LGTM?', user: { id: 7, login: 'malee' }, created_at: '2026-12-01T10:00:00Z' }] },
        { method: 'GET', path: '/repos/acme/app/pulls/5/reviews', status: 200, body: [{ id: 41, body: '', user: { id: 7, login: 'malee' }, submitted_at: '2026-12-01T09:00:00Z' }, { id: 42, body: 'Needs tests', user: { id: 7, login: 'malee' }, submitted_at: '2026-12-01T11:00:00Z' }] },
        { method: 'GET', path: '/repos/acme/app/pulls/5/comments', status: 200, body: [{ id: 51, body: 'nit', user: { id: 8, login: 'dang' }, created_at: '2026-12-01T08:00:00Z', path: 'a.ts', line: 3 }] },
      )
      expect(await host.changeRequestForBranch(repo, 'feature/csv')).toMatchObject({ number: 5, author: 'somchai', targetBranch: 'main', state: 'opened' })
      expect(await host.branchInfo(repo, 'feature/csv')).toEqual({ name: 'feature/csv', sha: 'h1', protected: true, author: 'somchai' })
      expect(await host.listBranches(repo, 'csv', 20)).toEqual(['feature/CSV-2'])
      expect((await host.changeRequestComments(repo, 5, 50)).map((n) => n.id)).toEqual(['51', 'comment:31', 'review:42'])
    } finally {
      await fake.stop()
    }
  })
})
