import { and, eq, isNotNull, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { workItemPhases, workItems } from '../db/schema.js'

/**
 * Coordinator phase B: a held phase (by the coordinator while it asks a person, or by a planner) is not offered to
 * runners and cannot be claimed until it is resumed. Runs already on a runner finish their turn.
 */

/** SQL condition on `work_items`: the item is not a held phase. */
export const notHeldPhase = sql`not exists (select 1 from ${workItemPhases} hp where hp.child_item_id = ${workItems.id} and hp.hold_at is not null)`

/** Is this (phase) work item held? */
export async function isHeldPhase(db: Db | Tx, workItemId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: workItemPhases.id })
    .from(workItemPhases)
    .where(and(eq(workItemPhases.childItemId, workItemId), isNotNull(workItemPhases.holdAt)))
  return !!row
}

/**
 * A phase a person took over (a `take_over` answer): its work is theirs. No runner but the owner's own takes its
 * tasks, including ones opened later, until a planner gives it back to the coordinator.
 */
export const notManualPhase = sql`not exists (select 1 from ${workItemPhases} mp where mp.child_item_id = ${workItems.id} and mp.manual_at is not null)`

export async function isManualPhase(db: Db | Tx, workItemId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: workItemPhases.id })
    .from(workItemPhases)
    .where(and(eq(workItemPhases.childItemId, workItemId), isNotNull(workItemPhases.manualAt)))
  return !!row
}
