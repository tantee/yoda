import { ownsBranch, withBranchUpdateLock } from './branch-update.js'
import { PIPELINE_GRACE_MS, type Me, type MrHealth, type PipelineStatus } from '@yoda/shared'
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import { forbidden, invalidState, notFound } from '../auth/plugin.js'
import { type CodeHostDeps, hostForRepo, repoRef } from '../code-hosts/connections.js'
import { HostError, type BranchUpdate } from '../code-hosts/host.js'
import type { Db, Tx } from '../db/client.js'
import { conflictResolutions, mergeRequests, projectRepos, workItems } from '../db/schema.js'
import type { JobRun } from '../jobs/queue.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { isPmOrLead, memberRoles } from '../work/engine.js'
import { canSeeProject } from '../work/queries.js'
import { afterMrChange, mrReadiness, pipelineKnown } from '../work/repo-order.js'

type Conn = Db | Tx

/** Files read per merge request for the overlap check; a larger change is compared on its first files only. */
export const HEALTH_FILES = 300

/**
 * Job `code-mr-health` `{ id: mergeRequestId }` (large projects §4.3): asks the host how far an open merge request is
 * behind its target, whether it conflicts, and which files it changes; stores it on the row. Queued by merge request
 * events, after Yoda updates or merges a branch, and nightly for every open one. Overlaps are worked out on read.
 * 1.79.2: also the pipeline of its head, which the order of work across repositories waits for (repo-order.ts).
 */
export async function refreshMrHealth(deps: CodeHostDeps, run: Pick<JobRun, 'id'>): Promise<void> {
  const [row] = await deps.db
    .select({ mr: mergeRequests, repo: projectRepos })
    .from(mergeRequests)
    .innerJoin(projectRepos, eq(projectRepos.id, mergeRequests.repoId))
    .where(eq(mergeRequests.id, run.id))
  if (!row || row.mr.state !== 'opened') return
  const host = await hostForRepo(deps, row.repo)
  if (!host?.changeRequestHealth) return
  const ref = repoRef(row.repo)
  let h: Awaited<ReturnType<NonNullable<typeof host.changeRequestHealth>>>
  try {
    h = await host.changeRequestHealth(ref, row.mr.mrIid)
  } catch (err) {
    // Gone from the host (deleted, or the repo moved): nothing to check; its webhook or the sweep says the rest.
    if (err instanceof HostError && err.code === 'not_found') return
    throw err
  }
  let files: string[] | null = null
  if (host.changeRequestFiles) {
    try {
      files = (await host.changeRequestFiles(ref, row.mr.mrIid, HEALTH_FILES)).files
    } catch (err) {
      // A change too large to list keeps no files (no overlap shown), never fails the health check.
      if (!(err instanceof HostError && err.code === 'bad_request')) throw err
      files = []
    }
  }
  // 1.79.2: the pipeline of the head the host reports (GitLab's head pipeline; GitHub's checks of that commit). The
  // order of work across repositories trusts only a pipeline read for the current head (repo-order.ts).
  const head = h.headSha ?? row.mr.headSha ?? null
  let pipeline: PipelineStatus | undefined = h.pipeline
  // GitHub's checks follow their own webhooks (`code-checks-refresh`): read them here only when not known for this head.
  const settled = pipelineKnown({ headSha: head, pipelineSha: row.mr.pipelineSha }) && ['success', 'failed', 'canceled'].includes(row.mr.pipeline)
  if (pipeline === undefined && head && host.checksStatus && !settled) pipeline = await host.checksStatus(ref, head).catch(() => undefined)
  const now = new Date()
  const read = pipeline !== undefined && head ? { pipeline, sha: head, same: !!row.mr.pipelineSha && row.mr.pipelineSha.toLowerCase() === head.toLowerCase() } : null
  const [after] = await deps.db
    .update(mergeRequests)
    .set({
      targetBranch: h.targetBranch,
      behindBy: h.behindBy,
      // Not known yet (the host is still computing) keeps what was known.
      ...(h.conflicts !== null ? { hasConflicts: h.conflicts } : {}),
      ...(files ? { changedFiles: files.slice(0, HEALTH_FILES) } : {}),
      // A merge request recorded without its head (GitLab before 1.14) gets it.
      ...(!row.mr.headSha && h.headSha ? { headSha: h.headSha } : {}),
      ...(read ? { pipeline: read.pipeline, pipelineSha: read.sha, pipelineShaAt: read.same ? (row.mr.pipelineShaAt ?? now) : now, pipelineCheckedAt: now } : {}),
      healthCheckedAt: sql`now()`,
    })
    .where(eq(mergeRequests.id, run.id))
    .returning()
  // 1.79.0: a conflict that appeared (or went away) changes what waits for this merge request (repo-order.ts); 1.79.2:
  // so does its pipeline read from the host (a webhook that never came, a merge request recorded before 1.79.2).
  const changed = after && mrReadiness(after) !== mrReadiness(row.mr)
  if ((changed || (h.conflicts !== null && h.conflicts !== row.mr.hasConflicts)) && row.mr.workItemId && isWorkDeps(deps)) {
    await runWork(deps, { id: null, kind: 'system' }, (ctx) => afterMrChange(ctx, run.id))
  }
}

