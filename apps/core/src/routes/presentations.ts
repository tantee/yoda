import { PRESENTATION_PICTURE_BYTES, PresentationCreate, PresentationPictureMeta } from '@yoda/shared'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { HttpError, requireSignedIn, requireStaff } from '../auth/plugin.js'
import { createPresentation, PPTX_TYPE, pictureSource, presentationFile, presentationOptions, presentationState, putPicture, startPresentation } from '../presentations/service.js'
import { RateLimiter } from '../settings/rate-limit.js'
import { pptxDisposition } from './agenda-items.js'

const IdParams = z.object({ id: z.string().uuid() })
const PictureParams = IdParams.extend({ key: z.string().regex(/^[fs]\d{1,2}$/) })
const VersionQuery = z.object({ n: z.coerce.number().int().min(1) })

/**
 * Presentations (1.121.0, docs/design/presentation-export.md): of a workspace version (staff, as the workspace) or of a
 * review or approval task (whoever reads the task, requesters included). An export belongs to the person who asked.
 */
export function presentationRoutes(app: FastifyInstance): void {
  const deps = () => app.deps
  const createLimit = new RateLimiter([
    { max: 6, windowMs: 60_000 },
    { max: 40, windowMs: 3_600_000 },
  ])
  const pictureLimit = new RateLimiter([
    { max: 60, windowMs: 60_000 },
    { max: 500, windowMs: 3_600_000 },
  ])
  const limit = (limiter: RateLimiter, request: FastifyRequest, reply: FastifyReply) => {
    const r = limiter.take(request.me.id)
    if (!r.ok) {
      reply.header('retry-after', String(r.retryAfter))
      throw new HttpError(429, { error: 'rate_limited', retryAfter: r.retryAfter })
    }
  }

  app.get('/workspaces/:id/presentation', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return presentationOptions(deps(), request.me, { kind: 'workspace', id, n: VersionQuery.parse(request.query).n })
  })
  app.post('/workspaces/:id/presentation', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = PresentationCreate.required({ n: true }).parse(request.body)
    limit(createLimit, request, reply)
    return createPresentation(deps(), request.me, { kind: 'workspace', id, n: body.n }, body)
  })
  app.get('/tasks/:id/presentation', async (request) => {
    requireSignedIn(request)
    return presentationOptions(deps(), request.me, { kind: 'task', id: IdParams.parse(request.params).id })
  })
  app.post('/tasks/:id/presentation', async (request, reply) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    const body = PresentationCreate.parse(request.body)
    limit(createLimit, request, reply)
    return createPresentation(deps(), request.me, { kind: 'task', id }, body)
  })

  app.get('/presentations/:id', async (request) => {
    requireSignedIn(request)
    return presentationState(deps(), request.me, IdParams.parse(request.params).id)
  })
  app.post('/presentations/:id/start', async (request) => {
    requireSignedIn(request)
    return startPresentation(deps(), request.me, IdParams.parse(request.params).id)
  })
  app.get('/presentations/:id/pictures/:key', async (request) => {
    requireSignedIn(request)
    const { id, key } = PictureParams.parse(request.params)
    return pictureSource(deps(), request.me, id, key)
  })
  app.get('/presentations/:id/file', async (request, reply) => {
    requireSignedIn(request)
    const { data, name } = await presentationFile(deps(), request.me, IdParams.parse(request.params).id)
    return reply.header('Content-Type', PPTX_TYPE).header('X-Content-Type-Options', 'nosniff').header('Content-Disposition', pptxDisposition(name)).send(data)
  })

  // The drawn pictures come as PNG bytes, so this route has its own body parser.
  app.register(async (sub) => {
    sub.addContentTypeParser('image/png', { parseAs: 'buffer', bodyLimit: PRESENTATION_PICTURE_BYTES }, (_req, body, done) => done(null, body))
    sub.put('/presentations/:id/pictures/:key', { bodyLimit: PRESENTATION_PICTURE_BYTES }, async (request, reply) => {
      requireSignedIn(request)
      const { id, key } = PictureParams.parse(request.params)
      if (!Buffer.isBuffer(request.body)) throw new HttpError(415, { error: 'unsupported_type' })
      limit(pictureLimit, request, reply)
      let meta: unknown
      try {
        meta = JSON.parse(z.object({ meta: z.string().max(8000).default('{}') }).parse(request.query).meta)
      } catch {
        throw new HttpError(400, { error: 'bad_request' })
      }
      await putPicture(deps(), request.me, id, key, request.body, PresentationPictureMeta.parse(meta))
      return { ok: true }
    })
  })
}
