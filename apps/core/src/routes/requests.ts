import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { WorkflowSwitchResult, WorkItemSwitchWorkflow } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import { notFound, requireSignedIn } from '../auth/plugin.js'
import { workflowTemplates, workItems } from '../db/schema.js'
import { runWork } from '../work/context.js'
import { answerRequest, myOpenRequests, withdrawRequest } from '../requests/service.js'
import { RequestAnswer, RequesterFeedback } from '@yoda/shared'
import { requesterFeedback } from '../requests/co-requesters.js'
import { getMyAnswers, getMyPendingRequests, getMyRequestDetail, getMyRequests, listTemplates } from '../work/queries.js'
import { projectWorkflows } from '../workflow/select.js'
import { switchWorkflow } from '../workflow/switch.js'

const IdParams = z.object({ id: z.string().uuid() })

/** The requester's views; open to staff too (staff can be requesters). Both only ever return the caller's own rows. */
export function requestRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db

  app.get('/me/requests', async (request) => {
    requireSignedIn(request)
    return getMyRequests(db(), request.me)
  })

  /** The caller's chat requests with no work item yet: waiting for a PM, or declined (1.62). Only their own. */
  app.get('/me/requests/pending', async (request) => {
    requireSignedIn(request)
    return getMyPendingRequests(db(), request.me)
  })

  /**
   * Request triage (1.90.0): the caller's requests that wait in a team's inbox (or were closed there lately). Only the
   * plain state, the reason written for them and the team's open question: never the team's notes or priority (D10).
   */
  app.get('/me/requests/open', async (request) => {
    requireSignedIn(request)
    return myOpenRequests(db(), request.me)
  })

  /** The requester answers the team's question (§12.2). */
  app.post('/me/requests/open/:id/answer', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    const { text } = RequestAnswer.parse(request.body)
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => answerRequest(ctx, me, id, text))
    return myOpenRequests(db(), me)
  })

  /** The requester takes their request back while the team has not decided it. */
  app.post('/me/requests/open/:id/withdraw', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => withdrawRequest(ctx, me, id))
    return myOpenRequests(db(), me)
  })

  /** One of the caller's own requests with its plain-language timeline; 404 for anyone else's (staff too). */
  app.get('/me/requests/:id', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    return getMyRequestDetail(db(), request.me, id)
  })

  /** The workflows the request's project offers, for the requester's "ask to switch" (names only). */
  app.get('/me/requests/:id/workflows', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    const [w] = await db()
      .select({ requesterId: workItems.requesterId, projectId: workItems.projectId, current: workflowTemplates.key })
      .from(workItems)
      .innerJoin(workflowTemplates, eq(workflowTemplates.id, workItems.templateId))
      .where(eq(workItems.id, id))
    if (!w || w.requesterId !== request.me.id) throw notFound()
    const pw = await projectWorkflows(db(), w.projectId)
    return (await listTemplates(db(), w.projectId))
      .filter((t) => pw.templates.has(t.key))
      .map((t) => ({ key: t.key, name: t.name, description: t.description ?? null, current: t.key === w.current }))
  })

  /** The requester asks the team to use another workflow for their request (D9): always a proposal for the PMs. */
  app.post('/me/requests/:id/switch-workflow', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    const body = WorkItemSwitchWorkflow.parse(request.body ?? {})
    const me = request.me
    const result = await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      const [w] = await ctx.tx.select({ requesterId: workItems.requesterId }).from(workItems).where(eq(workItems.id, id))
      if (!w || w.requesterId !== me.id) throw notFound()
      // As the requester, even when they are staff (a PM's own request is switched from the work item page).
      return switchWorkflow(ctx, { ...me, isAdmin: false }, id, body, { asRequester: true })
    })
    return WorkflowSwitchResult.parse(result)
  })

  /**
   * Request triage phase C (§12.3, D9): a co-requester tells the team the work is not yet what they need. It reaches the
   * PMs as a note on the work item, never as a rejection (only the requester accepts the delivery).
   */
  app.post('/me/requests/:id/feedback', async (request, reply) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    const { text } = RequesterFeedback.parse(request.body)
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => requesterFeedback(ctx, me, id, text))
    return reply.status(204).send()
  })

  app.get('/me/answers', async (request) => {
    requireSignedIn(request)
    return getMyAnswers(db(), request.me)
  })
}
