import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { MOCK_HTML_MAX_BYTES } from '@yoda/shared'
import type { KitPage } from './mock.js'

/**
 * Every mock page is sanitized here, in a worker thread (re-reviews of PR #181, M3, M4, L11, L12): a runner's import,
 * the AI's sketches and the view of a stored page. Core's event loop never parses a page, nor runs the pre-parse scan.
 *
 * - A page longer than the sanitizer reads (`MOCK_HTML_MAX_BYTES` × 3 characters) is refused first (`mock_too_large`).
 * - At most `MOCK_WORKERS_MAX` pages are sanitized at once; later ones wait in a queue. Each worker has a heap limit
 *   and no environment (no secrets).
 * - Views come first (re-review 3 of PR #181, L13): a runner's import and a sketch (`wait`) use at most
 *   `MOCK_BACKGROUND_MAX` of the workers, so a slow hand-back never holds them all, and a freed worker goes to a
 *   waiting view before a waiting import. A view is refused with `mock_busy` when `MOCK_QUEUE_MAX` views already wait.
 * - A page saved by hand (`hand`, 1.96.0; security review of #190, M1) shares the imports' and sketches' workers but
 *   waits behind them, in its own queue of at most `MOCK_HAND_QUEUE_MAX`: beyond that it is refused with `mock_busy`.
 *   A person's saves are not bounded by a job queue or a day's limit, so they must never hold up an import or a sketch,
 *   nor pile up in memory. A hand save is stopped after `MOCK_HAND_TIMEOUT_MS` (not 5 s), and one workspace's saves
 *   hold at most `MOCK_HAND_PER_KEY` places (running or waiting), so a few editors saving slow pages cannot keep the
 *   queue full for everyone else (re-review of #190, N1).
 * - Past `timeoutMs` the worker is ended and the page refused (`mock_timeout`).
 *
 * Resolves to the sanitized page (`Sanitized`: head, body, what was taken out), or rejects with the reason
 * (`mock_too_large`, `mock_too_complex`, `mock_timeout`, `mock_busy`, `import_failed`). A `MockRefused` error is the
 * page's own fault (too large, or the sanitizer refused it) and comes again for the same page; any other (a time
 * limit, a worker that failed) may not.
 *
 * The worker is `mock-worker.js` next to the bundle in production (build.mjs builds it), and the TypeScript source
 * through tsx in development and tests.
 */
export const MOCK_WORKER_TIMEOUT_MS = 5_000
export const MOCK_WORKERS_MAX = 2
export const MOCK_QUEUE_MAX = 64
/** Workers an import or a sketch may hold at once; the rest are kept for views. */
export const MOCK_BACKGROUND_MAX = MOCK_WORKERS_MAX - 1
/** Hand saves that may wait for a worker at once (the rest are refused with `mock_busy`). */
export const MOCK_HAND_QUEUE_MAX = 4
/** A hand save's time limit: a page the editor made sanitizes well within it (a 400 KB page in a few hundred ms). */
export const MOCK_HAND_TIMEOUT_MS = 2_000
/** Hand saves of one workspace (its `handKey`) running or waiting at once; more are refused with `mock_busy`. */
export const MOCK_HAND_PER_KEY = 2

/** The page itself was refused (the same page always is): too large, too complex, or the sanitizer threw on it. */
export class MockRefused extends Error {}

export type SanitizedPage = { head: string; body: string; removed: string[] }

function workerFile(): URL {
  const here = import.meta.url
  if (!here.endsWith('.ts')) return new URL('./mock-worker.js', here)
  // Development and tests: a tiny ES module registers tsx in the worker, then loads the TypeScript source.
  const tsx = pathToFileURL(createRequire(here).resolve('tsx/esm/api').replace(/\.cjs$/, '.mjs')).href
  const code = `const { register } = await import(${JSON.stringify(tsx)}); register(); await import(${JSON.stringify(new URL('./mock-worker.ts', here).href)})`
  return new URL(`data:text/javascript,${encodeURIComponent(code)}`)
}

type Lane = 'view' | 'background' | 'hand'
let running = 0
let background = 0
const queues: Record<Lane, (() => void)[]> = { view: [], background: [], hand: [] }
/** Hand saves running or waiting, per workspace. */
const handHeld = new Map<string, number>()

