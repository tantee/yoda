import { ProjectSurfacePatch, RelationContactsPut, RelationDecide, RelationDeclare, RelationEnd } from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { forbidden, notFound, requireStaff } from '../auth/plugin.js'
import { canManageProject } from '../projects/access.js'
import {
  confirmSuggestion,
  decideRelation,
  declareRelation,
  directoryCard,
  dismissSuggestion,
  endRelation,
  getSurface,
  listDirectory,
  patchSurface,
  projectRelationsTab,
  setRelationContacts,
  type RelationDeps,
} from '../relations/service.js'
import { canSeeProject } from '../work/queries.js'

const IdParams = z.object({ id: z.string().uuid() })
/** `unit` (1.108.0): projects owned by that unit or one of its sub-units. */
const DirectoryQuery = z.object({ q: z.string().trim().max(200).optional(), unit: z.string().uuid().optional() })
/** For a `related` suggestion either side's PM acts; `asProjectId` says which side they act for. */
const SideBody = z.object({ asProjectId: z.string().uuid().optional() }).default({})

/**
 * Work across projects phase A (1.104.0, docs/design/2026-12-19-cross-project.md §4, §8, §11): the project directory
 * for staff, a project's relations tab (members and admins), relations declared, confirmed, accepted, declined, ended,
 * and what a project publishes (its PM).
 */
export function relationRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  const deps = (): RelationDeps => app.deps

  app.get('/directory', async (request) => {
    requireStaff(request)
    const { q, unit } = DirectoryQuery.parse(request.query ?? {})
    return listDirectory(db(), request.me, q, { unit })
  })

  app.get('/directory/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return directoryCard(db(), request.me, id)
  })

  app.get('/projects/:id/relations', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return projectRelationsTab(db(), request.me, id)
  })

  app.post('/projects/:id/relations', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = RelationDeclare.parse(request.body)
    return reply.status(201).send(await declareRelation(deps(), request.me, id, body))
  })

  /** The PM asks Yoda to look at the repositories again now (otherwise: on link, on push, weekly). */
  app.post('/projects/:id/relations/scan', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    if (!(await canSeeProject(db(), request.me, id))) throw notFound()
    if (!(await canManageProject(db(), request.me, id))) throw forbidden()
    // Its own singleton key: a push's delayed look for this project does not absorb it.
    const queued = await app.deps.jobs.send('relations-scan', { id: `now:${id}` })
    return reply.status(202).send({ queued: queued !== false })
  })

  app.get('/projects/:id/surface', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    if (!(await canSeeProject(db(), request.me, id))) throw notFound()
    return getSurface(db(), id)
  })

  app.patch('/projects/:id/surface', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return patchSurface(deps(), request.me, id, ProjectSurfacePatch.parse(request.body ?? {}))
  })

  app.post('/relations/:id/confirm', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return confirmSuggestion(deps(), request.me, id, SideBody.parse(request.body ?? {}).asProjectId)
  })

  app.post('/relations/:id/dismiss', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await dismissSuggestion(deps(), request.me, id, SideBody.parse(request.body ?? {}).asProjectId)
    return reply.status(204).send()
  })

  app.post('/relations/:id/decide', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return decideRelation(deps(), request.me, id, RelationDecide.parse(request.body))
  })

  app.post('/relations/:id/end', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return endRelation(deps(), request.me, id, RelationEnd.parse(request.body).reason)
  })

  app.put('/relations/:id/contacts', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return setRelationContacts(deps(), request.me, id, RelationContactsPut.parse(request.body).personIds)
  })
}
