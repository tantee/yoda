import { AwayCreate, AwayQuery, CalendarFeedCreate, FreeTimeQuery, HolidaysPut, HolidaysQuery, OfficeHours } from '@yoda/shared'
import { createHash } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { HttpError, requireAdmin, requireStaff } from '../auth/plugin.js'
import { findFreeTime } from '../meetings/availability.js'
import { allFeeds, createFeed, feedCalendar, myFeeds, revokeFeed } from '../meetings/feeds.js'
import { addAway, holidaysBetween, myAway, officeHours, putHolidays, putOfficeHours, removeAway, thaiFixedHolidays } from '../meetings/planning.js'
import { RateLimiter } from '../settings/rate-limit.js'
import { runWork } from '../work/context.js'

const IdParams = z.object({ id: z.string().uuid() })
const YearParams = z.object({ year: z.coerce.number().int().min(2000).max(2100) })

/**
 * Planning (1.69.0, §4.5–§4.9): free time, away periods, holidays, office hours and calendar feeds. Staff only, except
 * the feed itself: a public address whose secret token is the only key (rate-limited, answered 404 for anything not
 * served).
 */
export function planningRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  // Calendar apps poll every few minutes to hours; this leaves room for a whole office behind one address.
  const feedLimit = new RateLimiter([{ max: 120, windowMs: 60_000 }])
  // Per feed as well as per address (review L6): one valid token cannot make the server build calendars at the
  // address rate from many addresses. Calendar apps poll a feed every few minutes at most.
  const perFeedLimit = new RateLimiter([{ max: 10, windowMs: 60_000 }, { max: 120, windowMs: 3_600_000 }])
  const tokenLimit = new RateLimiter([{ max: 30, windowMs: 60_000 }])

  // Free time reads colleagues' busy times (times only): enough for a dialog, not for mapping someone's weeks.
  const freeLimit = new RateLimiter([{ max: 30, windowMs: 60_000 }, { max: 300, windowMs: 3_600_000 }])

  app.post('/meetings/free-time', async (request, reply) => {
    requireStaff(request)
    const r = freeLimit.take(request.me.id)
    if (!r.ok) {
      reply.header('retry-after', String(r.retryAfter))
      throw new HttpError(429, { error: 'rate_limited' })
    }
    return findFreeTime(db(), request.me, FreeTimeQuery.parse(request.body))
  })

  // --- Away ---
  app.get('/me/away', async (request) => {
    requireStaff(request)
    const q = AwayQuery.parse(request.query)
    return myAway(db(), request.me, q.from, q.to)
  })
  app.post('/me/away', async (request, reply) => {
    requireStaff(request)
    return reply.status(201).send(await addAway(db(), request.me, AwayCreate.parse(request.body)))
  })
  app.delete('/me/away/:id', async (request, reply) => {
    requireStaff(request)
    await removeAway(db(), request.me, IdParams.parse(request.params).id)
    return reply.status(204).send()
  })

  // --- Holidays and office hours ---
  app.get('/holidays', async (request) => {
    requireStaff(request)
    const q = HolidaysQuery.parse(request.query)
    if ((Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 > 800) throw new HttpError(422, { error: 'invalid_state', reason: 'range_too_long' })
    return holidaysBetween(db(), q.from, q.to)
  })
  app.get('/office-hours', async (request) => {
    requireStaff(request)
    return officeHours(db())
  })
  app.put('/admin/office-hours', async (request) => {
    requireAdmin(request)
    return putOfficeHours(db(), request.me, OfficeHours.parse(request.body))
  })
  app.put('/admin/holidays/:year', async (request) => {
    requireAdmin(request)
    const { year } = YearParams.parse(request.params)
    const list = HolidaysPut.parse(request.body).holidays
    const me = request.me
    return runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => putHolidays(ctx, me, year, list))
  })
  /** The year's fixed-date Thai public holidays, for the admin to review and save (nothing is written). */
  app.get('/admin/holidays/:year/thai', async (request) => {
    requireAdmin(request)
    return thaiFixedHolidays(YearParams.parse(request.params).year)
  })

  // --- Calendar feeds ---
  app.get('/me/calendar-feeds', async (request) => {
    requireStaff(request)
    return myFeeds(db(), request.me)
  })
  app.post('/me/calendar-feeds', async (request, reply) => {
    requireStaff(request)
    const r = tokenLimit.take(request.me.id)
    if (!r.ok) {
      reply.header('retry-after', String(r.retryAfter))
      throw new HttpError(429, { error: 'rate_limited' })
    }
    reply.header('cache-control', 'no-store')
    return reply.status(201).send(await createFeed(db(), request.me, CalendarFeedCreate.parse(request.body), app.deps.config.portalUrl))
  })
  app.delete('/me/calendar-feeds/:id', async (request, reply) => {
    requireStaff(request)
    await revokeFeed(db(), request.me, IdParams.parse(request.params).id, false)
    return reply.status(204).send()
  })
  app.get('/admin/calendar-feeds', async (request) => {
    requireAdmin(request)
    return allFeeds(db(), request.me)
  })
  app.delete('/admin/calendar-feeds/:id', async (request, reply) => {
    requireAdmin(request)
    await revokeFeed(db(), request.me, IdParams.parse(request.params).id, true)
    return reply.status(204).send()
  })

  /** The feed (public: the token in the address is the key). */
  app.get('/cal/:file', { config: { public: true } }, async (request, reply) => {
    const r = feedLimit.take(request.ip)
    if (!r.ok) {
      reply.header('retry-after', String(r.retryAfter))
      throw new HttpError(429, { error: 'rate_limited' })
    }
    const { file } = z.object({ file: z.string().max(100) }).parse(request.params)
    const token = file.endsWith('.ics') ? file.slice(0, -4) : file
    const f = perFeedLimit.take(createHash('sha256').update(token).digest('hex'))
    if (!f.ok) {
      reply.header('retry-after', String(f.retryAfter))
      throw new HttpError(429, { error: 'rate_limited' })
    }
    const ics = await feedCalendar(app.deps.db, token, app.deps.config.portalUrl)
    if (!ics) throw new HttpError(404, { error: 'not_found' })
    reply.header('content-type', 'text/calendar; charset=utf-8')
    reply.header('cache-control', 'private, max-age=300')
    reply.header('x-robots-tag', 'noindex')
    return reply.send(ics)
  })
}
