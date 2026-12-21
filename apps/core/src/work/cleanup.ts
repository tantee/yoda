import { and, asc, eq, inArray, isNotNull, ne, notInArray, or, sql } from 'drizzle-orm'
import type { Tx } from '../db/client.js'
import { olderVersion } from '@yoda/shared'
import { agentRuns, events, mergeRequests, projectRepos, runners, tasks, workItemBranches, workItemPhases, workItemRepos, workItems } from '../db/schema.js'
import { hostForRepo, repoRef, type CodeHostDeps } from '../code-hosts/connections.js'
import { HostError, type CodeHost } from '../code-hosts/host.js'
import { OutboundError } from '../settings/outbound.js'
import { runnerBranchPattern } from '../runners/merge-requests.js'
import { endRun } from '../runners/records.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from './context.js'

/**
 * 1.110.0: cancelling a work item (or one of its phases) cleans up on the code host. After the cancelling transaction
 * commits, the `work-cleanup` job (id = the work item) closes the merge requests Yoda opened for the item and its phase
 * items that are still open (a person's merge request linked to it is left open), then deletes the branches Yoda created for that work: only a branch with a `work_item_branches` row (a
 * runner's push made it) whose head is still the commit Yoda last pushed, never a protected, default, imported or
 * otherwise used branch. Everything else is kept and why is recorded on the timeline. A host that cannot be reached
 * leaves the item marked (`cleanup_pending_at`): the job is retried, and the hourly `work-cleanup-sweep` queues it again.
 */

export type CleanupDeps = WorkDeps & Partial<Pick<CodeHostDeps, 'gitlab' | 'settings' | 'outbound'>>

/** Why a branch was kept (`work_item.branch_kept`, `payload.why`). */
export type BranchKeptWhy = 'not_created_by_yoda' | 'runner_not_upgraded' | 'imported' | 'moved' | 'protected' | 'default_branch' | 'in_use' | 'refused'

/** How long the sweep keeps trying a host that cannot be reached. */
export const CLEANUP_RETRY_DAYS = 14

/**
 * In the cancelling transaction (the top work item locked): marks the item for cleanup and queues the job after commit.
 * `topId` is the work item itself, also for a phase (its parent).
 */
export async function queueCleanup(ctx: WorkCtx, topId: string): Promise<void> {
  await ctx.tx
    .update(workItems)
    // Marked now: the two weeks of retries count from the latest work added (a phase cancelled later gets its own).
    .set({ cleanupPendingAt: sql`now()` })
    .where(eq(workItems.id, topId))
  if (!ctx.jobs.some((j) => j.name === 'work-cleanup' && j.id === topId)) ctx.jobs.push({ name: 'work-cleanup', id: topId })
}

/**
 * In the cancelling transaction (the item locked): every runner run still working one of the item's tasks is stopped
 * (released, `run.released` with `reason`), so its runner pushes nothing more (its next call, and its check before a
 * push, are refused) before the branch is deleted. Tasks are locked in id order, after the item.
 */
export async function stopItemRuns(ctx: WorkCtx, workItemId: string, reason: string): Promise<string[]> {
  const running = await ctx.tx
    .select({ runId: agentRuns.id, taskId: agentRuns.taskId })
    .from(agentRuns)
    .innerJoin(tasks, eq(tasks.id, agentRuns.taskId))
    .where(and(eq(tasks.workItemId, workItemId), eq(agentRuns.state, 'running')))
  if (!running.length) return []
  await ctx.tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(inArray(tasks.id, [...new Set(running.map((r) => r.taskId!))].sort()))
    .orderBy(asc(tasks.id))
    .for('update')
  const stopped: string[] = []
  for (const r of running.sort((a, b) => a.runId.localeCompare(b.runId))) {
    if (await endRun(ctx, r.runId, { state: 'released', event: 'run.released', reason })) stopped.push(r.runId)
  }
  return stopped
}

/**
 * A runner run pushed `branch` for the item (its own `yoda/…` branch, never an imported one): the branch is recorded
 * as Yoda's when the push created it (`created`), and the last commit Yoda pushed is kept current on a recorded one.
 * A branch that existed before Yoda's first push is never recorded (so never deleted).
 */
