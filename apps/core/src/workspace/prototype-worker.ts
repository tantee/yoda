import { parentPort } from 'node:worker_threads'
import { buildPrototype, ProtoRefused } from './prototype-zip.js'

/**
 * A runner's prototype zip read and its pages made self-contained, in a worker thread (security review of PR #199,
 * B1, M1): the inflating and the page scans never run on core's event loop, and the parent ends the worker at a time
 * limit (its heap is limited too). One zip per message; the answer is the screen list and the pages, or why the zip
 * was refused.
 */
type Job = { data: Uint8Array; keys: string[] | null; max: number; view: boolean }
parentPort!.on('message', (job: Job) => {
  try {
    parentPort!.postMessage({ ok: true, ...buildPrototype(job.data, job) })
  } catch (err) {
    parentPort!.postMessage({ ok: false, reason: err instanceof ProtoRefused ? err.message : 'import_failed' })
  }
})
