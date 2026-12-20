import {
  InboxWaiting,
  RequestAsk,
  RequestClose,
  RequestConvert,
  RequestCreate,
  RequestDefer,
  RequestFiled,
  RequestPatch,
  RequestStateFilter,
  UnitFilterQuery,
  type Me,
} from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { forbidden, HttpError, notFound, requireStaff } from '../auth/plugin.js'
import { people, projects } from '../db/schema.js'
import { projectsOfUnit } from '../projects/owner-unit.js'
import {
  askRequester,
  convertRequest,
  deferRequest,
  fileRequest,
  getInboxRequest,
  listInbox,
  markReady,
  parkRequest,
  patchRequest,
  rejectRequest,
  reopenRequest,
  requestAccess,
  waitingCounts,
  withdrawFiledRequest,
} from '../requests/service.js'
import { RateLimiter, type Limit } from '../settings/rate-limit.js'
import { runWork, type WorkCtx } from '../work/context.js'

const IdParams = z.object({ id: z.string().uuid() })
const ListQuery = z.object({ state: RequestStateFilter.default('open') })

/**
 * Requests one person files, and questions one person asks, per window (security review of 1.90.0, L2): each files a
 * notification to every PM and BA (every admin for the shared space), or to the requesters, on LINE and Telegram too.
 */
export const INBOX_LIMITS: Limit[] = [
  { max: 10, windowMs: 60_000 },
  { max: 60, windowMs: 3_600_000 },
]

/** Request triage (1.90.0, docs/design/request-triage.md): the team's side of the request inbox. Staff only. */
export function inboxRoutes(app: FastifyInstance, now: () => number = Date.now): void {
  const db = () => app.deps.db
  const filing = new RateLimiter(INBOX_LIMITS, now)
  const asking = new RateLimiter(INBOX_LIMITS, now)
  const limit = (limiter: RateLimiter, me: Me) => {
    const r = limiter.take(me.id)
    if (!r.ok) throw new HttpError(429, { error: 'rate_limited', retryAfter: r.retryAfter })
  }
  const work = <T>(request: { me: Me }, fn: (ctx: WorkCtx) => Promise<T>) => runWork(app.deps, { id: request.me.id, kind: 'person' }, fn)

  app.get('/projects/:id/requests', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return listInbox(db(), request.me, id, ListQuery.parse(request.query).state)
  })

  /** A member files a request by hand (D2: the create dialog of a member who is not the PM). */
  app.post('/projects/:id/requests', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = RequestCreate.parse(request.body)
    const me = request.me
    limit(filing, me)
    const filed = await work(request, async (ctx) => {
      const [project] = await ctx.tx.select({ status: projects.status }).from(projects).where(eq(projects.id, id))
      if (!project || !(await requestAccess(ctx.tx, me, id)).see) throw notFound()
      if (project.status !== 'active') throw forbidden()
      if (body.requesterId) {
        const [p] = await ctx.tx.select({ id: people.id }).from(people).where(eq(people.id, body.requesterId))
        if (!p) throw notFound()
      }
      return fileRequest(ctx, {
        projectId: id,
        title: body.title,
        summary: body.summary,
        priority: body.priority,
        templateKey: body.templateKey ?? null,
        source: 'manual',
        requesterId: body.requesterId ?? me.id,
        filedBy: me.id,
      })
    })
    return reply.status(201).send(RequestFiled.parse({ requestId: filed.id, number: filed.number, workItemId: null }))
  })

  /** Requests waiting to be triaged in the projects `me` triages (the to-do page's card). */
  app.get('/me/inbox-waiting', async (request) => {
    requireStaff(request)
    // 1.108.0: `?unit=` keeps the inboxes of projects owned by that unit or one of its sub-units.
    const { unit } = UnitFilterQuery.parse(request.query ?? {})
    const list = await waitingCounts(db(), request.me)
    const keep = unit ? await projectsOfUnit(db(), unit) : null
    return InboxWaiting.parse(keep ? list.filter((r) => keep.has(r.projectId)) : list)
  })

  app.get('/requests/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return getInboxRequest(db(), request.me, id)
  })

  app.patch('/requests/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = RequestPatch.parse(request.body ?? {})
    await work(request, (ctx) => patchRequest(ctx, request.me, id, body))
    return getInboxRequest(db(), request.me, id)
  })

  const action = (path: string, fn: (ctx: WorkCtx, me: Me, id: string, body: unknown) => Promise<unknown>) =>
    app.post(`/requests/:id/${path}`, async (request) => {
      requireStaff(request)
      const { id } = IdParams.parse(request.params)
      const me = request.me
      await work(request, (ctx) => fn(ctx, me, id, request.body ?? {}))
      return getInboxRequest(db(), me, id)
    })

  action('ready', (ctx, me, id) => markReady(ctx, me, id))
  action('ask', (ctx, me, id, body) => {
    const { question } = RequestAsk.parse(body)
    limit(asking, me)
    return askRequester(ctx, me, id, question)
  })
  action('defer', (ctx, me, id, body) => deferRequest(ctx, me, id, RequestDefer.parse(body)))
  action('park', (ctx, me, id, body) => parkRequest(ctx, me, id, RequestClose.parse(body)))
  action('reject', (ctx, me, id, body) => rejectRequest(ctx, me, id, RequestClose.parse(body)))
  action('reopen', (ctx, me, id) => reopenRequest(ctx, me, id))
  /** The team member who filed it for someone else takes it back (the named requester cannot: L6). */
  app.post('/requests/:id/withdraw', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await work(request, (ctx) => withdrawFiledRequest(ctx, request.me, id))
    return reply.status(204).send()
  })

  /** §10: one new work item, or added to an active one. → `{ requestId, workItemId }`. */
  app.post('/requests/:id/convert', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = RequestConvert.parse(request.body)
    return work(request, (ctx) => convertRequest(ctx, request.me, id, body))
  })
}
