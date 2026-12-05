import { BranchImportCreate, BranchImportInput, BranchImportSource } from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { notFound, requireStaff } from '../auth/plugin.js'
import { anyConnected } from '../code-hosts/connections.js'
import { workItems } from '../db/schema.js'
import { workItemCode } from '../gitlab/repos.js'
import { createItemFromBranch, importBranch, previewImport, searchBranches, startStepsFor, unlinkBranch } from '../imports/service.js'
import { getWorkItemDetail } from '../work/queries.js'

const IdParams = z.object({ id: z.string().uuid() })
const RepoParams = z.object({ id: z.string().uuid(), repoId: z.string().uuid() })
const PreviewBody = z.object({ source: BranchImportSource, workItemId: z.string().uuid().optional() })
const StepsQuery = z.object({ templateKey: z.string().min(1).max(100) })
const BranchQuery = z.object({ q: z.string().max(100).default('') })

/**
 * 1.47.0: importing a branch or merge request made outside Yoda into a work item (imports/service.ts). Staff only; the
 * service checks the importer is a DEV or PM of the project (or an admin).
 */
export function branchImportRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db

  /** What the host has for a merge request URL, or a repo and branch, and what would block importing it. */
  app.post('/projects/:id/branch-imports/preview', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = PreviewBody.parse(request.body)
    return previewImport(app.deps, request.me, id, body.source, body.workItemId)
  })

  /** A new work item from a merge request or branch. → the item. */
  app.post('/projects/:id/branch-imports', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = BranchImportCreate.parse(request.body)
    const workItemId = await createItemFromBranch(app.deps, request.me, id, body)
    return reply.status(201).send(await getWorkItemDetail(db(), request.me, workItemId))
  })

  /** The steps an import may start from, for a new item of the workflow `templateKey`. */
  app.get('/projects/:id/branch-imports/steps', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { templateKey } = StepsQuery.parse(request.query)
    return startStepsFor(db(), request.me, { projectId: id, templateKey })
  })

  /** Branch names of one of the project's repos (the import picker). */
  app.get('/projects/:id/repos/:repoId/branches', async (request) => {
    requireStaff(request)
    const { id, repoId } = RepoParams.parse(request.params)
    const { q } = BranchQuery.parse(request.query)
    return searchBranches(app.deps, request.me, id, repoId, q)
  })

  /** The steps an import into this item may start from (and where it is now). */
  app.get('/work-items/:id/branch-import/steps', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return startStepsFor(db(), request.me, { workItemId: id })
  })

  /** Imports into an existing item. → the item's code. */
  app.post('/work-items/:id/branch-import', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = BranchImportInput.parse(request.body)
    await importBranch(app.deps, request.me, id, body)
    return code(id)
  })

  /** Unlinks the imported branch and its merge request (nothing changes on the host). → the item's code. */
  app.delete('/work-items/:id/branch-import', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await unlinkBranch(app.deps, request.me, id)
    return code(id)
  })

  async function code(id: string) {
    const [item] = await db().select().from(workItems).where(eq(workItems.id, id))
    if (!item) throw notFound()
    return workItemCode(db(), item, await anyConnected(app.deps))
  }
}
