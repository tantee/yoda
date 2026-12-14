import { execFileSync, spawn } from 'node:child_process'
import { symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RunnerConfig } from '../src/config.js'
import type { RunCode } from '../src/core.js'
import { startGitBroker, type GitBroker } from '../src/git-broker.js'
import { installGitGuard } from '../src/git-guard.js'
import { prepareWorkspace, pushBranch, type Workspace } from '../src/git.js'
import { incomingLinksOut } from '../src/supervisor.js'
import { git, isolateGit, makeOrigin, tempDir, TOKEN } from './helpers.js'

const BRANCH = 'yoda/abcd1234-x'
const tmp = tempDir()
let origin: string
let clone: string
let ws: Workspace
let broker: GitBroker
let guard: Awaited<ReturnType<typeof installGitGuard>>
const pushed: { sha: string; before: string | null; forced: boolean }[] = []

const repo: RunCode['repos'][number] = {
  repoId: '00000000-0000-4000-8000-0000000000aa',
  path: 'group/demo',
  webUrl: 'https://gitlab.example.invalid/group/demo',
  defaultBranch: 'main',
  issueIid: 1,
  issueUrl: null,
}

/** The agent's git: the run's guard first on the PATH, in the worktree. */
const agent = (...args: string[]): Promise<{ status: number | null; out: string }> =>
  new Promise((resolve) => {
    // (Not spawnSync: the broker answers from this process.)
    const p = spawn('git', args, { cwd: ws.dir, env: guard!.env })
    let out = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (out += d))
    p.on('close', (status) => resolve({ status, out }))
  })
const remote = (b: string) => git(origin, 'rev-parse', '--verify', '--quiet', `refs/heads/${b}`)
const head = () => git(ws.dir, 'rev-parse', 'HEAD')
const commit = async (name: string) => {
  writeFileSync(join(ws.dir, name), `${name}\n`)
  expect((await agent('add', name)).status).toBe(0)
  expect((await agent('commit', '-q', '-m', `add ${name}`)).status).toBe(0)
}
/** Someone else pushes to a branch of the origin (as `email`: a person; a link to `link` instead of a file). */
const elsewhere = (b: string, name: string, opts: { email?: string; authorOnly?: boolean; link?: string } = {}) => {
  const other = join(tmp.dir, `other-${name}`)
  git(tmp.dir, 'clone', '-q', origin, other)
  if (b !== 'main') git(other, 'checkout', '-q', b)
  if (opts.link) symlinkSync(opts.link, join(other, name))
  else writeFileSync(join(other, name), `${name}\n`)
  git(other, 'add', name)
  const who = opts.email ? { GIT_AUTHOR_EMAIL: opts.email, GIT_AUTHOR_NAME: 'A Person', ...(opts.authorOnly ? {} : { GIT_COMMITTER_EMAIL: opts.email, GIT_COMMITTER_NAME: 'A Person' }) } : {}
  execFileSync('git', ['commit', '-q', '-m', `add ${name}`], { cwd: other, env: { ...process.env, ...who }, stdio: 'ignore' })
  git(other, 'push', '-q', 'origin', b)
}

beforeAll(async () => {
  isolateGit(tmp.dir)
  ;({ origin, clone } = makeOrigin(tmp.dir))
  const cfg = RunnerConfig.parse({ coreUrl: 'http://core.invalid', token: TOKEN, workRoot: join(tmp.dir, 'work'), repos: { 'group/demo': { clonePath: clone } } })
  ws = await prepareWorkspace(cfg, repo, BRANCH, { runId: '00000000-0000-4000-8000-000000000001' })
  broker = await startGitBroker({ ws, branch: BRANCH, defaultBranch: 'main', lock: (fn) => fn(), pushed: async (p) => void pushed.push(p), incomingLinks: (rev) => incomingLinksOut(ws.dir, [ws.dir], [rev], { both: true }).links, log: () => {} })
  guard = await installGitGuard(process.env, [ws.dir], { repo: ws.dir, broker: { socket: broker.socket, branch: BRANCH, defaultBranch: 'main' } })
})
afterAll(async () => {
  await guard?.cleanup()
  await broker?.close()
  await ws?.cleanup()
  tmp.remove()
})

