import {
  type AgentResult,
  type ConflictResolution,
  type ConflictResolutionView,
  LIVE_RESOLUTION_STATES,
  type Me,
  RESOLUTION_CONFIRMATION_MINUTES,
  type ResolutionConfirmInput,
  type ResolutionFile,
  type ResolutionState,
  resolveBranchName,
} from '@yoda/shared'
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm'
import { HttpError, forbidden, invalidState, notFound } from '../auth/plugin.js'
import { type CodeHostDeps, hostForRepo, repoRef } from '../code-hosts/connections.js'
import { type CodeHost, type HostDiffFile, HostError } from '../code-hosts/host.js'
import type { Db, Tx } from '../db/client.js'
import {
  agentRuns,
  agentTasks,
  conflictResolutions,
  events,
  infraProdReadiness,
  mergeRequests,
  people,
  projectRepos,
  workItems,
  type ResolutionChecks,
  type ResolutionConfirmation,
  type ResolutionDelta,
} from '../db/schema.js'
import type { JobRun } from '../jobs/queue.js'
import { notify } from '../notifications/service.js'
import { lockProject } from '../projects/access.js'
import { meFromPerson } from '../runners/records.js'
import { mergeGate } from '../releases/gate.js'
import { queueHealth } from '../streams/health.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { definitionOf, isPmOrLead, memberRoles } from '../work/engine.js'
import { canSeeProject } from '../work/queries.js'
import { builtIn } from '../agent-tasks/presets.js'
import { insertAgentTask } from '../agent-tasks/service.js'
import { canGrantWrite } from '../agent-tasks/write.js'

/**
 * Large projects phase D, §4.6 with the owner's D5/D6 change: assisted conflict resolution.
 *
 * A person asks a runner agent to resolve a merge request's conflicts. The runner (1.46+) copies the item branch into
 * `yoda/<id8>-resolve-<n>`, merges the target in, lets the agent resolve the conflicted files, runs the repository's
 * checks in its sandbox, pushes, and core opens a resolution merge request into the item branch. Yoda shows the diff;
 * a person independent of the code confirms it — bound to the resolve and item branch commits they saw, for
 * RESOLUTION_CONFIRMATION_MINUTES, and only once the sandboxed checks passed at that exact commit — or overrides it:
 * edits the branch (then the checks run again), rejects it (the resolution MR is closed) or resolves it by hand.
 * Only a confirmation makes Yoda merge the resolution into the item branch, through the host's sha-pinned merge (job
 * `conflict-resolution-apply`). Every step is an audited `conflict.*` event naming who did it.
 */

type Conn = Db | Tx
type Row = typeof conflictResolutions.$inferSelect
type AgentTaskRow = typeof agentTasks.$inferSelect

/** Runners that can do a resolve run (merge the target, resolve, run the checks, report `agent.resolution`). */
export const RESOLVE_RUNNER_VERSION = '1.46.0'

/** Files and characters per file the resolution page shows. */
export const DIFF_MAX_FILES = 100
export const DIFF_MAX_CHARS = 20_000
/** Files of the host's lists when checking the resolution's scope; a longer list leaves the scope unknown. */
const SCOPE_MAX_FILES = 3000

const LIVE = new Set<string>(LIVE_RESOLUTION_STATES)
const hostCode = (err: unknown) => (err instanceof HostError ? err.code : 'unavailable')
const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase()

const ev = (ctx: WorkCtx, r: Pick<Row, 'id' | 'projectId' | 'workItemId' | 'mergeRequestId' | 'attempt'>, type: Parameters<typeof recordEvent>[1]['type'], payload: Record<string, unknown> = {}, reason: string | null = null) =>
  recordEvent(ctx, { type, projectId: r.projectId, workItemId: r.workItemId, taskId: null, reason, payload: { resolutionId: r.id, mergeRequestId: r.mergeRequestId, attempt: r.attempt, ...payload } })

/* ------------------------------------------------------------------ runner hooks (agent-tasks) */

/** The resolution an agent task works for (its resolve run or its checks-only run), or null. */
export async function resolutionOfTask(db: Conn, agentTaskId: string): Promise<Row | null> {
  const [r] = await db
    .select()
    .from(conflictResolutions)
    .where(or(eq(conflictResolutions.agentTaskId, agentTaskId), eq(conflictResolutions.checkTaskId, agentTaskId)))
  return r ?? null
}

/** What the runner's pack says about a resolve run: the branches, and whether it only runs the checks again. */
export async function resolvePackInfo(
  db: Conn,
  agentTaskId: string,
): Promise<{ itemBranch: string; targetBranch: string; checksOnly: boolean; itemSha: string | null; targetSha: string | null } | undefined> {
  const r = await resolutionOfTask(db, agentTaskId)
  if (!r) return undefined
  // A checks-only run computes the delta again against the same two sides.
  return { itemBranch: r.itemBranch, targetBranch: r.targetBranch, checksOnly: r.checkTaskId === agentTaskId, itemSha: r.itemSha, targetSha: r.targetSha }
}

/** core opened the resolution merge request (into the item branch) for the resolve run. */
export async function linkResolutionMergeRequest(ctx: WorkCtx, agentTaskId: string, mr: { iid: number; url: string }, commit: string | null): Promise<void> {
  const [r] = await ctx.tx.select().from(conflictResolutions).where(eq(conflictResolutions.agentTaskId, agentTaskId)).for('update')
  if (!r || r.state !== 'requested') return
  await ctx.tx
    .update(conflictResolutions)
    .set({ resolutionMr: mr, ...(commit && /^[0-9a-f]{40,64}$/i.test(commit) ? { headSha: commit.toLowerCase() } : {}), updatedAt: sql`now()` })
    .where(eq(conflictResolutions.id, r.id))
}

/** Is the resolution confident enough to confirm without a person's edit and a new check run? */
const checksPassed = (c: ResolutionChecks | null, head: string | null) => !!c && c.status === 'passing' && c.sandbox !== 'off' && same(c.sha, head)

/**
 * The runner submitted a resolve run (or a checks-only run). The resolution takes the commits, the files and the
 * checks; it is `proposed` when the checks passed in a sandbox at the pushed head and the agent is not unsure, else
 * `needs_attention` with why. A run that pushed nothing or reported nothing fails the resolution.
 */
