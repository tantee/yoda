import type { RunnerChange, RunnerChangeAction } from '@yoda/shared'
import { desc, eq } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { people, runnerChanges, type runners } from '../db/schema.js'

/**
 * The runner audit (1.41.1): who created, edited or revoked a runner, and each changed field's old and new value.
 * Only settings are recorded, never the token.
 */

type RunnerRowLike = typeof runners.$inferSelect

/** The fields an edit may change, as recorded. */
const AUDITED = ['name', 'capabilities', 'mode', 'maxConcurrent', 'workingHours', 'paused'] as const
type Audited = (typeof AUDITED)[number]

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/** Each field of `patch` whose value differs from `row`, as `{ from, to }`. */
export function diffRunner(row: Pick<RunnerRowLike, Audited>, patch: Partial<Pick<RunnerRowLike, Audited>>): Record<string, { from: unknown; to: unknown }> {
  const out: Record<string, { from: unknown; to: unknown }> = {}
  for (const key of AUDITED) {
    if (!(key in patch) || patch[key] === undefined) continue
    if (!same(row[key], patch[key])) out[key] = { from: row[key] ?? null, to: patch[key] ?? null }
  }
  return out
}

export async function recordRunnerChange(
  db: Db | Tx,
  e: { runnerId: string; actorId: string | null; action: RunnerChangeAction; changes?: Record<string, { from: unknown; to: unknown }> },
): Promise<void> {
  await db.insert(runnerChanges).values({ runnerId: e.runnerId, actorId: e.actorId, action: e.action, changes: e.changes ?? {} })
}

/** The runner's changes, newest first. */
export async function listRunnerChanges(db: Db, runnerId: string, limit = 50): Promise<RunnerChange[]> {
  const rows = await db
    .select({ c: runnerChanges, actorName: people.displayName })
    .from(runnerChanges)
    .leftJoin(people, eq(people.id, runnerChanges.actorId))
    .where(eq(runnerChanges.runnerId, runnerId))
    .orderBy(desc(runnerChanges.createdAt), desc(runnerChanges.id))
    .limit(limit)
  return rows.map(({ c, actorName }) => ({
    id: c.id,
    runnerId: c.runnerId,
    action: c.action as RunnerChangeAction,
    actorId: c.actorId,
    actorName: actorName ?? null,
    changes: c.changes,
    createdAt: c.createdAt.toISOString(),
  }))
}
