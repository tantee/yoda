import { and, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { crossDependencies, workItemPhases, workItems } from '../db/schema.js'

/**
 * Coordinator phase B: a held phase (by the coordinator while it asks a person, or by a planner) is not offered to
 * runners and cannot be claimed until it is resumed. Runs already on a runner finish their turn.
 */

/** Work across projects (1.108.0): a phase held until another project delivers (`cross_dependencies`). */
export const WAITING_ON_PROJECT = 'waiting_on_project'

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

/**
 * Work across projects (1.108.0): an item that waits on another project as a whole (no phase named), or a phase of
 * one, is not offered to runners until the wait is met or dropped. A waiting phase is held instead (`notHeldPhase`).
 */
export const notWaitingOnProject = sql`not exists (select 1 from ${crossDependencies} xd where xd.waiting_phase_id is null and xd.state in ('waiting', 'blocked') and (xd.waiting_work_item_id = ${workItems.id} or xd.waiting_work_item_id = ${workItems.parentId}))`

export async function isWaitingOnProject(db: Db | Tx, item: { id: string; parentId: string | null }): Promise<boolean> {
  const [row] = await db
    .select({ id: crossDependencies.id })
    .from(crossDependencies)
    .where(
      and(
        isNull(crossDependencies.waitingPhaseId),
        inArray(crossDependencies.state, ['waiting', 'blocked']),
        item.parentId ? or(eq(crossDependencies.waitingWorkItemId, item.id), eq(crossDependencies.waitingWorkItemId, item.parentId)) : eq(crossDependencies.waitingWorkItemId, item.id),
      ),
    )
    .limit(1)
  return !!row
}
