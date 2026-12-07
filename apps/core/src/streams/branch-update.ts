import { and, eq, ne } from 'drizzle-orm'
import { pgClient, type Db } from '../db/client.js'
import { mergeRequests, workItemRepos } from '../db/schema.js'
import { workItemShortId } from '../gitlab/webhook.js'

/**
 * D4 "update from main" (a person's, or the coordinator's in an auto-assign project): only a branch Yoda made for this
 * work item may be updated. That is a `yoda/<the item's short id>-…` branch that is not a branch imported into the item
 * (1.47.0, made outside Yoda) and that no other work item's merge request uses (a shared branch).
 */
export async function ownsBranch(db: Db, mr: { id: string; workItemId: string | null; repoId: string; sourceBranch: string }): Promise<boolean> {
  if (!mr.workItemId || !mr.sourceBranch.startsWith(`yoda/${workItemShortId(mr.workItemId)}-`)) return false
  const [imported] = await db
    .select({ branch: workItemRepos.importedBranch })
    .from(workItemRepos)
    .where(and(eq(workItemRepos.workItemId, mr.workItemId), eq(workItemRepos.repoId, mr.repoId), eq(workItemRepos.importedBranch, mr.sourceBranch)))
    .limit(1)
  if (imported) return false
  const [other] = await db
    .select({ id: mergeRequests.id })
    .from(mergeRequests)
    .where(and(eq(mergeRequests.repoId, mr.repoId), eq(mergeRequests.sourceBranch, mr.sourceBranch), ne(mergeRequests.workItemId, mr.workItemId)))
    .limit(1)
  return !other
}

/**
 * Runs `fn` holding a per-merge-request lock across instances (a session advisory lock on a connection of its own, so
 * no transaction stays open over the host calls). `busy` when another update of the same merge request holds it: two
 * updates never both open a temporary merge request.
 */
export async function withBranchUpdateLock<T>(db: Db, mergeRequestId: string, fn: () => Promise<T>): Promise<T | 'busy'> {
  const key = `yoda.branch-update:${mergeRequestId}`
  const conn = await pgClient(db).reserve()
  try {
    const [row] = await conn`select pg_try_advisory_lock(hashtext(${key})::bigint) as ok`
    if (row?.ok !== true) return 'busy'
    try {
      return await fn()
    } finally {
      await conn`select pg_advisory_unlock(hashtext(${key})::bigint)`.catch(() => undefined)
    }
  } finally {
    conn.release()
  }
}
