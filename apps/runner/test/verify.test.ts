import { writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RunnerConfig } from '../src/config.js'
import type { CoreClient } from '../src/core.js'
import { touchesUi } from '../src/devprofile.js'
import { fakeExecutor, type FakeRun } from '../src/executors/index.js'
import { buildPrompt } from '../src/prompt.js'
import { fillCommand } from '../src/verify.js'
import { TESTS_FAILING, workTask } from '../src/work.js'
import { FakeCore } from './fake-core.js'
import { git, isolateGit, makeOrigin, tempDir, TOKEN } from './helpers.js'

// Large projects D11–D13: the dev profile, the runner's own checks with retries in the same session, evidence.

const TASK_ID = '00000000-0000-4000-8000-0000000000c1'

let tmp: ReturnType<typeof tempDir>
let origin: string
let clone: string
let fake: FakeCore
let core: CoreClient
let workRoot: string

beforeEach(async () => {
  tmp = tempDir()
  isolateGit(tmp.dir)
  ;({ origin, clone } = makeOrigin(tmp.dir))
  workRoot = join(tmp.dir, 'work')
  fake = new FakeCore()
  core = await fake.connect()
})
afterEach(async () => {
  await core.close()
  tmp.remove()
})

const cfg = (extra: Record<string, unknown> = {}) =>
  RunnerConfig.parse({ coreUrl: 'https://core.example.invalid', token: TOKEN, executor: 'fake', workRoot, repos: { 'group/demo': { clonePath: clone } }, ...extra })

/** Puts a `.yoda/dev.yml` on origin's main (and fetches it into the clone). */
function devYml(text: string): void {
  const seed = join(tmp.dir, 'seed')
  mkdirSync(join(seed, '.yoda'), { recursive: true })
  writeFileSync(join(seed, '.yoda', 'dev.yml'), text)
  git(seed, 'add', '.yoda/dev.yml')
  git(seed, 'commit', '-q', '-m', 'dev profile')
  git(seed, 'push', '-q', 'origin', 'main')
  git(clone, 'fetch', '-q', 'origin')
}

const commit = (dir: string, file: string) => {
  writeFileSync(join(dir, file), 'x\n')
  git(dir, 'add', file)
  git(dir, 'commit', '-q', '-m', `add ${file}`)
}

