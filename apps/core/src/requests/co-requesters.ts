import type { Me } from '@yoda/shared'
import { and, eq, gt, sql } from 'drizzle-orm'
import { HttpError, invalidState, notFound } from '../auth/plugin.js'
import { events, workItemRequesters, workItems } from '../db/schema.js'
import { notify, projectPms } from '../notifications/service.js'
import { recordEvent, type WorkCtx } from '../work/context.js'
import { refuseThaiIds } from './sensitive.js'

/** At most this many notes per co-requester and work item a day (each one reaches every PM). */
export const FEEDBACK_PER_DAY = 3

/**
 * Request triage phase C (§12.3, D9): a co-requester's "ยังไม่ตรงกับที่ฉันต้องการ". Recorded on the work item's timeline
 * (`work_item.requester_feedback`, the text as the reason) and sent to the project's PMs (and the stream's lead). Only
 * a co-requester of the item (404 for anyone else, the requester included: they answer the delivery itself).
 */
export async function requesterFeedback(ctx: WorkCtx, me: Me, workItemId: string, text: string): Promise<void> {
  const { tx } = ctx
  const [row] = await tx
    .select({ id: workItems.id, projectId: workItems.projectId, title: workItems.title, state: workItems.state })
    .from(workItemRequesters)
    .innerJoin(workItems, eq(workItems.id, workItemRequesters.workItemId))
    .where(and(eq(workItemRequesters.workItemId, workItemId), eq(workItemRequesters.personId, me.id)))
  if (!row) throw notFound()
  // Closed work takes no more notes (security review PR #223 L7): a new need is a new request.
  if (row.state === 'done' || row.state === 'cancelled') throw invalidState('item_closed')
  refuseThaiIds(text)
  const [{ n }] = (await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(events)
    .where(and(eq(events.workItemId, row.id), eq(events.type, 'work_item.requester_feedback'), eq(events.actorId, me.id), gt(events.createdAt, sql`now() - interval '1 day'`)))) as [{ n: number }]
  if (n >= FEEDBACK_PER_DAY) throw new HttpError(429, { error: 'rate_limited', retryAfter: 3600 })
  await recordEvent(ctx, { type: 'work_item.requester_feedback', projectId: row.projectId, workItemId: row.id, taskId: null, reason: text, payload: { personId: me.id } })
  for (const personId of await projectPms(ctx, row.projectId, row.id)) {
    if (personId === me.id) continue
    await notify(ctx, {
      personId,
      kind: 'proposal_pending',
      title: `ผู้ร่วมขอบอกว่างานยังไม่ตรงกับที่ต้องการ: ${row.title}`.slice(0, 200),
      body: `${me.displayName}: ${text}`.slice(0, 1000),
      link: `/work-items/${row.id}`,
      dedupeKey: null,
    })
  }
}
