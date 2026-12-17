import { parentPort } from 'node:worker_threads'
import { sanitizeMockHtml, storedMock } from './mock.js'

/**
 * The mock page sanitizer in a worker thread (security review of PR #181, M3): a runner's page is untrusted and up to
 * 1.2 MB, so it is sanitized off core's event loop, and the parent ends the worker at a time limit. One page per
 * message; the answer is the stored page or the reason it was refused.
 */
parentPort!.on('message', (raw: string) => {
  try {
    const clean = sanitizeMockHtml(raw)
    parentPort!.postMessage({ ok: true, html: storedMock(clean), removed: clean.removed })
  } catch (err) {
    parentPort!.postMessage({ ok: false, reason: err instanceof Error ? err.message : 'import_failed' })
  }
})