export async function recordYodaPush(
  tx: Tx,
  input: { workItemId: string; repoId: string; branch: string; sha: string | null | undefined; runId: string | null; created: boolean },
): Promise<BranchRecord> {
  if (!runnerBranchPattern(input.workItemId).test(input.branch)) return 'not_own'
  // 1.113.1: no commit reported: a runner older than 1.110.0 (it never says what it pushed).
  if (!input.sha) return 'no_commit'
  const sha = input.sha.toLowerCase()
  const key = and(eq(workItemBranches.workItemId, input.workItemId), eq(workItemBranches.repoId, input.repoId), eq(workItemBranches.branch, input.branch))
  const [row] = await tx.select({ id: workItemBranches.id, state: workItemBranches.state }).from(workItemBranches).where(key)
  if (row) {
    // Pushed again after a cleanup found it gone (a retried push): it is Yoda's again, at this commit.
    await tx
      .update(workItemBranches)
      .set({ lastPushedSha: sha, pushedAt: sql`now()`, ...(row.state === 'gone' ? { state: 'live', cleanedAt: null } : {}) })
      .where(and(eq(workItemBranches.id, row.id), inArray(workItemBranches.state, ['live', 'gone'])))
    return 'recorded'
  }
  if (!input.created) return 'not_created'
  await tx
    .insert(workItemBranches)
    .values({ workItemId: input.workItemId, repoId: input.repoId, branch: input.branch, runId: input.runId, lastPushedSha: sha })
    .onConflictDoNothing()
  return 'recorded'
}

/**
 * 1.113.1: what became of a runner's push when its merge request was opened (`code.mr_requested`, `payload.branchRecord`):
 * `recorded` (Yoda's branch, deleted on cancel while unmoved), `no_commit` (the runner did not report what it pushed:
 * older than 1.110.0), `not_created` (the branch was already there when the run started), `not_own` (not the item's
 * `yoda/…` branch).
 */
export type BranchRecord = 'recorded' | 'no_commit' | 'not_created' | 'not_own'

/** Runners from this version report the commit they push and whether the push made the branch. */
export const BRANCH_RECORD_RUNNER_VERSION = '1.110.0'

/**
 * Yoda merged the target into the item's branch on the host (D4 "update from main", a person's or the coordinator's):
 * the merge commit is Yoda's push too. A recorded branch that was at `before` (the head the update was made from)
 * moves to `after`, the merge commit the host said the update made. The branch's head is never read for it: a push
 * right after the update would be taken for Yoda's. Without `after` (GitHub merges in the background; a fast-forward)
 * the record stays, and the branch is kept as `moved` when the item is cancelled (the safe side).
 */
export async function recordYodaBranchUpdate(
  deps: WorkDeps,
  repo: Repo,
  input: { workItemId: string; branch: string; before: string | null; after: string | null | undefined },
): Promise<void> {
  if (!input.before || !input.after || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(input.after)) return
  const before = input.before.toLowerCase()
  const [row] = await deps.db
    .update(workItemBranches)
    .set({ lastPushedSha: input.after.toLowerCase(), pushedAt: sql`now()` })
    .where(
      and(
        eq(workItemBranches.workItemId, input.workItemId),
        eq(workItemBranches.repoId, repo.id),
        eq(workItemBranches.branch, input.branch),
        eq(workItemBranches.state, 'live'),
        eq(workItemBranches.lastPushedSha, before),
      ),
    )
    .returning({ id: workItemBranches.id })
  if (row) await requeueIfCancelled(deps, input.workItemId)
}

/**
 * After Yoda recorded a branch or opened a merge request for `workItemId` (committed): when the item or its parent was
 * cancelled meanwhile, its cleanup is queued again, since a cleanup that ran before this commit could not see it. Run
 * after the recording transaction commits, so a cleanup queued from here (or by a cancel committing later) sees it.
 */
