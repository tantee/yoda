import {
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
import { mergeRequests, projectRepos, projects, releaseItems, releases, workItems, type ReleaseMergeRun, type ReleaseTagRow } from '../db/schema.js'
import type { JobRun } from '../jobs/queue.js'
import { queueTargetHealth } from '../streams/health.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { isPmOrAdmin, memberRoles } from '../work/engine.js'
import { canSeeProject } from '../work/queries.js'
import { itemFacts, itemStatus, previousVersion, releaseRights, tagBlocked } from './view.js'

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

/**
 * D6: the person's confirmed plan. Skipped items are held (with the reason), items marked done by hand are left to
 * the person, and the rest merge in the order given, one at a time (job `release-merge`). Only items Yoda shows as
 * ready to merge may be in the order, and an item whose code review is still open needs the review's role: confirming
 * the merge is the review's decision (the floors stay with their roles, as for a PM).
 */
export async function confirmPlan(ctx: WorkCtx, me: Me, id: string, plan: MergePlanInput): Promise<void> {
  const { tx } = ctx
  const r = await lockRelease(tx, me, id)
  if (r.state === 'released') throw invalidState('released')
  if (r.merge.state === 'running' || r.merge.state === 'waiting') throw invalidState('merge_running')
  const all = [...plan.order, ...plan.skip.map((s) => s.workItemId), ...plan.manual]
  if (new Set(all).size !== all.length) throw new HttpError(422, { error: 'bad_request', reason: 'duplicate_item' })
  await requirePlanner(tx, me, r, all)
  const facts = await itemFacts(tx, id)
  const byId = new Map(facts.map((f) => [f.item.id, f]))
  if (all.some((x) => !byId.has(x))) throw new HttpError(422, { error: 'bad_request', reason: 'not_in_release' })
  const notReady = plan.order.filter((x) => itemStatus(byId.get(x)!).status !== 'ready_to_merge')
  if (notReady.length) throw new HttpError(409, { error: 'invalid_state', reason: 'not_ready', ids: notReady })
  const roles = (await memberRoles(tx, r.projectId, me.id)) ?? []
  const needRole = plan.order.filter((x) => byId.get(x)!.reviewRoles.some((role) => !roles.includes(role)))
  if (needRole.length) throw new HttpError(403, { error: 'forbidden', reason: 'review_role', ids: needRole })

  for (const s of plan.skip) {
    await tx.update(releaseItems).set({ heldReason: s.reason, heldBy: me.id, position: null }).where(and(eq(releaseItems.releaseId, id), eq(releaseItems.workItemId, s.workItemId)))
    await ev(ctx, r, 'release.item_held', { version: r.version }, s.workItemId, s.reason)
  }
  for (const m of plan.manual) await tx.update(releaseItems).set({ manual: true, position: null }).where(and(eq(releaseItems.releaseId, id), eq(releaseItems.workItemId, m)))
  for (const [i, x] of plan.order.entries()) await tx.update(releaseItems).set({ position: i + 1, manual: false }).where(and(eq(releaseItems.releaseId, id), eq(releaseItems.workItemId, x)))
  const merge: ReleaseMergeRun = { state: 'running', order: plan.order, done: [], stoppedAt: null, reason: null, by: me.id }
  await tx.update(releases).set({ merge, updatedAt: sql`now()` }).where(eq(releases.id, id))
  await ev(ctx, r, 'release.plan_confirmed', { version: r.version, order: plan.order, skip: plan.skip.map((s) => s.workItemId), manual: plan.manual })
  ctx.jobs.push({ name: 'release-merge', id })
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
 * each merge it asks the host again: a conflict, a failed pipeline or a host refusal (protected branch, approvals
 * missing) stops the run with the reason; a running pipeline makes it wait and look again.
 */
export async function runReleaseMerge(deps: CodeHostDeps & WorkDeps, run: Pick<JobRun, 'id'>): Promise<void> {
  for (;;) {
    const [r] = await deps.db.select().from(releases).where(eq(releases.id, run.id))
    if (!r || (r.merge.state !== 'running' && r.merge.state !== 'waiting')) return
    const next = r.merge.order.find((x) => !r.merge.done.includes(x))
    if (!next) {
      await runWork(deps, SYSTEM, async (ctx) => {
        const cur = await ctx.tx.select().from(releases).where(eq(releases.id, r.id)).for('update').then((x) => x[0]!)
        if (cur.merge.state !== 'running' && cur.merge.state !== 'waiting') return
        await setMerge(ctx, cur, { state: 'done', reason: null })
        await ev(ctx, cur, 'release.merge_done', { version: cur.version, merged: cur.merge.done })
      })
      return
    }
    const outcome = await mergeOne(deps, r, next)
    await runWork(deps, SYSTEM, async (ctx) => {
      const cur = await ctx.tx.select().from(releases).where(eq(releases.id, r.id)).for('update').then((x) => x[0]!)
      for (const m of outcome.merged) {
        await ctx.tx.update(mergeRequests).set({ state: 'merged', mergeCommitSha: m.sha, updatedAt: sql`now()` }).where(and(eq(mergeRequests.id, m.id), ne(mergeRequests.state, 'merged')))
        // As a merge webhook would: the code review is approved by the merge (gitlab-mr-effect), the rest re-checked.
        await recordEvent(ctx, {
          type: 'code.mr_merged',
          projectId: cur.projectId,
          workItemId: next,
          taskId: null,
          payload: { mergeRequestId: m.id, repoId: m.repoId, path: m.path, mrIid: m.mrIid, url: m.url, state: 'merged', releaseId: cur.id },
        })
        ctx.jobs.push({ name: 'gitlab-mr-effect', id: m.id })
        await queueTargetHealth(ctx, m.repoId, m.target)
        await ev(ctx, cur, 'release.merged', { version: cur.version, mergeRequestId: m.id, path: m.path, mrIid: m.mrIid, sha: m.sha }, next)
      }
      // A person stopped the run meanwhile: what merged is recorded, nothing more happens.
      if (cur.merge.state !== 'running' && cur.merge.state !== 'waiting') return
      if (outcome.kind === 'stop') {
        await setMerge(ctx, cur, { state: 'stopped', stoppedAt: next, reason: outcome.reason })
        await ev(ctx, cur, 'release.merge_stopped', { version: cur.version, reason: outcome.reason, ...(outcome.detail ? { detail: outcome.detail } : {}) }, next, outcome.reason)
      } else if (outcome.kind === 'wait') {
        await setMerge(ctx, cur, { state: 'waiting', stoppedAt: next, reason: 'pipeline_running' })
      } else {
        await setMerge(ctx, cur, { state: 'running', done: [...cur.merge.done, next], stoppedAt: null, reason: null })
      }
    })
    if (outcome.kind === 'wait') await deps.jobs.send('release-merge', { id: r.id }, { startAfterSeconds: MERGE_WAIT_SECONDS })
    if (outcome.kind !== 'next') return
  }
}

type Merged = { id: string; repoId: string; path: string; mrIid: number; url: string; sha: string | null; target: string | null }
type Outcome = { kind: 'next'; merged: Merged[] } | { kind: 'wait'; merged: Merged[] } | { kind: 'stop'; merged: Merged[]; reason: string; detail?: string }

async function mergeOne(deps: CodeHostDeps & WorkDeps, r: ReleaseRow, workItemId: string): Promise<Outcome> {
  const mrs = await deps.db
    .select({ mr: mergeRequests, repo: projectRepos })
    .from(mergeRequests)
    .innerJoin(projectRepos, eq(projectRepos.id, mergeRequests.repoId))
    .where(and(eq(mergeRequests.workItemId, workItemId), eq(mergeRequests.state, 'opened')))
    .orderBy(asc(projectRepos.pathWithNamespace), asc(mergeRequests.mrIid))
  const merged: Merged[] = []
  for (const { mr, repo } of mrs) {
    if (mr.draft) return { kind: 'stop', merged, reason: 'draft' }
    if (mr.pipeline === 'failed' || mr.pipeline === 'canceled') return { kind: 'stop', merged, reason: 'pipeline_failed' }
    if (mr.pipeline === 'running' || mr.pipeline === 'pending') return { kind: 'wait', merged }
    const host = await hostForRepo(deps, repo)
    if (!host?.mergeChangeRequest) return { kind: 'stop', merged, reason: 'not_supported' }
    const ref = repoRef(repo)
    let target = mr.targetBranch
    try {
      if (host.changeRequestHealth) {
        const h = await host.changeRequestHealth(ref, mr.mrIid)
        target = h.targetBranch
        if (h.state === 'merged') {
          merged.push({ id: mr.id, repoId: repo.id, path: repo.pathWithNamespace, mrIid: mr.mrIid, url: mr.url, sha: null, target })
          continue
        }
        if (h.conflicts) return { kind: 'stop', merged, reason: 'conflicts' }
      }
      const out = await host.mergeChangeRequest(ref, mr.mrIid, mr.headSha)
      merged.push({ id: mr.id, repoId: repo.id, path: repo.pathWithNamespace, mrIid: mr.mrIid, url: mr.url, sha: out.sha, target })
    } catch (err) {
      return { kind: 'stop', merged, reason: `host_${hostCode(err)}`, detail: err instanceof Error ? err.message.slice(0, 300) : undefined }
    }
  }
  return { kind: 'next', merged }
}

const tagName = (version: string) => `v${version}`

function notes(changelogTh: string, changelogEn: string): string {
  return [changelogTh.trim(), changelogEn.trim()].filter(Boolean).join('\n\n---\n\n')
}

/**
 * D6/D7: the PM (or an admin) confirms the version and the changelog; Yoda tags each repo the release touches at the
 * release branch (or the default branch) and creates the host release with the notes. Every non-held item must be
 * merged and past its release approvals. A repo already tagged is skipped, so a retry finishes what failed.
 */
export async function tagRelease(deps: CodeHostDeps & WorkDeps, me: Me, id: string, input: ReleaseTagInput): Promise<RepoResult[]> {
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
  const tag = tagName(input.version)
  const results: RepoResult[] = []
  const rows: ReleaseTagRow[] = [...r!.tags]
  for (const repo of repos) {
    const base = { repoId: repo.id, repoPath: repo.pathWithNamespace }
    if (rows.some((t) => t.repoId === repo.id && t.tag === tag)) {
      results.push({ ...base, ok: true, error: null })
      continue
    }
    const host = await hostForRepo(deps, repo)
    const at = r!.branch ?? repo.defaultBranch
    if (!host?.createTag || !at) {
      results.push({ ...base, ok: false, error: at ? 'not_connected' : 'empty_repo' })
      continue
    }
    try {
      const { sha } = await host.createTag(repoRef(repo), tag, at, `${tag}${r!.name ? ` ${r!.name}` : ''}`)
      let url: string | null = null
      if (host.createRelease) url = (await host.createRelease(repoRef(repo), tag, r!.name || tag, notes(input.changelogTh, input.changelogEn))).url
      rows.push({ repoId: repo.id, repoPath: repo.pathWithNamespace, tag, sha, url, byHand: false })
      results.push({ ...base, ok: true, error: null })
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
    await ev(ctx, cur, 'release.tagged', { version: input.version, tag, repos: results, ok })
    if (ok) await ev(ctx, cur, 'release.released', { version: input.version, tag })
  })
  return results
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
