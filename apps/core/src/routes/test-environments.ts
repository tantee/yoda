import { TestEnvironmentPut } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { forbidden, notFound, requireStaff } from '../auth/plugin.js'
import { projects, workItems } from '../db/schema.js'
import { canManageProject, lockProject } from '../projects/access.js'
import { getTestEnvironment, putTestEnvironment, workItemTestEnvironment } from '../test-env/service.js'
import { runWork } from '../work/context.js'
import { canSeeProject } from '../work/queries.js'

const IdParams = z.object({ id: z.string().uuid() })

/**
 * Test environments (phase 1): a project's shared test environment URL (members read, the PM or an admin sets it)
 * and a work item's test environment card (staff who can see the project).
 */
export function testEnvironmentRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db

  app.get('/projects/:id/test-environment', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const [p] = await db().select({ id: projects.id }).from(projects).where(eq(projects.id, id))
    if (!p || !(await canSeeProject(db(), request.me, id))) throw notFound()
    return { environment: await getTestEnvironment(db(), id) }
  })

  app.put('/projects/:id/test-environment', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const [p] = await db().select({ id: projects.id }).from(projects).where(eq(projects.id, id))
    if (!p || !(await canSeeProject(db(), request.me, id))) throw notFound()
    const body = TestEnvironmentPut.parse(request.body)
    return runWork(app.deps, { id: request.me.id, kind: 'person' }, async (ctx) => {
      await lockProject(ctx.tx, id)
      if (!(await canManageProject(ctx.tx, request.me, id))) throw forbidden()
      return { environment: await putTestEnvironment(ctx, id, body.url, request.me.id) }
    })
  })

  app.get('/work-items/:id/test-environment', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const [item] = await db().select({ id: workItems.id, projectId: workItems.projectId }).from(workItems).where(eq(workItems.id, id))
    if (!item || !(await canSeeProject(db(), request.me, item.projectId))) throw notFound()
    return workItemTestEnvironment(db(), item)
  })
}
