import { RequestAnswer, XpDependencyDrop, XpDependencyMet, XpRequestSend } from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireStaff } from '../auth/plugin.js'
import {
  dropDependency,
  getDependency,
  itemDependencies,
  markDependencyMet,
  resumeAfterDependency,
  sendXpRequest,
  withdrawForProject,
  xpPanels,
} from '../relations/xp.js'
import { answerRequest } from '../requests/service.js'
import { runWork, type WorkCtx } from '../work/context.js'

const IdParams = z.object({ id: z.string().uuid() })

/**
 * Work across projects phase B (1.109.0, docs/design/2026-12-19-cross-project.md §5, §6, §10.2–10.4): requests to
 * another project, the incoming and outgoing panels, and waits on another project (met, dropped, resumed).
 */
export function xpRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  const work = <T>(me: { id: string }, fn: (ctx: WorkCtx) => Promise<T>) => runWork(app.deps, { id: me.id, kind: 'person' }, fn)

  /** The incoming and outgoing panels of a project's requests tab (members and admins). */
  app.get('/projects/:id/xp-requests', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return xpPanels(db(), request.me, id)
  })

  /** Sends a request to project `:id` from `fromProjectId` (D4; one that blocks work: PM, SA or DEV of that project). */
  app.post('/projects/:id/xp-requests', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = XpRequestSend.parse(request.body)
    const me = request.me
    return reply.status(201).send(await work(me, (ctx) => sendXpRequest(ctx, me, id, body)))
  })

  /** Answers the other project's question for the requesting project (§5.3: any PM, SA or DEV of it, or the requester). */
  app.post('/xp-requests/:id/answer', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { text } = RequestAnswer.parse(request.body)
    const me = request.me
    await work(me, (ctx) => answerRequest(ctx, me, id, text))
    return reply.status(204).send()
  })

  /** Withdraws a request the other project has not decided (the outgoing panel). */
  app.post('/xp-requests/:id/withdraw', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await work(me, (ctx) => withdrawForProject(ctx, me, id))
    return reply.status(204).send()
  })

  app.get('/work-items/:id/dependencies', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return itemDependencies(app.deps, request.me, id)
  })

  app.get('/xp-dependencies/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return getDependency(app.deps, request.me, id)
  })

  app.post('/xp-dependencies/:id/met', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { reason } = XpDependencyMet.parse(request.body)
    const me = request.me
    await work(me, (ctx) => markDependencyMet(ctx, me, id, reason))
    return getDependency(app.deps, me, id)
  })

  app.post('/xp-dependencies/:id/drop', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = XpDependencyDrop.parse(request.body ?? {})
    const me = request.me
    const { withdrawn } = await work(me, (ctx) => dropDependency(ctx, me, id, body))
    // `withdrawn` false with `withdraw` asked: B had decided, so only the wait was dropped (review L6).
    return { ...(await getDependency(app.deps, me, id)), withdrawn }
  })

  /** เริ่มเฟสต่อ: a met wait's phase still held (the coordinator is off) goes on. */
  app.post('/xp-dependencies/:id/resume', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await work(me, (ctx) => resumeAfterDependency(ctx, me, id))
    return getDependency(app.deps, me, id)
  })
}
