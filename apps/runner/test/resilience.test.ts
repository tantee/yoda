import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RunnerConfig } from '../src/config.js'
import { McpToolError, type CoreClient } from '../src/core.js'
import { fakeExecutor, type ExecutorInput, type ExecutorResult } from '../src/executors/index.js'
import { startLoop } from '../src/loop.js'
import { isTransient, retryTransient } from '../src/net.js'
import { loadRunState, runStatePath } from '../src/runstate.js'
import { RESUME_PROMPT, workTask } from '../src/work.js'
import { availableTask, BRANCH, FakeCore } from './fake-core.js'
import { git, isolateGit, makeOrigin, tempDir, TOKEN } from './helpers.js'

const TASK_ID = '00000000-0000-4000-8000-0000000000c1'
const HOUR = 3_600_000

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

const cfg = (over: Record<string, unknown> = {}) =>
  RunnerConfig.parse({ coreUrl: 'https://core.example.invalid', token: TOKEN, executor: 'fake', pullCheckImage: false, workRoot, repos: { 'group/demo': { clonePath: clone } }, ...over })
/** No real waiting between retries. */
const noSleep = async () => undefined
const originBranches = () => git(origin, 'for-each-ref', '--format=%(refname)', 'refs/heads')

const commitFile = ({ dir }: ExecutorInput): ExecutorResult => {
  writeFileSync(join(dir, 'change.txt'), 'hello\n')
  git(dir, 'add', 'change.txt')
  git(dir, 'commit', '-q', '-m', 'feat: change')
  return { ok: true, summary: 'Added change.txt.', needsHuman: false }
}

describe('isTransient and retryTransient', () => {
  it('retries what failed on the way to core, never an answer from core', () => {
    expect(isTransient(new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }) }))).toBe(true)
    expect(isTransient(Object.assign(new Error('getaddrinfo EAI_AGAIN core'), { code: 'EAI_AGAIN' }))).toBe(true)
    expect(isTransient(new StreamableHTTPError(502, 'Bad Gateway'))).toBe(true)
    expect(isTransient(new StreamableHTTPError(503, 'Service Unavailable'))).toBe(true)
    expect(isTransient(new Error("fatal: unable to access 'https://git.example/x.git/': Could not resolve host: git.example"))).toBe(true)
    expect(isTransient(new StreamableHTTPError(400, 'Bad Request'))).toBe(false)
    expect(isTransient(new McpToolError('invalid_state', 'run_not_active'))).toBe(false)
    expect(isTransient(new McpToolError('unauthorized'))).toBe(false)
    expect(isTransient(new Error('push refused: default_branch'))).toBe(false)
  })

  it('retries with backoff until it works, and gives up at the deadline', async () => {
    let calls = 0
    const waits: number[] = []
    const sleep = async (ms: number) => void waits.push(ms)
    const out = await retryTransient(
      async () => {
        if (++calls < 4) throw new TypeError('fetch failed')
        return 'ok'
      },
      { until: () => Date.now() + HOUR, sleep },
    )
    expect(out).toBe('ok')
    expect(waits).toEqual([2000, 4000, 8000])
    await expect(retryTransient(async () => Promise.reject(new TypeError('fetch failed')), { until: () => Date.now() + 5000, sleep })).rejects.toThrow('fetch failed')
    await expect(retryTransient(async () => Promise.reject(new McpToolError('invalid_state', 'x')), { until: () => Date.now() + HOUR, sleep })).rejects.toBeInstanceOf(McpToolError)
  })
})

describe('workTask through a network outage', () => {
  it('a submit that fails on the network is retried until core is back: the run is submitted, not failed', async () => {
    fake.holdMs = 24 * HOUR
    const lines: string[] = []
    const res = await workTask(
      {
        cfg: cfg(),
        core,
        log: (l) => lines.push(l),
        sleep: noSleep,
        executor: fakeExecutor((input) => {
          // The network drops as the agent finishes: the next four calls to core are lost.
          fake.offline = 4
          return commitFile(input)
        }),
      },
      { taskId: TASK_ID },
    )
    expect(res).toMatchObject({ status: 'submitted' })
    expect(fake.dropped.length).toBe(4)
    expect(fake.named('submit_result')).toHaveLength(1)
    expect(fake.named('release_task')).toHaveLength(0)
    expect(originBranches()).toContain(`refs/heads/${BRANCH}`)
    expect(lines.some((l) => /cannot reach core .*keeps the run until/.test(l))).toBe(true)
    expect(lines).toContain(`run ${res.runId}: core is reachable again`)
  })

  it('without a hold, retries stop at the lease, and the run is not reported as anything it is not', async () => {
    fake.leaseMs = 1_000
    const res = await workTask(
      {
        cfg: cfg(),
        core,
        sleep: noSleep,
        executor: fakeExecutor(() => {
          fake.offline = true
          return { ok: true, summary: 'Done.', needsHuman: false }
        }),
      },
      { taskId: TASK_ID },
    )
    // Core cannot be told: the run fails here and core's lease sweep ends it there.
    expect(res.status).toBe('failed')
    expect(fake.named('submit_result')).toHaveLength(0)
  })

  it('an agent that stopped on a network or API error is resumed in the same session once core answers', async () => {
    fake.holdMs = 24 * HOUR
    const seen: ExecutorInput[] = []
    const lines: string[] = []
    const res = await workTask(
      {
        cfg: cfg(),
        core,
        log: (l) => lines.push(l),
        sleep: noSleep,
        executor: fakeExecutor((input) => {
          seen.push(input)
          if (seen.length === 1) {
            fake.offline = 2 // still down when the runner first checks
            return { ok: false, summary: 'claude failed (error_during_execution): API Error: Connection error.', needsHuman: false, retryable: true }
          }
          return commitFile(input)
        }),
      },
      { taskId: TASK_ID },
    )
    expect(res).toMatchObject({ status: 'submitted' })
    expect(seen.map((s) => s.session)).toEqual([
      { id: res.runId, resume: false },
      { id: res.runId, resume: true },
    ])
    expect(seen[1]!.prompt).toBe(RESUME_PROMPT)
    expect(seen[1]!.dir).toBe(seen[0]!.dir)
    expect(fake.named('release_task')).toHaveLength(0)
    expect(lines.some((l) => l.includes('resuming it when the network is back (1/5)'))).toBe(true)
  })

  it('gives up after agentResumes resumes and fails the run with the agent\'s error', async () => {
    let n = 0
    const res = await workTask(
      {
        cfg: cfg({ agentResumes: 2 }),
        core,
        sleep: noSleep,
        executor: fakeExecutor(() => (n++, { ok: false, summary: 'API Error: 529 Overloaded', needsHuman: false, retryable: true })),
      },
      { taskId: TASK_ID },
    )
    expect(n).toBe(3)
    expect(res.status).toBe('failed')
    expect(String(fake.named('release_task')[0]!.args.reason)).toContain('529 Overloaded')
  })
})

