import { recordYodaBranchUpdate } from '../work/cleanup.js'
import { ownsBranch, withBranchUpdateLock } from './branch-update.js'
import { ACTIVE_TASK_STATES, PIPELINE_GRACE_MS, type Me, type MrHealth, type PipelineStatus } from '@yoda/shared'
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import { forbidden, invalidState, notFound } from '../auth/plugin.js'
import { type CodeHostDeps, hostForRepo, repoRef, repoScope } from '../code-hosts/connections.js'
import { CHANGE_REQUEST_STATES, HostError, type BranchUpdate, type CodeHost } from '../code-hosts/host.js'
import type { Db, Tx } from '../db/client.js'
import { conflictResolutions, mergeRequests, projectRepos, workItems } from '../db/schema.js'
import { changeRequestInput, recordMergeRequest } from '../gitlab/webhook.js'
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
 * 1.128.5: also whether it merged or closed meanwhile (its webhook may never come): recorded as that webhook would.
 */
export async function refreshMrHealth(deps: CodeHostDeps, run: Pick<JobRun, 'id'>): Promise<void> {
  await askHost(deps, run.id)
}

/** What asking the host about an open merge request came to. `not_open`: Yoda knows it as merged or closed already. */
export type HostAsked = 'open' | 'ended' | 'not_open' | 'not_found' | 'no_host'

export async function askHost(deps: CodeHostDeps, id: string): Promise<HostAsked> {
  const [row] = await deps.db
    .select({ mr: mergeRequests, repo: projectRepos })
    .from(mergeRequests)
    .innerJoin(projectRepos, eq(projectRepos.id, mergeRequests.repoId))
    .where(eq(mergeRequests.id, id))
  if (!row || row.mr.state !== 'opened') return 'not_open'
  // Before asking, so one the host never answers for backs off too (`sweepAwaitedMrs`).
  await deps.db.update(mergeRequests).set({ hostAskedAt: sql`now()` }).where(eq(mergeRequests.id, id))
  const host = await hostForRepo(deps, row.repo)
  if (!host?.changeRequestHealth) return 'no_host'
  const ref = repoRef(row.repo)
  // What a webhook writes after this moment is newer than this read (security review L2). The database's clock, the one
  // every pipeline_checked_at is written with (security re-review L2), not this process's.
  const [clock] = await deps.db.execute<{ at: string }>(sql`select now()::text as at`)
  const startedAt = clock!.at
  let h: Awaited<ReturnType<NonNullable<typeof host.changeRequestHealth>>>
  try {
    h = await host.changeRequestHealth(ref, row.mr.mrIid)
  } catch (err) {
    // Gone from the host (deleted, or the repo moved): nothing to check; its webhook or the sweep says the rest.
    if (err instanceof HostError && err.code === 'not_found') return 'not_found'
    throw err
  }
  // 1.128.5: no longer open on the host. Nothing else of its health matters then.
  if (ENDED.has(CHANGE_REQUEST_STATES[h.state])) return (await recordEnded(deps, host, row, startedAt)) ? 'ended' : 'open'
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
  if (pipeline === undefined && head && host.checksStatus && !settled) pipeline = await Promise.resolve()
      .then(() => host.checksStatus!(ref, head))
      .then((p) => p ?? undefined, () => undefined)
  const read = pipeline !== undefined && head ? { pipeline, sha: head, same: !!row.mr.pipelineSha && row.mr.pipelineSha.toLowerCase() === head.toLowerCase() } : null
  await deps.db
    .update(mergeRequests)
    .set({
      targetBranch: h.targetBranch,
      behindBy: h.behindBy,
      // Not known yet (the host is still computing) keeps what was known.
      ...(h.conflicts !== null ? { hasConflicts: h.conflicts } : {}),
      ...(files ? { changedFiles: files.slice(0, HEALTH_FILES) } : {}),
      healthCheckedAt: sql`now()`,
    })
    .where(eq(mergeRequests.id, id))
  // 1.79.2: the head and its pipeline as the host reports them now (security review L4: a stored head a missed webhook
  // left behind would never match a pipeline read). Written only when nothing newer came meanwhile (L2): the head is
  // still the one read before asking, and no pipeline state was recorded after this read started. A webhook that did
  // come queued its own health check.
  const headMoved = !!h.headSha && h.headSha.toLowerCase() !== (row.mr.headSha ?? '').toLowerCase()
  if (read || headMoved) {
    await deps.db
      .update(mergeRequests)
      .set({
        ...(headMoved ? { headSha: h.headSha } : {}),
        ...(read ? { pipeline: read.pipeline, pipelineSha: read.sha, pipelineShaAt: read.same && row.mr.pipelineShaAt ? row.mr.pipelineShaAt : sql`now()`, pipelineCheckedAt: sql`now()` } : {}),
      })
      .where(
        and(
          eq(mergeRequests.id, id),
          sql`${mergeRequests.headSha} is not distinct from ${row.mr.headSha}`,
          sql`(${mergeRequests.pipelineCheckedAt} is null or ${mergeRequests.pipelineCheckedAt} <= ${startedAt}::timestamptz)`,
        ),
      )
  }
  if (!read && !pipelineKnown({ headSha: head, pipelineSha: row.mr.pipelineSha }) && row.mr.workItemId) {
    // The host did not say (GitLab: no `head_pipeline` in the answer, e.g. a token without read access to pipelines).
    console.warn(`code-mr-health: ${row.repo.pathWithNamespace}!${row.mr.mrIid}: the host did not report the head pipeline; the work that waits for it stays "checking"`)
  }
  const [after] = await deps.db.select().from(mergeRequests).where(eq(mergeRequests.id, id))
  // 1.79.0: a conflict that appeared (or went away) changes what waits for this merge request (repo-order.ts); 1.79.2:
  // so does its pipeline read from the host (a webhook that never came, a merge request recorded before 1.79.2).
  const changed = after && mrReadiness(after) !== mrReadiness(row.mr)
  if ((changed || (h.conflicts !== null && h.conflicts !== row.mr.hasConflicts)) && row.mr.workItemId && isWorkDeps(deps)) {
    await runWork(deps, { id: null, kind: 'system' }, (ctx) => afterMrChange(ctx, id))
  }
  return 'open'
}

