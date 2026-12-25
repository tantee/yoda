import type { FastifyInstance, FastifyReply } from 'fastify'
import { createHash } from 'node:crypto'
import { fetchSetupScript } from '../infra/ssh/setup-link.js'
import { RateLimiter } from '../settings/rate-limit.js'

/**
 * `GET /s/<token>` (outside: `/api/s/<token>`), 1.123.0: the key-only Add server script for `curl … | sudo sh`, with no
 * sign-in (infra/ssh/setup-link.ts says what a token is worth). Everything it can answer may end up in a root shell, so
 * every answer is plain text that is safe to run: the script, or a refusal that prints one line and stops. A refusal is
 * an HTTP error, so `curl -f` and wget print nothing, and it never says why.
 */

const refusal = (text: string) => `# Yoda\necho '${text}' >&2\nexit 1\n`
const ENDED = refusal('Yoda: this command does not work any more. Make a new one on the Add server page.')
const SLOW_DOWN = refusal('Yoda: too many tries. Wait a minute, then run the command again.')
const GET_ONLY = refusal('Yoda: use GET.')

function plain(reply: FastifyReply): FastifyReply {
  return reply
    .header('content-type', 'text/plain; charset=utf-8')
    .header('cache-control', 'no-store')
    .header('x-content-type-options', 'nosniff')
    .header('x-robots-tag', 'noindex, nofollow, noarchive')
    .header('referrer-policy', 'no-referrer')
    .header('content-security-policy', "default-src 'none'; frame-ancestors 'none'; sandbox")
}

export function setupScriptRoutes(app: FastifyInstance): void {
  // One hospital's servers often share one address, so the limit per address is wide; the token is not guessable anyway.
  const perAddress = new RateLimiter([{ max: 60, windowMs: 60_000 }])
  // Each fetch is an audit row. Per token and address, so a scanner that keeps asking does not lock the server out.
  const perToken = new RateLimiter([{ max: 10, windowMs: 60_000 }, { max: 40, windowMs: 15 * 60_000 }])

  app.get<{ Params: { token: string } }>('/s/:token', { config: { public: true }, exposeHeadRoute: false }, async (request, reply) => {
    plain(reply)
    let r = perAddress.take(request.ip)
    if (r.ok) r = perToken.take(`${createHash('sha256').update(request.params.token).digest('base64url')} ${request.ip}`)
    if (!r.ok) return reply.status(429).header('retry-after', String(r.retryAfter)).send(SLOW_DOWN)
    const script = await fetchSetupScript(app.deps.db, request.params.token, request.ip)
    return script === null ? reply.status(404).send(ENDED) : reply.send(script)
  })

  // Answered here, so the framework never writes the address in a "route not found" line. No body is read.
  app.route({
    method: ['HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    url: '/s/:token',
    config: { public: true },
    onRequest: async (_request, reply) => plain(reply).status(405).header('allow', 'GET').send(GET_ONLY),
    handler: async () => undefined,
  })
}
