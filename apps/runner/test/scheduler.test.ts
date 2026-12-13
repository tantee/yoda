import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RunnerConfig } from '../src/config.js'
import { McpToolError, type CoreClient } from '../src/core.js'
import { fakeExecutor, type FakeRun } from '../src/executors/index.js'
import { EXIT_ENVIRONMENT, Slots } from '../src/loop.js'
import { runInstances } from '../src/scheduler.js'
import { availableTask, FakeCore } from './fake-core.js'
import { isolateGit, makeOrigin, tempDir, TOKEN } from './helpers.js'

const taskId = (i: number, n: number) => `00000000-0000-4000-8000-00000000${i}0c${n}`

let tmp: ReturnType<typeof tempDir>
let clone: string
let lines: string[]
let clients: CoreClient[]

beforeEach(() => {
  tmp = tempDir()
  isolateGit(tmp.dir)
  ;({ clone } = makeOrigin(tmp.dir))
  lines = []
  clients = []
  clones.clear()
})
afterEach(async () => {
  for (const c of clients) await c.close().catch(() => undefined)
  tmp.remove()
})

/** Each instance its own clone, as two Yoda instances have their own repositories. */
const cfg = (name: string, maxConcurrent: number) =>
  RunnerConfig.parse({
    name,
    coreUrl: `https://${name}.example.invalid`,
    token: TOKEN,
    executor: 'fake',
    pullCheckImage: false,
    workRoot: join(tmp.dir, 'work', name),
    maxConcurrent,
    repos: { 'group/demo': { clonePath: clones.get(name) ?? clone } },
  })
const clones = new Map<string, string>()

/** Polls again almost at once; returns at once after a stop. */
const quick = (_ms: number, signal?: AbortSignal) => new Promise<void>((r) => (signal?.aborted ? r() : setTimeout(r, 5)))

describe('Slots', () => {
  it('counts taken slots and never goes below zero', () => {
    const s = new Slots(2)
    expect(s.tryTake()).toBe(true)
    expect(s.tryTake()).toBe(true)
    expect(s.tryTake()).toBe(false)
    expect(s.free).toBe(0)
    s.give()
    s.give()
    s.give()
    expect(s.free).toBe(2)
  })
})

describe('runInstances', () => {
  it('works every instance from one process, each up to its own maxConcurrent, all together up to the global cap', async () => {
    clones.set('b', makeOrigin(join(tmp.dir, 'b')).clone)
    const cores = { a: new FakeCore(), b: new FakeCore() }
    for (const [i, f] of [cores.a, cores.b].entries()) f.tasks = [1, 2, 3].map((n) => availableTask(taskId(i + 1, n)))
    const stop = new AbortController()
    const running = { a: 0, b: 0 }
    let peak = 0
    let peakA = 0
    let done = 0
    const run = (name: 'a' | 'b'): FakeRun => async () => {
      running[name]++
      peak = Math.max(peak, running.a + running.b)
      peakA = Math.max(peakA, running.a)
      await new Promise((r) => setTimeout(r, 30))
      running[name]--
      if (++done === 6) stop.abort()
      return { ok: true, summary: 'Checked, nothing to change.', needsHuman: false }
    }
    const code = await runInstances({
      instances: [cfg('a', 2), cfg('b', 2)],
      maxConcurrent: 3,
      connect: async (c) => {
        const client = await cores[c.name as 'a' | 'b'].connect()
        clients.push(client)
        return client
      },
      executor: (c) => fakeExecutor(run(c.name as 'a' | 'b')),
      log: (l) => void lines.push(l),
      signal: stop.signal,
      // Polls again at once (the abort above ends the loops).
      sleep: quick,
    })
    expect(code).toBe(0)
    expect(done).toBe(6)
    expect(peak).toBeLessThanOrEqual(3)
    expect(peakA).toBeLessThanOrEqual(2)
    expect(cores.a.named('submit_result')).toHaveLength(3)
    expect(cores.b.named('submit_result')).toHaveLength(3)
    expect(lines.some((l) => l.startsWith('[a] yoda-runner: polling https://a.example.invalid'))).toBe(true)
    expect(lines).toContain('yoda-runner: 2 instances, up to 3 tasks at once in all')
  })

  it('keeps the other instances working when one stops, and retries an unreachable core', async () => {
    const good = new FakeCore()
    good.tasks = [availableTask(taskId(1, 1))]
    const revoked = new FakeCore()
    revoked.tasks = [availableTask(taskId(2, 1))]
    revoked.override.claim_task = () => ({ error: { code: 'invalid_state', reason: 'runner_revoked' } })
    const stop = new AbortController()
    let attempts = 0
    const code = await runInstances({
      instances: [cfg('good', 1), cfg('revoked', 1), cfg('down', 1)],
      maxConcurrent: 3,
      connect: async (c) => {
        if (c.name === 'down') {
          attempts++
          throw new Error('connect ECONNREFUSED')
        }
        const client = await (c.name === 'good' ? good : revoked).connect()
        clients.push(client)
        return client
      },
      executor: () =>
        fakeExecutor(() => {
          setTimeout(() => stop.abort(), 50)
          return { ok: true, summary: 'done', needsHuman: false }
        }),
      log: (l) => void lines.push(l),
      signal: stop.signal,
      sleep: quick,
    })
    expect(code).toBe(1)
    expect(good.named('submit_result')).toHaveLength(1)
    expect(attempts).toBeGreaterThan(1)
    expect(lines.some((l) => l.includes('[revoked] yoda-runner: this instance stopped (exit 1)'))).toBe(true)
    expect(lines.some((l) => l.includes('[down] yoda-runner: cannot reach https://down.example.invalid'))).toBe(true)
  })

  it('ends an instance whose token core rejects, and stops all loops when this machine cannot work tasks', async () => {
    const a = new FakeCore()
    a.tasks = [availableTask(taskId(1, 1))]
    const stop = new AbortController()
    const code = await runInstances({
      instances: [cfg('a', 1), cfg('b', 1)],
      maxConcurrent: 2,
      connect: async (c) => {
        if (c.name === 'b') throw new McpToolError('unauthorized')
        const client = await a.connect()
        clients.push(client)
        return client
      },
      // The fake executor's "not installed" failure: fatal for every instance.
      executor: () => ({
        name: 'fake',
        run: async () => {
          const { EnvironmentError } = await import('../src/git.js')
          throw new EnvironmentError('the claude CLI is not installed', true)
        },
      }),
      log: (l) => void lines.push(l),
      signal: stop.signal,
      sleep: quick,
    })
    expect(code).toBe(EXIT_ENVIRONMENT)
    expect(lines.some((l) => l.includes('[b] yoda-runner: core rejected the runner token'))).toBe(true)
  })
})
