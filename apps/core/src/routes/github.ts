import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { HttpError } from '../auth/plugin.js'
import { connectionById, hostScope, type ResolvedConnection } from '../code-hosts/connections.js'
import { handleGitHubWebhook, signatureMatches } from '../github/webhook.js'

const WEBHOOK_BODY_LIMIT = 1024 * 1024
const Delivery = z.string().trim().min(1).max(200)
const EventName = z.string().trim().regex(/^[a-z_]{1,64}$/)

/**
 * GitHub's webhook for one connection (`/api/webhooks/github/<id>`; an App's webhook, or a repo / organisation
 * webhook of a token connection). The body is read raw (an encapsulated parser) so `X-Hub-Signature-256` is checked
 * over the exact bytes GitHub signed, in constant time, before anything is parsed. An unknown, disabled or GitLab
 * connection and a wrong signature all answer the same 401. GitHub must send JSON (`application/json`).
 */
export async function githubRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async (sub) => {
    sub.removeAllContentTypeParsers()
    sub.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: WEBHOOK_BODY_LIMIT }, (_req, body, done) => done(null, body))
    const unauthorized = () => new HttpError(401, { error: 'unauthorized' })
    sub.post(
      '/webhooks/github/:connectionId',
      {
        config: { public: true },
        bodyLimit: WEBHOOK_BODY_LIMIT,
        preHandler: async (request: FastifyRequest) => {
          const id = (request.params as { connectionId?: string }).connectionId ?? ''
          const c = z.string().uuid().safeParse(id).success ? await connectionById(app.deps, id) : null
          const raw = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0)
          const ok = !!c && c.row.enabled && c.row.type === 'github' && signatureMatches(c.webhookSecret, raw, request.headers['x-hub-signature-256'])
          if (!ok) throw unauthorized()
          ;(request as { codeHost?: ResolvedConnection }).codeHost = c
        },
      },
      async (request) => {
        const c = (request as { codeHost?: ResolvedConnection }).codeHost!
        if (!String(request.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) throw new HttpError(415, { error: 'unsupported_type' })
        let body: unknown
        try {
          body = JSON.parse((request.body as Buffer).toString('utf8'))
        } catch {
          throw new HttpError(400, { error: 'bad_request' })
        }
        const delivery = Delivery.parse(request.headers['x-github-delivery'])
        const event = EventName.parse(request.headers['x-github-event'])
        const scope = await hostScope(app.deps, c.row.id)
        // Only an App's bot is skipped by id: a personal access token's user is a person, whose own comments count
        // (the portal's own comments carry its marker either way).
        const botUserId = c.row.credentialType === 'app' && c.row.botUserId && /^\d+$/.test(c.row.botUserId) ? Number(c.row.botUserId) : null
        // Never calls GitHub: checks are read by the `code-checks-refresh` job.
        return handleGitHubWebhook(app.deps, delivery, event, body, botUserId, { connectionId: c.row.id, scope })
      },
    )
  })
}
