import { and, asc, eq, isNotNull } from 'drizzle-orm'
import { events, mergeRequests, projectRepos, workItemRepos } from '../db/schema.js'
import type { JobRun } from '../jobs/queue.js'
import { runWork, type WorkCtx } from '../work/context.js'
import { HostError, type HostChangeRequest } from '../code-hosts/host.js'
import type { SyncDeps } from './sync.js'
import { upsertMergeRequest } from './webhook.js'
import { anyConnected, hostForRepo, repoRef, repoScope, type RepoScope } from '../code-hosts/connections.js'

/** Queues `gitlab-mr-reconcile` for the work item after commit (once per transaction). */
export function queueMrReconcile(ctx: WorkCtx, workItemId: string): void {
  if (!ctx.jobs.some((j) => j.name === 'gitlab-mr-reconcile' && j.id === workItemId)) ctx.jobs.push({ name: 'gitlab-mr-reconcile', id: workItemId })
}

/**
 * Job `gitlab-mr-reconcile` `{ id: workItemId }`. GitLab does not retry failed webhook deliveries, so MR state
 * is also pulled: for each of the item's issues, GitLab's related merge requests are fetched (outside any
 * transaction) and recorded exactly as a webhook would (state-change events, `gitlab-mr-effect` after commit).
 * Until an MR has accepted the item's code, its opened MRs also get their effect re-run, which covers an MR
 * opened before the code-change attempt existed (effects are idempotent). Queued when a code-change task is created
 * and by the secretary sweep. No-op without GitLab.
 */
export async function reconcileMergeRequests(deps: SyncDeps, run: Pick<JobRun, 'id'>): Promise<void> {
  // No connection can make calls (none set up, or all disabled): nothing to reconcile, as before 1.9.0.
  if (!(await anyConnected(deps))) return
  const links = await deps.db
    .select({ repo: projectRepos, iid: workItemRepos.issueIid })
    .from(workItemRepos)
    .innerJoin(projectRepos, eq(projectRepos.id, workItemRepos.repoId))
    .where(and(eq(workItemRepos.workItemId, run.id), isNotNull(workItemRepos.issueIid)))
  // Each link is asked through its own repo's connection, and its change requests are matched on that host only.
  const found = new Map<string, { cr: HostChangeRequest; scope: RepoScope }>()
  const failed: string[] = []
  const keep = (cr: HostChangeRequest, scope: RepoScope) => {
    // Shown as links in the portal, like the webhook's (which validates them the same way).
    if (!/^https?:\/\//i.test(cr.url)) return
    const group = [...scope.ids].sort().join(',') || 'legacy'
    found.set(`${group}:${cr.repoExternalId}!${cr.number}`, { cr, scope })
  }
  for (const l of links) {
    const host = await hostForRepo(deps, l.repo)
    if (!host) continue
    try {
      const scope = await repoScope(deps, l.repo.connectionId)
      for (const cr of await host.relatedChangeRequests(repoRef(l.repo), l.iid!)) keep(cr, scope)
    } catch (err) {
      failed.push(err instanceof HostError ? err.code : 'internal')
    }
  }
  // Hosts that can read one change request (GitHub) also refresh the ones already known: a lost `closed` event.
  const known = await deps.db
    .select({ repo: projectRepos, number: mergeRequests.mrIid })
    .from(mergeRequests)
    .innerJoin(projectRepos, eq(projectRepos.id, mergeRequests.repoId))
    .where(and(eq(mergeRequests.workItemId, run.id), eq(mergeRequests.state, 'opened')))
  for (const k of known) {
    const host = await hostForRepo(deps, k.repo)
    if (!host?.getChangeRequest) continue
    try {
      keep(await host.getChangeRequest(repoRef(k.repo), k.number), await repoScope(deps, k.repo.connectionId))
    } catch (err) {
      failed.push(err instanceof HostError ? err.code : 'internal')
    }
  }
  await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    for (const { cr, scope } of found.values()) {
      await upsertMergeRequest(ctx, {
        scope,
        externalId: cr.repoExternalId,
        iid: cr.number,
        title: cr.title,
        url: cr.url,
        state: cr.state,
        sourceBranch: cr.sourceBranch,
        description: cr.body,
        sourceProjectId: cr.sourceRepoExternalId,
        headSha: cr.headSha,
        mergeCommitSha: cr.state === 'merged' ? (cr.mergeCommitSha ?? null) : null,
        draft: cr.draft,
        author: cr.author ?? null,
      })
    }
    // An MR opened before the code-change attempt existed: nothing changed, so nothing queued its effect. Only
    // until an MR first accepted the code (afterwards rework waits for a new MR or the merge, as with webhooks).
    const [acceptedByMr] = await ctx.tx
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.workItemId, run.id), eq(events.type, 'task.accepted'), eq(events.reason, 'mr_opened_in_gitlab')))
      .limit(1)
    if (acceptedByMr) return
    const open = await ctx.tx
      .select({ id: mergeRequests.id })
      .from(mergeRequests)
      .where(and(eq(mergeRequests.workItemId, run.id), eq(mergeRequests.state, 'opened')))
      .orderBy(asc(mergeRequests.createdAt), asc(mergeRequests.id))
    for (const m of open) if (!ctx.jobs.some((j) => j.name === 'gitlab-mr-effect' && j.id === m.id)) ctx.jobs.push({ name: 'gitlab-mr-effect', id: m.id })
  })
  // The queue retries; the message names only error codes (never the token or URLs).
  if (failed.length) throw new Error(`gitlab-mr-reconcile failed for ${failed.length} issue(s): ${[...new Set(failed)].join(', ')}`)
}