export async function requeueIfCancelled(deps: WorkDeps, workItemId: string): Promise<boolean> {
  const [item] = await deps.db.select({ state: workItems.state, parentId: workItems.parentId }).from(workItems).where(eq(workItems.id, workItemId))
  if (!item) return false
  const [parent] = item.parentId ? await deps.db.select({ state: workItems.state }).from(workItems).where(eq(workItems.id, item.parentId)) : []
  if (item.state !== 'cancelled' && parent?.state !== 'cancelled') return false
  const topId = item.parentId ?? workItemId
  await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    await ctx.tx.select({ id: workItems.id }).from(workItems).where(eq(workItems.id, topId)).for('no key update')
    await queueCleanup(ctx, topId)
  })
  return true
}

/** Job `work-cleanup` (id = work item id): throws while something waits for a host that could not be reached (retried). */
export async function runWorkCleanup(deps: CleanupDeps, run: { id: string }): Promise<void> {
  await deps.db.update(workItems).set({ cleanupTriedAt: sql`now()` }).where(and(eq(workItems.id, run.id), isNotNull(workItems.cleanupPendingAt)))
  const left = await cleanUpCancelledWork(deps, run.id)
  if (left > 0) throw new Error(`work-cleanup: ${left} left for a code host that could not be reached`)
}

/**
 * Job `work-cleanup-sweep` (hourly): items still marked (a host was down past the job's retries) are queued again, the
 * least recently tried first, so a long queue of unreachable work never starves the rest. After `CLEANUP_RETRY_DAYS`
 * an item is given up: its mark is cleared and the timeline says what is left to clean up by hand.
 */
export async function sweepWorkCleanup(deps: Pick<WorkDeps, 'db' | 'jobs'>): Promise<number> {
  const expired = await deps.db
    .update(workItems)
    .set({ cleanupPendingAt: null, cleanupTriedAt: null })
    .where(and(isNotNull(workItems.cleanupPendingAt), sql`${workItems.cleanupPendingAt} <= now() - make_interval(days => ${CLEANUP_RETRY_DAYS})`))
    .returning({ id: workItems.id, projectId: workItems.projectId })
  for (const it of expired) {
    await runWork(deps as WorkDeps, { id: null, kind: 'system' }, (ctx) =>
      recordEvent(ctx, { type: 'work_item.cleanup_abandoned', projectId: it.projectId, workItemId: it.id, taskId: null, payload: { days: CLEANUP_RETRY_DAYS } }),
    )
  }
  const rows = await deps.db
    .select({ id: workItems.id })
    .from(workItems)
    .where(isNotNull(workItems.cleanupPendingAt))
    .orderBy(sql`${workItems.cleanupTriedAt} asc nulls first`, asc(workItems.cleanupPendingAt))
    .limit(200)
  for (const r of rows) {
    try {
      await deps.jobs.send('work-cleanup', { id: r.id })
    } catch (err) {
      console.error(`jobs: failed to send work-cleanup ${r.id}`, err)
    }
  }
  return rows.length
}

type Repo = typeof projectRepos.$inferSelect
type Scope = { childId: string | null; reason: 'work_item_cancelled' | 'phase_cancelled' }

/** A host that could not be reached (retried later). Anything else, a bug included, is recorded as refused: never retried for days. */
const isUnavailable = (err: unknown) =>
  (err instanceof HostError && err.code === 'unavailable') || (err instanceof OutboundError && ['timeout', 'connect_failed', 'dns_failed'].includes(err.code))
const hostCode = (err: unknown) => {
  if (err instanceof HostError) return err.code
  // Refused by the outbound rules (an address that is not allowed): permanent, never retried.
  if (err instanceof OutboundError) return 'outbound'
  console.error('work-cleanup: unexpected error', err)
  return 'internal'
}

/**
 * Cleans up the code host for the work item `topId` when it was cancelled, or for its cancelled phases. Returns how many
 * merge requests and branches are left for a host that could not be reached (0: done; the item's mark is cleared).
 */
