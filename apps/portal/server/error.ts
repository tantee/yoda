import { STATUS_CODES } from 'node:http'
import { maskFeedToken } from '@yoda/shared'

type Failure = Error & { statusCode?: number; unhandled?: boolean; fatal?: boolean }

/**
 * The portal's error answers for everything but a browser's page (nuxt.config.ts puts this before Nuxt's handler).
 * Nitro's own JSON quotes the address, and `curl … | sh` without -f would run a `$(…)` in it (security review of #286,
 * S1); so no answer here holds anything from the request. The Add server script's address (`/api/s/…`), whose content
 * is meant for `sh`, gets a line of shell; when core is down, for example.
 */
export default function errorAnswer(error: Failure, event: Parameters<typeof getRequestHeader>[0]) {
  if (import.meta.dev || event.handled) return
  if (getRequestHeader(event, 'accept')?.includes('text/html')) return
  const status = error.statusCode ?? 500
  if (error.unhandled || error.fatal) console.error(`[request error] [${event.method}] ${maskFeedToken(event.path)}\n`, error)
  const script = /^\/+api\/+(s|%73)(\/|%2f)/i.test(event.path)
  setResponseHeaders(event, {
    'content-type': script ? 'text/plain; charset=utf-8' : 'application/json',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  })
  setResponseStatus(event, status, STATUS_CODES[status] ?? 'Error')
  return send(
    event,
    script
      ? "# Yoda\necho 'Yoda: no answer right now. Wait a minute, then run the command again.' >&2\nexit 1\n"
      : JSON.stringify({ error: true, statusCode: status, statusMessage: STATUS_CODES[status] ?? 'Error' }),
  )
}