const ENDED: ReadonlySet<string | undefined> = new Set(['merged', 'closed'])

/**
 * 1.128.5: the host says an open merge request of ours merged or closed, and no webhook told Yoda. Reads it whole and
 * records it through the webhook's own path (`recordMergeRequest`: the event, `gitlab-mr-effect`, the phases, the infra
 * change, the others on its target). What a webhook recorded meanwhile wins: one it merged is final, and a closed one it
 * reopened after `startedAt` stays open. False: nothing recorded (it reopened, or something newer came).
 */
async function recordEnded(deps: CodeHostDeps, host: CodeHost, row: { mr: MrRow; repo: typeof projectRepos.$inferSelect }, startedAt: string): Promise<boolean> {
  const read = (host.getChangeRequest ?? host.readChangeRequest)?.bind(host)
  if (!read || !isWorkDeps(deps)) return false
  const cr = await read(repoRef(row.repo), row.mr.mrIid)
  const state = CHANGE_REQUEST_STATES[cr.state]
  if (!ENDED.has(state)) return false
  const scope = await repoScope(deps, row.repo.connectionId)
  return runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const [cur] = await ctx.tx
      .select({ state: mergeRequests.state, newer: sql<boolean>`${mergeRequests.updatedAt} > ${startedAt}::timestamptz` })
      .from(mergeRequests)
      .where(eq(mergeRequests.id, row.mr.id))
      .for('update')
    if (!cur) return false
    if (cur.state === 'merged' || cur.state === state) return true
    if (state === 'closed' && cur.newer) return false
    return (await recordMergeRequest(ctx, changeRequestInput(cr, scope))) !== null
  })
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

/** 1.79.2: the most merge requests one pipeline sweep queues (the least recently checked first). */
export const PIPELINE_SWEEP_MAX = 200

/**
 * 1.79.2: job `code-mr-pipeline-sweep` (every 10 minutes, and once at start): queues a health check of open merge
 * requests of work items whose head pipeline the order of work across repositories still waits to learn: never read for
 * its current head (recorded before 1.79.2, a webhook that never came, a push, a success a webhook reported), still
 * pending or running (its webhook may never come), or "none" read once and due for the second read after the grace
 * period. Security review L4: bounded. At most `PIPELINE_SWEEP_MAX` a run, and one the host keeps not answering backs
 * off: every 10 minutes for an hour after its last event, then hourly for a day, then every 6 hours (the panel keeps
 * saying "checking", and the health check logs why).
 */