export async function cleanUpCancelledWork(deps: CleanupDeps, topId: string): Promise<number> {
  const [top] = await deps.db.select().from(workItems).where(eq(workItems.id, topId))
  if (!top || top.parentId) return 0
  const scope = new Map<string, Scope>()
  if (top.state === 'cancelled') scope.set(top.id, { childId: null, reason: 'work_item_cancelled' })
  const phases = await deps.db.select({ childId: workItemPhases.childItemId, state: workItemPhases.state }).from(workItemPhases).where(eq(workItemPhases.workItemId, topId))
  for (const p of phases) {
    if (!p.childId) continue
    // A cancelled item takes every phase with it (a finished phase's too: its merge request merged, its branch is checked).
    if (top.state === 'cancelled' || p.state === 'cancelled') scope.set(p.childId, { childId: p.childId, reason: top.state === 'cancelled' ? 'work_item_cancelled' : 'phase_cancelled' })
  }
  if (!scope.size) {
    await clearMark(deps, topId)
    return 0
  }
  const ids = [...scope.keys()]
  const hosts = new Map<string, Promise<CodeHost | null>>()
  const hostOf = (repo: Repo) => {
    const key = repo.connectionId ?? 'legacy'
    if (!hosts.has(key)) hosts.set(key, hostForRepo({ ...deps, gitlab: deps.gitlab ?? null } as CodeHostDeps, repo).catch(() => null))
    return hosts.get(key)!
  }
  const base = (repo: Repo, itemId: string) => ({ repoId: repo.id, repoPath: repo.pathWithNamespace, ...(scope.get(itemId)!.childId ? { childId: itemId } : {}) })
  let pending = 0

  // A run still working one of the tasks (cancelling stops them; one claimed in a race): its branch waits.
  const live = await deps.db
    .select({ itemId: tasks.workItemId })
    .from(agentRuns)
    .innerJoin(tasks, eq(tasks.id, agentRuns.taskId))
    .where(and(inArray(tasks.workItemId, ids), eq(agentRuns.state, 'running')))
  const busy = new Set(live.map((r) => r.itemId))
  pending += busy.size

  // Yoda's own branches of the items (recorded), and those imported into them.
  const allMarks = await deps.db
    .select({ itemId: workItemBranches.workItemId, repoId: workItemBranches.repoId, branch: workItemBranches.branch })
    .from(workItemBranches)
    .where(inArray(workItemBranches.workItemId, ids))
  const hasMark = (itemId: string, repoId: string, branch: string) => allMarks.some((m) => m.itemId === itemId && m.repoId === repoId && m.branch === branch)
  const imports = await deps.db
    .select({ itemId: workItemRepos.workItemId, repoId: workItemRepos.repoId, branch: workItemRepos.importedBranch })
    .from(workItemRepos)
    .where(and(inArray(workItemRepos.workItemId, [...new Set([topId, ...ids])]), isNotNull(workItemRepos.importedBranch)))
  const imported = (repoId: string, branch: string) => imports.some((i) => i.repoId === repoId && i.branch === branch)

  // 1. The open merge requests Yoda opened for the items are closed: one core opened (`code.mr_requested`: a runner's
  // run or a handoff), or one from a branch Yoda recorded making for the item. Any other merge request linked to them
  // (a person's that mentions the issue, one from an imported branch) is left open, and the timeline says so once.
  const linked = await deps.db
    .select({ mr: mergeRequests, repo: projectRepos })
    .from(mergeRequests)
    .innerJoin(projectRepos, eq(projectRepos.id, mergeRequests.repoId))
    .where(and(inArray(mergeRequests.workItemId, ids), eq(mergeRequests.state, 'opened')))
    .orderBy(asc(mergeRequests.createdAt), asc(mergeRequests.id))
  const requested = linked.length
    ? await deps.db
        .select({
          id: sql<string>`${events.payload}->>'mergeRequestId'`,
          record: sql<string | null>`${events.payload}->>'branchRecord'`,
          runnerId: sql<string | null>`${events.payload}->>'runnerId'`,
        })
        .from(events)
        .where(and(inArray(events.workItemId, ids), eq(events.type, 'code.mr_requested'), inArray(sql`${events.payload}->>'mergeRequestId'`, linked.map((l) => l.mr.id))))
    : []
  const opened = new Set(requested.map((r) => r.id))
  const open = linked.filter(({ mr }) => opened.has(mr.id) || hasMark(mr.workItemId!, mr.repoId, mr.sourceBranch))
  for (const { mr, repo } of linked.filter((l) => !open.includes(l))) {
    const itemId = mr.workItemId!
    await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
      const [seen] = await ctx.tx
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.type, 'work_item.mr_left_open'), eq(events.workItemId, topId), sql`${events.payload}->>'mergeRequestId' = ${mr.id}`))
        .limit(1)
      if (seen) return
      const why = imported(repo.id, mr.sourceBranch) ? 'imported' : 'not_opened_by_yoda'
      await recordEvent(ctx, { type: 'work_item.mr_left_open', projectId: top.projectId, workItemId: topId, taskId: null, reason: scope.get(itemId)!.reason, payload: { ...base(repo, itemId), mergeRequestId: mr.id, mrIid: mr.mrIid, url: mr.url, branch: mr.sourceBranch, why } })
    })
  }
  const stillOpen = new Map<string, 'pending' | 'refused'>()
  for (const { mr, repo } of open) {
    const itemId = mr.workItemId!
    const host = await hostOf(repo)
    let error: string | null = null
    if (!host) error = 'not_connected'
    else if (!host.closeChangeRequest) error = 'unsupported'
    else {
      try {
        await host.closeChangeRequest(repoRef(repo), mr.mrIid)
      } catch (err) {
        if (isUnavailable(err)) {
          pending++
          stillOpen.set(mr.id, 'pending')
          continue
        }
        error = hostCode(err)
      }
    }
    await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
      if (error) {
        stillOpen.set(mr.id, 'refused')
        const [seen] = await ctx.tx
          .select({ id: events.id })
          .from(events)
          .where(and(eq(events.type, 'work_item.mr_close_failed'), eq(events.workItemId, topId), sql`${events.payload}->>'mergeRequestId' = ${mr.id}`))
          .limit(1)
        if (!seen) {
          await recordEvent(ctx, { type: 'work_item.mr_close_failed', projectId: top.projectId, workItemId: topId, taskId: null, reason: scope.get(itemId)!.reason, payload: { ...base(repo, itemId), mergeRequestId: mr.id, mrIid: mr.mrIid, url: mr.url, error } })
        }
        return
      }
      const [row] = await ctx.tx
        .update(mergeRequests)
        .set({ state: 'closed', updatedAt: sql`now()` })
        .where(and(eq(mergeRequests.id, mr.id), eq(mergeRequests.state, 'opened')))
        .returning({ id: mergeRequests.id })
      if (row) await recordEvent(ctx, { type: 'work_item.mr_closed', projectId: top.projectId, workItemId: topId, taskId: null, reason: scope.get(itemId)!.reason, payload: { ...base(repo, itemId), mergeRequestId: mr.id, mrIid: mr.mrIid, url: mr.url } })
    })
  }

  // 2. The branches: Yoda's own (recorded), and those of the merge requests just closed (kept, with why, when not Yoda's).
  const marked = await deps.db
    .select({ b: workItemBranches, repo: projectRepos })
    .from(workItemBranches)
    .innerJoin(projectRepos, eq(projectRepos.id, workItemBranches.repoId))
    .where(and(inArray(workItemBranches.workItemId, ids), eq(workItemBranches.state, 'live')))
    .orderBy(asc(workItemBranches.createdAt), asc(workItemBranches.id))

  // Not Yoda's: the branches of merge requests Yoda opened and closed, recorded once per branch.
  const seenUnmarked = new Set<string>()
  for (const { mr, repo } of open) {
    const itemId = mr.workItemId!
    const k = `${repo.id}\u0000${mr.sourceBranch}`
    if (seenUnmarked.has(k) || hasMark(itemId, repo.id, mr.sourceBranch)) continue
    seenUnmarked.add(k)
    const why = imported(repo.id, mr.sourceBranch) ? null : await unrecordedWhy(deps, requested.filter((r) => r.id === mr.id))
    await keepOnce(deps, top, { ...base(repo, itemId), branch: mr.sourceBranch, ...(why ?? { why: imported(repo.id, mr.sourceBranch) ? 'imported' : 'not_created_by_yoda' }) }, scope.get(itemId)!.reason)
  }

  for (const { b, repo } of marked) {
    const reason = scope.get(b.workItemId)!.reason
    const ref = { ...base(repo, b.workItemId), branch: b.branch }
    if (busy.has(b.workItemId)) continue
    // Its merge request is still open: deleting the branch would close (GitHub) or orphan (GitLab) it.
    const openFrom = open.filter((o) => o.repo.id === repo.id && o.mr.sourceBranch === b.branch && stillOpen.has(o.mr.id))
    if (openFrom.some((o) => stillOpen.get(o.mr.id) === 'pending')) {
      pending++
      continue
    }
    // Another open merge request from or into it that Yoda left open (a person's): it is still used.
    const leftOpen = linked.some((l) => !open.includes(l) && l.repo.id === repo.id && (l.mr.sourceBranch === b.branch || l.mr.targetBranch === b.branch))
    const why = (await keptBeforeHost(deps, b, repo, ids, imported)) ?? (openFrom.length || leftOpen ? 'in_use' : null)
    if (why) {
      await keep(deps, top, b.id, { ...ref, why }, reason)
      continue
    }
    const host = await hostOf(repo)
    if (!host?.branchInfo || !host.deleteBranch) {
      await keep(deps, top, b.id, { ...ref, why: 'refused', error: host ? 'unsupported' : 'not_connected' }, reason)
      continue
    }
    // A change request from or into it that the host has and Yoda does not know of (a missed webhook, a fork's pull
    // request): deleting would close (GitHub) or orphan (GitLab) it.
    if (host.openChangeRequestsOn) {
      let others: number[]
      try {
        others = await host.openChangeRequestsOn(repoRef(repo), b.branch)
      } catch (err) {
        if (isUnavailable(err)) pending++
        else await keep(deps, top, b.id, { ...ref, why: 'refused', error: hostCode(err) }, reason)
        continue
      }
      if (others.length) {
        await keep(deps, top, b.id, { ...ref, why: 'in_use', changeRequests: others.slice(0, 10) }, reason)
        continue
      }
    }
    let info: Awaited<ReturnType<NonNullable<CodeHost['branchInfo']>>>
    try {
      info = await host.branchInfo(repoRef(repo), b.branch)
    } catch (err) {
      if (err instanceof HostError && err.code === 'not_found') await markGone(deps, b.id)
      else if (isUnavailable(err)) pending++
      else await keep(deps, top, b.id, { ...ref, why: 'refused', error: hostCode(err) }, reason)
      continue
    }
    if (info.protected) {
      await keep(deps, top, b.id, { ...ref, why: 'protected' }, reason)
      continue
    }
    const found = info.sha.toLowerCase()
    if (found !== b.lastPushedSha.toLowerCase()) {
      await keep(deps, top, b.id, { ...ref, why: 'moved', expected: b.lastPushedSha, found }, reason)
      continue
    }
    // Neither host deletes only while the branch is at a given commit: a push in the one round trip since the head
    // was read is lost with the branch (a person pushing at that very moment; documented).
    try {
      await host.deleteBranch(repoRef(repo), b.branch)
    } catch (err) {
      if (err instanceof HostError && err.code === 'not_found') await markGone(deps, b.id)
      else if (isUnavailable(err)) pending++
      else await keep(deps, top, b.id, { ...ref, why: 'refused', error: hostCode(err) }, reason)
      continue
    }
    await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
      const [row] = await ctx.tx
        .update(workItemBranches)
        .set({ state: 'deleted', cleanedAt: sql`now()` })
        .where(and(eq(workItemBranches.id, b.id), eq(workItemBranches.state, 'live')))
        .returning({ id: workItemBranches.id })
      if (row) await recordEvent(ctx, { type: 'work_item.branch_deleted', projectId: top.projectId, workItemId: topId, taskId: null, reason, payload: { ...ref, sha: found } })
    })
  }

  if (pending === 0) await clearMark(deps, topId)
  return pending
}