/** Workers running and pages waiting now (for tests). */
export function mockWorkerLoad(): { running: number; background: number; waiting: number; views: number; hands: number } {
  return { running, background, waiting: queues.view.length + queues.background.length + queues.hand.length, views: queues.view.length, hands: queues.hand.length }
}

const free = (lane: Lane) => running < MOCK_WORKERS_MAX && (lane === 'view' || background < MOCK_BACKGROUND_MAX)
function take(lane: Lane): void {
  running++
  if (lane !== 'view') background++
}
/** Hands freed workers out: waiting views first, then imports and sketches within their share, then hand saves. */
function pump(): void {
  for (const lane of ['view', 'background', 'hand'] as const) {
    while (queues[lane].length && free(lane)) {
      take(lane)
      queues[lane].shift()!()
    }
  }
}

async function slot<T>(lane: Lane, work: () => Promise<T>): Promise<T> {
  // A hand save goes first only when no import or sketch waits either.
  if (free(lane) && !queues[lane].length && (lane !== 'hand' || !queues.background.length)) take(lane)
  else {
    if (lane === 'view' && queues.view.length >= MOCK_QUEUE_MAX) throw new Error('mock_busy')
    if (lane === 'hand' && queues.hand.length >= MOCK_HAND_QUEUE_MAX) throw new Error('mock_busy')
    // The worker is taken for this page by `pump` before it is woken.
    await new Promise<void>((go) => queues[lane].push(go))
  }
  try {
    return await work()
  } finally {
    running--
    if (lane !== 'view') background--
    pump()
  }
}

function inWorker(raw: string, timeoutMs: number, kit: KitPage | null): Promise<SanitizedPage> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerFile(), { resourceLimits: { maxOldGenerationSizeMb: 256 }, env: {} })
    let done = false
    const finish = (fn: () => void) => {
      if (done) return
      done = true
      clearTimeout(timer)
      void worker.terminate()
      fn()
    }
    const timer = setTimeout(() => finish(() => reject(new Error('mock_timeout'))), timeoutMs)
    worker.once('message', (m: ({ ok: true } & SanitizedPage) | { ok: false; reason: string }) =>
      finish(() => (m.ok ? resolve({ head: m.head, body: m.body, removed: m.removed }) : reject(new MockRefused(m.reason)))),
    )
    worker.once('error', () => finish(() => reject(new Error('import_failed'))))
    worker.once('exit', () => finish(() => reject(new Error('import_failed'))))
    worker.postMessage({ raw, kit })
  })
}

/**
 * `wait`: a runner's import or an AI sketch, bounded by the job queue and the sketch limits (only those: a hand save
 * is not): never refused as busy, and kept to its share of the workers. `hand`: a page a person saved: in the same
 * share, after every waiting import and sketch, refused with `mock_busy` when `MOCK_HAND_QUEUE_MAX` already wait or
 * its workspace (`handKey`) already holds `MOCK_HAND_PER_KEY` places; its time limit is `MOCK_HAND_TIMEOUT_MS`.
 * Neither: a view: served first, refused with `mock_busy` when the queue of views is full. `kit`: a page in Yoda's look.
 */
export async function sanitizeIsolated(raw: string, opts: { timeoutMs?: number; wait?: boolean; hand?: boolean; handKey?: string; kit?: KitPage | null } = {}): Promise<SanitizedPage> {
  if (raw.length > MOCK_HTML_MAX_BYTES * 3) throw new MockRefused('mock_too_large')
  if (opts.hand) {
    const key = opts.handKey ?? ''
    const held = handHeld.get(key) ?? 0
    if (held >= MOCK_HAND_PER_KEY) throw new Error('mock_busy')
    handHeld.set(key, held + 1)
    try {
      return await slot('hand', () => inWorker(raw, opts.timeoutMs ?? MOCK_HAND_TIMEOUT_MS, opts.kit ?? null))
    } finally {
      const left = (handHeld.get(key) ?? 1) - 1
      if (left) handHeld.set(key, left)
      else handHeld.delete(key)
    }
  }
  return slot(opts.wait ? 'background' : 'view', () => inWorker(raw, opts.timeoutMs ?? MOCK_WORKER_TIMEOUT_MS, opts.kit ?? null))
}
