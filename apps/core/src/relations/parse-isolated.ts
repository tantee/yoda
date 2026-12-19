import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { AnalyzeInput, RepoFindings } from './parse.js'

/**
 * A repository's files are parsed here, in a worker thread (security review of PR #211, B1): one push of a crafted
 * manifest must never stop core (its API, webhooks and jobs share one event loop). The parsers are linear
 * (parse.ts), and this is the second line: one repository at a time (`PARSE_WORKERS_MAX`), in a worker with a heap
 * limit and no environment, ended after `parseBudgetMs` (2 seconds a file, at most 20) with `parse_timeout`.
 *
 * The worker is `relations-parse-worker.js` next to the bundle in production (build.mjs), the TypeScript source
 * through tsx in development and tests.
 */
export const PARSE_WORKERS_MAX = 1
export const PARSE_MS_PER_FILE = 2_000
export const PARSE_MS_MAX = 20_000

/** Why a repository's files gave nothing: the time limit, or the heap limit (`too_large`). */
export class ParseRefused extends Error {}

export const parseBudgetMs = (files: number) => Math.min(PARSE_MS_MAX, PARSE_MS_PER_FILE * Math.max(1, files))

function workerFile(): URL {
  const here = import.meta.url
  if (!here.endsWith('.ts')) return new URL('./relations-parse-worker.js', here)
  const tsx = pathToFileURL(createRequire(here).resolve('tsx/esm/api').replace(/\.cjs$/, '.mjs')).href
  const code = `const { register } = await import(${JSON.stringify(tsx)}); register(); await import(${JSON.stringify(new URL('./parse-worker.ts', here).href)})`
  return new URL(`data:text/javascript,${encodeURIComponent(code)}`)
}

let running = 0
const waiting: (() => void)[] = []

async function slot<T>(work: () => Promise<T>): Promise<T> {
  if (running < PARSE_WORKERS_MAX && !waiting.length) running++
  else await new Promise<void>((go) => waiting.push(go))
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

function inWorker(input: AnalyzeInput, timeoutMs: number): Promise<RepoFindings> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerFile(), { resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 }, env: {} })
    let done = false
    const finish = (fn: () => void) => {
      if (done) return
      done = true
      clearTimeout(timer)
      void worker.terminate()
      fn()
    }
    const timer = setTimeout(() => finish(() => reject(new ParseRefused('parse_timeout'))), timeoutMs)
    worker.once('message', (m: { ok: true; findings: RepoFindings } | { ok: false }) => finish(() => (m.ok ? resolve(m.findings) : reject(new ParseRefused('parse_failed')))))
    worker.once('error', (err: Error & { code?: string }) => finish(() => reject(new ParseRefused(err.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'too_large' : 'parse_failed'))))
    worker.once('exit', () => finish(() => reject(new ParseRefused('parse_failed'))))
    worker.postMessage(input)
  })
}

/** What one repository's files say, parsed in the worker; rejects with `ParseRefused` (`parse_timeout`, `too_large`, `parse_failed`). */
export function analyzeRepoIsolated(input: AnalyzeInput, opts: { timeoutMs?: number } = {}): Promise<RepoFindings> {
  return slot(() => inWorker(input, opts.timeoutMs ?? parseBudgetMs(input.files.length)))
}
