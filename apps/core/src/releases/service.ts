import {
  MERGE_CONFIRMATION_MINUTES,
  ManualTagInput,
  type Me,
  type MergePlanInput,
  type ReleaseCreate,
  type ReleaseItemsAdd,
  type ReleasePatch,
  type ReleaseTagInput,
  bumpVersion,
} from '@yoda/shared'
import type { z } from 'zod'
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm'
import { HttpError, forbidden, invalidState, notFound } from '../auth/plugin.js'
import { type CodeHostDeps, hostForRepo, repoRef } from '../code-hosts/connections.js'
import { HostError } from '../code-hosts/host.js'
import type { Db, Tx } from '../db/client.js'
import { infraProdReadiness, mergeRequests, people, projectRepos, projects, releaseItems, releases, workItems, type ReleaseBranchCommit, type ReleaseMergeRun, type ReleaseTagRow } from '../db/schema.js'
import type { JobRun } from '../jobs/queue.js'
import { queueTargetHealth } from '../streams/health.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { isPmOrAdmin } from '../work/engine.js'
import { meFromPerson } from '../runners/records.js'
import { canSeeProject } from '../work/queries.js'
import { restrictedItems } from './changelog.js'
import { type ItemFacts, itemFacts, itemStatus, previousVersion, releaseRights, tagBlocked } from './view.js'

type Conn = Db | Tx
type ReleaseRow = typeof releases.$inferSelect

/**
 * Large projects phase C, D6 as the owner changed it: a release (รุ่น) in Yoda. Yoda proposes the merge order, the
 * version and the changelog; a person confirms or changes them (reorder, skip / hold, mark done by hand, edit), and
 * only then does Yoda merge, cut the release branch and tag, through the host API. Protected branches and the host's
 * approval rules still apply (a refusal stops the run), the floors stay with their roles, and every action is an
 * audited `release.*` event naming who did it.
 */

const SYSTEM = { id: null, kind: 'system' as const }

const ev = (ctx: WorkCtx, r: { id: string; projectId: string }, type: Parameters<typeof recordEvent>[1]['type'], payload: Record<string, unknown> = {}, workItemId: string | null = null, reason: string | null = null) =>
  recordEvent(ctx, { type, projectId: r.projectId, workItemId, taskId: null, reason, payload: { releaseId: r.id, ...payload } })

async function lockRelease(tx: Tx, me: Me, id: string): Promise<ReleaseRow> {
  const [r] = await tx.select().from(releases).where(eq(releases.id, id)).for('update')
  if (!r || !me.isStaff || !(await canSeeProject(tx, me, r.projectId))) throw notFound()
  return r
}

const merging = (r: ReleaseRow) => r.merge.state === 'running' || r.merge.state === 'waiting'

async function requirePm(tx: Conn, me: Me, projectId: string): Promise<void> {
  if (!(await isPmOrAdmin(tx, me, projectId))) throw forbidden()
}

/** The PM, or a lead whose streams hold every item `ids` names (none: any item of the release of their stream). */
async function requirePlanner(tx: Tx, me: Me, r: ReleaseRow, ids: string[]): Promise<void> {
  const facts = await itemFacts(tx, r.id)
  const rights = await releaseRights(tx, me, r, facts)
  if (rights.tag) return
  if (!rights.plan) throw forbidden()
  const byId = new Map(facts.map((f) => [f.item.id, f.item.streamId]))
  const streamsOf = ids.length ? ids.map((id) => byId.get(id) ?? null) : []
  if (streamsOf.some((s) => !s || !rights.leadOf.has(s))) throw forbidden()
}

export async function createRelease(ctx: WorkCtx, me: Me, projectId: string, input: ReleaseCreate): Promise<string> {
  const { tx } = ctx
  if (!me.isStaff || !(await canSeeProject(tx, me, projectId))) throw notFound()
  await requirePm(tx, me, projectId)
  const version = input.version ?? bumpVersion(await previousVersion(tx, projectId), 'minor')
  const [taken] = await tx.select({ id: releases.id }).from(releases).where(and(eq(releases.projectId, projectId), eq(releases.version, version)))
  if (taken) throw new HttpError(409, { error: 'name_taken' })
  const [row] = await tx.insert(releases).values({ projectId, version, name: input.name, targetDate: input.targetDate, createdBy: me.id }).returning()
  await ev(ctx, row!, 'release.created', { version, name: input.name })
  return row!.id
}