export async function resolutionSubmitted(ctx: WorkCtx, task: Pick<AgentTaskRow, 'id' | 'presetKey'>, result: AgentResult): Promise<void> {
  if (task.presetKey !== 'resolve-conflicts') return
  const [r] = await ctx.tx
    .select()
    .from(conflictResolutions)
    .where(or(eq(conflictResolutions.agentTaskId, task.id), eq(conflictResolutions.checkTaskId, task.id)))
    .for('update')
  if (!r) return
  const report = result.resolution ?? null
  const checksRun = r.checkTaskId === task.id
  if (checksRun) {
    if (r.state !== 'checking') return
    if (!report || !report.checksOnly) return failChecks(ctx, r, 'no_report')
    const checks: ResolutionChecks = { sha: report.headSha.toLowerCase(), status: report.checks.status, sandbox: report.sandbox, items: report.checks.checks }
    const ok = checksPassed(checks, report.headSha)
    await ctx.tx
      .update(conflictResolutions)
      .set({ checks, delta: deltaOf(report), headSha: report.headSha.toLowerCase(), state: ok ? 'proposed' : 'needs_attention', reason: ok ? null : checksReason(checks), updatedAt: sql`now()` })
      .where(eq(conflictResolutions.id, r.id))
    await ev(ctx, r, 'conflict.resolution_proposed', { headSha: report.headSha, checks: checks.status, sandbox: checks.sandbox, checksOnly: true }, ok ? null : checksReason(checks))
    await tellPeople(ctx, r, ok ? 'proposed' : 'needs_attention')
    return
  }
  if (r.state !== 'requested') return
  if (!report || report.checksOnly) return fail(ctx, r, 'no_report')
  if (!r.resolutionMr) return fail(ctx, r, 'no_merge_request')
  const checks: ResolutionChecks = { sha: report.headSha.toLowerCase(), status: report.checks.status, sandbox: report.sandbox, items: report.checks.checks }
  const low = result.confidence === 'low'
  const reason = !checksPassed(checks, report.headSha) ? checksReason(checks) : low ? 'low_confidence' : null
  await ctx.tx
    .update(conflictResolutions)
    .set({
      state: reason ? 'needs_attention' : 'proposed',
      reason,
      headSha: report.headSha.toLowerCase(),
      agentHeadSha: report.headSha.toLowerCase(),
      delta: deltaOf(report),
      itemSha: report.itemSha?.toLowerCase() ?? null,
      targetSha: report.targetSha?.toLowerCase() ?? null,
      conflicted: report.conflicted,
      notes: report.notes,
      checks,
      confidence: result.confidence,
      summary: (result.summary ?? '').slice(0, 4000) || null,
      updatedAt: sql`now()`,
    })
    .where(eq(conflictResolutions.id, r.id))
  await ev(ctx, r, 'conflict.resolution_proposed', { headSha: report.headSha, itemSha: report.itemSha, targetSha: report.targetSha, files: report.conflicted.length, checks: checks.status, sandbox: checks.sandbox, confidence: result.confidence }, reason)
  await tellPeople(ctx, r, reason ? 'needs_attention' : 'proposed')
}

const deltaOf = (report: NonNullable<AgentResult['resolution']>): ResolutionDelta | null =>
  report.delta ? { sha: report.headSha.toLowerCase(), files: report.delta.files, diff: report.delta.diff, truncated: report.delta.truncated } : null

function checksReason(c: ResolutionChecks): string {
  if (c.sandbox === 'off') return 'checks_unsandboxed'
  if (c.status === 'not_run') return 'checks_not_run'
  return 'checks_failed'
}

async function fail(ctx: WorkCtx, r: Row, reason: string): Promise<void> {
  await ctx.tx.update(conflictResolutions).set({ state: 'failed', reason, updatedAt: sql`now()` }).where(eq(conflictResolutions.id, r.id))
  await ev(ctx, r, 'conflict.resolution_failed', {}, reason)
  await tellPeople(ctx, r, 'failed')
}

/** A checks-only run that reported nothing: the resolution waits for a person again (never confirmable). */
async function failChecks(ctx: WorkCtx, r: Row, reason: string): Promise<void> {
  await ctx.tx.update(conflictResolutions).set({ state: 'needs_attention', reason, updatedAt: sql`now()` }).where(eq(conflictResolutions.id, r.id))
  await ev(ctx, r, 'conflict.resolution_failed', { checksOnly: true }, reason)
}

/** The requester and the item's implementers hear what happened (one notification per state of an attempt). */
async function tellPeople(ctx: WorkCtx, r: Row, what: 'proposed' | 'needs_attention' | 'failed' | 'applied'): Promise<void> {
  const [item] = await ctx.tx.select().from(workItems).where(eq(workItems.id, r.workItemId))
  if (!item) return
  const def = await definitionOf(ctx.tx, item)
  const gate = await mergeGate(ctx.tx, item, def, [])
  const who = [...new Set([r.requestedBy, ...gate.implementers].filter((x): x is string => !!x))]
  const title = {
    proposed: `AI เสนอวิธีแก้ conflict แล้ว รอคนยืนยัน: ${item.title}`,
    needs_attention: `วิธีแก้ conflict ต้องให้คนดูก่อน: ${item.title}`,
    failed: `AI แก้ conflict ไม่สำเร็จ: ${item.title}`,
    applied: `ใช้วิธีแก้ conflict แล้ว: ${item.title}`,
  }[what]
  for (const personId of who) {
    await notify(ctx, {
      personId,
      kind: what === 'proposed' ? 'proposal_pending' : 'request_update',
      title,
      body: r.reason && what !== 'proposed' ? `เหตุผล: ${r.reason}` : `${r.itemBranch} ← ${r.targetBranch}`,
      link: `/conflict-resolutions/${r.id}`,
      dedupeKey: `conflict:${r.id}:${what}:${r.checkTaskId ?? r.agentTaskId ?? ''}`,
    })
  }
}

/**
 * A resolve or checks run that ended without a result (failed, expired, cancelled): the resolution says so. Settled
 * on read and before a new request, so no sweep is needed.
 */
