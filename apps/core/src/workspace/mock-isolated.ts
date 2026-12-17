import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'

/**
 * Sanitizes an untrusted page (a runner's prototype page) in a worker thread with a time limit and a heap limit (security
 * review of PR #181, M3), so a page built to be slow to parse never stalls core: past `timeoutMs` the worker is ended
 * and the page refused (`mock_timeout`). Resolves to the stored page (`storedMock`), or rejects with the reason
 * (`mock_too_complex`, `mock_too_large`, `mock_timeout`, `import_failed`).
 *
 * The worker is `mock-worker.js` next to the bundle in production (build.mjs builds it), and the TypeScript source
 * through tsx in development and tests.
 */
export const MOCK_WORKER_TIMEOUT_MS = 5_000

function workerFile(): { url: URL; execArgv: string[] } {
  const here = import.meta.url
  if (!here.endsWith('.ts')) return { url: new URL('./mock-worker.js', here), execArgv: [] }
  // Development and tests: a tiny ES module registers tsx in the worker, then loads the TypeScript source.
  const tsx = pathToFileURL(createRequire(here).resolve('tsx/esm/api').replace(/\.cjs$/, '.mjs')).href
  const code = `const { register } = await import(${JSON.stringify(tsx)}); register(); await import(${JSON.stringify(new URL('./mock-worker.ts', here).href)})`
  return { url: new URL(`data:text/javascript,${encodeURIComponent(code)}`), execArgv: [] }
}

export function sanitizeIsolated(raw: string, timeoutMs = MOCK_WORKER_TIMEOUT_MS): Promise<{ html: string; removed: string[] }> {
  const { url, execArgv } = workerFile()
  return new Promise((resolve, reject) => {
    const worker = new Worker(url, { execArgv, resourceLimits: { maxOldGenerationSizeMb: 256 }, env: {} })
    let done = false
    const finish = (fn: () => void) => {
      if (done) return
      done = true
      clearTimeout(timer)
      void worker.terminate()
      fn()
    }
    const timer = setTimeout(() => finish(() => reject(new Error('mock_timeout'))), timeoutMs)
    worker.once('message', (m: { ok: true; html: string; removed: string[] } | { ok: false; reason: string }) =>
      finish(() => (m.ok ? resolve({ html: m.html, removed: m.removed }) : reject(new Error(m.reason)))),
    )
    worker.once('error', () => finish(() => reject(new Error('import_failed'))))
    worker.once('exit', () => finish(() => reject(new Error('import_failed'))))
    worker.postMessage(raw)
  })
}