export async function patchRelease(ctx: WorkCtx, me: Me, id: string, patch: ReleasePatch): Promise<void> {
  const { tx } = ctx
  const r = await lockRelease(tx, me, id)
  if (r.state === 'released') throw invalidState('released')
  // The changelog is the lead's and the PM's to edit; the version, dates and state stay with the PM.
  const onlyChangelog = Object.keys(patch).every((k) => k === 'changelogTh' || k === 'changelogEn')
  if (onlyChangelog) await requirePlanner(tx, me, r, [])
  else await requirePm(tx, me, r.projectId)
  if (patch.state === 'planning' && r.merge.state !== 'idle' && r.merge.state !== 'done' && r.merge.state !== 'stopped') throw invalidState('merge_running')
  if (patch.state === 'testing' && r.state === 'planning' && r.branch === null) {
    // Testing straight from planning is fine for a trunk project: the release is what main holds.
  }
  if (patch.version && patch.version !== r.version) {
    const [taken] = await tx.select({ id: releases.id }).from(releases).where(and(eq(releases.projectId, r.projectId), eq(releases.version, patch.version), ne(releases.id, id)))
    if (taken) throw new HttpError(409, { error: 'name_taken' })
  }
  const changes: Record<string, { from: unknown; to: unknown }> = {}
  for (const k of ['version', 'name', 'targetDate', 'state', 'changelogTh', 'changelogEn'] as const) {
    if (patch[k] !== undefined && patch[k] !== r[k]) changes[k] = k.startsWith('changelog') ? { from: null, to: null } : { from: r[k], to: patch[k] }
  }
  if (!Object.keys(changes).length) return
  await tx.update(releases).set({ ...patch, updatedAt: sql`now()` }).where(eq(releases.id, id))
  await ev(ctx, r, 'release.updated', { changes: Object.keys(changes), ...Object.fromEntries(Object.entries(changes).filter(([k]) => !k.startsWith('changelog'))) })
}

export async function addItems(ctx: WorkCtx, me: Me, id: string, input: ReleaseItemsAdd): Promise<number> {
  const { tx } = ctx
  const r = await lockRelease(tx, me, id)
  if (r.state !== 'planning') throw invalidState('not_planning')
  if (merging(r)) throw invalidState('merge_running')
  const ids = new Set(input.workItemIds)
  if (input.streamId) {
    const rows = await tx
      .select({ id: workItems.id })
      .from(workItems)
      .where(and(eq(workItems.projectId, r.projectId), eq(workItems.streamId, input.streamId), ne(workItems.state, 'cancelled')))
    for (const x of rows) ids.add(x.id)
  }
  if (!ids.size) return 0
  const items = await tx.select({ id: workItems.id, projectId: workItems.projectId, streamId: workItems.streamId, state: workItems.state }).from(workItems).where(inArray(workItems.id, [...ids]))
  if (items.length !== ids.size || items.some((i) => i.projectId !== r.projectId)) throw new HttpError(422, { error: 'bad_request', reason: 'not_in_project' })
  // A lead adds the items of their streams; the PM any.
  if (!(await isPmOrAdmin(tx, me, r.projectId))) {
    const facts = await releaseRights(tx, me, r, [])
    if (items.some((i) => !i.streamId || !facts.leadOf.has(i.streamId))) throw forbidden()
  }
  // An item goes out in one release: one not yet released elsewhere is refused.
  const elsewhere = await tx
    .select({ id: releaseItems.workItemId })
    .from(releaseItems)
    .innerJoin(releases, eq(releases.id, releaseItems.releaseId))
    .where(and(inArray(releaseItems.workItemId, [...ids]), ne(releases.id, id), ne(releases.state, 'released'), sql`${releaseItems.heldReason} is null`))
  if (elsewhere.length) throw new HttpError(409, { error: 'invalid_state', reason: 'in_other_release', ids: elsewhere.map((e) => e.id) })
  const added = await tx
    .insert(releaseItems)
    .values([...ids].map((workItemId) => ({ releaseId: id, workItemId, addedBy: me.id })))
    .onConflictDoNothing()
    .returning({ id: releaseItems.workItemId })
  for (const a of added) await ev(ctx, r, 'release.item_added', { version: r.version }, a.id)
  if (added.length) await tx.update(releases).set({ updatedAt: sql`now()` }).where(eq(releases.id, id))
  return added.length
}

export async function removeItem(ctx: WorkCtx, me: Me, id: string, workItemId: string): Promise<void> {
  const { tx } = ctx
  const r = await lockRelease(tx, me, id)
  if (r.state !== 'planning') throw invalidState('not_planning')
  // Security review of #113: never under a running merge (its order would name an item no longer in the release).
  if (merging(r)) throw invalidState('merge_running')
  await requirePlanner(tx, me, r, [workItemId])
  const gone = await tx.delete(releaseItems).where(and(eq(releaseItems.releaseId, id), eq(releaseItems.workItemId, workItemId))).returning()
  if (!gone.length) throw notFound()
  await ev(ctx, r, 'release.item_removed', { version: r.version }, workItemId)
}

/** D6: a person holds an item back from this release (with why); its feature flag must stay off. */
export async function holdItem(ctx: WorkCtx, me: Me, id: string, workItemId: string, reason: string | null): Promise<void> {
  const { tx } = ctx
  const r = await lockRelease(tx, me, id)
  if (r.state === 'released') throw invalidState('released')
  if (r.merge.state === 'running' || r.merge.state === 'waiting') throw invalidState('merge_running')
  await requirePlanner(tx, me, r, [workItemId])
  const [row] = await tx
    .update(releaseItems)
    .set(reason ? { heldReason: reason, heldBy: me.id, position: null } : { heldReason: null, heldBy: null })
    .where(and(eq(releaseItems.releaseId, id), eq(releaseItems.workItemId, workItemId)))
    .returning()
  if (!row) throw notFound()
  await ev(ctx, r, reason ? 'release.item_held' : 'release.item_unheld', { version: r.version }, workItemId, reason)
}

