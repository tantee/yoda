import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RunnerConfig } from '../src/config.js'
import type { CoreClient } from '../src/core.js'
import { fakeExecutor, type FakeRun } from '../src/executors/index.js'
import { listKept, removeClaudeSession, sweepKept } from '../src/kept.js'
import { workTask } from '../src/work.js'
import { BRANCH, FakeCore } from './fake-core.js'
import { git, isolateGit, makeOrigin, tempDir, TOKEN } from './helpers.js'

// Large projects phase B, runner side: D8 (a follow-up continues the kept session with --resume in its worktree,
// else a fresh session) and D9 (the kept worktrees are dropped when core says so, and beyond the disk cap).

const TASK_ID = '00000000-0000-4000-8000-0000000000c1'
const TASK_2 = '00000000-0000-4000-8000-0000000000c2'
const DIGEST = '<!--yoda-digest {"decided": "Clinic calendar", "tried": "A fixed list", "open": "Weekends"}-->'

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
  RunnerConfig.parse({ coreUrl: 'https://core.example.invalid', token: TOKEN, executor: 'fake', pullCheckImage: false, workRoot, repos: { 'group/demo': { clonePath: clone } }, ...extra })
const commit = (dir: string, file: string) => {
  writeFileSync(join(dir, file), 'x\n')
  git(dir, 'add', file)
  git(dir, 'commit', '-q', '-m', `add ${file}`)
}
type Submit = { runId: string; text: string; session?: { id: string; kept: boolean; digest?: Record<string, string> } }
const submits = () => fake.named('submit_result').map((c) => c.args as Submit)

/** Someone pushes a commit on top of the work branch at origin. */
function pushOnTop(branch: string, file: string): void {
  const other = join(tmp.dir, `other-${file}`)
  git(tmp.dir, 'clone', '-q', origin, other)
  git(other, 'checkout', '-q', branch)
  commit(other, file)
  git(other, 'push', '-q', 'origin', branch)
}

