import { AiFailureQuery, ProjectAiUsage } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { notFound, requireAdmin, requireStaff } from '../auth/plugin.js'
import { listAiFailures } from '../ai/failures.js'
import { featureMonthUsage, jobMonthUsage, monthUsage } from '../ai/gateway.js'
import { projectMembers, projects } from '../db/schema.js'

export function aiRoutes(app: FastifyInstance): void {
  app.get('/projects/:id/ai-usage', async (request) => {
    requireStaff(request)
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params)
    const db = app.deps.db
    const [p] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, id))
    if (!p) throw notFound()
    if (!request.me.isAdmin) {
      const [m] = await db
        .select({ id: projectMembers.personId })
        .from(projectMembers)
        .where(and(eq(projectMembers.projectId, id), eq(projectMembers.personId, request.me.id)))
      if (!m) throw notFound()
    }
    return ProjectAiUsage.parse({ ...(await monthUsage(db, id)), features: await featureMonthUsage(db, id), jobs: await jobMonthUsage(db, id) })
  })

  /** The AI failure log (1.40): admins only (the messages are the providers' own, redacted). */
  app.get('/admin/ai-failures', async (request) => {
    requireAdmin(request)
    return listAiFailures(app.deps.db, AiFailureQuery.parse(request.query))
  })
}