/** Every repo the release touches: those of its items' merge requests; the project's repos when none has one. */
async function releaseRepos(db: Conn, r: ReleaseRow): Promise<(typeof projectRepos.$inferSelect)[]> {
  const touched = await db
    .selectDistinct({ repo: projectRepos })
    .from(releaseItems)
    .innerJoin(mergeRequests, eq(mergeRequests.workItemId, releaseItems.workItemId))
    .innerJoin(projectRepos, eq(projectRepos.id, mergeRequests.repoId))
    .where(and(eq(releaseItems.releaseId, r.id), sql`${releaseItems.heldReason} is null`, ne(mergeRequests.state, 'closed')))
  if (touched.length) return touched.map((t) => t.repo).sort((a, b) => a.pathWithNamespace.localeCompare(b.pathWithNamespace))
  return db.select().from(projectRepos).where(eq(projectRepos.projectId, r.projectId)).orderBy(asc(projectRepos.pathWithNamespace))
}

export const releaseBranchName = (version: string) => `release/${version.split('.').slice(0, 2).join('.')}`

type RepoResult = { repoId: string; repoPath: string; ok: boolean; error: string | null }

const hostCode = (err: unknown) => (err instanceof HostError ? err.code : 'unavailable')

/**
 * Freeze (D3, opt-in): the release takes no more items. With release branches on, `release/<x.y>` is cut from each
 * repo's default branch (a repo that has it already counts); a repo that fails keeps the release planning.
 */
export async function freezeRelease(deps: CodeHostDeps & WorkDeps, me: Me, id: string): Promise<RepoResult[]> {
  const [r] = await deps.db.select().from(releases).where(eq(releases.id, id))
  if (!r || !me.isStaff || !(await canSeeProject(deps.db, me, r.projectId))) throw notFound()
  await requirePm(deps.db, me, r.projectId)
  if (r.state !== 'planning') throw invalidState('not_planning')
  if (r.merge.state === 'running' || r.merge.state === 'waiting') throw invalidState('merge_running')
  const [p] = await deps.db.select({ releaseBranches: projects.releaseBranches }).from(projects).where(eq(projects.id, r.projectId))
  const results: RepoResult[] = []
  const branch = p?.releaseBranches ? releaseBranchName(r.version) : null
  if (branch) {
    for (const repo of await releaseRepos(deps.db, r)) {
      const base = { repoId: repo.id, repoPath: repo.pathWithNamespace }
      const host = await hostForRepo(deps, repo)
      if (!host?.createBranch || !repo.defaultBranch) {
        results.push({ ...base, ok: false, error: repo.defaultBranch ? 'not_connected' : 'empty_repo' })
        continue
      }
      try {
        await host.createBranch(repoRef(repo), branch, repo.defaultBranch)
        results.push({ ...base, ok: true, error: null })
      } catch (err) {
        results.push({ ...base, ok: false, error: hostCode(err) })
      }
    }
  }
  const ok = results.every((x) => x.ok)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const cur = await lockRelease(ctx.tx, me, id)
    if (cur.state !== 'planning') throw invalidState('not_planning')
    if (ok) await ctx.tx.update(releases).set({ state: 'frozen', branch, updatedAt: sql`now()` }).where(eq(releases.id, id))
    await ev(ctx, r, 'release.frozen', { version: r.version, branch, repos: results, ok })
  })
  return results
}

/** The open merge requests of `workItemIds`, with the branch each merges into (its target, else the repo's default). */
async function openMrsOf(db: Conn, workItemIds: string[]) {
  if (!workItemIds.length) return []
  const rows = await db
    .select({ mr: mergeRequests, repo: projectRepos })
    .from(mergeRequests)
    .innerJoin(projectRepos, eq(projectRepos.id, mergeRequests.repoId))
    .where(and(inArray(mergeRequests.workItemId, workItemIds), eq(mergeRequests.state, 'opened')))
    .orderBy(asc(projectRepos.pathWithNamespace), asc(mergeRequests.mrIid))
  return rows.map((x) => ({ ...x, target: x.mr.targetBranch ?? x.repo.defaultBranch }))
}

const sameBranch = (a: ReleaseBranchCommit, repoId: string, branch: string) => a.repoId === repoId && a.branch === branch

/** The commit each target branch is at now, as the host says (the confirmation binds to it). */
async function targetHeads(deps: CodeHostDeps & WorkDeps, workItemIds: string[]): Promise<ReleaseBranchCommit[]> {
  const out: ReleaseBranchCommit[] = []
  for (const { repo, target } of await openMrsOf(deps.db, workItemIds)) {
    if (!target) throw invalidState('empty_repo')
    if (out.some((t) => sameBranch(t, repo.id, target))) continue
    const host = await hostForRepo(deps, repo)
    if (!host?.branchHead) throw invalidState('not_supported')
    try {
      out.push({ repoId: repo.id, branch: target, sha: await host.branchHead(repoRef(repo), target) })
    } catch (err) {
      throw invalidState(`host_${hostCode(err)}`)
    }
  }
  return out
}

