import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { MOCK_HTML_MAX_BYTES } from '@yoda/shared'

/**
 * Every mock page is sanitized here, in a worker thread (re-reviews of PR #181, M3, M4, L11, L12): a runner's import,
 * the AI's sketches and the view of a stored page. Core's event loop never parses a page, nor runs the pre-parse scan.
 *
 * - A page longer than the sanitizer reads (`MOCK_HTML_MAX_BYTES` × 3 characters) is refused first (`mock_too_large`).
 * - At most `MOCK_WORKERS_MAX` pages are sanitized at once; later ones wait in a queue. A view is refused with
 *   `mock_busy` when `MOCK_QUEUE_MAX` pages already wait. Each worker has a heap limit and no environment (no secrets).
 * - Past `timeoutMs` the worker is ended and the page refused (`mock_timeout`).
 *
 * Resolves to the sanitized page (`Sanitized`: head, body, what was taken out), or rejects with the reason
 * (`mock_too_large`, `mock_too_complex`, `mock_timeout`, `mock_busy`, `import_failed`).
 *
 * The worker is `mock-worker.js` next to the bundle in production (build.mjs builds it), and the TypeScript source
 * through tsx in development and tests.
 */
export const MOCK_WORKER_TIMEOUT_MS = 5_000
export const MOCK_WORKERS_MAX = 2
export const MOCK_QUEUE_MAX = 64

export type SanitizedPage = { head: string; body: string; removed: string[] }

function workerFile(): URL {
  const here = import.meta.url
  if (!here.endsWith('.ts')) return new URL('./mock-worker.js', here)
  // Development and tests: a tiny ES module registers tsx in the worker, then loads the TypeScript source.
  const tsx = pathToFileURL(createRequire(here).resolve('tsx/esm/api').replace(/\.cjs$/, '.mjs')).href
  const code = `const { register } = await import(${JSON.stringify(tsx)}); register(); await import(${JSON.stringify(new URL('./mock-worker.ts', here).href)})`
  return new URL(`data:text/javascript,${encodeURIComponent(code)}`)
}

let running = 0
const waiting: (() => void)[] = []

/** Workers running and pages waiting now (for tests). */
export function mockWorkerLoad(): { running: number; waiting: number } {
  return { running, waiting: waiting.length }
}

async function slot<T>(wait: boolean, work: () => Promise<T>): Promise<T> {
  if (running >= MOCK_WORKERS_MAX) {
    if (!wait && waiting.length >= MOCK_QUEUE_MAX) throw new Error('mock_busy')
    await new Promise<void>((go) => waiting.push(go))
  } else running++
  try {
    return await work()
  } finally {
    // The slot passes straight to the next page waiting, else it is freed.
    const next = waiting.shift()
    if (next) next()
    else running--
  }
}

function inWorker(raw: string, timeoutMs: number): Promise<SanitizedPage> {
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
      finish(() => (m.ok ? resolve({ head: m.head, body: m.body, removed: m.removed }) : reject(new Error(m.reason)))),
    )
    worker.once('error', () => finish(() => reject(new Error('import_failed'))))
    worker.once('exit', () => finish(() => reject(new Error('import_failed'))))
    worker.postMessage(raw)
  })
}

/**
 * `wait`: never refused as busy (a runner's import and a sketch, already bounded by the job queue and the sketch
 * limits); a view (no `wait`) is refused with `mock_busy` when the queue is full.
 */
export async function sanitizeIsolated(raw: string, opts: { timeoutMs?: number; wait?: boolean } = {}): Promise<SanitizedPage> {
  if (raw.length > MOCK_HTML_MAX_BYTES * 3) throw new Error('mock_too_large')
  return slot(!!opts.wait, () => inWorker(raw, opts.timeoutMs ?? MOCK_WORKER_TIMEOUT_MS))
}
