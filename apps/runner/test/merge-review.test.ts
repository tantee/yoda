import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RunnerConfig } from '../src/config.js'
import type { CoreClient } from '../src/core.js'
import { claudeRules } from '../src/executors/claude.js'
import { gitGuardOptions } from '../src/executors/git-options.js'
import { fakeExecutor } from '../src/executors/index.js'
import { codexCall, decideByRules, opencodeCall, type Translated } from '../src/executors/policy.js'
import type { ExecutorInput } from '../src/executors/types.js'
import { installGitGuard } from '../src/git-guard.js'
import { workTask } from '../src/work.js'
import { FakeCore, REPO_ID } from './fake-core.js'
import { git, isolateGit, makeOrigin, tempDir, TOKEN } from './helpers.js'

/**
 * 1.122.2: a review's run sees the merge request's code. A real origin whose merge request branch differs from main, the
 * real checkout, and git run as the agent's shell runs it: past the rules each agent gets, through the guard on its PATH.
 */
const TASK_ID = '00000000-0000-4000-8000-0000000000c1'
const REPO_2 = '00000000-0000-4000-8000-0000000000a2'

let tmp: ReturnType<typeof tempDir>
let origin: string
let clone: string
let seed: string
let fake: FakeCore
let core: CoreClient
let head: string
let base: string

beforeEach(async () => {
  tmp = tempDir()
  isolateGit(tmp.dir)
  ;({ origin, clone } = makeOrigin(tmp.dir))
  seed = join(tmp.dir, 'seed')
  base = git(seed, 'rev-parse', 'HEAD')
  git(seed, 'checkout', '-q', '-b', 'fix/dose')
  writeFileSync(join(seed, 'dose.ts'), 'export const max = 10\n')
  git(seed, 'add', '.')
  git(seed, 'commit', '-q', '-m', 'fix: dose limit')
  git(seed, 'push', '-q', 'origin', 'fix/dose')
  head = git(seed, 'rev-parse', 'HEAD')
  // main went on after the branch left it: a plain diff of the two would show this too.
  git(seed, 'checkout', '-q', 'main')
  writeFileSync(join(seed, 'other.ts'), 'export const other = 1\n')
  git(seed, 'add', '.')
  git(seed, 'commit', '-q', '-m', 'feat: other')
  git(seed, 'push', '-q', 'origin', 'main')
  fake = new FakeCore()
  fake.capability = 'agent'
  fake.agent = { presetKey: 'explore', outputs: ['report'], exec: false, timeoutMinutes: 5, maxCostUsd: 2 }
  core = await fake.connect()
})
afterEach(async () => {
  await core.close()
  tmp.remove()
})

const cfg = (repos: Record<string, { clonePath: string }> = {}) =>
  RunnerConfig.parse({ coreUrl: 'https://core.example.invalid', token: TOKEN, executor: 'fake', pullCheckImage: false, workRoot: join(tmp.dir, 'work'), repos: { 'group/demo': { clonePath: clone }, ...repos } })
const merge = (over: Record<string, unknown> = {}) => ({ repoId: REPO_ID, iid: 5, url: 'https://gitlab.example.invalid/group/demo/-/merge_requests/5', sourceBranch: 'fix/dose', targetBranch: 'main', headSha: head, ...over })
const review = (merges = [merge()], required = true) => ({ required, merges, missing: [] })

type Agent = { claude: string; codex: string; opencode: string }
/** A shell call as each agent makes it: Claude Code as typed; Codex and OpenCode also with a working folder of their own. */
const calls = (command: string, cwd: string, dir?: string): Record<keyof Agent, Translated> => ({
  claude: { calls: [{ tool_name: 'Bash', input: { command } }] },
  codex: codexCall('exec_command', { cmd: command, ...(dir ? { workdir: join(cwd, dir) } : {}) }, cwd, null),
  opencode: opencodeCall('bash', { command, ...(dir ? { workdir: join(cwd, dir) } : {}) }, cwd, []),
})
async function agentShell(input: ExecutorInput) {
  const rules = claudeRules(cfg(), input, true)
  const guard = (await installGitGuard(process.env, [input.dir], gitGuardOptions(input)))!
  const ctx = { cwd: input.dir, repos: (input.agent?.repoDirs ?? []).map((d) => join(input.dir, d)) }
  return {
    allowed: (command: string, dir?: string) =>
      Object.fromEntries(Object.entries(calls(command, input.dir, dir)).map(([k, t]) => [k, 'calls' in t && t.calls.every((c) => decideByRules(rules, c, ctx).decision === 'allow')])),
    run: (command: string, cwd = input.dir) => {
      const r = spawnSync('/bin/sh', ['-c', command], { cwd, env: guard.env, encoding: 'utf8' })
      return { code: r.status, out: `${r.stdout}${r.stderr}` }
    },
    close: () => guard.cleanup(),
  }
}
const ALL = { claude: true, codex: true, opencode: true }
const NONE = { claude: false, codex: false, opencode: false }

