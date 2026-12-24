import { BulletinCreate, BulletinListQuery, BulletinPatch, BulletinPin } from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireStaff } from '../auth/plugin.js'
import { acknowledgeBulletin, bulletinAcks, bulletinSummary, createBulletin, deleteBulletin, editBulletin, listBulletins, pinBulletin } from '../projects/bulletins.js'
import { runWork } from '../work/context.js'

const ProjectParams = z.object({ projectId: z.string().uuid() })
const BulletinParams = ProjectParams.extend({ bulletinId: z.string().uuid() })

/** A project's bulletin board (ประกาศ). Staff only: requesters get 403 on every route, before any lookup. */
export function bulletinRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  const asPerson = (id: string) => ({ id, kind: 'person' as const })

  app.get('/projects/:projectId/bulletins', async (request) => {
    requireStaff(request)
    const { projectId } = ProjectParams.parse(request.params)
    return listBulletins(db(), request.me, projectId, BulletinListQuery.parse(request.query))
  })

  app.get('/projects/:projectId/bulletins/summary', async (request) => {
    requireStaff(request)
    const { projectId } = ProjectParams.parse(request.params)
    return bulletinSummary(db(), request.me, projectId)
  })

  app.post('/projects/:projectId/bulletins', async (request, reply) => {
    requireStaff(request)
    const { projectId } = ProjectParams.parse(request.params)
    const body = BulletinCreate.parse(request.body)
    const me = request.me
    return reply.status(201).send(await runWork(app.deps, asPerson(me.id), (ctx) => createBulletin(ctx, me, projectId, body)))
  })

  app.patch('/projects/:projectId/bulletins/:bulletinId', async (request) => {
    requireStaff(request)
    const { projectId, bulletinId } = BulletinParams.parse(request.params)
    const body = BulletinPatch.parse(request.body)
    const me = request.me
    return runWork(app.deps, asPerson(me.id), (ctx) => editBulletin(ctx, me, projectId, bulletinId, body))
  })

  app.put('/projects/:projectId/bulletins/:bulletinId/pin', async (request) => {
    requireStaff(request)
    const { projectId, bulletinId } = BulletinParams.parse(request.params)
    const { pinned } = BulletinPin.parse(request.body)
    const me = request.me
    return runWork(app.deps, asPerson(me.id), (ctx) => pinBulletin(ctx, me, projectId, bulletinId, pinned))
  })

  app.delete('/projects/:projectId/bulletins/:bulletinId', async (request, reply) => {
    requireStaff(request)
    const { projectId, bulletinId } = BulletinParams.parse(request.params)
    const me = request.me
    await runWork(app.deps, asPerson(me.id), (ctx) => deleteBulletin(ctx, me, projectId, bulletinId))
    return reply.status(204).send()
  })

  app.get('/projects/:projectId/bulletins/:bulletinId/acks', async (request) => {
    requireStaff(request)
    const { projectId, bulletinId } = BulletinParams.parse(request.params)
    return bulletinAcks(db(), request.me, projectId, bulletinId)
  })

  app.post('/projects/:projectId/bulletins/:bulletinId/ack', async (request) => {
    requireStaff(request)
    const { projectId, bulletinId } = BulletinParams.parse(request.params)
    const me = request.me
    return runWork(app.deps, asPerson(me.id), (ctx) => acknowledgeBulletin(ctx, me, projectId, bulletinId))
  })
}