async function settleStale(db: Db, r: Row): Promise<Row> {
  const watching = r.state === 'requested' ? r.agentTaskId : r.state === 'checking' ? r.checkTaskId : null
  if (!watching) return r
  const [t] = await db.select({ state: agentTasks.state }).from(agentTasks).where(eq(agentTasks.id, watching))
  const ended = !t || ['failed', 'expired', 'cancelled', 'declined', 'discarded'].includes(t.state)
  if (!ended) return r
  const next: ResolutionState = r.state === 'checking' ? 'needs_attention' : 'failed'
  const reason = r.state === 'checking' ? 'checks_run_failed' : `run_${t?.state ?? 'missing'}`
  const [updated] = await db
    .update(conflictResolutions)
    .set({ state: next, reason, updatedAt: sql`now()` })
    .where(and(eq(conflictResolutions.id, r.id), eq(conflictResolutions.state, r.state)))
    .returning()
  if (updated) {
    await db.insert(events).values({ type: 'conflict.resolution_failed', projectId: r.projectId, workItemId: r.workItemId, taskId: null, actorKind: 'system', actorId: null, reason, payload: { resolutionId: r.id, mergeRequestId: r.mergeRequestId, attempt: r.attempt } })
  }
  return updated ?? r
}

/* ------------------------------------------------------------------ people's actions */

async function mrRow(db: Conn, mergeRequestId: string) {
  const [row] = await db
    .select({ mr: mergeRequests, repo: projectRepos, item: workItems })
    .from(mergeRequests)
    .innerJoin(projectRepos, eq(projectRepos.id, mergeRequests.repoId))
    .innerJoin(workItems, eq(workItems.id, mergeRequests.workItemId))
    .where(eq(mergeRequests.id, mergeRequestId))
  return row ?? null
}

/** A DEV of the project, the PM, or the item's stream lead. */
async function mayWork(db: Conn, me: Me, item: { projectId: string; streamId: string | null }): Promise<boolean> {
  if (!me.isStaff) return false
  const roles = (await memberRoles(db, item.projectId, me.id)) ?? []
  return roles.includes('DEV') || (await isPmOrLead(db, me, item))
}

/**
 * A person asks a runner agent to resolve a merge request's conflicts (branch health or the release view). The MR
 * must be open and conflict with its target; one live resolution per MR at a time. The run writes only its own
 * resolve branch; the person who asks grants that write (a DEV or the PM, as any agent write).
 */
export async function requestResolution(deps: CodeHostDeps & WorkDeps, me: Me, mergeRequestId: string): Promise<string> {
  const row = await mrRow(deps.db, mergeRequestId)
  if (!row || !me.isStaff || !(await canSeeProject(deps.db, me, row.item.projectId))) throw notFound()
  if (!(await mayWork(deps.db, me, row.item)) || !(await canGrantWrite(deps.db, me, row.item.projectId))) throw forbidden()
  if (row.mr.state !== 'opened') throw invalidState('mr_not_open')
  if (!row.mr.hasConflicts) throw new HttpError(409, { error: 'invalid_state', reason: 'no_conflicts' })
  if (row.repo.externalId == null) throw invalidState('not_connected')
  for (const r of await deps.db.select().from(conflictResolutions).where(eq(conflictResolutions.mergeRequestId, mergeRequestId))) await settleStale(deps.db, r)
  const target = row.mr.targetBranch ?? row.repo.defaultBranch
  if (!target) throw invalidState('empty_repo')
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const { tx } = ctx
    await lockProject(tx, row.item.projectId)
    const prior = await tx.select().from(conflictResolutions).where(eq(conflictResolutions.mergeRequestId, mergeRequestId))
    if (prior.some((p) => LIVE.has(p.state))) throw new HttpError(409, { error: 'invalid_state', reason: 'resolution_in_flight', ids: [prior.find((p) => LIVE.has(p.state))!.id] })
    const attempt = Math.max(0, ...prior.map((p) => p.attempt)) + 1
    if (attempt > 999) throw invalidState('too_many_attempts')
    const branch = resolveBranchName(row.item.id, attempt)
    // The other open changes into the same target that touch the same files (by merge request, never by title).
    const others = await tx
      .select({ iid: mergeRequests.mrIid, files: mergeRequests.changedFiles })
      .from(mergeRequests)
      .where(and(eq(mergeRequests.repoId, row.repo.id), eq(mergeRequests.state, 'opened'), eq(mergeRequests.targetBranch, target), sql`${mergeRequests.id} <> ${mergeRequestId}`))
    const mine = new Set(row.mr.changedFiles)
    const overlapping = others.filter((o) => o.files.some((f) => mine.has(f))).map((o) => `!${o.iid}`)
    const goal = [
      `Resolve the merge conflicts of merge request !${row.mr.mrIid} (${row.repo.pathWithNamespace}): branch \`${row.mr.sourceBranch}\` with \`${target}\` merged in.`,
      'The runner has already merged the target into a copy of the branch; the conflicted files hold the conflict markers.',
      overlapping.length ? `Other open changes into \`${target}\` touch the same files: ${overlapping.slice(0, 10).join(', ')}.` : null,
      'Keep both sides\' intent; when unsure, set confidence low and say why.',
    ]
      .filter(Boolean)
      .join('\n')
    const agentTaskId = await insertAgentTask(ctx, {
      projectId: row.item.projectId,
      workItemId: row.item.id,
      taskId: null,
      preset: builtIn('resolve-conflicts'),
      goal,
      repoIds: [row.repo.id],
      createdBy: me.id,
      origin: 'person',
      writeRepoId: row.repo.id,
      writeGrantedBy: me.id,
      writeBranch: branch,
    })
    const [created] = await tx
      .insert(conflictResolutions)
      .values({
        projectId: row.item.projectId,
        workItemId: row.item.id,
        mergeRequestId,
        repoId: row.repo.id,
        itemBranch: row.mr.sourceBranch,
        targetBranch: target,
        branch,
        attempt,
        state: 'requested',
        agentTaskId,
        requestedBy: me.id,
      })
      .returning()
    // A new attempt replaces the earlier ones that ended without being applied.
    await tx
      .update(conflictResolutions)
      .set({ state: 'superseded', updatedAt: sql`now()` })
      .where(and(eq(conflictResolutions.mergeRequestId, mergeRequestId), inArray(conflictResolutions.state, ['failed', 'rejected']), sql`${conflictResolutions.id} <> ${created!.id}`))
    await ev(ctx, created!, 'conflict.resolution_requested', { branch, itemBranch: row.mr.sourceBranch, targetBranch: target, agentTaskId, path: row.repo.pathWithNamespace, mrIid: row.mr.mrIid })
    return created!.id
  })
}