const isWorkDeps = (d: CodeHostDeps): d is CodeHostDeps & WorkDeps => 'jobs' in d && 'bus' in d

/** Job `code-mr-health-sweep` (nightly; `{ id: projectId }` or `all`): queues a health check of every open merge request. */
export async function sweepMrHealth(deps: { db: Db; jobs: { send: (n: 'code-mr-health', d: { id: string }) => Promise<unknown> } }, run: Pick<JobRun, 'id'>): Promise<number> {
  const rows = await deps.db
    .select({ id: mergeRequests.id })
    .from(mergeRequests)
    .innerJoin(projectRepos, eq(projectRepos.id, mergeRequests.repoId))
    .where(and(eq(mergeRequests.state, 'opened'), run.id === 'all' || !/^[0-9a-f-]{36}$/.test(run.id) ? undefined : eq(projectRepos.projectId, run.id)))
  for (const r of rows) await deps.jobs.send('code-mr-health', { id: r.id })
  return rows.length
}

/**
 * 1.79.2: job `code-mr-pipeline-sweep` (every 10 minutes, and once at start): queues a health check of every open
 * merge request of a work item whose head pipeline the order of work across repositories still waits to learn: never
 * read for its current head (recorded before 1.79.2, a webhook that never came, a push), still pending or running
 * (its webhook may never come), or "none" read once and due for the second read after the grace period.
 */
export async function sweepMrPipelines(deps: { db: Db; jobs: { send: (n: 'code-mr-health', d: { id: string }) => Promise<unknown> } }): Promise<number> {
  const grace = sql.raw(`interval '${Math.round(PIPELINE_GRACE_MS / 1000)} seconds'`)
  const since = sql`greatest(coalesce(${mergeRequests.pipelineShaAt}, ${mergeRequests.createdAt}), ${mergeRequests.createdAt})`
  const rows = await deps.db
    .select({ id: mergeRequests.id })
    .from(mergeRequests)
    .where(
      and(
        eq(mergeRequests.state, 'opened'),
        isNotNull(mergeRequests.workItemId),
        sql`(
          ${mergeRequests.pipelineSha} is null
          or (${mergeRequests.headSha} is not null and lower(${mergeRequests.pipelineSha}) <> lower(${mergeRequests.headSha}))
          or ${mergeRequests.pipeline} in ('pending', 'running')
          or (${mergeRequests.pipeline} = 'none' and ${mergeRequests.pipelineCheckedAt} < ${since} + ${grace} and now() >= ${since} + ${grace})
        )`,
      ),
    )
  for (const r of rows) await deps.jobs.send('code-mr-health', { id: r.id })
  return rows.length
}

type MrRow = typeof mergeRequests.$inferSelect

/** The health of each merge request, with the other open ones into the same target that change the same files. */
export async function healthOf(db: Conn, mrs: MrRow[]): Promise<Map<string, MrHealth>> {
  const out = new Map<string, MrHealth>()
  const open = mrs.filter((m) => m.state === 'opened' && m.changedFiles.length && m.targetBranch)
  const others = open.length
    ? await db
        .select({ id: mergeRequests.id, repoId: mergeRequests.repoId, mrIid: mergeRequests.mrIid, url: mergeRequests.url, workItemId: mergeRequests.workItemId, targetBranch: mergeRequests.targetBranch, files: mergeRequests.changedFiles })
        .from(mergeRequests)
        .where(
          and(
            eq(mergeRequests.state, 'opened'),
            inArray(mergeRequests.repoId, [...new Set(open.map((m) => m.repoId))]),
            sql`${mergeRequests.changedFiles} && ${sql`array[${sql.join([...new Set(open.flatMap((m) => m.changedFiles))].map((f) => sql`${f}`), sql`, `)}]::text[]`}`,
          ),
        )
    : []
  // Phase D: the latest assisted resolution of each merge request.
  const resolutions = mrs.length
    ? await db
        .selectDistinctOn([conflictResolutions.mergeRequestId], { id: conflictResolutions.id, mergeRequestId: conflictResolutions.mergeRequestId, state: conflictResolutions.state })
        .from(conflictResolutions)
        .where(inArray(conflictResolutions.mergeRequestId, mrs.map((m) => m.id)))
        .orderBy(conflictResolutions.mergeRequestId, sql`${conflictResolutions.attempt} desc`)
    : []
  for (const m of mrs) {
    const mine = new Set(m.changedFiles)
    const overlaps =
      m.state === 'opened'
        ? others
            .filter((o) => o.id !== m.id && o.repoId === m.repoId && o.targetBranch === m.targetBranch && (!m.workItemId || o.workItemId !== m.workItemId))
            .map((o) => ({ mergeRequestId: o.id, mrIid: o.mrIid, url: o.url, workItemId: o.workItemId, files: o.files.filter((f) => mine.has(f)).slice(0, 20) }))
            .filter((o) => o.files.length)
        : []
    out.set(m.id, {
      targetBranch: m.targetBranch,
      behindBy: m.state === 'opened' ? m.behindBy : null,
      conflicts: m.state === 'opened' && m.hasConflicts,
      overlaps,
      checkedAt: m.healthCheckedAt?.toISOString() ?? null,
      resolution: ((r) => (r ? { id: r.id, state: r.state } : null))(resolutions.find((r) => r.mergeRequestId === m.id)),
    })
  }
  return out
}