describe('dev profile and checks (D11, D12)', () => {
  it('passing checks: tests passing, evidence attached, a normal MR with an Evidence section', async () => {
    devYml('test: test -f change.txt\nlint: "true"\n')
    let prompt = ''
    const run: FakeRun = (input) => {
      prompt = input.prompt
      commit(input.dir, 'change.txt')
      const ev = input.extraDirs?.find((d) => d.writable && d.path.endsWith('evidence'))
      expect(ev).toBeDefined()
      writeFileSync(join(ev!.path, 'ac1-form.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
      return { ok: true, summary: 'Added change.txt.', needsHuman: false }
    }
    const res = await workTask({ cfg: cfg(), core, executor: fakeExecutor(run) }, { taskId: TASK_ID })
    expect(res.status).toBe('submitted')
    expect(prompt).toContain('Definition of done')
    expect(prompt).toContain('`test -f change.txt`')
    const submit = fake.named('submit_result')[0]!.args as { tests: { status: string; profile: string; checks: { name: string; ok: boolean }[]; evidence: string[] }; text: string }
    expect(submit.tests).toMatchObject({ status: 'passing', profile: 'repo', retries: 0 })
    expect(submit.tests.checks.map((c) => [c.name, c.ok])).toEqual([['lint', true], ['test', true]])
    expect(submit.tests.evidence.sort()).toEqual(['ac1-form.png', 'runner-checks.txt'])
    expect(submit.text).not.toContain(TESTS_FAILING)
    const evidence = fake.named('attach_artifact').map((c) => c.args)
    expect(evidence.every((a) => a.evidence === true)).toBe(true)
    const mr = fake.named('open_merge_request')[0]!.args
    expect(mr.draft).toBeUndefined()
    expect(String(mr.description)).toContain('## Evidence')
  })

  it('failing checks go back to the agent in the same session; still failing: a draft MR and tests failing', async () => {
    devYml('test: test -f fixed.txt\n')
    const seen: { resume: boolean; prompt: string }[] = []
    const run: FakeRun = (input) => {
      seen.push({ resume: !!input.session?.resume, prompt: input.prompt })
      if (!input.session?.resume) commit(input.dir, 'change.txt')
      return { ok: true, summary: 'Tried.', needsHuman: false }
    }
    const res = await workTask({ cfg: cfg(), core, executor: fakeExecutor(run) }, { taskId: TASK_ID })
    expect(res.status).toBe('submitted')
    expect(seen.map((s) => s.resume)).toEqual([false, true, true])
    expect(seen[1]!.prompt).toContain('attempt 1 of 2')
    expect(seen[1]!.prompt).toContain('FAIL  test: test -f fixed.txt')
    const submit = fake.named('submit_result')[0]!.args as { tests: { status: string; retries: number }; text: string }
    expect(submit.tests).toMatchObject({ status: 'failing', retries: 2 })
    expect(submit.text).toContain(TESTS_FAILING)
    expect(fake.named('open_merge_request')[0]!.args.draft).toBe(true)
  })

  it('a fix in the resumed session passes', async () => {
    devYml('test: test -f fixed.txt\n')
    const run: FakeRun = (input) => {
      commit(input.dir, input.session?.resume ? 'fixed.txt' : 'change.txt')
      return { ok: true, summary: 'Done.', needsHuman: false }
    }
    await workTask({ cfg: cfg(), core, executor: fakeExecutor(run) }, { taskId: TASK_ID })
    expect((fake.named('submit_result')[0]!.args as { tests: unknown }).tests).toMatchObject({ status: 'passing', retries: 1 })
    expect(git(origin, 'show', `${fake.code.branch}:fixed.txt`)).toBe('x')
  })

  it('reads the profile from the default branch, not the agent\'s copy in the worktree', async () => {
    devYml('test: "false"\n')
    const run: FakeRun = (input) => {
      writeFileSync(join(input.dir, '.yoda', 'dev.yml'), 'test: "true"\n')
      git(input.dir, 'commit', '-qam', 'loosen the checks')
      return { ok: true, summary: 'x', needsHuman: false }
    }
    await workTask({ cfg: cfg({ verifyRetries: 0 }), core, executor: fakeExecutor(run) }, { taskId: TASK_ID })
    expect((fake.named('submit_result')[0]!.args as { tests: unknown }).tests).toMatchObject({ status: 'failing', profile: 'repo' })
  })

  it('falls back to the project setting; without any profile the checks are not run', async () => {
    fake.code = { ...fake.code, repos: [{ ...fake.code.repos[0]!, devProfile: { test: 'true' } }] }
    await workTask({ cfg: cfg(), core, executor: fakeExecutor((i) => (commit(i.dir, 'a.txt'), { ok: true, summary: 'x', needsHuman: false })) }, { taskId: TASK_ID })
    expect((fake.named('submit_result')[0]!.args as { tests: unknown }).tests).toMatchObject({ status: 'passing', profile: 'settings' })
  })

  it('no profile: not run, and verify off: not run either', async () => {
    let prompt = ''
    await workTask({ cfg: cfg(), core, executor: fakeExecutor((i) => ((prompt = i.prompt), commit(i.dir, 'a.txt'), { ok: true, summary: 'x', needsHuman: false })) }, { taskId: TASK_ID })
    expect((fake.named('submit_result')[0]!.args as { tests: unknown }).tests).toMatchObject({ status: 'not_run', profile: 'none' })
    expect(prompt).toMatch(/find it in the repository/)
    expect(existsSync(join(workRoot))).toBe(true)
  })
})

describe('helpers', () => {
  it('touchesUi matches globs and plain folders', () => {
    expect(touchesUi({ ui: ['apps/portal/**'] }, ['apps/portal/app/pages/x.vue'])).toBe(true)
    expect(touchesUi({ ui: ['src/ui'] }, ['src/ui/button.tsx'])).toBe(true)
    expect(touchesUi({ ui: ['*.vue'] }, ['a/b.vue'])).toBe(false)
    expect(touchesUi({ ui: ['**/*.vue'] }, ['a/b.vue'])).toBe(true)
    expect(touchesUi(null, ['a'])).toBe(false)
  })

  it('fillCommand quotes changed files and fills the port', () => {
    expect(fillCommand("vitest related {files} --port {port}", ["a b.ts", "it's.ts"], 5000)).toBe("vitest related 'a b.ts' 'it'\\''s.ts' --port 5000")
  })

  it('buildPrompt without a dev block is unchanged; with one it has the loop and evidence rules', () => {
    const pack = { text: '# Task', code: { branch: 'yoda/abcd1234-x', repos: [] } }
    expect(buildPrompt(pack, 'r1')).not.toContain('Definition of done')
    const p = buildPrompt(pack, 'r1', undefined, { profile: { test: 'pnpm test', ui: ['apps/portal/**'], start: 'pnpm dev', url: 'http://localhost:3000' }, source: 'repo', evidencePrefix: '../evidence/', verified: true })
    expect(p).toContain('../evidence/')
    expect(p).toContain('never a production address')
    expect(p).toContain('`pnpm dev` at http://localhost:3000')
    expect(p).toContain('The runner runs the same checks itself')
  })
})
