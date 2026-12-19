import { parentPort } from 'node:worker_threads'
import { analyzeRepo, type AnalyzeInput } from './parse.js'

/**
 * One repository's files parsed in a worker thread (security review of PR #211, B1): the manifest, lock file and
 * contract parsers never run on core's event loop, and the parent ends the worker at a time limit (its heap is
 * limited too). One repository per message; the answer is what its files say.
 */
parentPort!.on('message', (job: AnalyzeInput) => {
  try {
    parentPort!.postMessage({ ok: true, findings: analyzeRepo(job) })
  } catch {
    parentPort!.postMessage({ ok: false })
  }
})