describe('a runner restart while core holds the run', () => {
  it('a stop keeps the run (worktree, session, state) and the restarted runner continues it in the same session', async () => {
    fake.holdMs = 24 * HOUR
    fake.tasks = [availableTask(TASK_ID)]
    const stop = new AbortController()
    let firstDir = ''
    // First process: the agent is working (it committed) when the service stops.
    const first = startLoop(
      {
        cfg: cfg(),
        core,
        sleep: noSleep,
        signal: stop.signal,
        executor: fakeExecutor(async (input) => {
          firstDir = input.dir
          commitFile(input)
          stop.abort()
          return { ok: false, summary: 'claude was stopped', needsHuman: false }
        }),
      },
      { once: true },
    )
    expect(await first).toBe(0)
    const runId = [...fake.runs.keys()][0]!
    expect(fake.named('release_task')).toHaveLength(0)
    expect(fake.runs.get(runId)!.state).toBe('running')
    expect(existsSync(firstDir)).toBe(true)
    expect(await loadRunState(cfg(), runId)).toMatchObject({ runId, sessionStarted: true })

    // Second process: it continues its held run first, from the same worktree and session.
    const seen: ExecutorInput[] = []
    const lines: string[] = []
    expect(
      await startLoop(
        {
          cfg: cfg(),
          core,
          sleep: noSleep,
          log: (l) => lines.push(l),
          executor: fakeExecutor((input) => {
            seen.push(input)
            return { ok: true, summary: 'Finished the change.', needsHuman: false }
          }),
        },
        { once: true },
      ),
    ).toBe(0)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.dir).toBe(firstDir)
    expect(seen[0]!.session).toEqual({ id: runId, resume: true })
    expect(fake.named('claim_task')).toHaveLength(1)
    expect(fake.runs.get(runId)!.state).toBe('succeeded')
    // The first process's commit was pushed by the second.
    expect(git(origin, 'show', `${BRANCH}:change.txt`)).toBe('hello')
    expect(existsSync(runStatePath(cfg(), runId))).toBe(false)
    expect(existsSync(firstDir)).toBe(false)
    expect(lines).toContain(`yoda-runner: run ${runId} was held for this runner; continuing it`)
  })

  it('a held run this machine has no state for is released without a strike, so the next run takes over', async () => {
    fake.holdMs = 24 * HOUR
    const { runId } = await core.claimTask({ taskId: TASK_ID })
    let ran = false
    await startLoop({ cfg: cfg(), core, sleep: noSleep, executor: fakeExecutor(() => ((ran = true), { ok: true, summary: 'x', needsHuman: false })) }, { once: true })
    expect(ran).toBe(false)
    expect(fake.named('release_task')[0]!.args).toMatchObject({ runId, failed: false, reason: 'runner_lost_state: no local state for the run' })
    // Nothing was set up for it on this machine.
    expect(existsSync(workRoot) ? readdirSync(workRoot).filter((d) => d !== 'clones') : []).toEqual([])
  })

  it('without a hold from core (an older core, or no hold set), a stop releases the run as before', async () => {
    fake.tasks = [availableTask(TASK_ID)]
    const stop = new AbortController()
    await startLoop(
      { cfg: cfg(), core, sleep: noSleep, signal: stop.signal, executor: fakeExecutor(() => (stop.abort(), { ok: false, summary: 'claude was stopped', needsHuman: false })) },
      { once: true },
    )
    expect(fake.named('release_task')[0]!.args).toMatchObject({ failed: false, reason: 'runner_stopped' })
  })
})