/**
 * D4 "อัปเดตจาก main / Update from main": merges the target branch into the item's merge request branch on the host
 * (a merge commit; never a rebase or force push). A DEV of the project, the PM or the item's stream lead may ask. A
 * conflict is shown; a runner agent may propose its resolution (conflicts/service.ts, phase D).
 */
export async function updateBranch(deps: CodeHostDeps & WorkDeps, me: Me, mergeRequestId: string): Promise<BranchUpdate> {
  const [row] = await deps.db
    .select({ mr: mergeRequests, repo: projectRepos, item: { id: workItems.id, projectId: workItems.projectId, streamId: workItems.streamId, state: workItems.state } })
    .from(mergeRequests)
    .innerJoin(projectRepos, eq(projectRepos.id, mergeRequests.repoId))
    .innerJoin(workItems, eq(workItems.id, mergeRequests.workItemId))
    .where(eq(mergeRequests.id, mergeRequestId))
  if (!row || !me.isStaff || !(await canSeeProject(deps.db, me, row.item.projectId))) throw notFound()
  const roles = (await memberRoles(deps.db, row.item.projectId, me.id)) ?? []
  if (!roles.includes('DEV') && !(await isPmOrLead(deps.db, me, row.item))) throw forbidden()
  if (row.mr.state !== 'opened') throw invalidState('mr_not_open')
  // Only the branch Yoda made for this item: never an imported or shared one.
  if (!(await ownsBranch(deps.db, { id: row.mr.id, workItemId: row.item.id, repoId: row.repo.id, sourceBranch: row.mr.sourceBranch }))) throw invalidState('branch_not_owned')
  const host = await hostForRepo(deps, row.repo)
  if (!host?.updateChangeRequestBranch || !host.changeRequestHealth) throw invalidState('not_supported')
  const ref = repoRef(row.repo)
  const target = row.mr.targetBranch ?? (await host.changeRequestHealth(ref, row.mr.mrIid)).targetBranch
  const update = host.updateChangeRequestBranch.bind(host)
  let out: BranchUpdate = { updated: false, conflicts: false }
  let error: string | null = null
  // One update of a merge request at a time (a person's or the coordinator's): never two temporary merge requests.
  const held = await withBranchUpdateLock(deps.db, mergeRequestId, async () => {
    try {
      out = await update(ref, row.mr.mrIid, { sourceBranch: row.mr.sourceBranch, targetBranch: target, headSha: row.mr.headSha })
    } catch (err) {
      error = err instanceof HostError ? err.code : 'unavailable'
    }
    return true
  })
  if (held === 'busy') throw invalidState('update_running')
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    if (out.conflicts) await ctx.tx.update(mergeRequests).set({ hasConflicts: true, healthCheckedAt: sql`now()` }).where(eq(mergeRequests.id, mergeRequestId))
    await recordEvent(ctx, {
      type: out.updated ? 'code.branch_updated' : 'code.branch_update_failed',
      projectId: row.item.projectId,
      workItemId: row.item.id,
      taskId: null,
      payload: { mergeRequestId, repoId: row.repo.id, path: row.repo.pathWithNamespace, mrIid: row.mr.mrIid, targetBranch: target, conflicts: out.conflicts, ...(out.moved ? { moved: true } : {}), ...(error ? { error } : {}) },
    })
    queueHealth(ctx, [mergeRequestId])
  })
  if (error) throw invalidState(`host_${error}`)
  return out
}

/** Queues a health check of each merge request (after commit; one per id). */
export function queueHealth(ctx: Pick<WorkCtx, 'jobs'>, ids: string[]): void {
  for (const id of ids) if (!ctx.jobs.some((j) => j.name === 'code-mr-health' && j.id === id)) ctx.jobs.push({ name: 'code-mr-health', id })
}

/** After a merge into `target`: every other open merge request into it is now behind (and may conflict). */
export async function queueTargetHealth(ctx: Pick<WorkCtx, 'jobs' | 'tx'>, repoId: string, target: string | null): Promise<void> {
  const rows = await ctx.tx
    .select({ id: mergeRequests.id })
    .from(mergeRequests)
    .where(and(eq(mergeRequests.repoId, repoId), eq(mergeRequests.state, 'opened'), target ? eq(mergeRequests.targetBranch, target) : undefined))
  queueHealth(ctx, rows.map((r) => r.id))
}