describe('D8: a follow-up continues the kept session', () => {
  it('keeps the worktree after a code run, reports the session and digest, then resumes it with the new commits', async () => {
    let first = ''
    fake.session = (runId) => (first ? { id: first, resume: true } : { id: runId, resume: false })
    const seen: { dir: string; session: unknown; prompt: string }[] = []
    const run: FakeRun = (input) => {
      seen.push({ dir: input.dir, session: input.session, prompt: input.prompt })
      commit(input.dir, seen.length === 1 ? 'change.txt' : 'fix.txt')
      return { ok: true, summary: `Changed the booking date.\n${DIGEST}`, needsHuman: false }
    }
    const one = await workTask({ cfg: cfg(), core, executor: fakeExecutor(run) }, { taskId: TASK_ID })
    expect(one.status).toBe('submitted')
    first = one.runId
    expect(seen[0]!.session).toEqual({ id: first, resume: false })
    expect(seen[0]!.prompt).toContain('<!--yoda-digest')
    const s1 = submits()[0]!
    expect(s1.session).toEqual({ id: first, kept: true, digest: { decided: 'Clinic calendar', tried: 'A fixed list', open: 'Weekends' } })
    expect(s1.text).not.toContain('yoda-digest')
    expect(String(fake.named('open_merge_request')[0]!.args.description)).not.toContain('yoda-digest')
    const kept = await listKept({ workRoot })
    expect(kept).toEqual([expect.objectContaining({ sessionId: first, runKey: first, repoPath: 'group/demo', branch: BRANCH })])
    expect(existsSync(kept[0]!.dir)).toBe(true)

    // A reviewer pushed on top; then comments come back to this runner.
    pushOnTop(BRANCH, 'reviewer.txt')
    const two = await workTask({ cfg: cfg(), core, executor: fakeExecutor(run) }, { taskId: TASK_ID })
    expect(two.status).toBe('submitted')
    expect(seen[1]!.dir).toBe(seen[0]!.dir)
    expect(seen[1]!.session).toEqual({ id: first, resume: true })
    expect(seen[1]!.prompt).toMatch(/^This is a follow-up on the task/)
    expect(seen[1]!.prompt).toContain('Someone pushed 1 commit(s) on top of your last push')
    expect(seen[1]!.prompt).toContain(`Run id: ${two.runId}`)
    expect(existsSync(join(seen[1]!.dir, 'reviewer.txt'))).toBe(true)
    expect(submits()[1]!.session).toMatchObject({ id: first, kept: true })
    // The push fast-forwarded over the reviewer's commit.
    expect(git(origin, 'log', '--format=%s', BRANCH).split('\n').slice(0, 3)).toEqual(['add fix.txt', 'add reviewer.txt', 'add change.txt'])
    expect((await listKept({ workRoot })).map((k) => k.sessionId)).toEqual([first])
    expect(fake.named('kept_sessions')).toHaveLength(0)
  })

  it('a kept session whose agent session is gone continues in the same worktree with a fresh session', async () => {
    let first = ''
    fake.session = (runId) => (first ? { id: first, resume: true } : { id: runId, resume: false })
    const seen: { dir: string; session: unknown }[] = []
    const run: FakeRun = (input) => {
      seen.push({ dir: input.dir, session: input.session })
      if (input.session?.resume) return { ok: false, summary: 'No conversation found', needsHuman: false, sessionLost: true }
      commit(input.dir, `f${seen.length}.txt`)
      return { ok: true, summary: 'Done.', needsHuman: false }
    }
    first = (await workTask({ cfg: cfg(), core, executor: fakeExecutor(run) }, { taskId: TASK_ID })).runId
    const two = await workTask({ cfg: cfg(), core, executor: fakeExecutor(run) }, { taskId: TASK_ID })
    expect(two.status).toBe('submitted')
    expect(seen.map((s) => s.session)).toEqual([
      { id: first, resume: false },
      { id: first, resume: true },
      { id: two.runId, resume: false },
    ])
    expect(seen[2]!.dir).toBe(seen[0]!.dir)
    expect(submits()[1]!.session).toMatchObject({ id: two.runId, kept: true })
  })

  it('with no kept session here (another runner, or cleaned up) the follow-up starts fresh', async () => {
    fake.session = () => ({ id: 'elsewhere-session', resume: true })
    const seen: unknown[] = []
    const res = await workTask({ cfg: cfg(), core, executor: fakeExecutor((i) => (seen.push(i.session), commit(i.dir, 'a.txt'), { ok: true, summary: 'x', needsHuman: false })) }, { taskId: TASK_ID })
    expect(seen).toEqual([{ id: res.runId, resume: false }])
    expect(submits()[0]!.session).toMatchObject({ id: res.runId, kept: true })
  })

  it('keepWorktreesGb 0 keeps nothing and tells core; an older core (no session) keeps nothing either', async () => {
    fake.session = (runId) => ({ id: runId, resume: false })
    const res = await workTask({ cfg: cfg({ keepWorktreesGb: 0 }), core, executor: fakeExecutor((i) => (commit(i.dir, 'a.txt'), { ok: true, summary: 'x', needsHuman: false })) }, { taskId: TASK_ID })
    expect(submits()[0]!.session).toEqual({ id: res.runId, kept: false })
    expect(await listKept({ workRoot })).toEqual([])
    expect(fake.named('kept_sessions')[0]!.args).toEqual({ kept: [], dropped: [res.runId] })
    expect(existsSync(join(workRoot, res.runId))).toBe(false)

    fake.session = undefined
    await workTask({ cfg: cfg(), core, executor: fakeExecutor((i) => (commit(i.dir, 'b.txt'), { ok: true, summary: 'x', needsHuman: false })) }, { taskId: TASK_2 })
    expect(submits()[1]!.session).toBeUndefined()
    expect(await listKept({ workRoot })).toEqual([])
  })

  it('a run that asks a person keeps its worktree for the answer', async () => {
    fake.session = (runId) => ({ id: runId, resume: false })
    const res = await workTask(
      {
        cfg: cfg(),
        core,
        executor: fakeExecutor((i) => {
          writeFileSync(join(i.dir, 'draft.txt'), 'half done\n')
          fake.park(i.prompt.match(/Run id: ([0-9a-f-]+)/)![1]!)
          return { ok: true, summary: 'Asked.', needsHuman: true }
        }),
      },
      { taskId: TASK_ID },
    )
    expect(res.status).toBe('parked')
    const kept = await listKept({ workRoot })
    expect(kept.map((k) => k.sessionId)).toEqual([res.runId])
    expect(existsSync(join(kept[0]!.dir, 'draft.txt'))).toBe(true)
  })
})