/**
 * 1.113.1: a Yoda run opened the merge request but its branch has no record. When the runner did not report its push
 * (older than 1.110.0; for a merge request opened before 1.113.1, a runner still older than that now), the timeline
 * says so with the runner, so a person knows to upgrade it and delete the branch by hand.
 */
async function unrecordedWhy(deps: CleanupDeps, reqs: { record: string | null; runnerId: string | null }[]): Promise<{ why: BranchKeptWhy; runner?: string; runnerVersion?: string | null } | null> {
  for (const r of reqs) {
    if (!r.runnerId || (r.record !== null && r.record !== 'no_commit')) continue
    const [runner] = await deps.db.select({ name: runners.name, version: runners.version }).from(runners).where(eq(runners.id, r.runnerId))
    if (r.record === 'no_commit' || !runner || !runner.version || olderVersion(runner.version, BRANCH_RECORD_RUNNER_VERSION)) {
      return { why: 'runner_not_upgraded', ...(runner ? { runner: runner.name, runnerVersion: runner.version } : {}) }
    }
  }
  return null
}

/** Why a recorded branch is kept without asking the host (null: ask it). */
async function keptBeforeHost(
  deps: CleanupDeps,
  b: typeof workItemBranches.$inferSelect,
  repo: Repo,
  ids: string[],
  imported: (repoId: string, branch: string) => boolean,
): Promise<BranchKeptWhy | null> {
  if (!runnerBranchPattern(b.workItemId).test(b.branch)) return 'not_created_by_yoda'
  if (imported(repo.id, b.branch)) return 'imported'
  if (repo.defaultBranch === b.branch) return 'default_branch'
  // Another merge request (of other work, or a person's) from or into it, or other work that recorded the same branch.
  const [other] = await deps.db
    .select({ id: mergeRequests.id })
    .from(mergeRequests)
    .where(
      and(
        eq(mergeRequests.repoId, repo.id),
        eq(mergeRequests.state, 'opened'),
        or(eq(mergeRequests.sourceBranch, b.branch), eq(mergeRequests.targetBranch, b.branch)),
        or(sql`${mergeRequests.workItemId} is null`, notInArray(mergeRequests.workItemId, ids)),
      ),
    )
    .limit(1)
  if (other) return 'in_use'
  const [shared] = await deps.db
    .select({ id: workItemBranches.id })
    .from(workItemBranches)
    .where(and(eq(workItemBranches.repoId, repo.id), eq(workItemBranches.branch, b.branch), ne(workItemBranches.id, b.id), notInArray(workItemBranches.workItemId, ids), eq(workItemBranches.state, 'live')))
    .limit(1)
  return shared ? 'in_use' : null
}