async function loadFor(db: Db, me: Me, id: string): Promise<{ r: Row; item: typeof workItems.$inferSelect; repo: typeof projectRepos.$inferSelect; mr: typeof mergeRequests.$inferSelect }> {
  const [row] = await db
    .select({ r: conflictResolutions, item: workItems, repo: projectRepos, mr: mergeRequests })
    .from(conflictResolutions)
    .innerJoin(workItems, eq(workItems.id, conflictResolutions.workItemId))
    .innerJoin(projectRepos, eq(projectRepos.id, conflictResolutions.repoId))
    .innerJoin(mergeRequests, eq(mergeRequests.id, conflictResolutions.mergeRequestId))
    .where(eq(conflictResolutions.id, id))
  if (!row || !me.isStaff || !(await canSeeProject(db, me, row.r.projectId))) throw notFound()
  return { ...row, r: await settleStale(db, row.r) }
}

async function lockRow(tx: Tx, id: string): Promise<Row> {
  const [r] = await tx.select().from(conflictResolutions).where(eq(conflictResolutions.id, id)).for('update')
  if (!r) throw notFound()
  return r
}

/**
 * Who may confirm (§4.6, phase C's guards): a DEV, the PM or the stream lead, who is not one of the item's
 * implementers, did not ask for the checks after an edit (who edits does not also confirm), and is not the item's
 * requester where a policy floor applies. A production-bound target also needs the PM or lead and the repo's
 * production readiness check passed for it. Returns why not, or null.
 */
async function confirmerGap(db: Conn, me: Me, r: Row, item: typeof workItems.$inferSelect, editors: readonly string[] = []): Promise<string | null> {
  if (!(await mayWork(db, me, item))) return 'role'
  const def = await definitionOf(db as Tx, item)
  const gate = await mergeGate(db, item, def, [])
  if (gate.implementers.includes(me.id)) return 'not_independent'
  if (def.policyTags.length > 0 && item.requesterId === me.id) return 'not_independent'
  const checksBy = await checksRequestedBy(db, r)
  if (checksBy && checksBy === me.id) return 'not_independent'
  // Who pushed edits to the resolve branch, and whose machines made it or checked it, do not confirm it either.
  if (r.editors.includes(me.id) || editors.includes(me.id)) return 'not_independent'
  if ((await runnerOwners(db, r)).includes(me.id)) return 'not_independent'
  if (await productionBound(db, r, def.policyTags)) {
    if (!(await isPmOrLead(db, me, item))) return 'production_gate'
    const [ready] = await db.select().from(infraProdReadiness).where(eq(infraProdReadiness.repoId, r.repoId))
    if (!ready?.ok || ready.branch !== r.targetBranch) return 'production_gate'
  }
  return null
}

async function productionBound(db: Conn, r: Row, policyTags: readonly string[]): Promise<boolean> {
  const [ready] = await db.select({ branch: infraProdReadiness.branch }).from(infraProdReadiness).where(eq(infraProdReadiness.repoId, r.repoId))
  if (ready && ready.branch === r.targetBranch) return true
  const [repo] = await db.select({ defaultBranch: projectRepos.defaultBranch }).from(projectRepos).where(eq(projectRepos.id, r.repoId))
  return policyTags.includes('production') && r.targetBranch === repo?.defaultBranch
}

/** The owners of the runners that ran the resolution and its latest checks (their machines made what is confirmed). */
async function runnerOwners(db: Conn, r: Row): Promise<string[]> {
  const ids = [r.agentTaskId, r.checkTaskId].filter((x): x is string => !!x)
  if (!ids.length) return []
  const rows = await db.selectDistinct({ ownerId: agentRuns.ownerId }).from(agentRuns).where(inArray(agentRuns.agentTaskId, ids))
  return rows.map((x) => x.ownerId).filter((x): x is string => !!x)
}

/**
 * People who pushed edits to the resolve branch: the commits after the agent's head, matched to people by their
 * author and committer emails. `unknown`: a commit whose emails match no one, or a list the host cut; then Yoda
 * cannot tell who edited, and the resolution is not confirmed.
 */
async function editorsOf(db: Conn, host: CodeHost, repo: typeof projectRepos.$inferSelect, r: Row, head: string): Promise<{ ids: string[]; unknown: boolean }> {
  if (!r.agentHeadSha || same(r.agentHeadSha, head)) return { ids: [], unknown: false }
  if (!host.compareDiff) return { ids: [], unknown: true }
  const cmp = await host.compareDiff(repoRef(repo), r.agentHeadSha, head, 1)
  const emails = [...new Set(cmp.commits.flatMap((c) => c.emails))]
  const found = emails.length ? await db.select({ id: people.id, email: people.email }).from(people).where(inArray(sql`lower(${people.email})`, emails)) : []
  const known = new Set(found.map((p) => (p.email ?? '').toLowerCase()))
  const unknown = cmp.commitsTruncated || !cmp.commits.length || cmp.commits.some((c) => !c.emails.some((e) => known.has(e)))
  return { ids: [...new Set(found.map((p) => p.id))], unknown }
}

/** The person who asked for the latest checks-only run (after their edit), or null. */
async function checksRequestedBy(db: Conn, r: Row): Promise<string | null> {
  if (!r.checkTaskId) return null
  const [t] = await db.select({ createdBy: agentTasks.createdBy }).from(agentTasks).where(eq(agentTasks.id, r.checkTaskId))
  return t?.createdBy ?? null
}

/** Why the resolution cannot be confirmed at the resolve branch head `head` (as the host has it now), or null. */
export function confirmBlockedOf(r: Pick<Row, 'state' | 'checks' | 'resolutionMr' | 'itemSha' | 'reason'>, head: string | null): string | null {
  if (r.state !== 'proposed') return r.state === 'needs_attention' ? (r.reason ?? 'needs_attention') : `state_${r.state}`
  if (!r.resolutionMr || !r.itemSha) return 'not_ready'
  if (!head) return 'head_unknown'
  if (!r.checks || r.checks.status === 'not_run') return 'checks_not_run'
  if (!same(r.checks.sha, head)) return 'checks_stale'
  if (r.checks.sandbox === 'off') return 'checks_unsandboxed'
  if (r.checks.status !== 'passing') return 'checks_failed'
  return null
}

