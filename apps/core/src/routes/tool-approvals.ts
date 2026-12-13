import { DecideToolApprovalInput, ToolApprovalList, ToolApprovalView } from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireSignedIn } from '../auth/plugin.js'
import { decideToolApproval, listTaskApprovals, revokeCommandAllowance } from '../runners/tool-approvals.js'

const IdParams = z.object({ id: z.string().uuid() })

/**
 * 1.80.0 (docs/design/runner-supervised-approvals.md): the task page's approvals of a code run's agent. Anyone who may
 * read the task sees them; a PM or lead of the item, an admin or the run's owner answers; a PM or admin takes a
 * standing approval back.
 */
export function toolApprovalRoutes(app: FastifyInstance): void {
  app.get('/tasks/:id/tool-approvals', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    return ToolApprovalList.parse(await listTaskApprovals(app.deps.db, request.me, id))
  })

  app.post('/tool-approvals/:id/decide', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    const body = DecideToolApprovalInput.parse(request.body)
    return ToolApprovalView.parse(await decideToolApproval(app.deps, request.me, id, body))
  })

  app.post('/command-allowances/:id/revoke', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    return revokeCommandAllowance(app.deps, request.me, id)
  })
}