async function run(look: (input: ExecutorInput, sh: Awaited<ReturnType<typeof agentShell>>) => void, c = cfg()) {
  let error: unknown
  let ran = false
  const res = await workTask(
    {
      cfg: c,
      core,
      executor: fakeExecutor(async (input) => {
        ran = true
        const sh = await agentShell(input)
        try {
          look(input, sh)
        } catch (err) {
          error = err
        } finally {
          await sh.close()
        }
        return { ok: true, summary: 'Read. <!--yoda-result {"summary":"ok","confidence":"high"}-->', needsHuman: false }
      }),
    },
    { taskId: TASK_ID },
  )
  if (error) throw error
  return { res, ran }
}

describe('a review reads the merge request', { timeout: 30_000 }, () => {
  it('its head commit is checked out, detached, and git shows the change on every agent', async () => {
    fake.code = { ...fake.code, review: review() }
    const { res } = await run((input, sh) => {
      expect(readFileSync(join(input.dir, 'group-demo', 'dose.ts'), 'utf8')).toContain('max = 10')
      expect(git(join(input.dir, 'group-demo'), 'rev-parse', 'HEAD')).toBe(head)
      expect(git(join(input.dir, 'group-demo'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD')
      // The prompt gives the commit, where the branch left its target, and the command that works.
      expect(input.prompt).toContain(`./group-demo (merge request !5, at its head commit ${head}; its branch left the target at ${base})`)
      const diff = `git -C ./group-demo diff ${base} ${head}`
      expect(input.prompt).toContain(diff)
      expect(sh.allowed(diff)).toEqual(ALL)
      const out = sh.run(diff)
      expect(out.code, out.out).toBe(0)
      expect(out.out).toContain('+export const max = 10')
      expect(out.out).not.toContain('other')
      for (const c of ['log --oneline -3', 'show HEAD', 'show HEAD:dose.ts', 'status', 'blame dose.ts', 'grep -n max', 'merge-base HEAD origin/main', 'diff origin/main...HEAD']) {
        const cmd = `git -C group-demo ${c}`
        expect(sh.allowed(cmd), cmd).toEqual(ALL)
        const r = sh.run(cmd)
        expect(r.code, `${cmd}: ${r.out}`).toBe(0)
      }
      // The folder as the call's working folder, as Codex and OpenCode send it.
      expect(sh.allowed('git log --oneline -3', 'group-demo')).toEqual(ALL)
      expect(sh.run(`cd '${join(input.dir, 'group-demo')}' && git log --format=%s -1`).out.trim()).toBe('fix: dose limit')
      // One checkout, no folder named: that one.
      expect(sh.run('git log --format=%s -1').out.trim()).toBe('fix: dose limit')
    })
    expect(res.status).toBe('submitted')
    expect(existsSync(join(tmp.dir, 'work'))).toBe(true)
    expect(readdirSync(join(tmp.dir, 'work')).filter((d) => d !== 'clones')).toEqual([])
    expect(git(clone, 'worktree', 'list').split('\n')).toHaveLength(1)
  })

  it('git only reads: nothing that writes, fetches, switches, or leaves the checkout', async () => {
    fake.code = { ...fake.code, review: review() }
    writeFileSync(join(tmp.dir, 'secret.txt'), 'yoda_rt_secret\n')
    const before = git(clone, 'for-each-ref')
    await run((input, sh) => {
      for (const c of ['fetch origin', 'push origin HEAD:refs/heads/x', 'checkout main', 'switch main', 'branch x', 'commit --allow-empty -m x', 'reset --hard', 'stash', 'worktree add ../x', 'config user.name x', 'remote -v', 'update-ref refs/heads/x HEAD', 'apply x', 'cat-file -p HEAD', 'gc']) {
        const cmd = `git -C ./group-demo ${c}`
        expect(sh.allowed(cmd), cmd).toEqual(NONE)
        expect(sh.allowed(`git ${c}`, 'group-demo'), cmd).toMatchObject({ codex: false, opencode: false })
        expect(sh.run(cmd).code, cmd).toBe(128)
      }
      const outside = join(tmp.dir, 'secret.txt')
      for (const cmd of [
        `git -C ./group-demo diff /dev/null ${outside}`,
        `git -C ./group-demo diff --no-index dose.ts ${outside}`,
        `git -C ./group-demo log --output=${join(input.dir, 'x')}`,
        `git -C ./group-demo grep -O'touch ${join(input.dir, 'x')}' max`,
        `git -C ./group-demo blame --contents ${outside} dose.ts`,
        `git -C ${clone} log`,
        `git -c core.pager='touch x' -C ./group-demo log`,
        `git --git-dir=${join(clone, '.git')} log`,
        `git -C ./group-demo log --stdin`,
      ]) {
        const r = sh.run(cmd)
        expect(r.code, cmd).toBe(128)
        expect(r.out, cmd).not.toContain('yoda_rt_secret')
      }
      expect(existsSync(join(input.dir, 'x'))).toBe(false)
      // A second command, another folder or a pipe is not let through by the cd.
      for (const cmd of ['cd group-demo && rm -rf .', `cd ${tmp.dir} && git log`, 'cd group-demo; git log', 'cd group-demo && git log | sh', 'cd group-demo && git push']) expect(sh.allowed(cmd), cmd).toMatchObject({ codex: false, opencode: false })
    })
    expect(git(clone, 'for-each-ref').replace(/.*refs\/remotes.*\n?/g, '')).toBe(before.replace(/.*refs\/remotes.*\n?/g, ''))
  })

  it('a .env file the branch commits is never shown, whatever its attributes say; the rest is', async () => {
    git(seed, 'checkout', '-q', 'fix/dose')
    writeFileSync(join(seed, '.env'), 'DB_PASSWORD=not-for-ai\n')
    writeFileSync(join(seed, '.gitattributes'), '.env diff\n')
    git(seed, 'add', '-f', '.')
    git(seed, 'commit', '-q', '-m', 'oops')
    git(seed, 'push', '-q', 'origin', 'fix/dose')
    const now = git(seed, 'rev-parse', 'HEAD')
    const blob = git(seed, 'rev-parse', 'HEAD:.env')
    fake.code = { ...fake.code, review: review([merge({ headSha: now })]) }
    await run((_input, sh) => {
      const g = 'git -C ./group-demo'
      for (const c of [`diff ${base} ${now}`, `diff ${base} ${now} -- '.e*'`, 'log -p', 'log -p --all', 'show HEAD', 'diff', 'status -vv', 'grep -n PASSWORD', 'grep PASSWORD HEAD', `show ${blob}`, 'show HEAD:.env', 'show HEAD:./.ENV', 'blame .env', 'log -L1,1:.env', 'log -p --full-diff', `diff ${blob} ${blob}`]) {
        expect(sh.run(`${g} ${c}`).out, c).not.toContain('not-for-ai')
      }
      const r = sh.run(`${g} diff ${base} ${now}`)
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('+export const max = 10')
      expect(sh.run(`${g} diff ${base} ${now} -- dose.ts`).out).toContain('+export const max = 10')
      expect(sh.run(`${g} show HEAD:dose.ts`).out).toContain('max = 10')
      expect(sh.run(`${g} log --format=%s -1`).out.trim()).toBe('oops')
    })
  })

  it('every repository with an open merge request is at its head, a second one in the same repository beside it; the others stay on the default branch', async () => {
    const other = makeOrigin(mkdtempSync(join(tmp.dir, 'b-')))
    git(seed, 'checkout', '-q', '-b', 'feat/more', 'main')
    writeFileSync(join(seed, 'more.ts'), 'export const more = 2\n')
    git(seed, 'add', '.')
    git(seed, 'commit', '-q', '-m', 'feat: more')
    git(seed, 'push', '-q', 'origin', 'feat/more')
    const more = git(seed, 'rev-parse', 'HEAD')
    fake.code = { ...fake.code, repos: [...fake.code.repos, { ...fake.code.repos[0]!, repoId: REPO_2, path: 'group/web' }], review: review([merge(), merge({ iid: 6, headSha: more, sourceBranch: 'feat/more' })]) }
    await run((input, sh) => {
      expect(readdirSync(input.dir).sort()).toEqual(['group-demo', 'group-demo-mr-6', 'group-web'])
      expect(existsSync(join(input.dir, 'group-demo-mr-6', 'more.ts'))).toBe(true)
      expect(input.prompt).toMatch(/ {3}- group\/web: \.\/group-web\n/)
      expect(sh.allowed('git -C ./group-demo-mr-6 log')).toEqual(ALL)
      expect(sh.run('git -C ./group-demo-mr-6 log --format=%s -1').out.trim()).toBe('feat: more')
      // Several checkouts: git says which folders there are instead of guessing.
      expect(sh.run('git log').out).toContain('./group-demo-mr-6')
    }, cfg({ 'group/web': { clonePath: other.clone } }))
  })

  it.each([['GitLab', 'refs/merge-requests/5/head'], ['GitHub', 'refs/pull/5/head']])('a commit no branch holds any more is read by the host\'s own ref (%s)', async (_host, ref) => {
    git(origin, 'update-ref', ref, head)
    git(origin, 'update-ref', '-d', 'refs/heads/fix/dose')
    fake.code = { ...fake.code, review: review() }
    await run((input) => expect(existsSync(join(input.dir, 'group-demo', 'dose.ts'))).toBe(true))
    expect(git(clone, 'for-each-ref')).not.toContain('yoda-runner')
  })

  it('a commit that is gone ends a review with that reason, before any agent runs', async () => {
    git(origin, 'update-ref', '-d', 'refs/heads/fix/dose')
    fake.code = { ...fake.code, review: review([merge({ headSha: 'a'.repeat(40) })]) }
    const { res, ran } = await run(() => undefined)
    expect(ran).toBe(false)
    expect(res.status).toBe('failed')
    expect(fake.named('release_task')[0]!.args).toMatchObject({ failed: true, reason: expect.stringMatching(/^code_gone: /) })
    expect(fake.named('submit_result')).toHaveLength(0)
  })

  it('what core could not find, or a repository this machine cannot reach, ends it too', async () => {
    fake.code = { ...fake.code, review: { required: true, merges: [], missing: [{ iid: 5, why: 'code_no_access' }] } }
    expect((await run(() => undefined)).ran).toBe(false)
    expect(fake.named('release_task').at(-1)!.args.reason).toMatch(/^code_no_access: /)
    fake.code = { ...fake.code, review: { required: true, merges: [], missing: [] } }
    await run(() => undefined)
    expect(fake.named('release_task').at(-1)!.args.reason).toMatch(/^no_mr: /)
    git(clone, 'remote', 'set-url', 'origin', join(tmp.dir, 'nowhere.git'))
    fake.code = { ...fake.code, review: review() }
    expect((await run(() => undefined, RunnerConfig.parse({ ...cfg(), token: TOKEN, repos: { 'group/demo': { cloneUrl: join(tmp.dir, 'nowhere.git') } } }))).ran).toBe(false)
    expect(fake.named('release_task').at(-1)!.args).toMatchObject({ failed: true, reason: expect.stringMatching(/^code_unreadable: /) })
  })

  it('a task that only reads around the work goes on with the default branch; so does a run of an older core, where git works too', async () => {
    fake.code = { ...fake.code, review: review([merge({ headSha: 'a'.repeat(40) })], false) }
    expect((await run((input) => expect(input.prompt).toMatch(/ {3}- group\/demo: \.\/group-demo\n/))).res.status).toBe('submitted')
    const { review: _none, ...older } = fake.code
    fake.code = older
    await run((input, sh) => {
      expect(git(join(input.dir, 'group-demo'), 'rev-parse', 'HEAD')).toBe(git(origin, 'rev-parse', 'main'))
      expect(sh.allowed('git -C ./group-demo log')).toEqual(ALL)
      expect(sh.run('git -C ./group-demo log --format=%s -1').out.trim()).toBe('feat: other')
    })
  })
})
