import { eq, sql } from 'drizzle-orm'
import { hostForRepo, repoRef } from '../code-hosts/connections.js'
import { mergeRequests, projectRepos } from '../db/schema.js'
import { pipelineRead, pipelineResult } from '../gitlab/webhook.js'
import type { SyncDeps } from '../gitlab/sync.js'
import type { JobRun } from '../jobs/queue.js'
import { runWork } from '../work/context.js'

/**
 * Job `code-checks-refresh` `{ id: mergeRequestId }` (§4.4): a GitHub check suite, check run, status or workflow run
 * changed on a pull request's head commit. The webhook never calls GitHub; this job reads the commit's check runs and
 * statuses, stores the aggregated state, and records and notifies a failure exactly as a GitLab pipeline does.
 * Hosts without `checksStatus` (GitLab reports pipelines by webhook) are skipped.
 */
export async function refreshChecks(deps: SyncDeps, run: Pick<JobRun, 'id'>): Promise<void> {
  const [row] = await deps.db
    .select({ mr: mergeRequests, repo: projectRepos })
    .from(mergeRequests)
    .innerJoin(projectRepos, eq(projectRepos.id, mergeRequests.repoId))
    .where(eq(mergeRequests.id, run.id))
  if (!row?.mr.headSha || row.mr.state !== 'opened') return
  const host = await hostForRepo(deps, row.repo)
  if (!host?.checksStatus) return
  const sha = row.mr.headSha
  const status = await host.checksStatus(repoRef(row.repo), sha)
  await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    // Only for the commit that was read: a newer push meanwhile gets its own refresh.
    const [mr] = await ctx.tx
      .update(mergeRequests)
      .set({ pipeline: status, ...pipelineRead(sha), updatedAt: sql`now()` })
      .where(sql`${mergeRequests.id} = ${run.id} and ${mergeRequests.headSha} = ${sha} and (${mergeRequests.pipeline} is distinct from ${status} or ${mergeRequests.pipelineSha} is distinct from ${sha})`)
      .returning()
    if (mr) await pipelineResult(ctx, row.repo, mr, status, `checks:${sha}`)
  })
}