/**
 * Infra phase D's production gate, before Yoda merges into a production-bound branch: the branch the repo's production
 * readiness check names (or, for a production workflow, the default branch). The check must have passed for that
 * branch (protected deploy job, required approvals), and two people stand behind the merge: an approver of the item's
 * gate and the confirmer, who is not one of them. Returns true when the gate is not met.
 */
async function productionGap(db: Conn, f: ItemFacts, confirmer: string): Promise<boolean> {
  const open = f.mrs.filter((m) => m.state === 'opened')
  if (!open.length) return false
  const repoIds = [...new Set(open.map((m) => m.repoId))]
  const repos = await db.select({ id: projectRepos.id, defaultBranch: projectRepos.defaultBranch }).from(projectRepos).where(inArray(projectRepos.id, repoIds))
  const ready = await db.select().from(infraProdReadiness).where(inArray(infraProdReadiness.repoId, repoIds))
  for (const m of open) {
    const repo = repos.find((x) => x.id === m.repoId)
    const target = m.targetBranch ?? repo?.defaultBranch ?? null
    const row = ready.find((x) => x.repoId === m.repoId)
    const bound = (!!row && row.branch === target) || (f.policyTags.includes('production') && !!target && target === repo?.defaultBranch)
    if (!bound) continue
    if (!row?.ok || row.branch !== target) return true
    if (f.gate.approvers.includes(confirmer) || !f.gate.approvers.length) return true
  }
  return false
}

/** Why `confirmer` may not have Yoda merge `f` (beyond its status), or null. */
async function confirmerGap(db: Conn, f: ItemFacts, confirmer: string): Promise<string | null> {
  // Independent of the code (and of the requester, where a policy floor applies); never their own floor.
  if (f.gate.implementers.includes(confirmer) || (f.policyTags.length > 0 && f.item.requesterId === confirmer)) return 'not_independent'
  if (await productionGap(db, f, confirmer)) return 'production_gate'
  return null
}

/**
 * D6: the person's confirmed plan. Skipped items are held (with the reason), items marked done by hand are left to
 * the person, and the rest merge in the order given, one at a time (job `release-merge`).
 *
 * Security review of #113: confirming a merge never stands in for a review. Only items whose gate is complete (every
 * review and approval up to the code done by independent people, of these commits) are ready to merge; the confirmer
 * holds the release role (PM or admin), is independent of the code, and confirms the exact commits shown: each merge
 * request's head (`plan.heads`) and each target branch's head as the host has it now. The confirmation expires after
 * MERGE_CONFIRMATION_MINUTES, and a push to either side stops the run for a new confirmation.
 */
export async function confirmPlan(deps: CodeHostDeps & WorkDeps, me: Me, id: string, plan: MergePlanInput): Promise<void> {
  const [r0] = await deps.db.select().from(releases).where(eq(releases.id, id))
  if (!r0 || !me.isStaff || !(await canSeeProject(deps.db, me, r0.projectId))) throw notFound()
  await requirePm(deps.db, me, r0.projectId)
  const targets = await targetHeads(deps, plan.order)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const { tx } = ctx
    const r = await lockRelease(tx, me, id)
    if (r.state === 'released') throw invalidState('released')
    if (merging(r)) throw invalidState('merge_running')
    const all = [...plan.order, ...plan.skip.map((s) => s.workItemId), ...plan.manual]
    if (new Set(all).size !== all.length) throw new HttpError(422, { error: 'bad_request', reason: 'duplicate_item' })
    await requirePm(tx, me, r.projectId)
    const facts = await itemFacts(tx, id)
    const byId = new Map(facts.map((f) => [f.item.id, f]))
    if (all.some((x) => !byId.has(x))) throw new HttpError(422, { error: 'bad_request', reason: 'not_in_release' })
    const notReady = plan.order.filter((x) => itemStatus(byId.get(x)!).status !== 'ready_to_merge')
    if (notReady.length) throw new HttpError(409, { error: 'invalid_state', reason: 'not_ready', ids: notReady })
    // The commits the person saw must be the ones the merge requests are at now.
    const shown = new Map(plan.heads.map((h) => [h.mergeRequestId, h.headSha.toLowerCase()]))
    const heads: Record<string, string> = {}
    const stale: string[] = []
    for (const x of plan.order) {
      for (const m of byId.get(x)!.mrs.filter((mr) => mr.state === 'opened')) {
        if (!m.headSha || shown.get(m.id) !== m.headSha.toLowerCase()) stale.push(x)
        else heads[m.id] = m.headSha
      }
    }
    if (stale.length) throw new HttpError(409, { error: 'invalid_state', reason: 'stale_plan', ids: [...new Set(stale)] })
    for (const x of plan.order) {
      const gap = await confirmerGap(tx, byId.get(x)!, me.id)
      if (gap === 'not_independent') throw new HttpError(403, { error: 'forbidden', reason: gap, ids: [x] })
      if (gap) throw new HttpError(409, { error: 'invalid_state', reason: gap, ids: [x] })
    }

    for (const s of plan.skip) {
      await tx.update(releaseItems).set({ heldReason: s.reason, heldBy: me.id, position: null }).where(and(eq(releaseItems.releaseId, id), eq(releaseItems.workItemId, s.workItemId)))
      await ev(ctx, r, 'release.item_held', { version: r.version }, s.workItemId, s.reason)
    }
    for (const m of plan.manual) await tx.update(releaseItems).set({ manual: true, position: null }).where(and(eq(releaseItems.releaseId, id), eq(releaseItems.workItemId, m)))
    for (const [i, x] of plan.order.entries()) await tx.update(releaseItems).set({ position: i + 1, manual: false }).where(and(eq(releaseItems.releaseId, id), eq(releaseItems.workItemId, x)))
    const now = new Date()
    const expiresAt = new Date(now.getTime() + MERGE_CONFIRMATION_MINUTES * 60_000).toISOString()
    const merge: ReleaseMergeRun = { state: 'running', order: plan.order, done: [], stoppedAt: null, reason: null, by: me.id, confirmedAt: now.toISOString(), expiresAt, heads, targets, merges: [] }
    await tx.update(releases).set({ merge, updatedAt: sql`now()` }).where(eq(releases.id, id))
    await ev(ctx, r, 'release.plan_confirmed', { version: r.version, order: plan.order, skip: plan.skip.map((s) => s.workItemId), manual: plan.manual, heads, targets, expiresAt })
    ctx.jobs.push({ name: 'release-merge', id })
  })
}

