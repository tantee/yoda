import { BLOCKING_SEVERITIES, type FoundDefect } from '@yoda/shared'
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { defectReports, workItems } from '../db/schema.js'

type Conn = Db | Tx

/** D9: a defect blocks the tested item's release when it is blocker / critical or the tester said so. */
export const isBlocking = (severity: string, blocksRelease: boolean): boolean =>
  blocksRelease || (BLOCKING_SEVERITIES as readonly string[]).includes(severity)

/** Defects found while testing `workItemId` that still block its release (active defect work items only). */
export async function blockingDefectCount(q: Conn, workItemId: string): Promise<number> {
  const [row] = await q
    .select({ n: sql<number>`count(*)::int` })
    .from(defectReports)
    .innerJoin(workItems, eq(workItems.id, defectReports.workItemId))
    .where(
      and(
        eq(defectReports.testingWorkItemId, workItemId),
        eq(workItems.state, 'active'),
        or(eq(defectReports.blocksRelease, true), inArray(defectReports.severity, [...BLOCKING_SEVERITIES])),
      ),
    )
  return row?.n ?? 0
}

/** Every defect found while testing `workItemId`, newest first. */
export async function foundDefects(q: Conn, workItemId: string): Promise<FoundDefect[]> {
  const rows = await q
    .select({ d: defectReports, title: workItems.title, state: workItems.state })
    .from(defectReports)
    .innerJoin(workItems, eq(workItems.id, defectReports.workItemId))
    .where(eq(defectReports.testingWorkItemId, workItemId))
    .orderBy(desc(defectReports.createdAt))
    .limit(100)
  return rows.map((r) => ({
    workItemId: r.d.workItemId,
    title: r.title,
    severity: r.d.severity,
    blocksRelease: r.d.blocksRelease,
    blocking: r.state === 'active' && isBlocking(r.d.severity, r.d.blocksRelease),
    state: r.state,
    createdAt: r.d.createdAt.toISOString(),
  }))
}