type KeptPayload = { repoId: string; repoPath: string; branch: string; why: BranchKeptWhy; childId?: string } & Record<string, unknown>

/** A recorded branch is kept: its row says why, and the timeline once. */
async function keep(deps: CleanupDeps, top: { id: string; projectId: string }, branchId: string, payload: KeptPayload, reason: string): Promise<void> {
  await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const [row] = await ctx.tx
      .update(workItemBranches)
      .set({ state: 'kept', keptReason: payload.why, cleanedAt: sql`now()` })
      .where(and(eq(workItemBranches.id, branchId), eq(workItemBranches.state, 'live')))
      .returning({ id: workItemBranches.id })
    if (row) await recordEvent(ctx, { type: 'work_item.branch_kept', projectId: top.projectId, workItemId: top.id, taskId: null, reason, payload })
  })
}

/** A branch Yoda has no record of is kept: the timeline says so once per branch. */
async function keepOnce(deps: CleanupDeps, top: { id: string; projectId: string }, payload: KeptPayload, reason: string): Promise<void> {
  await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const [seen] = await ctx.tx
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.type, 'work_item.branch_kept'),
          eq(events.workItemId, top.id),
          sql`${events.payload}->>'repoId' = ${payload.repoId}`,
          sql`${events.payload}->>'branch' = ${payload.branch}`,
        ),
      )
      .limit(1)
    if (!seen) await recordEvent(ctx, { type: 'work_item.branch_kept', projectId: top.projectId, workItemId: top.id, taskId: null, reason, payload })
  })
}

/** Already deleted on the host (by a person, or GitLab on merge): nothing to do, and nothing to say. */
async function markGone(deps: CleanupDeps, branchId: string): Promise<void> {
  await deps.db
    .update(workItemBranches)
    .set({ state: 'gone', cleanedAt: sql`now()` })
    .where(and(eq(workItemBranches.id, branchId), eq(workItemBranches.state, 'live')))
}

async function clearMark(deps: CleanupDeps, topId: string): Promise<void> {
  await deps.db.update(workItems).set({ cleanupPendingAt: null }).where(and(eq(workItems.id, topId), isNotNull(workItems.cleanupPendingAt)))
}
