import { AgentTaskShareInput, RequestShare, type AgentTaskShare, type Me } from '@yoda/shared'
import { and, desc, eq, inArray } from 'drizzle-orm'
import { invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { attachments, people, requestShares, workItems } from '../db/schema.js'
import { notify } from '../notifications/service.js'
import { runWork, type WorkDeps } from '../work/context.js'
import { lockForPerson, recordAgentEvent, requireDecider } from './service.js'

type Conn = Db | Tx

/**
 * D9: shares a kept agent task's files and/or a plain-language summary with the requester of its work item. Only
 * the people who may keep or discard the result (the starter, the project's PMs, admins); only a kept (accepted)
 * task on a request that has a requester; only kept files of that task. A file already shared is skipped. The
 * requester gets one `request_update` notification. Returns the new shares' ids.
 */
export async function shareAgentTask(deps: WorkDeps, me: Me, id: string, input: AgentTaskShareInput): Promise<string[]> {
  const body = AgentTaskShareInput.parse(input)
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const row = await lockForPerson(ctx.tx, me, id)
    await requireDecider(ctx.tx, me, row)
    if (row.state !== 'accepted') throw invalidState('not_kept')
    if (!row.workItemId) throw invalidState('not_a_request')
    const [item] = await ctx.tx
      .select({ id: workItems.id, title: workItems.title, requesterId: workItems.requesterId })
      .from(workItems)
      .where(eq(workItems.id, row.workItemId))
    if (!item?.requesterId) throw invalidState('not_a_request')
    const ids = [...new Set(body.attachmentIds)]
    const files = ids.length
      ? await ctx.tx
          .select({ id: attachments.id })
          .from(attachments)
          .where(and(inArray(attachments.id, ids), eq(attachments.agentTaskId, row.id), eq(attachments.draft, false)))
      : []
    if (files.length !== ids.length) throw invalidState('not_a_kept_file')
    const already = new Set(
      ids.length
        ? (
            await ctx.tx
              .select({ id: requestShares.attachmentId })
              .from(requestShares)
              .where(and(eq(requestShares.workItemId, item.id), inArray(requestShares.attachmentId, ids)))
          ).map((r) => r.id)
        : [],
    )
    const values = [
      ...ids.filter((a) => !already.has(a)).map((a) => ({ kind: 'artifact', attachmentId: a, text: null })),
      ...(body.summary ? [{ kind: 'summary', attachmentId: null, text: body.summary }] : []),
    ]
    if (!values.length) return []
    const rows = await ctx.tx
      .insert(requestShares)
      .values(values.map((v) => ({ ...v, workItemId: item.id, agentTaskId: row.id, sharedBy: me.id })))
      .returning({ id: requestShares.id })
    const shareIds = rows.map((r) => r.id)
    await recordAgentEvent(ctx, row, 'agent_task.shared', {
      payload: { shareIds, files: values.filter((v) => v.kind === 'artifact').length, summary: !!body.summary },
    })
    if (item.requesterId !== me.id) {
      await notify(ctx, {
        personId: item.requesterId,
        kind: 'request_update',
        title: 'ทีมงานแชร์ข้อมูลในคำขอของคุณ',
        body: item.title,
        link: `/requests/${item.id}`,
        dedupeKey: `request:${item.id}:share:${shareIds[0]}`,
      })
    }
    return shareIds
  })
}

/** Withdraws something shared with a requester (the same people who may share): the row is deleted. */
export async function withdrawShare(deps: WorkDeps, me: Me, shareId: string): Promise<void> {
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const [ref] = await ctx.tx.select({ agentTaskId: requestShares.agentTaskId }).from(requestShares).where(eq(requestShares.id, shareId))
    if (!ref) throw notFound()
    const row = await lockForPerson(ctx.tx, me, ref.agentTaskId)
    await requireDecider(ctx.tx, me, row)
    const [gone] = await ctx.tx.delete(requestShares).where(eq(requestShares.id, shareId)).returning({ kind: requestShares.kind })
    if (!gone) throw notFound()
    await recordAgentEvent(ctx, row, 'agent_task.share_withdrawn', { payload: { shareId, kind: gone.kind } })
  })
}

/** The shares of each agent task, newest first (staff view). */
export async function sharesOf(db: Conn, taskIds: string[]): Promise<Map<string, AgentTaskShare[]>> {
  const out = new Map<string, AgentTaskShare[]>()
  if (!taskIds.length) return out
  const rows = await db
    .select({ s: requestShares, name: people.displayName })
    .from(requestShares)
    .innerJoin(people, eq(people.id, requestShares.sharedBy))
    .where(inArray(requestShares.agentTaskId, taskIds))
    .orderBy(desc(requestShares.createdAt), desc(requestShares.id))
  for (const { s, name } of rows) {
    const list = out.get(s.agentTaskId) ?? []
    list.push({ id: s.id, kind: s.kind as 'artifact' | 'summary', attachmentId: s.attachmentId, text: s.text, sharedByName: name, sharedAt: s.createdAt.toISOString() })
    out.set(s.agentTaskId, list)
  }
  return out
}

/** Work items among `ids` that are requests with a requester. */
export async function requestItems(db: Conn, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set()
  const rows = await db.select({ id: workItems.id, requesterId: workItems.requesterId }).from(workItems).where(inArray(workItems.id, ids))
  return new Set(rows.filter((r) => r.requesterId).map((r) => r.id))
}

/**
 * The requester's view of what was shared on their request (the caller must be its requester; the route checks):
 * files by title and name (never the storage key or the agent task), summaries as written, newest first.
 */
export async function requestSharesFor(db: Conn, workItemId: string): Promise<RequestShare[]> {
  const rows = await db
    .select({ s: requestShares, a: { title: attachments.title, fileName: attachments.fileName, contentType: attachments.contentType, sizeBytes: attachments.sizeBytes, purgedAt: attachments.purgedAt } })
    .from(requestShares)
    .leftJoin(attachments, eq(attachments.id, requestShares.attachmentId))
    .where(eq(requestShares.workItemId, workItemId))
    .orderBy(desc(requestShares.createdAt), desc(requestShares.id))
  return rows
    .filter(({ s, a }) => s.kind === 'summary' || (a && !a.purgedAt))
    .map(({ s, a }) =>
      RequestShare.parse({
        id: s.id,
        kind: s.kind,
        title: s.kind === 'artifact' ? (a!.title ?? a!.fileName) : null,
        text: s.text,
        file: s.kind === 'artifact' ? { fileName: a!.fileName, contentType: a!.contentType, sizeBytes: a!.sizeBytes } : null,
        sharedAt: s.createdAt.toISOString(),
      }),
    )
}

/** A shared file of the caller's own request, for download; 404 for anyone but its requester. */
export async function sharedFileOf(db: Conn, me: Me, workItemId: string, shareId: string): Promise<typeof attachments.$inferSelect> {
  const [row] = await db
    .select({ a: attachments })
    .from(requestShares)
    .innerJoin(workItems, eq(workItems.id, requestShares.workItemId))
    .innerJoin(attachments, eq(attachments.id, requestShares.attachmentId))
    .where(and(eq(requestShares.id, shareId), eq(requestShares.workItemId, workItemId), eq(workItems.requesterId, me.id)))
  if (!row) throw notFound()
  return row.a
}

