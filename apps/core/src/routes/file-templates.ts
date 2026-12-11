import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { HttpError, requireStaff, tooLarge, unsupportedType } from '../auth/plugin.js'
import { RateLimiter, UPLOAD_LIMITS } from '../settings/rate-limit.js'
import { archiveFileTemplate, listFileTemplates, saveFileTemplate, templateForDownload, type TemplateUpload } from '../file-templates/service.js'

const IdParams = z.object({ id: z.string().uuid() })
const ProjectTemplateParams = z.object({ id: z.string().uuid(), templateId: z.string().uuid() })

/**
 * Reads a template form: `multipart/form-data` with `key`, `name`, `description` and (for a new template or a new
 * file) one `file` part; or JSON with the text fields only (an edit that keeps the file).
 */
async function readForm(request: FastifyRequest, reply: FastifyReply, limiter: RateLimiter): Promise<{ fields: Record<string, string | boolean>; file: TemplateUpload | null }> {
  if (!request.isMultipart()) {
    const body = z.record(z.union([z.string(), z.boolean()])).safeParse(request.body ?? {})
    if (!body.success) throw unsupportedType()
    return { fields: body.data, file: null }
  }
  const limited = limiter.take(request.me.id)
  if (!limited.ok) {
    reply.header('retry-after', String(limited.retryAfter))
    throw new HttpError(429, { error: 'rate_limited', retryAfter: limited.retryAfter })
  }
  const fields: Record<string, string | boolean> = {}
  let file: TemplateUpload | null = null
  try {
    for await (const part of request.parts()) {
      if (part.type === 'file') {
        if (file || part.fieldname !== 'file') {
          part.file.resume()
          continue
        }
        file = { name: part.filename, buf: await part.toBuffer() }
      } else if (typeof part.value === 'string') {
        fields[part.fieldname] = part.value
      }
    }
  } catch (err) {
    if ((err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') throw tooLarge()
    throw err
  }
  return { fields, file }
}

const input = (f: Record<string, string | boolean>) => ({
  key: String(f.key ?? ''),
  name: String(f.name ?? ''),
  description: String(f.description ?? ''),
  noAi: f.noAi === true || f.noAi === 'true',
})

/**
 * The template library (docs/design/runner-step-files.md §3): department templates (admins edit; staff list them) and
 * project templates (the project's PMs and admins edit; members list them with the department's).
 */
export function fileTemplateRoutes(app: FastifyInstance): void {
  // Per person, across the template routes (review of 1.76.0, L1).
  const uploadLimit = new RateLimiter(UPLOAD_LIMITS)
  app.get('/admin/file-templates', async (request) => {
    requireStaff(request)
    return listFileTemplates(app.deps.db, request.me, null)
  })
  app.post('/admin/file-templates', async (request, reply) => {
    requireStaff(request)
    const { fields, file } = await readForm(request, reply, uploadLimit)
    return reply.status(201).send(await saveFileTemplate(app.deps, request.me, null, null, input(fields), file))
  })
  app.put('/admin/file-templates/:id', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { fields, file } = await readForm(request, reply, uploadLimit)
    return saveFileTemplate(app.deps, request.me, null, id, input(fields), file)
  })
  app.delete('/admin/file-templates/:id', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await archiveFileTemplate(app.deps, request.me, null, id)
    return reply.status(204).send()
  })

  app.get('/projects/:id/file-templates', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return listFileTemplates(app.deps.db, request.me, id)
  })
  app.post('/projects/:id/file-templates', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { fields, file } = await readForm(request, reply, uploadLimit)
    return reply.status(201).send(await saveFileTemplate(app.deps, request.me, id, null, input(fields), file))
  })
  app.put('/projects/:id/file-templates/:templateId', async (request, reply) => {
    requireStaff(request)
    const { id, templateId } = ProjectTemplateParams.parse(request.params)
    const { fields, file } = await readForm(request, reply, uploadLimit)
    return saveFileTemplate(app.deps, request.me, id, templateId, input(fields), file)
  })
  app.delete('/projects/:id/file-templates/:templateId', async (request, reply) => {
    requireStaff(request)
    const { id, templateId } = ProjectTemplateParams.parse(request.params)
    await archiveFileTemplate(app.deps, request.me, id, templateId)
    return reply.status(204).send()
  })

  app.get('/file-templates/:id/download', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const row = await templateForDownload(app.deps.db, request.me, id)
    const stream = await app.deps.storage.get(row.storageKey)
    return reply
      .header('Content-Type', row.contentType)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(row.fileName).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`)
      .send(stream)
  })
}
