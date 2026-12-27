import { and, asc, inArray } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { discussions } from '../db/schema.js'

/** A discussion in one of these states holds its work item's finished step (engine.ts `progressWorkItem`). */
export const HOLDING_STATES = ['open', 'scheduled'] as const

export type HoldingDiscussion = { id: string; question: string }

/**
 * The discussion points that hold each work item (oldest first; an item with none is absent). The one place that says
 * which do: the engine's gate, the work item page's banner and the coordinator's phase card all read it.
 */
export async function holdingDiscussions(db: Db | Tx, workItemIds: string[]): Promise<Map<string, HoldingDiscussion[]>> {
  const out = new Map<string, HoldingDiscussion[]>()
  if (!workItemIds.length) return out
  const rows = await db
    .select({ id: discussions.id, question: discussions.question, workItemId: discussions.workItemId })
    .from(discussions)
    .where(and(inArray(discussions.workItemId, workItemIds), inArray(discussions.state, [...HOLDING_STATES])))
    .orderBy(asc(discussions.createdAt), asc(discussions.id))
  for (const r of rows) {
    const list = out.get(r.workItemId!) ?? []
    list.push({ id: r.id, question: r.question })
    out.set(r.workItemId!, list)
  }
  return out
}