describe('1.82.0: the agent fetches, pulls and pushes its own task branch through the runner', () => {
  it('pushes a new branch and then fast-forwards it; each push is recorded', async () => {
    await commit('a.txt')
    const first = await agent('push', '-u', 'origin', 'HEAD')
    expect(first.status, first.out).toBe(0)
    expect(remote(BRANCH)).toBe(head())
    await commit('b.txt')
    for (const args of [['push'], ['push', 'origin', BRANCH], ['push', 'origin', `HEAD:refs/heads/${BRANCH}`]]) expect((await agent(...args)).status, args.join(' ')).toBe(0)
    expect(remote(BRANCH)).toBe(head())
    expect(pushed.map((p) => [p.before === null, p.forced])).toEqual([
      [true, false],
      [false, false],
    ])
    expect(pushed[1]!.sha).toBe(head())
  })

  it('refuses every other push, without asking the runner', async () => {
    const before = remote(BRANCH)
    const n = pushed.length
    for (const args of [
      ['push', '--force'],
      ['push', '-f', 'origin', 'HEAD'],
      ['push', 'origin', 'main'],
      ['push', 'origin', 'HEAD:main'],
      ['push', 'origin', `HEAD:refs/heads/other`],
      ['push', 'origin', `+HEAD:${BRANCH}`],
      ['push', 'origin', `:${BRANCH}`],
      ['push', '--delete', 'origin', BRANCH],
      ['push', '-d', 'origin', BRANCH],
      ['push', '--tags'],
      ['push', 'origin', 'v1.0'],
      ['push', '--all'],
      ['push', '--mirror'],
      ['push', '--force-with-lease=main', 'origin', 'HEAD'],
      ['push', '--receive-pack=sh', 'origin', 'HEAD'],
      ['push', '-o', 'ci.skip'],
      ['push', 'https://evil.invalid/x.git', 'HEAD'],
      ['push', 'other', 'HEAD'],
    ]) {
      expect((await agent(...args)).status, args.join(' ')).toBe(128)
    }
    expect(remote(BRANCH)).toBe(before)
    expect(pushed.length).toBe(n)
  })

  it('a rewritten branch goes only with --force-with-lease, and a lease on what the agent last fetched', async () => {
    expect((await agent('commit', '-q', '--amend', '-m', 'add b.txt (amended)')).status).toBe(0)
    const plain = await agent('push')
    expect(plain.status).toBe(1)
    expect(plain.out).toContain('not in your history')
    const lease = await agent('push', '--force-with-lease', 'origin', 'HEAD')
    expect(lease.status, lease.out).toBe(0)
    expect(remote(BRANCH)).toBe(head())
    expect(pushed.at(-1)!.forced).toBe(true)
    // Someone else pushed to the branch since: a lease on the old commit is refused; after a fetch, the agent decides.
    elsewhere(BRANCH, 'theirs.txt')
    const theirs = remote(BRANCH)
    expect((await agent('commit', '-q', '--amend', '-m', 'again')).status).toBe(0)
    const stale = await agent('push', '--force-with-lease')
    expect(stale.status).toBe(1)
    expect(stale.out).toContain('stale info')
    expect(remote(BRANCH)).toBe(theirs)
    expect((await agent('push', `--force-with-lease=${BRANCH}:${'0'.repeat(40)}`)).status).toBe(1)
    expect((await agent('fetch', 'origin')).status).toBe(0)
    expect((await agent('pull', '--rebase', 'origin', BRANCH)).status).toBe(0)
    expect((await agent('push')).status).toBe(0)
    expect(git(ws.dir, 'log', '--format=%s', '-3')).toContain('add theirs.txt')
  })

  it('pulls the default branch into the task branch (merge or rebase); fetch only from origin', async () => {
    elsewhere('main', 'upstream.txt')
    const merged = await agent('pull', '--no-rebase', 'origin', 'main')
    expect(merged.status, merged.out).toBe(0)
    expect(git(ws.dir, 'ls-files')).toContain('upstream.txt')
    expect(git(ws.dir, 'symbolic-ref', 'HEAD')).toBe(`refs/heads/${BRANCH}`)
    expect(remote('main')).not.toBe(head())
    elsewhere('main', 'upstream2.txt')
    expect((await agent('pull', '--rebase', 'origin', 'main')).status).toBe(0)
    expect(git(ws.dir, 'ls-files')).toContain('upstream2.txt')
    expect((await agent('push', '--force-with-lease')).status).toBe(0)
    for (const args of [['fetch', 'https://evil.invalid/x.git'], ['fetch', '--upload-pack=sh'], ['fetch', 'origin', 'refs/tags/*'], ['pull', 'origin', 'other'], ['pull', '--rebase=interactive'], ['pull', 'https://evil.invalid/x.git', 'main']]) {
      expect((await agent(...args)).status, args.join(' ')).toBe(128)
    }
    expect((await agent('fetch')).status).toBe(0)
    expect(remote('main')).toBe(git(clone, 'rev-parse', 'refs/remotes/origin/main'))
  })

  it('the broker takes nothing but its own two requests, and pushes only HEAD on the task branch', async () => {
    for (const raw of [null, 'push', { op: 'push' }, { op: 'push', lease: 'yes' }, { op: 'push', lease: true, expect: 'main' }, { op: 'delete' }]) {
      expect((await broker.handle(raw)).ok, JSON.stringify(raw)).toBe(false)
    }
    git(ws.dir, 'checkout', '-q', '--detach')
    const detached = await broker.handle({ op: 'push', lease: false })
    expect(detached).toMatchObject({ ok: false })
    expect(detached.message).toContain('detached')
    git(ws.dir, 'checkout', '-q', BRANCH)
  })

  it("the runner's own push at the end builds on the agent's: a rebase the agent did not push goes with a lease", async () => {
    expect(ws.fetchedHead).toBe(remote(BRANCH))
    expect((await agent('commit', '-q', '--amend', '-m', 'last')).status).toBe(0)
    await pushBranch(ws, BRANCH, 'main', { expect: ws.fetchedHead ?? null })
    expect(remote(BRANCH)).toBe(head())
  })

  it("security re-review of PR #163, A5: a forced push never drops a person's commits on the task branch", async () => {
    expect((await agent('fetch')).status).toBe(0)
    elsewhere(BRANCH, 'person.txt', { email: 'person@example.org' })
    const theirs = remote(BRANCH)
    await commit('mine.txt')
    expect((await agent('fetch')).status).toBe(0)
    const forced = await agent('push', '--force-with-lease')
    expect(forced.status).toBe(1)
    expect(forced.out).toContain('person@example.org')
    expect(forced.out).toContain("a person's commits stay")
    expect(remote(BRANCH)).toBe(theirs)
    // Rebased onto the person's commit, the push is a fast-forward.
    expect((await agent('pull', '--rebase', 'origin', BRANCH)).status).toBe(0)
    expect((await agent('push')).status).toBe(0)
    expect(git(ws.dir, 'log', '--format=%ce', '-3')).toContain('person@example.org')
  })

  it("re-review 2 (L1): a person's change committed under the runner's identity is still a person's", async () => {
    expect((await agent('fetch')).status).toBe(0)
    elsewhere(BRANCH, 'authored.txt', { email: 'author@example.org', authorOnly: true })
    const theirs = remote(BRANCH)
    await commit('mine2.txt')
    expect((await agent('fetch')).status).toBe(0)
    const forced = await agent('push', '--force-with-lease')
    expect(forced.status).toBe(1)
    expect(forced.out).toContain('author@example.org')
    expect(remote(BRANCH)).toBe(theirs)
    expect((await agent('pull', '--rebase', 'origin', BRANCH)).status).toBe(0)
    expect((await agent('push')).status).toBe(0)
  })

  it('security re-review of PR #163, A3: a pull that would bring in a link out of the run\'s folders stops before the merge', async () => {
    elsewhere('main', 'passwd-link', { link: '/etc/passwd' })
    const before = head()
    const pulled = await agent('pull', '--no-rebase', 'origin', 'main')
    expect(pulled.status).toBe(1)
    expect(pulled.out).toContain('links that point out')
    expect(head()).toBe(before)
    expect(git(ws.dir, 'ls-files')).not.toContain('passwd-link')
    const fetched = await broker.handle({ op: 'fetch' })
    expect(fetched.linksOut?.main).toEqual(['passwd-link'])
    expect(fetched.linksOut?.[BRANCH]).toEqual([])
    // A link that stays inside the worktree is not one.
    expect(incomingLinksOut(ws.dir, [ws.dir], ['refs/remotes/origin/' + BRANCH]).links).toEqual([])
  })
})