/** A person stops the merge run (between merges; a merge in flight finishes). */
export async function stopMerge(ctx: WorkCtx, me: Me, id: string): Promise<void> {
  const r = await lockRelease(ctx.tx, me, id)
  await requirePlanner(ctx.tx, me, r, [])
  if (r.merge.state !== 'running' && r.merge.state !== 'waiting') throw invalidState('not_running')
  await setMerge(ctx, r, { state: 'stopped', reason: 'stopped_by_person' })
  await ev(ctx, r, 'release.merge_stopped', { version: r.version, reason: 'stopped_by_person' })
}

async function setMerge(ctx: WorkCtx, r: ReleaseRow, patch: Partial<ReleaseMergeRun>): Promise<ReleaseMergeRun> {
  const merge = { ...r.merge, ...patch }
  await ctx.tx.update(releases).set({ merge, updatedAt: sql`now()` }).where(eq(releases.id, r.id))
  return merge
}

/** Seconds before a waiting run looks again at a running pipeline. */
export const MERGE_WAIT_SECONDS = 60

/**
 * Job `release-merge` `{ id: releaseId }`: merges the confirmed order one item at a time through the host. Before
 * each item it checks again that the confirmation still holds (not expired, the confirmer still holds the release
 * role, the item's gate complete, the production gate met); before each merge that the merge request and its target
 * branch are at the commits confirmed, and it merges exactly that commit. A conflict, a failed pipeline, a moved
 * commit or a host refusal (protected branch, approvals missing) stops the run with the reason; a running pipeline
 * makes it wait and look again. Events name the confirming person.
 */
export async function runReleaseMerge(deps: CodeHostDeps & WorkDeps, run: Pick<JobRun, 'id'>): Promise<void> {
  for (;;) {
    const [r] = await deps.db.select().from(releases).where(eq(releases.id, run.id))
    if (!r || (r.merge.state !== 'running' && r.merge.state !== 'waiting')) return
    const actor = r.merge.by ? { id: r.merge.by, kind: 'person' as const } : SYSTEM
    const next = r.merge.order.find((x) => !r.merge.done.includes(x))
    if (!next) {
      await runWork(deps, actor, async (ctx) => {
        const cur = await ctx.tx.select().from(releases).where(eq(releases.id, r.id)).for('update').then((x) => x[0]!)
        if (cur.merge.state !== 'running' && cur.merge.state !== 'waiting') return
        await setMerge(ctx, cur, { state: 'done', reason: null })
        await ev(ctx, cur, 'release.merge_done', { version: cur.version, merged: cur.merge.done, merges: cur.merge.merges ?? [] })
      })
      return
    }
    const outcome = (await preflight(deps, r, next)) ?? (await mergeOne(deps, r, next))
    await runWork(deps, actor, async (ctx) => {
      const cur = await ctx.tx.select().from(releases).where(eq(releases.id, r.id)).for('update').then((x) => x[0]!)
      const targets = [...(cur.merge.targets ?? [])]
      const merges = [...(cur.merge.merges ?? [])]
      for (const m of outcome.merged) {
        await ctx.tx.update(mergeRequests).set({ state: 'merged', mergeCommitSha: m.sha ?? m.targetAfter, updatedAt: sql`now()` }).where(and(eq(mergeRequests.id, m.id), ne(mergeRequests.state, 'merged')))
        // As a merge webhook would; the code review is never approved by a release merge (gitlab-mr-effect).
        await recordEvent(ctx, {
          type: 'code.mr_merged',
          projectId: cur.projectId,
          workItemId: next,
          taskId: null,
          payload: { mergeRequestId: m.id, repoId: m.repoId, path: m.path, mrIid: m.mrIid, url: m.url, state: 'merged', releaseId: cur.id },
        })
        ctx.jobs.push({ name: 'gitlab-mr-effect', id: m.id })
        await queueTargetHealth(ctx, m.repoId, m.target)
        if (m.target && m.targetAfter) {
          const at = { repoId: m.repoId, branch: m.target, sha: m.targetAfter }
          const i = targets.findIndex((t) => sameBranch(t, m.repoId, m.target!))
          if (i >= 0) targets[i] = at
          else targets.push(at)
          const j = merges.findIndex((t) => sameBranch(t, m.repoId, m.target!))
          if (j >= 0) merges[j] = at
          else merges.push(at)
        }
        await ev(ctx, cur, 'release.merged', { version: cur.version, mergeRequestId: m.id, path: m.path, mrIid: m.mrIid, sha: m.sha, head: m.head, target: m.target, targetBefore: m.targetBefore, targetAfter: m.targetAfter }, next)
      }
      if (outcome.merged.length) await setMerge(ctx, cur, { targets, merges })
      const now = { ...cur, merge: { ...cur.merge, targets, merges } }
      // A person stopped the run meanwhile: what merged is recorded, nothing more happens.
      if (cur.merge.state !== 'running' && cur.merge.state !== 'waiting') return
      if (outcome.kind === 'stop') {
        await setMerge(ctx, now, { state: 'stopped', stoppedAt: next, reason: outcome.reason })
        await ev(ctx, cur, 'release.merge_stopped', { version: cur.version, reason: outcome.reason, ...(outcome.detail ? { detail: outcome.detail } : {}) }, next, outcome.reason)
      } else if (outcome.kind === 'wait') {
        await setMerge(ctx, now, { state: 'waiting', stoppedAt: next, reason: 'pipeline_running' })
      } else {
        await setMerge(ctx, now, { state: 'running', done: [...cur.merge.done, next], stoppedAt: null, reason: null })
      }
    })
    if (outcome.kind === 'wait') await deps.jobs.send('release-merge', { id: r.id }, { startAfterSeconds: MERGE_WAIT_SECONDS })
    if (outcome.kind !== 'next') return
  }
}