/**
 * A person confirms the resolution diff they saw: `headSha` (the resolve branch) and `itemSha` (the item branch it
 * was built on) must be the commits Yoda and the host have now, the sandboxed checks must have passed at that head,
 * and the confirmer must be independent. The confirmation holds RESOLUTION_CONFIRMATION_MINUTES; Yoda applies it
 * (job `conflict-resolution-apply`), merging exactly that commit.
 */
export async function confirmResolution(deps: CodeHostDeps & WorkDeps, me: Me, id: string, input: ResolutionConfirmInput): Promise<void> {
  const { r, item, repo } = await loadFor(deps.db, me, id)
  const host = await hostForRepo(deps, repo)
  if (!host?.branchHead || !host.mergeChangeRequest || !r.resolutionMr) throw invalidState('not_supported')
  let head: string
  let itemHead: string
  let diff: DiffView
  let scope: Scope
  let editors: { ids: string[]; unknown: boolean }
  try {
    head = await host.branchHead(repoRef(repo), r.branch)
    itemHead = await host.branchHead(repoRef(repo), r.itemBranch)
    diff = await diffOf(host, repo, r, head)
    scope = await scopeOf(host, repo, r, head)
    editors = await editorsOf(deps.db, host, repo, r, head)
  } catch (err) {
    throw invalidState(`host_${hostCode(err)}`)
  }
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const cur = await lockRow(ctx.tx, id)
    const gap = await confirmerGap(ctx.tx, me, cur, item, editors.ids)
    if (gap === 'role' || gap === 'not_independent') throw new HttpError(403, { error: 'forbidden', reason: gap })
    if (gap) throw invalidState(gap)
    const blocked = confirmBlockedOf(cur, head)
    if (blocked) throw invalidState(blocked)
    // What the person saw must be all of it, and Yoda must know who edited it.
    if (diff.incomplete) throw invalidState('diff_incomplete')
    if (editors.unknown) throw invalidState('editor_unknown')
    // The commits the person saw are the ones Yoda knows and the host has now.
    if (!same(input.headSha, cur.headSha) || !same(input.headSha, head)) throw invalidState('stale_resolution')
    if (!same(input.itemSha, cur.itemSha) || !same(input.itemSha, itemHead)) throw invalidState('item_moved')
    const now = new Date()
    const confirmation: ResolutionConfirmation = {
      by: me.id,
      at: now.toISOString(),
      expiresAt: new Date(now.getTime() + RESOLUTION_CONFIRMATION_MINUTES * 60_000).toISOString(),
      headSha: head.toLowerCase(),
      itemSha: itemHead.toLowerCase(),
      scoped: scope.known && scope.outside.length === 0,
      outside: scope.outside.slice(0, 100),
    }
    const editorIds = [...new Set([...cur.editors, ...editors.ids])]
    await ctx.tx.update(conflictResolutions).set({ state: 'applying', confirmation, editors: editorIds, reason: null, updatedAt: sql`now()` }).where(eq(conflictResolutions.id, id))
    await ev(ctx, cur, 'conflict.resolution_confirmed', {
      headSha: confirmation.headSha,
      itemSha: confirmation.itemSha,
      expiresAt: confirmation.expiresAt,
      checks: cur.checks?.status ?? null,
      scoped: confirmation.scoped,
      outside: confirmation.outside,
      editors: editorIds,
    })
    ctx.jobs.push({ name: 'conflict-resolution-apply', id })
  })
}

/**
 * Job `conflict-resolution-apply` `{ id }`: merges a confirmed resolution into the item branch. Before the merge it
 * checks again that the confirmation holds (not expired, the confirmer still independent and in role) and that both
 * branches are at the commits confirmed; then it merges exactly the confirmed head (a sha-pinned host merge). A moved
 * branch, an expired confirmation or a host refusal stops it: the resolution waits for a new confirmation.
 */
export async function runResolutionApply(deps: CodeHostDeps & WorkDeps, run: Pick<JobRun, 'id'>): Promise<void> {
  const [row] = await deps.db
    .select({ r: conflictResolutions, item: workItems, repo: projectRepos })
    .from(conflictResolutions)
    .innerJoin(workItems, eq(workItems.id, conflictResolutions.workItemId))
    .innerJoin(projectRepos, eq(projectRepos.id, conflictResolutions.repoId))
    .where(eq(conflictResolutions.id, run.id))
  if (!row || row.r.state !== 'applying') return
  const { r, item, repo } = row
  const c = r.confirmation
  const actor = c ? { id: c.by, kind: 'person' as const } : { id: null, kind: 'system' as const }
  const outcome = await applyOnce(deps, r, item, repo)
  await runWork(deps, actor, async (ctx) => {
    const cur = await lockRow(ctx.tx, r.id)
    if (cur.state !== 'applying') return
    if (outcome.ok) {
      const confirmation = { ...cur.confirmation!, ...(outcome.after ? { appliedSha: outcome.after } : {}) }
      await ctx.tx.update(conflictResolutions).set({ state: 'applied', confirmation, reason: null, updatedAt: sql`now()` }).where(eq(conflictResolutions.id, cur.id))
      await ev(ctx, cur, 'conflict.resolution_applied', {
        headSha: cur.confirmation!.headSha,
        itemBefore: outcome.before,
        itemAfter: outcome.after,
        mrIid: cur.resolutionMr?.iid ?? null,
        scoped: !!cur.confirmation!.scoped,
      })
      // The item's merge request has new commits and should no longer conflict: look again.
      if (outcome.after) await ctx.tx.update(mergeRequests).set({ headSha: outcome.after, updatedAt: sql`now()` }).where(eq(mergeRequests.id, cur.mergeRequestId))
      queueHealth(ctx, [cur.mergeRequestId])
      await tellPeople(ctx, cur, 'applied')
    } else {
      const back: ResolutionState = outcome.retry ? 'proposed' : 'needs_attention'
      await ctx.tx.update(conflictResolutions).set({ state: back, confirmation: null, reason: outcome.reason, updatedAt: sql`now()` }).where(eq(conflictResolutions.id, cur.id))
      await ev(ctx, cur, 'conflict.resolution_apply_stopped', outcome.detail ? { detail: outcome.detail } : {}, outcome.reason)
    }
  })
}

