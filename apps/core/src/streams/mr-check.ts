import type { Me, MergeRequestState } from '@yoda/shared'
import { and, eq, sql } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import type { CodeHostDeps } from '../code-hosts/connections.js'
import { HostError } from '../code-hosts/host.js'
import { mergeRequests, workItems } from '../db/schema.js'
import { runMrEffect } from '../gitlab/effects.js'
import type { WorkDeps } from '../work/context.js'
import { memberRoles } from '../work/engine.js'
import { mayPlan, runPhaseSync } from '../work/phases.js'
import { canSeeProject } from '../work/queries.js'
import { askHost, type HostAsked } from './health.js'

/** Seconds between two checks of one merge request, whoever asked. */
export const CHECK_AGAIN_SECONDS = 10

/**
 * 1.128.5 "ตรวจสถานะ MR อีกครั้ง / Check MR status again": a person who works on the item (PM, SA, stream lead, DEV,
 * admin) has the host asked about one of its merge requests now, whatever the sweep's back-off. A merge found is recorded
 * as its webhook would, and its effects run before the answer, so the next phase has started when the page loads again.
 */
export async function checkMrNow(deps: CodeHostDeps & WorkDeps, me: Me, mergeRequestId: string): Promise<{ state: MergeRequestState }> {
  const [row] = await deps.db
    .select({ item: { projectId: workItems.projectId, streamId: workItems.streamId, parentId: workItems.parentId } })
    .from(mergeRequests)
    .innerJoin(workItems, eq(workItems.id, mergeRequests.workItemId))
    .where(eq(mergeRequests.id, mergeRequestId))
  if (!row || !me.isStaff || !(await canSeeProject(deps.db, me, row.item.projectId))) throw notFound()
  if (!(await mayPlan(deps.db, me, row.item)) && !(await memberRoles(deps.db, row.item.projectId, me.id))?.includes('DEV')) throw forbidden()
  const stateNow = async () => (await deps.db.select({ state: mergeRequests.state }).from(mergeRequests).where(eq(mergeRequests.id, mergeRequestId)))[0]?.state as MergeRequestState | undefined
  // Taken in one statement: two people pressing at once ask the host once.
  const [taken] = await deps.db
    .update(mergeRequests)
    .set({ hostAskedAt: sql`now()` })
    .where(and(eq(mergeRequests.id, mergeRequestId), eq(mergeRequests.state, 'opened'), sql`(${mergeRequests.hostAskedAt} is null or ${mergeRequests.hostAskedAt} < now() - make_interval(secs => ${CHECK_AGAIN_SECONDS}))`))
    .returning({ id: mergeRequests.id })
  if (!taken) {
    const state = await stateNow()
    if (state && state !== 'opened') return { state }
    throw new HttpError(429, { error: 'rate_limited', reason: 'mr_checked_recently' })
  }
  let asked: HostAsked
  try {
    asked = await askHost(deps, mergeRequestId)
  } catch (err) {
    if (!(err instanceof HostError)) throw err
    throw invalidState('mr_host_unavailable')
  }
  if (asked === 'not_found' || asked === 'no_host') throw invalidState(asked === 'not_found' ? 'mr_not_on_host' : 'mr_host_unavailable')
  const state = await stateNow()
  if (!state) throw notFound()
  if (asked === 'ended') {
    // The jobs recording it queued do the same; run here only so that nobody waits for them. Each changes nothing twice.
    try {
      await runMrEffect(deps, { id: mergeRequestId })
      if (state === 'merged' && row.item.parentId) await runPhaseSync(deps, { id: row.item.parentId })
    } catch (err) {
      console.error(`merge request ${mergeRequestId}: effects left to the queue`, err)
    }
  }
  return { state }
}