type Merged = { id: string; repoId: string; path: string; mrIid: number; url: string; sha: string | null; head: string | null; target: string | null; targetBefore: string | null; targetAfter: string | null }
type Outcome = { kind: 'next'; merged: Merged[] } | { kind: 'wait'; merged: Merged[] } | { kind: 'stop'; merged: Merged[]; reason: string; detail?: string }

const stop = (reason: string, merged: Merged[] = [], detail?: string): Outcome => ({ kind: 'stop', merged, reason, ...(detail ? { detail } : {}) })

/** Does the confirmation still hold for the next item? An outcome when it does not (stop, or wait for a pipeline). */
async function preflight(deps: CodeHostDeps & WorkDeps, r: ReleaseRow, workItemId: string): Promise<Outcome | null> {
  const m = r.merge
  if (!m.by || !m.expiresAt || !m.heads || !m.targets) return stop('not_confirmed')
  if (Date.now() > Date.parse(m.expiresAt)) return stop('confirmation_expired')
  const [person] = await deps.db.select().from(people).where(eq(people.id, m.by))
  if (!person || !(await isPmOrAdmin(deps.db, meFromPerson(person), r.projectId))) return stop('confirmer_role')
  const f = (await itemFacts(deps.db, r.id)).find((x) => x.item.id === workItemId)
  if (!f) return stop('not_in_release')
  const st = itemStatus(f)
  if (st.reason === 'pipeline_running') return { kind: 'wait', merged: [] }
  if (st.status !== 'ready_to_merge') return stop(st.reason)
  const gap = await confirmerGap(deps.db, f, m.by)
  return gap ? stop(gap) : null
}

async function mergeOne(deps: CodeHostDeps & WorkDeps, r: ReleaseRow, workItemId: string): Promise<Outcome> {
  const heads = r.merge.heads ?? {}
  const targets = [...(r.merge.targets ?? [])]
  const merged: Merged[] = []
  for (const { mr, repo, target: dbTarget } of await openMrsOf(deps.db, [workItemId])) {
    if (mr.draft) return stop('draft', merged)
    if (mr.pipeline === 'failed' || mr.pipeline === 'canceled') return stop('pipeline_failed', merged)
    if (mr.pipeline === 'running' || mr.pipeline === 'pending') return { kind: 'wait', merged }
    const confirmed = heads[mr.id]
    if (!confirmed) return stop('not_confirmed', merged)
    if (mr.headSha?.toLowerCase() !== confirmed.toLowerCase()) return stop('head_moved', merged)
    const host = await hostForRepo(deps, repo)
    if (!host?.mergeChangeRequest || !host.branchHead) return stop('not_supported', merged)
    const ref = repoRef(repo)
    let target = dbTarget
    try {
      if (host.changeRequestHealth) {
        const h = await host.changeRequestHealth(ref, mr.mrIid)
        target = h.targetBranch
        if (h.state === 'merged') return stop('merged_outside', merged)
        if (h.conflicts) return stop('conflicts', merged)
        if (h.headSha && h.headSha.toLowerCase() !== confirmed.toLowerCase()) return stop('head_moved', merged)
      }
      if (!target) return stop('target_moved', merged)
      const expected = targets.find((t) => sameBranch(t, repo.id, target!))
      const before = await host.branchHead(ref, target)
      if (!expected || expected.sha.toLowerCase() !== before.toLowerCase()) return stop('target_moved', merged)
      const out = await host.mergeChangeRequest(ref, mr.mrIid, confirmed)
      const after = out.sha ?? (await host.branchHead(ref, target))
      const at = { repoId: repo.id, branch: target, sha: after }
      targets.splice(targets.indexOf(expected), 1, at)
      merged.push({ id: mr.id, repoId: repo.id, path: repo.pathWithNamespace, mrIid: mr.mrIid, url: mr.url, sha: out.sha, head: confirmed, target, targetBefore: before, targetAfter: after })
    } catch (err) {
      return stop(`host_${hostCode(err)}`, merged, err instanceof Error ? err.message.slice(0, 300) : undefined)
    }
  }
  return { kind: 'next', merged }
}