type ApplyOutcome = { ok: true; before: string; after: string | null } | { ok: false; reason: string; retry: boolean; detail?: string }

async function applyOnce(deps: CodeHostDeps & WorkDeps, r: Row, item: typeof workItems.$inferSelect, repo: typeof projectRepos.$inferSelect): Promise<ApplyOutcome> {
  const c = r.confirmation
  if (!c || !r.resolutionMr) return { ok: false, reason: 'not_confirmed', retry: true }
  if (Date.now() > Date.parse(c.expiresAt)) return { ok: false, reason: 'confirmation_expired', retry: true }
  const [person] = await deps.db.select().from(people).where(eq(people.id, c.by))
  if (!person) return { ok: false, reason: 'confirmer_role', retry: true }
  const gap = await confirmerGap(deps.db, meFromPerson(person), r, item)
  if (gap) return { ok: false, reason: gap === 'role' ? 'confirmer_role' : gap, retry: true }
  if (!same(c.headSha, r.headSha) || !checksPassed(r.checks, c.headSha)) return { ok: false, reason: 'checks_stale', retry: false }
  const host = await hostForRepo(deps, repo)
  if (!host?.branchHead || !host.mergeChangeRequest) return { ok: false, reason: 'not_supported', retry: true }
  const ref = repoRef(repo)
  try {
    const head = await host.branchHead(ref, r.branch)
    if (!same(head, c.headSha)) return { ok: false, reason: 'head_moved', retry: false }
    const before = await host.branchHead(ref, r.itemBranch)
    if (!same(before, c.itemSha)) return { ok: false, reason: 'item_moved', retry: false }
    const out = await host.mergeChangeRequest(ref, r.resolutionMr.iid, c.headSha)
    // The merge commit, from the host's answer or the merged change request; never the branch head, which someone
    // may have moved since. Unknown: the resolution is applied, but no review counts across it (no chain to follow).
    const sha = out.sha ?? (host.getChangeRequest ? ((await host.getChangeRequest(ref, r.resolutionMr.iid).catch(() => null))?.mergeCommitSha ?? null) : null)
    return { ok: true, before: before.toLowerCase(), after: sha ? sha.toLowerCase() : null }
  } catch (err) {
    return { ok: false, reason: `host_${hostCode(err)}`, retry: true, detail: err instanceof Error ? err.message.slice(0, 300) : undefined }
  }
}

/** Override: a person rejects the proposed resolution; Yoda closes its merge request. */
export async function rejectResolution(deps: CodeHostDeps & WorkDeps, me: Me, id: string, reason: string): Promise<void> {
  const { r, item, repo } = await loadFor(deps.db, me, id)
  if (!(await mayWork(deps.db, me, item))) throw forbidden()
  if (!['proposed', 'needs_attention', 'requested', 'checking'].includes(r.state)) throw invalidState(`state_${r.state}`)
  let closed = false
  if (r.resolutionMr) {
    const host = await hostForRepo(deps, repo)
    if (host?.closeChangeRequest) {
      closed = await host.closeChangeRequest(repoRef(repo), r.resolutionMr.iid).then(
        () => true,
        () => false,
      )
    }
  }
  await endByPerson(deps, me, id, 'rejected', 'conflict.resolution_rejected', reason, { mrClosed: closed })
}

/** Override: a person resolves the conflict by hand on the host; the AI's resolution is set aside. */
export async function markManual(deps: CodeHostDeps & WorkDeps, me: Me, id: string, reason: string): Promise<void> {
  const { r, item } = await loadFor(deps.db, me, id)
  if (!(await mayWork(deps.db, me, item))) throw forbidden()
  if (!['proposed', 'needs_attention', 'requested', 'checking', 'failed'].includes(r.state)) throw invalidState(`state_${r.state}`)
  await endByPerson(deps, me, id, 'manual', 'conflict.resolution_manual', reason, {})
}

async function endByPerson(deps: WorkDeps, me: Me, id: string, state: 'rejected' | 'manual', type: 'conflict.resolution_rejected' | 'conflict.resolution_manual', reason: string, payload: Record<string, unknown>): Promise<void> {
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const cur = await lockRow(ctx.tx, id)
    if (cur.state === 'applying' || cur.state === 'applied') throw invalidState(`state_${cur.state}`)
    await ctx.tx.update(conflictResolutions).set({ state, reason, confirmation: null, updatedAt: sql`now()` }).where(eq(conflictResolutions.id, id))
    // The runs still going for it stop: nothing they report applies any more.
    for (const t of [cur.agentTaskId, cur.checkTaskId]) {
      if (t) await ctx.tx.update(agentTasks).set({ state: 'cancelled', updatedAt: sql`now()` }).where(and(eq(agentTasks.id, t), inArray(agentTasks.state, ['queued', 'approval', 'proposed'])))
    }
    await ev(ctx, cur, type, payload, reason)
  })
}

/**
 * Edit: after a person pushes their change to the resolve branch, they ask for the checks again. A checks-only run
 * (no agent, no merge) runs the repository's checks in a runner's sandbox at the branch head; until it passes there,
 * confirm stays off. The person who asks cannot then confirm (who edits does not also confirm).
 */
