import { and, eq, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { events } from '../db/schema.js'

/** How often the item was sent back from step `from` to step `to` (large projects D14). */
export async function sendBackCount(tx: Tx | Db, workItemId: string, from: string, to: string): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(events)
    .where(
      and(
        eq(events.workItemId, workItemId),
        eq(events.type, 'work_item.sent_back'),
        sql`${events.payload}->>'from' = ${from}`,
        sql`${events.payload}->>'to' = ${to}`,
      ),
    )
  return row?.n ?? 0
}