describe('D9: the sweep', () => {
  async function twoKept(): Promise<[string, string]> {
    fake.session = (runId) => ({ id: runId, resume: false })
    const a = await workTask({ cfg: cfg(), core, executor: fakeExecutor((i) => (commit(i.dir, 'a.txt'), { ok: true, summary: 'x', needsHuman: false })) }, { taskId: TASK_ID })
    await new Promise((r) => setTimeout(r, 5))
    const b = await workTask({ cfg: cfg(), core, executor: fakeExecutor((i) => (commit(i.dir, 'b.txt'), { ok: true, summary: 'x', needsHuman: false })) }, { taskId: TASK_2 })
    return [a.runId, b.runId]
  }

  it('drops the oldest beyond the disk cap, and what core says is done, with their branches and Claude sessions', async () => {
    const [older, newer] = await twoKept()
    const kept = await listKept({ workRoot })
    const claudeRoot = join(tmp.dir, 'claude-projects')
    mkdirSync(join(claudeRoot, 'some-project'), { recursive: true })
    writeFileSync(join(claudeRoot, 'some-project', `${older}.jsonl`), '{}\n')
    // Each worktree "uses" 6 GB: with a 10 GB cap the older one goes.
    const dropped = await sweepKept({ cfg: cfg(), core, size: async () => 6 * 1024 ** 3, claudeRoot })
    expect(dropped).toEqual([older])
    expect(fake.named('kept_sessions').at(-1)!.args).toEqual({ kept: [newer], dropped: [older] })
    expect(existsSync(kept.find((k) => k.sessionId === older)!.dir)).toBe(false)
    expect(existsSync(join(claudeRoot, 'some-project', `${older}.jsonl`))).toBe(false)
    expect(git(clone, 'branch', '--list', BRANCH)).toBe('')
    expect((await listKept({ workRoot })).map((k) => k.sessionId)).toEqual([newer])

    // Core says the newer one's work is done (its merge request merged).
    fake.keptDrop = [newer]
    expect(await sweepKept({ cfg: cfg(), core, size: async () => 1, claudeRoot })).toEqual([newer])
    expect(await listKept({ workRoot })).toEqual([])
    // Nothing kept: no call to core.
    const calls = fake.named('kept_sessions').length
    await sweepKept({ cfg: cfg(), core })
    expect(fake.named('kept_sessions')).toHaveLength(calls)
  })

  it('forgets an entry whose worktree is gone and tells core', async () => {
    const [older, newer] = await twoKept()
    const gone = (await listKept({ workRoot })).find((k) => k.sessionId === older)!
    git(clone, 'worktree', 'remove', '--force', gone.dir)
    await sweepKept({ cfg: cfg(), core, size: async () => 1 })
    expect(fake.named('kept_sessions').at(-1)!.args).toEqual({ kept: [newer], dropped: [older] })
    expect((await listKept({ workRoot })).map((k) => k.sessionId)).toEqual([newer])
  })

  it('removes only a session id\'s own Claude files', async () => {
    const root = join(tmp.dir, 'cp')
    mkdirSync(join(root, 'p'), { recursive: true })
    writeFileSync(join(root, 'p', 'keep-me.jsonl'), '{}\n')
    writeFileSync(join(root, 'p', 'abc.jsonl'), '{}\n')
    await removeClaudeSession('abc', root)
    await removeClaudeSession('../p', root)
    expect(existsSync(join(root, 'p', 'abc.jsonl'))).toBe(false)
    expect(existsSync(join(root, 'p', 'keep-me.jsonl'))).toBe(true)
    expect(existsSync(join(root, 'p'))).toBe(true)
  })
})