export async function recheckResolution(deps: CodeHostDeps & WorkDeps, me: Me, id: string): Promise<void> {
  const { r, item, repo } = await loadFor(deps.db, me, id)
  if (!(await mayWork(deps.db, me, item)) || !(await canGrantWrite(deps.db, me, item.projectId))) throw forbidden()
  if (r.state !== 'proposed' && r.state !== 'needs_attention') throw invalidState(`state_${r.state}`)
  // Who pushed the edit being checked (by the commits' emails); they do not confirm it. Best effort here: confirm
  // looks again and refuses while Yoda cannot tell.
  const host = await hostForRepo(deps, repo)
  let pushed: string[] = []
  if (host?.branchHead) {
    try {
      pushed = (await editorsOf(deps.db, host, repo, r, await host.branchHead(repoRef(repo), r.branch))).ids
    } catch {
      pushed = []
    }
  }
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    await lockProject(ctx.tx, r.projectId)
    const cur = await lockRow(ctx.tx, id)
    if (cur.state !== 'proposed' && cur.state !== 'needs_attention') throw invalidState(`state_${cur.state}`)
    const checkTaskId = await insertAgentTask(ctx, {
      projectId: cur.projectId,
      workItemId: cur.workItemId,
      taskId: null,
      preset: builtIn('resolve-conflicts'),
      goal: `Run the repository's checks on \`${cur.branch}\` again (a person edited the conflict resolution of merge request !${(await ctx.tx.select({ iid: mergeRequests.mrIid }).from(mergeRequests).where(eq(mergeRequests.id, cur.mergeRequestId)))[0]?.iid ?? '?'}).`,
      repoIds: [cur.repoId],
      createdBy: me.id,
      origin: 'person',
      writeRepoId: cur.repoId,
      writeGrantedBy: me.id,
      writeBranch: cur.branch,
      timeoutMinutes: 20,
    })
    const editors = [...new Set([...cur.editors, ...pushed])]
    await ctx.tx.update(conflictResolutions).set({ state: 'checking', checkTaskId, editors, reason: null, confirmation: null, updatedAt: sql`now()` }).where(eq(conflictResolutions.id, id))
    await ev(ctx, cur, 'conflict.checks_requested', { checkTaskId, editors })
  })
}

/* ------------------------------------------------------------------ the diff and its scope */

type DiffView = { files: ResolutionFile[]; filesError: string | null; source: 'delta' | 'compare'; incomplete: boolean }
type Scope = { known: boolean; outside: string[] }

/** One file's part of a unified diff (`git diff` output), by its `diff --git` header. */
export function splitUnifiedDiff(diff: string): { path: string; oldPath: string | null; status: HostDiffFile['status']; diff: string }[] {
  const out: { path: string; oldPath: string | null; status: HostDiffFile['status']; diff: string }[] = []
  const parts = diff.split(/^(?=diff --git )/m).filter((p) => p.startsWith('diff --git '))
  for (const part of parts) {
    const lines = part.split('\n')
    const head = /^diff --git a\/(.+) b\/(.+)$/.exec(lines[0] ?? '')
    if (!head) continue
    const at = lines.findIndex((l) => l.startsWith('@@') || l.startsWith('Binary files'))
    const meta = lines.slice(1, at < 0 ? lines.length : at)
    const status: HostDiffFile['status'] = meta.some((l) => l.startsWith('new file mode'))
      ? 'added'
      : meta.some((l) => l.startsWith('deleted file mode'))
        ? 'deleted'
        : meta.some((l) => l.startsWith('rename from'))
          ? 'renamed'
          : 'modified'
    out.push({ path: head[2]!, oldPath: status === 'renamed' ? head[1]! : null, status, diff: at < 0 ? '' : lines.slice(at).join('\n').replace(/\n$/, '') })
  }
  return out
}

/**
 * The diff a person confirms. The resolution delta when the runner computed it at this head: exactly what the
 * resolution changes against git's own merge of the two sides. Else the host's compare of the item commit and the
 * head (all of the target's changes too). `incomplete`: a file or the list was cut, or it could not be read; a person
 * cannot confirm what they cannot see.
 */
async function diffOf(host: CodeHost, repo: typeof projectRepos.$inferSelect, r: Row, head: string | null): Promise<DiffView> {
  const notes = new Map(r.notes.map((n) => [n.path, n.note]))
  const conflicted = new Set(r.conflicted)
  const toFile = (f: { path: string; oldPath: string | null; status: HostDiffFile['status']; diff: string }, cut = false): ResolutionFile => ({
    path: f.path,
    oldPath: f.oldPath,
    status: f.status,
    diff: f.diff.length > DIFF_MAX_CHARS ? f.diff.slice(0, DIFF_MAX_CHARS) : f.diff,
    truncated: cut || f.diff.length > DIFF_MAX_CHARS,
    conflicted: conflicted.has(f.path),
    note: notes.get(f.path) ?? null,
  })
  const order = (a: ResolutionFile, b: ResolutionFile) => Number(b.conflicted) - Number(a.conflicted) || a.path.localeCompare(b.path)
  if (r.delta && head && same(r.delta.sha, head)) {
    const parts = splitUnifiedDiff(r.delta.diff)
    const seen = new Set(parts.map((p) => p.path))
    // A file the delta lists but its diff does not show (the diff was cut) is shown as cut.
    const missing = r.delta.files.filter((f) => !seen.has(f)).map((path) => toFile({ path, oldPath: null, status: 'modified', diff: '' }, true))
    const files = [...parts.map((p) => toFile(p)), ...missing].sort(order)
    const filesError = r.delta.truncated ? 'truncated' : null
    return { files, filesError, source: 'delta', incomplete: !!filesError || files.some((f) => f.truncated) }
  }
  if (!r.itemSha || !head) return { files: [], filesError: 'not_ready', source: 'compare', incomplete: true }
  if (!host.compareDiff) return { files: [], filesError: 'not_supported', source: 'compare', incomplete: true }
  const out = await host.compareDiff(repoRef(repo), r.itemSha, head, DIFF_MAX_FILES)
  const files = out.files.map((f) => toFile(f)).sort(order)
  const filesError = out.truncated ? 'truncated' : null
  return { files, filesError, source: 'compare', incomplete: !!filesError || files.some((f) => f.truncated) }
}

/**
 * Does the resolution at `head` change anything beyond the conflicted files? `known` only when both say so: the
 * runner's delta (against git's own merge) at this head, and the host's file lists (the files the resolution changes
 * on the item branch are the target's own changes or conflicted files). `outside`: the files beyond. Only a known,
 * empty `outside` lets the item's earlier review count across the resolution.
 */