export async function sweepMrPipelines(deps: { db: Db; jobs: { send: (n: 'code-mr-health', d: { id: string }) => Promise<unknown> } }): Promise<number> {
  const grace = sql.raw(`interval '${Math.round(PIPELINE_GRACE_MS / 1000)} seconds'`)
  const since = sql`greatest(coalesce(${mergeRequests.pipelineShaAt}, ${mergeRequests.createdAt}), ${mergeRequests.createdAt})`
  const quiet = sql`now() - ${mergeRequests.updatedAt}`
  const backoff = sql`(case when ${quiet} < interval '1 hour' then interval '9 minutes' when ${quiet} < interval '1 day' then interval '59 minutes' else interval '359 minutes' end)`
  const rows = await deps.db
    .select({ id: mergeRequests.id })
    .from(mergeRequests)
    .where(
      and(
        eq(mergeRequests.state, 'opened'),
        isNotNull(mergeRequests.workItemId),
        sql`(
          (
            (
              ${mergeRequests.pipelineSha} is null
              or (${mergeRequests.headSha} is not null and lower(${mergeRequests.pipelineSha}) <> lower(${mergeRequests.headSha}))
              or ${mergeRequests.pipeline} in ('pending', 'running')
            )
            and (${mergeRequests.healthCheckedAt} is null or ${mergeRequests.healthCheckedAt} < now() - ${backoff})
          )
          or (
            ${mergeRequests.pipeline} = 'none' and ${mergeRequests.pipelineSha} is not null and ${mergeRequests.pipelineCheckedAt} < ${since} + ${grace} and now() >= ${since} + ${grace}
            -- Security re-review L3: the second read backs off too when the host answers nothing.
            and (${mergeRequests.healthCheckedAt} is null or ${mergeRequests.healthCheckedAt} < ${since} + ${grace} or ${mergeRequests.healthCheckedAt} < now() - ${backoff})
          )
        )`,
      ),
    )
    .orderBy(sql`${mergeRequests.healthCheckedAt} asc nulls first`)
    .limit(PIPELINE_SWEEP_MAX)
  for (const r of rows) await deps.jobs.send('code-mr-health', { id: r.id })
  return rows.length
}

/**
 * 1.128.5: open merge requests that work waits for, asked about by themselves: their merge may have reached no webhook
 * (none set up, or one lost). Two kinds, most urgent first:
 * - a done phase's, while a phase planned after it has not started: every 10 minutes for a day after the phase was done
 *   or the merge request last changed, hourly for a week, then every 6 hours;
 * - one of an item with a task under way at its current step (the merge accepts its code task or code review): hourly
 *   for a day, then every 6 hours.
 * Others are left to webhooks and the nightly sweep. One never asked about (recorded before 1.128.5) is due at once, so
 * the run at start picks up what was missed before the upgrade. At most `PIPELINE_SWEEP_MAX` a run, the longest unasked
 * first within each kind.
 */
export async function sweepAwaitedMrs(deps: { db: Db; jobs: { send: (n: 'code-mr-health', d: { id: string }) => Promise<unknown> } }): Promise<number> {
  const rows = await deps.db.execute<{ id: string }>(sql`
    select id from (
      select m.id, m.host_asked_at, h.done_at is not null as holds, now() - greatest(m.updated_at, h.done_at) as quiet
      from merge_requests m
      join work_items w on w.id = m.work_item_id
      left join lateral (
        select max(p.updated_at) as done_at
        from work_item_phases p
        join work_item_phases n on n.work_item_id = p.work_item_id and n.state = 'planned' and p.id = any(n.depends_on)
        join work_items parent on parent.id = p.work_item_id and parent.state = 'active'
        where p.child_item_id = w.id and p.state = 'done'
      ) h on true
      where m.state = 'opened'
        and (
          h.done_at is not null
          or (w.state = 'active' and exists (
            select 1 from tasks t
            where t.work_item_id = w.id and t.step_key = w.current_step_key and t.superseded_at is null
              and t.state in (${sql.join(ACTIVE_TASK_STATES.map((s) => sql`${s}`), sql`, `)})
          ))
        )
    ) x
    where host_asked_at is null or host_asked_at < now() - (case
      when holds and quiet < interval '1 day' then interval '9 minutes'
      when (holds and quiet < interval '7 days') or quiet < interval '1 day' then interval '59 minutes'
      else interval '359 minutes' end)
    order by holds desc, host_asked_at asc nulls first
    limit ${PIPELINE_SWEEP_MAX}
  `)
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
  // 1.110.0: the merge commit is Yoda's: a recorded branch Yoda made follows it (work/cleanup.ts).
  if (out.updated) await recordYodaBranchUpdate(deps, row.repo, { workItemId: row.item.id, branch: row.mr.sourceBranch, before: row.mr.headSha, after: out.sha })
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
