import { and, eq, isNull, sql } from 'drizzle-orm'
import { outsideLinks } from '../db/schema.js'
import { recordEvent, type WorkCtx } from '../work/context.js'

/**
 * Revokes live hand-back links (1.117.11) inside the caller's transaction and records the audit event (never the
 * token). Kept apart from `service.ts` so `work/engine.ts` (`assignTask`) can end them without an import cycle.
 */
export async function revokeOutsideLinks(
  ctx: WorkCtx,
  where: { taskId?: string; personId?: string },
  reason: string,
  by: string | null,
): Promise<number> {
  if (!where.taskId && !where.personId) return 0
  const live = await ctx.tx
    .select()
    .from(outsideLinks)
    .where(
      and(
        isNull(outsideLinks.revokedAt),
        where.taskId ? eq(outsideLinks.taskId, where.taskId) : undefined,
        where.personId ? eq(outsideLinks.personId, where.personId) : undefined,
      ),
    )
    .for('update')
  for (const row of live) {
    await ctx.tx
      .update(outsideLinks)
      .set({ revokedAt: new Date(), revokedBy: by, revokeReason: reason, updatedAt: sql`now()` })
      .where(eq(outsideLinks.id, row.id))
    await recordEvent(ctx, {
      type: 'task.outside_link_revoked',
      projectId: row.projectId,
      workItemId: row.workItemId,
      taskId: row.taskId,
      payload: { linkId: row.id, reason },
    })
  }
  return live.length
}

/** Ends every live hand-back link of the task (reassigned, mode changed, given back). */
export async function revokeTaskOutsideLinks(ctx: WorkCtx, taskId: string, reason: string, by: string | null): Promise<number> {
  return revokeOutsideLinks(ctx, { taskId }, reason, by)
}

/** Ends every live hand-back link of the person (their account turned off), alongside their code handoffs. */
export async function revokePersonOutsideLinks(ctx: WorkCtx, personId: string, reason: string, by: string | null): Promise<number> {
  return revokeOutsideLinks(ctx, { personId }, reason, by)
}