async function scopeOf(host: CodeHost, repo: typeof projectRepos.$inferSelect, r: Row, head: string): Promise<Scope> {
  const conflicted = new Set(r.conflicted)
  if (!r.delta || !same(r.delta.sha, head) || r.delta.truncated || !r.itemSha || !r.targetSha || !host.compareDiff) {
    return { known: false, outside: r.delta && same(r.delta.sha, head) ? r.delta.files.filter((f) => !conflicted.has(f)) : [] }
  }
  const outside = new Set(r.delta.files.filter((f) => !conflicted.has(f)))
  const ref = repoRef(repo)
  const changed = await host.compareDiff(ref, r.itemSha, head, SCOPE_MAX_FILES)
  const theirs = await host.compareDiff(ref, r.itemSha, r.targetSha, SCOPE_MAX_FILES, { mergeBase: true })
  if (changed.truncated || theirs.truncated) return { known: false, outside: [...outside] }
  const target = new Set(theirs.files.flatMap((f) => [f.path, f.oldPath].filter((x): x is string => !!x)))
  for (const f of changed.files) for (const p of [f.path, f.oldPath]) if (p && !target.has(p) && !conflicted.has(p)) outside.add(p)
  return { known: true, outside: [...outside].sort() }
}

/* ------------------------------------------------------------------ the view */

/** The resolution page: the diff (the item branch → the resolve branch), the notes, the checks, who may do what. */
export async function resolutionView(deps: CodeHostDeps & WorkDeps, me: Me, id: string): Promise<ConflictResolutionView> {
  const { r, item, repo, mr } = await loadFor(deps.db, me, id)
  const host = await hostForRepo(deps, repo)
  let head: string | null = null
  let diff: DiffView = { files: [], filesError: null, source: 'compare', incomplete: true }
  let scope: Scope = { known: false, outside: [] }
  let editors: { ids: string[]; unknown: boolean } = { ids: [], unknown: false }
  if (host && r.resolutionMr && r.state !== 'superseded') {
    try {
      head = host.branchHead && !['applied', 'rejected', 'manual'].includes(r.state) ? (await host.branchHead(repoRef(repo), r.branch)).toLowerCase() : r.headSha
      diff = await diffOf(host, repo, r, head ?? r.headSha)
      if (LIVE.has(r.state) && head) {
        scope = await scopeOf(host, repo, r, head)
        editors = await editorsOf(deps.db, host, repo, r, head)
      } else if (r.confirmation) scope = { known: r.confirmation.scoped !== undefined, outside: r.confirmation.outside ?? [] }
    } catch (err) {
      diff = { ...diff, filesError: `host_${hostCode(err)}` }
    }
  } else if (!host) diff = { ...diff, filesError: 'not_connected' }
  const { files, filesError } = diff
  const gap = await confirmerGap(deps.db, me, r, item, editors.ids)
  const blocked = confirmBlockedOf(r, head) ?? (diff.incomplete ? 'diff_incomplete' : null) ?? (editors.unknown ? 'editor_unknown' : null) ?? gap
  const work = await mayWork(deps.db, me, item)
  const grant = work && (await canGrantWrite(deps.db, me, item.projectId))
  const names = new Map<string, string>()
  const editorIds = [...new Set([...r.editors, ...editors.ids])]
  const ids = [r.requestedBy, r.confirmation?.by, ...editorIds].filter((x): x is string => !!x)
  if (ids.length) for (const p of await deps.db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, ids))) names.set(p.id, p.name)
  const audit = await deps.db
    .select({ e: events, actorName: people.displayName })
    .from(events)
    .leftJoin(people, eq(people.id, events.actorId))
    .where(and(eq(events.workItemId, r.workItemId), sql`${events.type} like 'conflict.%'`, sql`${events.payload}->>'resolutionId' = ${r.id}`))
    .orderBy(desc(events.seq))
    .limit(100)
  const live = ['proposed', 'needs_attention', 'requested', 'checking'].includes(r.state)
  const resolution: ConflictResolution = {
    id: r.id,
    projectId: r.projectId,
    workItemId: r.workItemId,
    workItemTitle: item.title,
    mergeRequestId: r.mergeRequestId,
    mrIid: mr.mrIid,
    mrUrl: mr.url,
    repoId: r.repoId,
    repoPath: repo.pathWithNamespace,
    itemBranch: r.itemBranch,
    targetBranch: r.targetBranch,
    branch: r.branch,
    attempt: r.attempt,
    state: r.state as ResolutionState,
    agentTaskId: r.agentTaskId,
    resolutionMr: r.resolutionMr ?? null,
    headSha: head ?? r.headSha,
    itemSha: r.itemSha,
    targetSha: r.targetSha,
    confidence: (r.confidence as ConflictResolution['confidence']) ?? null,
    summary: r.summary,
    conflicted: r.conflicted,
    checks: r.checks ? { sha: r.checks.sha, status: r.checks.status, sandbox: r.checks.sandbox, current: same(r.checks.sha, head ?? r.headSha), items: r.checks.items } : null,
    confirmBlocked: blocked,
    confirmation: r.confirmation ? { by: r.confirmation.by, byName: names.get(r.confirmation.by) ?? '', at: r.confirmation.at, expiresAt: r.confirmation.expiresAt } : null,
    reason: r.reason,
    requestedByName: r.requestedBy ? (names.get(r.requestedBy) ?? null) : null,
    editorNames: editorIds.map((x) => names.get(x) ?? '').filter(Boolean),
    diffSource: diff.source,
    scope,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    can: {
      confirm: !blocked,
      reject: work && live,
      manual: work && (live || r.state === 'failed'),
      recheck: grant && (r.state === 'proposed' || r.state === 'needs_attention'),
    },
    audit: audit.map(({ e, actorName }) => ({ id: e.id, type: e.type, at: e.createdAt.toISOString(), actorName: actorName ?? null, reason: e.reason ?? null })),
  }
  return { resolution, files, filesError }
}

/** The latest resolutions of a work item's merge requests (the item page). */
export async function resolutionsOfItem(db: Conn, workItemId: string): Promise<{ id: string; mergeRequestId: string; state: string; attempt: number }[]> {
  return db
    .select({ id: conflictResolutions.id, mergeRequestId: conflictResolutions.mergeRequestId, state: conflictResolutions.state, attempt: conflictResolutions.attempt })
    .from(conflictResolutions)
    .where(eq(conflictResolutions.workItemId, workItemId))
    .orderBy(desc(conflictResolutions.attempt))
}
