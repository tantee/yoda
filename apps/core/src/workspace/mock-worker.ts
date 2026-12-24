import { parentPort } from 'node:worker_threads'
import { sanitizeMockHtml, type KitPage } from './mock.js'

/**
 * The mock page sanitizer in a worker thread (re-reviews of PR #181, M3, M4): the pre-parse scan, parse5 and the
 * allow-list all run here, never on core's event loop, and the parent ends the worker at a time limit. One page per
 * message; the answer is the sanitized page or the reason it was refused.
 */
parentPort!.on('message', ({ raw, kit }: { raw: string; kit: KitPage | null }) => {
  try {
    const clean = sanitizeMockHtml(raw, kit)
    parentPort!.postMessage({ ok: true, head: clean.head, body: clean.body, removed: clean.removed })
  } catch (err) {
    parentPort!.postMessage({ ok: false, reason: err instanceof Error ? err.message : 'import_failed' })
  }
})
