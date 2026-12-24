import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { PresentationDeck } from '@yoda/shared'

const TIMEOUT_MS = 60_000

/**
 * `presentationToPptx` in a worker with a heap limit and no environment (no secrets), as the mock pages are
 * (workspace/mock-isolated.ts). The job queue makes one presentation at a time, so there is one worker at most. The
 * worker is `pptx-worker.js` next to the bundle in production (build.mjs), the TypeScript source through tsx otherwise.
 */
export function pptxIsolated(deck: PresentationDeck, pictures: ReadonlyMap<string, Buffer>, signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const worker = new Worker(workerFile(), { resourceLimits: { maxOldGenerationSizeMb: 512 }, env: {} })
    let done = false
    const finish = (fn: () => void) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      void worker.terminate()
      fn()
    }
    const stop = () => finish(() => reject(new Error('pptx_stopped')))
    const timer = setTimeout(() => finish(() => reject(new Error('pptx_timeout'))), TIMEOUT_MS)
    signal?.addEventListener('abort', stop, { once: true })
    worker.once('message', (m: { ok: true; file: Uint8Array } | { ok: false; reason: string }) =>
      finish(() => (m.ok ? resolve(Buffer.from(m.file.buffer, m.file.byteOffset, m.file.byteLength)) : reject(new Error(m.reason)))),
    )
    worker.once('error', (err) => finish(() => reject(err)))
    worker.once('exit', () => finish(() => reject(new Error('pptx_worker_ended'))))
    worker.postMessage({ deck, pictures })
  })
}

function workerFile(): URL {
  const here = import.meta.url
  if (!here.endsWith('.ts')) return new URL('./pptx-worker.js', here)
  const tsx = pathToFileURL(createRequire(here).resolve('tsx/esm/api').replace(/\.cjs$/, '.mjs')).href
  const code = `const { register } = await import(${JSON.stringify(tsx)}); register(); await import(${JSON.stringify(new URL('./pptx-worker.ts', here).href)})`
  return new URL(`data:text/javascript,${encodeURIComponent(code)}`)
}
