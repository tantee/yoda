import { EvidenceFields, EvidenceFromYoda, EvidenceLinkInput, EvidencePatch, EvidenceRemove, PortfolioOpen, PortfolioSettings } from '@yoda/shared'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { HttpError, tooLarge, unsupportedType } from '../auth/plugin.js'
import { RateLimiter } from '../settings/rate-limit.js'
import {
  addFileEvidence,
  addYodaEvidence,
  aiReadEvidence,
  evidenceFileFor,
  evidenceRetentionYears,
  linkEvidence,
  myPortfolio,
  openPortfolio,
  patchEvidence,
  portfolioById,
  portfolioOfStaff,
  portfolioSummaries,
  removeEvidence,
  setEvidenceRetention,
  setPortfolioAi,
  unlinkEvidence,
  yodaWorkOptions,
  type Upload,
} from '../staff/portfolio.js'
import { hrGate, requireHrAdmin } from '../staff/service.js'

const IdParams = z.object({ id: z.string().uuid() })
const LinkParams = z.object({ id: z.string().uuid(), linkId: z.string().uuid() })
const CycleQuery = z.object({ cycleId: z.string().uuid() })
const OptionalCycle = z.object({ cycleId: z.string().uuid().optional() })

const encodeRFC5987 = (s: string) => encodeURIComponent(s).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

/**
 * บุคลากรและสมรรถนะ, phase 4: portfolios and evidence (proposal §6.4, §7.1, §8, §9). Every route goes through phase
 * 1's gate (404 unless the module is on and the caller is staff with a record or an HR grant); portfolio.ts decides
 * the rest: the person writes their own until the cut-off, their supervisor today and HR readers read (an HR reader's
 * read is audited), anyone else gets 404.
 */
export function staffPortfolioRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  const gate = (request: FastifyRequest) => hrGate(db(), request.me)
  // Per person, as the other HR AI features: 10 a minute, 60 an hour.
  const aiLimit = new RateLimiter([
    { max: 10, windowMs: 60_000 },
    { max: 60, windowMs: 3_600_000 },
  ])
  // Uploads are parsed in a sandbox, still costly: 20 a minute, 120 an hour per person (security review P1).
  const uploadLimit = new RateLimiter([
    { max: 20, windowMs: 60_000 },
    { max: 120, windowMs: 3_600_000 },
  ])

  app.get('/hr/portfolio/mine', async (request) => {
    const a = await gate(request)
    const { cycleId } = OptionalCycle.parse(request.query)
    return myPortfolio(app.deps, a, cycleId)
  })

  app.post('/hr/portfolio', async (request) => {
    const a = await gate(request)
    return openPortfolio(app.deps, a, PortfolioOpen.parse(request.body))
  })

  /** Team (supervisor) or everyone (HR readers, recorded): counts per person. */
  app.get('/hr/portfolios', async (request) => {
    const a = await gate(request)
    const { cycleId } = CycleQuery.parse(request.query)
    return portfolioSummaries(app.deps, a, cycleId)
  })

  app.get('/hr/portfolios/:id', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    return portfolioById(app.deps, a, id)
  })

  app.get('/hr/staff/:id/portfolio', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    const { cycleId } = CycleQuery.parse(request.query)
    return { portfolio: await portfolioOfStaff(app.deps, a, id, cycleId) }
  })

  app.put('/hr/portfolios/:id/ai', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    return setPortfolioAi(app.deps, a, id, PortfolioSettings.parse(request.body))
  })

  app.get('/hr/portfolios/:id/yoda-work', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    return yodaWorkOptions(db(), a, id)
  })

  /** An uploaded file: the single `file` part and the text fields of EvidenceFields. */
  app.post('/hr/portfolios/:id/evidence', async (request, reply) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    if (!request.isMultipart()) throw unsupportedType()
    const limited = uploadLimit.take(a.me.id)
    if (!limited.ok) {
      reply.header('retry-after', String(limited.retryAfter))
      throw new HttpError(429, { error: 'rate_limited', retryAfter: limited.retryAfter })
    }
    let file: Upload | undefined
    const fields: Record<string, string> = {}
    try {
      for await (const part of request.parts()) {
        if (part.type === 'file') {
          if (file || part.fieldname !== 'file') {
            part.file.resume()
            continue
          }
          file = { name: part.filename, type: part.mimetype.split(';')[0]!.trim().toLowerCase(), buf: await part.toBuffer() }
        } else if (typeof part.value === 'string') fields[part.fieldname] = part.value
      }
    } catch (err) {
      if ((err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') throw tooLarge()
      throw err
    }
    if (!file) throw z.ZodError.create([{ code: 'custom', path: ['file'], message: 'file is required' }])
    const parsed = EvidenceFields.parse({
      title: fields.title,
      workDate: fields.workDate,
      ownerRole: fields.ownerRole || undefined,
      explanation: fields.explanation ?? '',
      staleAfter: fields.staleAfter || null,
      noAi: fields.noAi === 'true',
    })
    reply.code(201)
    return addFileEvidence(app.deps, a, id, file, parsed)
  })

  app.post('/hr/portfolios/:id/evidence/yoda', async (request, reply) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    reply.code(201)
    return addYodaEvidence(app.deps, a, id, EvidenceFromYoda.parse(request.body))
  })

  app.patch('/hr/evidence/:id', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    return patchEvidence(app.deps, a, id, EvidencePatch.parse(request.body))
  })

  app.post('/hr/evidence/:id/remove', async (request, reply) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    await removeEvidence(app.deps, a, id, EvidenceRemove.parse(request.body))
    return reply.code(204).send()
  })

  app.get('/hr/evidence/:id/file', async (request, reply) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    const f = await evidenceFileFor(app.deps, a, id)
    const stream = await app.deps.storage.get(f.storageKey)
    return reply
      .header('Content-Type', f.contentType)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeRFC5987(f.fileName)}`)
      .send(stream)
  })

  app.post('/hr/evidence/:id/links', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    return linkEvidence(app.deps, a, id, EvidenceLinkInput.parse(request.body))
  })

  app.delete('/hr/evidence/:id/links/:linkId', async (request) => {
    const a = await gate(request)
    const { id, linkId } = LinkParams.parse(request.params)
    return unlinkEvidence(app.deps, a, id, linkId)
  })

  app.post('/hr/evidence/:id/ai-read', async (request, reply) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    const r = aiLimit.take(a.me.id)
    if (!r.ok) {
      reply.header('retry-after', String(r.retryAfter))
      throw new HttpError(429, { error: 'rate_limited', retryAfter: r.retryAfter })
    }
    return aiReadEvidence(app.deps, a, id)
  })

  /** HR admins: how long evidence is kept after someone leaves (D17). */
  app.get('/hr/portfolio/settings', async (request) => {
    const a = await gate(request)
    requireHrAdmin(a)
    return { evidenceRetentionYears: await evidenceRetentionYears(db()) }
  })

  app.put('/hr/portfolio/settings', async (request) => {
    const a = await gate(request)
    requireHrAdmin(a)
    const { evidenceRetentionYears: years } = z.object({ evidenceRetentionYears: z.number().int().min(1).max(10) }).parse(request.body)
    await db().transaction((tx) => setEvidenceRetention(tx, a, years))
    return { evidenceRetentionYears: years }
  })
}