const tagName = (version: string) => `v${version}`

function notes(changelogTh: string, changelogEn: string): string {
  return [changelogTh.trim(), changelogEn.trim()].filter(Boolean).join('\n\n---\n\n')
}

/** The commit the release's last merge into `branch` of `repo` produced (Yoda's merge run, else the merge webhook's). */
async function releaseCommit(db: Conn, r: ReleaseRow, repoId: string, branch: string, defaultBranch: string | null): Promise<string | null> {
  const run = (r.merge.merges ?? []).find((m) => sameBranch(m, repoId, branch))
  if (run) return run.sha
  const lastInto = async (b: string) => {
    const [last] = await db
      .select({ sha: mergeRequests.mergeCommitSha })
      .from(mergeRequests)
      .innerJoin(releaseItems, eq(releaseItems.workItemId, mergeRequests.workItemId))
      .where(
        and(
          eq(releaseItems.releaseId, r.id),
          sql`${releaseItems.heldReason} is null`,
          eq(mergeRequests.repoId, repoId),
          eq(mergeRequests.state, 'merged'),
          sql`${mergeRequests.mergeCommitSha} is not null`,
          b === defaultBranch ? sql`coalesce(${mergeRequests.targetBranch}, ${b}) = ${b}` : eq(mergeRequests.targetBranch, b),
        ),
      )
      .orderBy(sql`${mergeRequests.updatedAt} desc`)
      .limit(1)
    return last?.sha ?? null
  }
  const direct = await lastInto(branch)
  if (direct || branch === defaultBranch || !defaultBranch) return direct
  // A release branch cut from the default branch after the merges: it must be at the release's last merge there.
  return (r.merge.merges ?? []).find((m) => sameBranch(m, repoId, defaultBranch))?.sha ?? (await lastInto(defaultBranch))
}

/** Does the changelog carry the title of an item whose title never leaves Yoda (security review of #113, finding 6)? */
async function restrictedTitles(db: Db, facts: ItemFacts[], text: string): Promise<string[]> {
  const live = facts.filter((f) => itemStatus(f).status !== 'held')
  const { sensitive, restricted } = await restrictedItems(db, live)
  const lower = text.toLowerCase()
  return live.filter((f) => (sensitive.has(f.item.id) || restricted.has(f.item.id)) && f.item.title.trim().length >= 4 && lower.includes(f.item.title.trim().toLowerCase())).map((f) => f.item.id)
}

/**
 * D6/D7: the PM (or an admin) confirms the version and the changelog; Yoda tags each repo the release touches and
 * creates the host release with the notes. Every non-held item must be merged and past its release approvals. A repo
 * already tagged is skipped, so a retry finishes what failed.
 *
 * Security review of #113: the tag is pinned to the exact commit the release's last merge produced in that repo; when
 * the branch has moved past it (or Yoda cannot tell which commit that is) the repo is not tagged and the person
 * decides (tag by hand and record it). Notes carrying the title of a restricted item are refused, and a public repo
 * needs `acknowledgePublic`. The event records each commit tagged and the notes published.
 */
