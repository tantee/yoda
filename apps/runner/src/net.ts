import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { McpError } from '@modelcontextprotocol/sdk/types.js'
import { McpToolError } from './core.js'

/**
 * Network resilience (runner side). A call to core that fails on the network (the machine offline, Wi-Fi
 * dropped, DNS down, core restarting behind its proxy) is retried with backoff instead of failing the run; an
 * answer from core (a refusal, `McpToolError`) is never retried. Core holds a silent runner's run until its
 * `holdUntil` (core 1.25+), so retries may go on until then.
 */

const NET_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'ENETUNREACH',
  'ENETDOWN',
  'ECONNABORTED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
])
// Node's and git's words for a network failure (a push through a dropped connection says "Could not resolve host").
const NET_TEXT =
  /fetch failed|socket hang up|network ?(error|is unreachable|down)|getaddrinfo|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|Could not resolve host|Failed to connect to|Connection (timed out|refused|reset)|Operation timed out|The remote end hung up unexpectedly|early EOF/i
/** HTTP statuses that pass: a proxy or core restarting, a gateway timeout, rate limiting. */
const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504])

function codeOf(err: unknown): string | undefined {
  const e = err as { code?: unknown; cause?: { code?: unknown; cause?: { code?: unknown } } } | null
  for (const c of [e?.code, e?.cause?.code, e?.cause?.cause?.code]) if (typeof c === 'string') return c
  return undefined
}

/** A failure on the way to core (or core briefly unavailable), not an answer from it: worth retrying. */
export function isTransient(err: unknown): boolean {
  if (err instanceof McpToolError) return false
  if (err instanceof StreamableHTTPError) return typeof err.code === 'number' && RETRY_STATUS.has(err.code)
  // The SDK's own request timeout (-32001) and a closed connection (-32000).
  if (err instanceof McpError) return err.code === -32001 || err.code === -32000
  const code = codeOf(err)
  if (code && NET_CODES.has(code)) return true
  const message = err instanceof Error ? `${err.message} ${String((err as { cause?: unknown }).cause ?? '')}` : String(err)
  return NET_TEXT.test(message)
}

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>

export const sleepFor: Sleep = (ms, signal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })

/** Waits between retries: 2 s, 4 s, 8 s, … up to a minute. */
export const backoffMs = (attempt: number) => Math.min(60_000, 2_000 * 2 ** Math.min(attempt, 10))

export type RetryOpts = {
  /** Give up (rethrow the last error) once the clock passes this (ms since the epoch). */
  until: () => number
  signal?: AbortSignal
  sleep?: Sleep
  now?: () => number
  /** Called once when the first retry starts, and once when a retried call succeeds. */
  onRetry?: (err: unknown, attempt: number) => void
  onRecovered?: () => void
}

/**
 * Calls `fn`, retrying a transient failure (see `isTransient`) with backoff until `until()`; any other error, a
 * stop (`signal`), or the deadline rethrows. Core's run tools are idempotent or refuse a repeat (`submit_result`
 * of a finished run, `release_task` of an ended run), so a call whose answer was lost may be sent again.
 */
export async function retryTransient<T>(fn: () => Promise<T>, opts: RetryOpts): Promise<T> {
  const sleep = opts.sleep ?? sleepFor
  const now = opts.now ?? Date.now
  for (let attempt = 0; ; attempt++) {
    try {
      const out = await fn()
      if (attempt > 0) opts.onRecovered?.()
      return out
    } catch (err) {
      if (!isTransient(err) || opts.signal?.aborted) throw err
      const wait = backoffMs(attempt)
      if (now() + wait > opts.until()) throw err
      opts.onRetry?.(err, attempt)
      await sleep(wait, opts.signal)
      if (opts.signal?.aborted) throw err
    }
  }
}
