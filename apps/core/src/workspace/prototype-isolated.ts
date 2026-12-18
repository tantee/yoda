import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { ProtoBuild } from './prototype-zip.js'

/**
 * A runner's prototype zip is read here, in a worker thread (security review of PR #199, B1, M1): the mockup viewer's
 * prototype page and the design workspace's import of a runner round. Core's event loop never inflates a zip nor
 * scans its pages.
 *
 * - One zip at a time (`PROTO_WORKERS_MAX`), in one worker (no inflater threads of its own) with a heap limit, no
 *   environment, and a time limit (`PROTO_TIMEOUT_MS`, then `mock_timeout`).
 * - A view waits behind at most `PROTO_QUEUE_MAX` others, else it is refused with `mock_busy`; an import (`wait`) is
 *   bounded by its job queue and always waits. The zip is read from storage only once its turn has come.
 * - What the zip really holds is what is counted (prototype-zip.ts): an entry past 5 MB, 40 MB in all or 500 entries
 *   refuse the zip (`ProtoRefused`, the same zip always is).
 *
 * The worker is `prototype-worker.js` next to the bundle in production (build.mjs), the TypeScript source through tsx
 * in development and tests.
 */
export const PROTO_WORKERS_MAX = 1
export const PROTO_QUEUE_MAX = 4
export const PROTO_TIMEOUT_MS = 15_000
/**
 * Reading the zip from storage, inside the worker's place (re-review 2 of PR #199, N2): a stalled read is aborted
 * and the place given back (`storage_timeout`, not the zip's fault, so never kept as its outcome).
 */
export const PROTO_READ_TIMEOUT_MS = 20_000

/** The zip itself was refused (the same zip always is). */
export class PrototypeRefused extends Error {}

function workerFile(): URL {
  const here = import.meta.url
  if (!here.endsWith('.ts')) return new URL('./prototype-worker.js', here)
  const tsx = pathToFileURL(createRequire(here).resolve('tsx/esm/api').replace(/\.cjs$/, '.mjs')).href
  const code = `const { register } = await import(${JSON.stringify(tsx)}); register(); await import(${JSON.stringify(new URL('./prototype-worker.ts', here).href)})`
  return new URL(`data:text/javascript,${encodeURIComponent(code)}`)
}

let running = 0
const waiting: (() => void)[] = []

/** Zips being read and waiting now (for tests). */
export function prototypeWorkerLoad(): { running: number; waiting: number } {
  return { running, waiting: waiting.length }
}

async function slot<T>(wait: boolean, work: () => Promise<T>): Promise<T> {
  if (running < PROTO_WORKERS_MAX && !waiting.length) running++
  else {
    if (!wait && waiting.length >= PROTO_QUEUE_MAX) throw new Error('mock_busy')
    await new Promise<void>((go) => waiting.push(go))
  }
  try {
    return await work()
  } finally {
    running--
    const next = waiting.shift()
    if (next) {
      running++
      next()
    }
  }
}

function inWorker(data: Uint8Array, job: { keys: string[] | null; max: number; view: boolean }, timeoutMs: number): Promise<ProtoBuild> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerFile(), { resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 32 }, env: {} })
    let done = false
    const finish = (fn: () => void) => {
      if (done) return
      done = true
      clearTimeout(timer)
      void worker.terminate()
      fn()
    }
    const timer = setTimeout(() => finish(() => reject(new Error('mock_timeout'))), timeoutMs)
    worker.once('message', (m: ({ ok: true } & ProtoBuild) | { ok: false; reason: string }) =>
      finish(() => (m.ok ? resolve({ screens: m.screens, pages: m.pages }) : reject(new PrototypeRefused(m.reason)))),
    )
    // Out of memory (a page or zip built to be huge) is the zip's own fault: refused like the limits.
    worker.once('error', (err: Error & { code?: string }) => finish(() => reject(err.code === 'ERR_WORKER_OUT_OF_MEMORY' ? new PrototypeRefused('zip_too_large') : new Error('import_failed'))))
    worker.once('exit', () => finish(() => reject(new Error('import_failed'))))
    // The bytes are moved to the worker, not copied.
    const copy = data.byteOffset === 0 && data.byteLength === data.buffer.byteLength ? data : data.slice()
    worker.postMessage({ data: copy, ...job }, [copy.buffer as ArrayBuffer])
  })
}

/** The zip's bytes, or how to read them (null: larger than allowed). */
export type PrototypeSource = Uint8Array | ((signal: AbortSignal) => Promise<Uint8Array | null>)

/**
 * The zip's screens and the pages asked for (prototype-zip.ts `buildPrototype`). Rejects with `PrototypeRefused`
 * (the zip's own fault: `zip_too_large`, `zip_too_many`, `zip_corrupt`), or `mock_busy`, `mock_timeout`,
 * `import_failed`.
 *
 * A loader is called only once the build holds the worker's place (re-review of PR #199, M1): a view refused as busy
 * reads nothing, a waiting one holds no bytes, and at most one zip (`PROTOTYPE_MAX_BYTES`) is in core's heap at once.
 */
export function buildPrototypeIsolated(
  source: PrototypeSource,
  job: { keys: string[] | null; max: number; view: boolean },
  opts: { wait?: boolean; timeoutMs?: number; readTimeoutMs?: number } = {},
): Promise<ProtoBuild> {
  return slot(!!opts.wait, async () => {
    const data = typeof source === 'function' ? await readWithin(source, opts.readTimeoutMs ?? PROTO_READ_TIMEOUT_MS) : source
    if (!data) throw new PrototypeRefused('zip_too_large')
    return inWorker(data, job, opts.timeoutMs ?? PROTO_TIMEOUT_MS)
  })
}

/** The loader, aborted and refused as `storage_timeout` past `ms`: the worker's place is given back either way. */
async function readWithin(load: (signal: AbortSignal) => Promise<Uint8Array | null>, ms: number): Promise<Uint8Array | null> {
  const ctl = new AbortController()
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctl.abort()
      reject(new Error('storage_timeout'))
    }, ms)
  })
  try {
    return await Promise.race([load(ctl.signal), late])
  } finally {
    clearTimeout(timer)
  }
}