export async function tagRelease(deps: CodeHostDeps & WorkDeps, me: Me, id: string, input: Omit<ReleaseTagInput, 'acknowledgePublic'> & { acknowledgePublic?: boolean }): Promise<RepoResult[]> {
  const [r0] = await deps.db.select().from(releases).where(eq(releases.id, id))
  if (!r0 || !me.isStaff || !(await canSeeProject(deps.db, me, r0.projectId))) throw notFound()
  await requirePm(deps.db, me, r0.projectId)
  // The confirmed version and changelog are saved first: a host failure keeps what the person wrote.
  await runWork(deps, { id: me.id, kind: 'person' }, (ctx) => patchRelease(ctx, me, id, { version: input.version, changelogTh: input.changelogTh, changelogEn: input.changelogEn }))
  const [r] = await deps.db.select().from(releases).where(eq(releases.id, id))
  const facts = await itemFacts(deps.db, id)
  const blocked = tagBlocked(r!, facts.map((f) => itemStatus(f)))
  if (blocked) throw invalidState(blocked)
  const repos = await releaseRepos(deps.db, r!)
  if (!repos.length) throw invalidState('no_repos')
  const leaking = await restrictedTitles(deps.db, facts, `${input.changelogTh}\n${input.changelogEn}`)
  if (leaking.length) throw new HttpError(409, { error: 'invalid_state', reason: 'restricted_title', ids: leaking })
  const hosts = new Map<string, Awaited<ReturnType<typeof hostForRepo>>>()
  for (const repo of repos) hosts.set(repo.id, await hostForRepo(deps, repo))
  if (!input.acknowledgePublic) {
    const open: string[] = []
    for (const repo of repos) {
      const host = hosts.get(repo.id)
      if (host?.repoIsPublic && (await host.repoIsPublic(repoRef(repo)).catch(() => false))) open.push(repo.pathWithNamespace)
    }
    if (open.length) throw new HttpError(409, { error: 'invalid_state', reason: 'public_repo', ids: open })
  }
  const tag = tagName(input.version)
  const results: (RepoResult & { sha?: string | null })[] = []
  const rows: ReleaseTagRow[] = [...r!.tags]
  for (const repo of repos) {
    const base = { repoId: repo.id, repoPath: repo.pathWithNamespace }
    if (rows.some((t) => t.repoId === repo.id && t.tag === tag)) {
      results.push({ ...base, ok: true, error: null })
      continue
    }
    const host = hosts.get(repo.id)
    const at = r!.branch ?? repo.defaultBranch
    if (!host?.createTag || !host.branchHead || !at) {
      results.push({ ...base, ok: false, error: at ? 'not_connected' : 'empty_repo' })
      continue
    }
    try {
      const expected = await releaseCommit(deps.db, r!, repo.id, at, repo.defaultBranch)
      const head = await host.branchHead(repoRef(repo), at)
      if (!expected) {
        results.push({ ...base, ok: false, error: 'unknown_commit', sha: head })
        continue
      }
      if (head.toLowerCase() !== expected.toLowerCase()) {
        results.push({ ...base, ok: false, error: 'branch_moved', sha: head })
        continue
      }
      const { sha } = await host.createTag(repoRef(repo), tag, expected, `${tag}${r!.name ? ` ${r!.name}` : ''}`)
      let url: string | null = null
      if (host.createRelease) url = (await host.createRelease(repoRef(repo), tag, r!.name || tag, notes(input.changelogTh, input.changelogEn))).url
      rows.push({ repoId: repo.id, repoPath: repo.pathWithNamespace, tag, sha: sha ?? expected, url, byHand: false })
      results.push({ ...base, ok: true, error: null, sha: sha ?? expected })
    } catch (err) {
      results.push({ ...base, ok: false, error: hostCode(err) })
    }
  }
  const ok = results.every((x) => x.ok)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const cur = await lockRelease(ctx.tx, me, id)
    await ctx.tx
      .update(releases)
      .set({ tags: rows, ...(ok ? { state: 'released', releasedAt: sql`now()` } : {}), updatedAt: sql`now()` })
      .where(eq(releases.id, id))
    await ev(ctx, cur, 'release.tagged', {
      version: input.version,
      tag,
      repos: results.map(({ sha: _sha, ...x }) => x),
      commits: results.map((x) => ({ repoId: x.repoId, sha: x.sha ?? null, ok: x.ok })),
      notesTh: input.changelogTh,
      notesEn: input.changelogEn,
      ok,
    })
    if (ok) await ev(ctx, cur, 'release.released', { version: input.version, tag })
  })
  return results.map(({ sha: _sha, ...x }) => x)
}

/** A tag a person made by hand on the host: recorded (with the commit the host says it points at), audited. */
export async function recordManualTag(deps: CodeHostDeps & WorkDeps, me: Me, id: string, input: z.infer<typeof ManualTagInput>): Promise<void> {
  const [r] = await deps.db.select().from(releases).where(eq(releases.id, id))
  if (!r || !me.isStaff || !(await canSeeProject(deps.db, me, r.projectId))) throw notFound()
  await requirePm(deps.db, me, r.projectId)
  const [repo] = await deps.db.select().from(projectRepos).where(and(eq(projectRepos.id, input.repoId), eq(projectRepos.projectId, r.projectId)))
  if (!repo) throw notFound()
  const host = await hostForRepo(deps, repo)
  if (!host?.tagCommit) throw invalidState('not_supported')
  let sha: string
  try {
    sha = await host.tagCommit(repoRef(repo), input.tag)
  } catch (err) {
    throw invalidState(err instanceof HostError && err.code === 'not_found' ? 'tag_not_found' : `host_${hostCode(err)}`)
  }
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const cur = await lockRelease(ctx.tx, me, id)
    const tags = [...cur.tags.filter((t) => !(t.repoId === repo.id && t.tag === input.tag)), { repoId: repo.id, repoPath: repo.pathWithNamespace, tag: input.tag, sha, url: null, byHand: true }]
    await ctx.tx.update(releases).set({ tags, updatedAt: sql`now()` }).where(eq(releases.id, id))
    await ev(ctx, cur, 'release.tag_recorded', { version: cur.version, repoId: repo.id, path: repo.pathWithNamespace, tag: input.tag, sha })
  })
}
