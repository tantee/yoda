import { ACTIVE_TASK_STATES, noChangeReason as noChangeReasonOf, WorkItemReposView, type Me, type RepoScope, type RepoScopeInput, type RepoWorkStatus, type WorkflowTemplateDef } from '@yoda/shared'
import { and, asc, desc, eq, gte, inArray, isNull, ne, sql } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { agentRuns, codeHostConnections, events, mergeRequests, people, projectMembers, projectRepos, projects, tasks, workItemPhases, workItemRepos, workItems } from '../db/schema.js'
import { notify } from '../notifications/service.js'
import { supersedePending } from '../proposals/service.js'
import { recordEvent, type WorkCtx } from './context.js'
import { acceptTaskAsSystem, definitionOf, isPmOrLead, lockItem, memberRoles, type WorkItemRow } from './engine.js'
import { dropTaskDrafts } from './drafts.js'
import { createTaskAttempt } from './tasks.js'
import { canSeeProject } from './queries.js'
import { dependencyCycle, fixFocusOf, noteUpstreamWait, pipelineKnown, proceedHolds, readinessByRepo, upstreamWait } from './repo-order.js'

/**
 * Work across repositories (1.67.0, docs/design/multi-repo-work.md).
 *
 * A work item links the project's repositories (all of them by default). Planning decides which ones this change
 * actually needs: the planned set, the links with `scope` `change` (with what changes there and in what order). The
 * others are `no_change` (the AI's or a person's reason, shown on the task page) or undecided (null: not planned).
 * A UI-only or backend-only change on a two-repository project plans one repository and works exactly like a
 * single-repository item (no phase plan). When the planned set has two or more repositories (a web UI generating types
 * from a backend's GraphQL schema after the backend changes), the work is never done while one of them has no merge
 * request:
 *
 * - a runner's result on a code task with repositories still waiting keeps the task open for the next run, which works
 *   the next repository (runCode puts it first) on top of what the earlier ones did (`upstream`);
 * - a merge request opening accepts the code task only once every repository needed has one;
 * - a phased item's step is done only when its phases covered every repository needed; one left out gets a phase of
 *   its own (the work is sent back, not finished), and the coordinator raises `repo_untouched`.
 *
 * The rules apply to an item across repositories: two or more planned. Anything else works as before (a run that
 * changes nothing ends the task, the first merge request completes it).
 */

type Conn = Db | Tx

/**
 * How long runners wait for the AI to decide which repositories a change without phases needs (job `repo-scope`).
 * Past it the work goes on as before (the first repository), and the task page says the AI did not answer in time.
 */
export const REPO_SCOPE_HOLD_MS = 5 * 60 * 1000

/** Is the AI still deciding the item's repositories (within the hold)? */
export const reposDeciding = (at: Date | null, now: Date): boolean => !!at && now.getTime() - at.getTime() < REPO_SCOPE_HOLD_MS

/** SQL (work_items in scope): not waiting for the AI's repository decision. */
export const notDecidingRepos = (now: Date) =>
  sql`(${workItems.reposDecidingAt} is null or ${workItems.reposDecidingAt} <= ${new Date(now.getTime() - REPO_SCOPE_HOLD_MS).toISOString()}::timestamptz)`

export type RepoLinkRow = {
  repoId: string
  path: string
  webUrl: string
  defaultBranch: string | null
  role: string | null
  scope: RepoScope | null
  scopeReason: string | null
  scopeOrder: number | null
  scopeSource: 'ai' | 'person' | null
  scopeBy: string | null
  /** 1.79.0: the planned repositories it waits for (null: the ones before it; []: none). */
  scopeAfter: string[] | null
  /** 1.79.0: a PM let the work after it go on although it is not ready. */
  proceedAt: Date | null
  proceedBy: string | null
  proceedReason: string | null
  proceedMrId: string | null
  proceedHeadSha: string | null
  proceedHeads: Record<string, string | null> | null
}

/** The item's linked repositories in the order of work: by plan order (unordered last), then path. */
export async function itemRepoLinks(db: Conn, workItemId: string): Promise<RepoLinkRow[]> {
  const rows = await db
    .select({
      repoId: projectRepos.id,
      path: projectRepos.pathWithNamespace,
      webUrl: projectRepos.webUrl,
      defaultBranch: projectRepos.defaultBranch,
      role: projectRepos.role,
      scope: workItemRepos.scope,
      scopeReason: workItemRepos.scopeReason,
      scopeOrder: workItemRepos.scopeOrder,
      scopeSource: workItemRepos.scopeSource,
      scopeBy: workItemRepos.scopeBy,
      scopeAfter: workItemRepos.scopeAfter,
      proceedAt: workItemRepos.proceedAt,
      proceedBy: workItemRepos.proceedBy,
      proceedReason: workItemRepos.proceedReason,
    proceedMrId: workItemRepos.proceedMrId,
    proceedHeadSha: workItemRepos.proceedHeadSha,
    proceedHeads: workItemRepos.proceedHeads,
    })
    .from(workItemRepos)
    .innerJoin(projectRepos, eq(projectRepos.id, workItemRepos.repoId))
    .where(eq(workItemRepos.workItemId, workItemId))
    .orderBy(sql`${workItemRepos.scopeOrder} asc nulls last`, asc(projectRepos.pathWithNamespace), asc(projectRepos.id))
  return rows.map((r) => ({ ...r, scope: r.scope as RepoScope | null, scopeSource: r.scopeSource as 'ai' | 'person' | null }))
}

/** The live phase items of a phased item (not cancelled), for the merge requests its repositories got. */
async function livePhaseItems(db: Conn, workItemId: string): Promise<string[]> {
  const rows = await db
    .select({ childId: workItemPhases.childItemId })
    .from(workItemPhases)
    .where(and(eq(workItemPhases.workItemId, workItemId), ne(workItemPhases.state, 'cancelled')))
  return rows.map((r) => r.childId).filter((x): x is string => !!x)
}

/** Repositories (ids) with an open or merged merge request on the item or one of its live phase items. */
export async function reposWithMr(db: Conn, workItemId: string): Promise<Set<string>> {
  const ids = [workItemId, ...(await livePhaseItems(db, workItemId))]
  const rows = await db
    .select({ repoId: mergeRequests.repoId })
    .from(mergeRequests)
    .where(and(inArray(mergeRequests.workItemId, ids), inArray(mergeRequests.state, ['opened', 'merged'])))
  return new Set(rows.map((r) => r.repoId))
}

/**
 * A phase's "no change" for a repository, passed up to its work item's plan: only while no other part of the work item
 * (the item itself, another live phase) has an opened or merged merge request in it (re-review L4). Another phase's
 * work in the repository stands; this phase's word is its own.
 */
async function noChangeToParent(ctx: WorkCtx, item: Pick<WorkItemRow, 'parentId' | 'projectId'>, repoId: string, scope: Parameters<typeof setScope>[3]): Promise<void> {
  if (!item.parentId) return
  if ((await reposWithMr(ctx.tx, item.parentId)).has(repoId)) return
  await setScope(ctx, { id: item.parentId, projectId: item.projectId, parentId: null }, repoId, scope)
}

/** The planned set: the repositories planning (or a person) said this change needs, in the order of work. */
export function plannedRepos<T extends Pick<RepoLinkRow, 'scope'>>(links: T[]): T[] {
  return links.filter((l) => l.scope === 'change')
}

/** Does the item work across repositories (two or more in its planned set)? */
export function acrossRepos(links: Pick<RepoLinkRow, 'scope'>[]): boolean {
  return plannedRepos(links).length >= 2
}

/**
 * The planned repositories the item still needs work in, in order: without an open or merged merge request (on the
 * item or, for a phased item, on one of its live phases). Repositories outside the planned set never wait.
 */
export async function pendingRepos(db: Conn, workItemId: string): Promise<RepoLinkRow[]> {
  const links = await itemRepoLinks(db, workItemId)
  const planned = plannedRepos(links)
  if (!planned.length) return []
  const done = await reposWithMr(db, workItemId)
  return planned.filter((l) => !done.has(l.repoId))
}

/**
 * 1.80.0: a later round of the code work (a new code task after a send-back or a failed check) on an item across
 * repositories. Every planned repository already has its merge request, so `pendingRepos` is empty and a run used to
 * work the first one only. The round's repositories: the planned ones with an open merge request that existed before
 * the task began and that no run of this task has worked yet, in the plan's order. Each run of the round works the
 * next one (pushing to its merge request's branch, or changing nothing when the round's feedback does not concern it);
 * the next waits until the earlier ones are ready (`upstreamWait`). Not for phases (each phase is its own task).
 */
export async function roundRepos(db: Conn, item: Pick<WorkItemRow, 'id' | 'parentId'>, taskId: string | null | undefined): Promise<RepoLinkRow[]> {
  if (!taskId || item.parentId) return []
  const links = await itemRepoLinks(db, item.id)
  if (!acrossRepos(links)) return []
  const [task] = await db.select({ createdAt: tasks.createdAt }).from(tasks).where(eq(tasks.id, taskId))
  if (!task) return []
  const open = await db
    .select({ repoId: mergeRequests.repoId, createdAt: mergeRequests.createdAt })
    .from(mergeRequests)
    .where(and(eq(mergeRequests.workItemId, item.id), eq(mergeRequests.state, 'opened')))
  const earlier = new Set(open.filter((m) => m.createdAt < task.createdAt).map((m) => m.repoId))
  if (!earlier.size) return []
  // An attempt opened only for repositories added to the plan later works those, not the others again.
  const [reopened] = await db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.type, 'work_item.code_reopened_for_repos')))
    .limit(1)
  if (reopened) return []
  const worked = await workedInTask(db, taskId)
  return plannedRepos(links).filter((l) => earlier.has(l.repoId) && !worked.has(l.repoId) && !worked.has(l.path))
}

/** The repositories (ids, and paths for events before 1.80.0) a task's runs worked and were held for the next. */
async function workedInTask(db: Conn, taskId: string): Promise<Set<string>> {
  const rows = await db
    .select({ payload: events.payload })
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.type, 'code.repos_pending')))
  const out = new Set<string>()
  for (const r of rows) {
    const p = (r.payload ?? {}) as { workedRepoId?: unknown; worked?: unknown }
    if (typeof p.workedRepoId === 'string') out.add(p.workedRepoId)
    else if (typeof p.worked === 'string') out.add(p.worked)
  }
  return out
}

/** What the next run of the code task works: the repositories without a merge request, then the round's, in plan order. */
export async function nextRepos(db: Conn, item: Pick<WorkItemRow, 'id' | 'parentId'>, taskId: string | null | undefined): Promise<RepoLinkRow[]> {
  const pending = await pendingRepos(db, item.id)
  const round = await roundRepos(db, item, taskId)
  if (!round.length) return pending
  const ids = new Set([...pending, ...round].map((r) => r.repoId))
  return plannedRepos(await itemRepoLinks(db, item.id)).filter((l) => ids.has(l.repoId))
}

/**
 * The repositories a person's code submit waits for: the planned ones without a merge request, when two or more are
 * planned. With one (or none) planned, a person submits by hand as before (a person may work outside merge requests).
 */
export async function blockingRepos(db: Conn, workItemId: string): Promise<RepoLinkRow[]> {
  const links = await itemRepoLinks(db, workItemId)
  if (!acrossRepos(links)) return []
  return pendingRepos(db, workItemId)
}

/**
 * Does the item check its planned repositories (a run must open a merge request in its repository or say why not)?
 * An item across repositories does, and so does a phase of one: its single repository is its share of that plan.
 */
export async function checksRepos(db: Conn, item: Pick<WorkItemRow, 'parentId'>, links: Pick<RepoLinkRow, 'scope'>[]): Promise<boolean> {
  if (acrossRepos(links)) return true
  if (!item.parentId || !plannedRepos(links).length) return false
  return acrossRepos(await itemRepoLinks(db, item.parentId))
}

/** Records a repository's scope on the item (`by` null: the AI). The item is locked by the caller. */
export async function setScope(
  ctx: WorkCtx,
  item: Pick<WorkItemRow, 'id' | 'projectId' | 'parentId'>,
  repoId: string,
  v: { scope: RepoScope | null; reason: string | null; order?: number | null; by: string | null; via: 'plan' | 'runner' | 'person' | 'phase'; runId?: string },
): Promise<boolean> {
  const [row] = await ctx.tx
    .update(workItemRepos)
    .set({
      scope: v.scope,
      scopeReason: v.reason?.trim() ? v.reason.trim().slice(0, 2000) : null,
      ...(v.order !== undefined ? { scopeOrder: v.order } : {}),
      scopeSource: v.scope === null && !v.reason ? null : v.by ? 'person' : 'ai',
      scopeBy: v.by,
      scopeAt: new Date(),
    })
    .where(and(eq(workItemRepos.workItemId, item.id), eq(workItemRepos.repoId, repoId)))
    .returning({ repoId: workItemRepos.repoId })
  if (!row) return false
  const [repo] = await ctx.tx.select({ path: projectRepos.pathWithNamespace }).from(projectRepos).where(eq(projectRepos.id, repoId))
  await recordEvent(ctx, {
    type: 'work_item.repo_scope',
    projectId: item.projectId,
    workItemId: item.id,
    taskId: null,
    reason: v.reason?.trim() ? v.reason.trim().slice(0, 500) : null,
    payload: { repoId, path: repo?.path ?? null, scope: v.scope, via: v.via, ...(v.runId ? { runId: v.runId } : {}) },
  })
  return true
}

/** The code-change task keys of a step (none: the step changes no code). */
export function codeKeysOf(def: WorkflowTemplateDef, stepKey: string | null): string[] {
  return def.steps.find((s) => s.key === stepKey)?.tasks.filter((t) => t.capability === 'code-change').map((t) => t.key) ?? []
}

/** The active code-change task of the item's current step (the latest attempt), or null. */
export async function activeCodeTask(tx: Tx, item: WorkItemRow): Promise<typeof tasks.$inferSelect | null> {
  const def = await definitionOf(tx, item)
  const keys = codeKeysOf(def, item.currentStepKey)
  if (!keys.length) return null
  const [t] = await tx
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.workItemId, item.id),
        eq(tasks.stepKey, item.currentStepKey!),
        inArray(tasks.templateTaskKey, keys),
        isNull(tasks.supersededAt),
        inArray(tasks.state, [...ACTIVE_TASK_STATES]),
      ),
    )
    .orderBy(desc(tasks.attempt))
    .limit(1)
  return t ?? null
}

/** The merge requests of the item (open and merged), as the code task's result. */
export async function mrListText(db: Conn, workItemId: string): Promise<string> {
  const rows = await db
    .select({ path: projectRepos.pathWithNamespace, mrIid: mergeRequests.mrIid, url: mergeRequests.url, title: mergeRequests.title })
    .from(mergeRequests)
    .innerJoin(projectRepos, eq(projectRepos.id, mergeRequests.repoId))
    .where(and(eq(mergeRequests.workItemId, workItemId), inArray(mergeRequests.state, ['opened', 'merged'])))
    .orderBy(asc(projectRepos.pathWithNamespace), asc(mergeRequests.mrIid))
  return ['Merge requests:', ...rows.map((r) => `- ${r.path}!${r.mrIid} ${r.title}\n  ${r.url}`)].join('\n')
}

/** What the item says about repositories that need no change (for the code task's result). */
async function noChangeText(db: Conn, workItemId: string): Promise<string> {
  const links = await itemRepoLinks(db, workItemId)
  const none = links.filter((l) => l.scope === 'no_change')
  return none.length ? ['', 'No change needed:', ...none.map((l) => `- ${l.path}: ${l.scopeReason ?? ''}`)].join('\n') : ''
}

/**
 * Once no repository waits any more, a code task held for the others (its run's result kept it open, or the AI gave
 * up on a repository and a person then said it needs no change) is accepted with the merge requests. The item is
 * locked by the caller. True when it accepted one.
 */
export async function acceptWhenAllRepos(ctx: WorkCtx, item: WorkItemRow, reason: string): Promise<boolean> {
  if (item.state !== 'active') return false
  if ((await pendingRepos(ctx.tx, item.id)).length) return false
  const t = await activeCodeTask(ctx.tx, item)
  if (!t || (t.state !== 'open' && t.state !== 'in_progress') || t.assigneeId) return false
  // Only a task this rule held: its latest word is that repositories were waiting (or the AI stopped on one).
  const [held] = await ctx.tx
    .select({ type: events.type, reason: events.reason })
    .from(events)
    .where(and(eq(events.taskId, t.id), inArray(events.type, ['code.repos_pending', 'ai.failed', 'ai.retried'])))
    .orderBy(desc(events.seq))
    .limit(1)
  const waiting = held && (held.type === 'code.repos_pending' || (held.type === 'ai.failed' && (held.reason === 'repo_untouched' || held.reason === 'runner_upgrade_needed')))
  if (!waiting) return false
  const [mr] = await ctx.tx
    .select({ id: mergeRequests.id })
    .from(mergeRequests)
    .where(and(eq(mergeRequests.workItemId, item.id), inArray(mergeRequests.state, ['opened', 'merged'])))
    .limit(1)
  if (!mr) return false
  return acceptTaskAsSystem(
    ctx,
    t.id,
    { text: `${await mrListText(ctx.tx, item.id)}${await noChangeText(ctx.tx, item.id)}`, attachmentIds: [] },
    { reason, payload: {} },
  )
}

/** May `me` decide a repository's scope on the item (PM, SA, DEV, stream lead or admin)? */
async function mayScope(db: Conn, me: Me, item: { projectId: string; streamId: string | null }): Promise<boolean> {
  if (!me.isStaff) return false
  if (await isPmOrLead(db, me, item)) return true
  const roles = (await memberRoles(db, item.projectId, me.id)) ?? []
  return roles.includes('SA') || roles.includes('DEV')
}

/** What a person's scope decision changed in the planned set (for the phase re-plan, `replanForRepos`). */
export type ScopeChange = { itemId: string; repoId: string; path: string; added: boolean } | null

/**
 * Has the item gone past its last code step (its current step comes after every step with a code-change task)? Adding
 * a repository then would never be worked: the item must be sent back to the code step first. At the code step itself
 * (also when it came back to it, sent back from a later step, and also when its code task of this round is already
 * accepted) a repository may be added: `reopenCodeForRepos` gives the code task another attempt for it.
 */
export async function codeStepPassed(tx: Tx, item: WorkItemRow): Promise<boolean> {
  const def = await definitionOf(tx, item)
  return stepAfterCode(def, item.currentStepKey)
}

/** Is `stepKey` after the workflow's last code step (none at or after it)? False before or at a code step, or with none. */
export function stepAfterCode(def: WorkflowTemplateDef, stepKey: string | null): boolean {
  const cur = def.steps.findIndex((s) => s.key === stepKey)
  const code = def.steps.flatMap((s, i) => (s.tasks.some((t) => t.capability === 'code-change') ? [i] : []))
  if (!code.length || cur < 0) return false
  return !code.some((i) => i >= cur)
}

/**
 * Repositories with an opened or merged merge request on the item that nobody planned (scope null) go into the plan:
 * the work there happened (a run before the plan existed), so the plan says so instead of "not in the plan". Called
 * when a repository is added to the plan or the AI plans it. The item is locked by the caller.
 */
export async function planReposWithMr(ctx: WorkCtx, item: Pick<WorkItemRow, 'id' | 'projectId' | 'parentId'>): Promise<void> {
  const links = await itemRepoLinks(ctx.tx, item.id)
  const done = await reposWithMr(ctx.tx, item.id)
  const order = Math.max(0, ...links.map((l) => l.scopeOrder ?? 0))
  let n = 0
  for (const l of links) {
    if (l.scope !== null || !done.has(l.repoId)) continue
    await setScope(ctx, item, l.repoId, { scope: 'change', reason: 'มี merge request ของงานนี้แล้ว / This work item already has a merge request here', order: order + ++n, by: null, via: 'plan' })
  }
}

/**
 * A repository was put in the plan while the item is at its code step and the code task of this round is already
 * accepted (a run worked another repository before the plan existed, or the AI's answer came after that run): nothing
 * would ever work the new repository, so the code task gets another attempt for the planned repositories still
 * without a merge request (`work_item.code_reopened_for_repos`). What reviewed or built on the accepted attempt in the
 * step (its code review) is done again after it: open ones are rejected with the note, accepted ones superseded. A code
 * task still open or running needs nothing: its run works the pending repositories (`holdForRepos`). The item is
 * locked by the caller. True when it opened an attempt.
 */
export async function reopenCodeForRepos(ctx: WorkCtx, item: WorkItemRow, why: 'person' | 'plan'): Promise<boolean> {
  const { tx } = ctx
  if (item.state !== 'active') return false
  const def = await definitionOf(tx, item)
  const step = def.steps.find((s) => s.key === item.currentStepKey)
  const code = step?.tasks.find((t) => t.capability === 'code-change')
  if (!step || !code) return false
  const pending = await pendingRepos(tx, item.id)
  if (!pending.length) return false
  const rows = await tx.select().from(tasks).where(and(eq(tasks.workItemId, item.id), eq(tasks.stepKey, step.key), isNull(tasks.supersededAt)))
  const latestOf = (key: string) => rows.filter((r) => r.templateTaskKey === key).sort((a, b) => b.attempt - a.attempt)[0]
  const latest = latestOf(code.key)
  if (!latest || latest.state !== 'accepted') return false
  // Everything in the step that builds on the code task, directly or not.
  const after = new Set<string>()
  for (let grew = true; grew; ) {
    grew = false
    for (const t of step.tasks) {
      if (after.has(t.key) || !t.dependsOn.some((d) => d === code.key || after.has(d))) continue
      after.add(t.key)
      grew = true
    }
  }
  const paths = pending.map((p) => p.path)
  const feedback = [
    `Repositories added to this work item's plan still have no merge request: ${paths.join(', ')}.`,
    'Work them now, on top of what the earlier runs did in the other repositories (see "Upstream"). A repository that really needs no change: say why with a line "YODA-NO-CHANGE: <reason>".',
    `ยังไม่มี merge request ใน repository ที่อยู่ในแผน: ${paths.join(', ')} ทำส่วนนี้ต่อจากงานใน repository อื่น`,
  ].join('\n')
  const base = { projectId: item.projectId, workItemId: item.id }
  for (const key of after) {
    const r = latestOf(key)
    if (!r) continue
    if ((ACTIVE_TASK_STATES as readonly string[]).includes(r.state)) {
      // As a send-back does: closed, with nothing written as the reviewer's (security review L1); the event says why.
      await tx.update(tasks).set({ state: 'rejected', updatedAt: sql`now()` }).where(eq(tasks.id, r.id))
      await dropTaskDrafts(tx, [r.id])
      await recordEvent(ctx, { type: 'task.rejected', ...base, taskId: r.id, reason: 'repos_added', payload: { via: 'repos_added' } })
    } else if (r.state === 'accepted') {
      await tx.update(tasks).set({ supersededAt: sql`now()` }).where(eq(tasks.id, r.id))
    }
  }
  // A proposal to move on is stale now (security review L6).
  await supersedePending(ctx, item.id, 'step_advance')
  const [last] = await tx
    .select({ attempt: tasks.attempt })
    .from(tasks)
    .where(and(eq(tasks.workItemId, item.id), eq(tasks.templateTaskKey, code.key)))
    .orderBy(desc(tasks.attempt))
    .limit(1)
  const taskId = await createTaskAttempt(ctx, {
    workItemId: item.id,
    projectId: item.projectId,
    stepKey: step.key,
    task: code,
    attempt: (last?.attempt ?? latest.attempt) + 1,
    feedback,
    assigneeHint: latest.assigneeId,
    executor: (latest.executor as 'ai' | 'human') ?? 'ai',
  })
  await recordEvent(ctx, { type: 'work_item.code_reopened_for_repos', ...base, taskId, reason: why, payload: { repos: paths, previousTaskId: latest.id } })
  return true
}

/**
 * PUT /work-items/:id/repos/:repoId/scope: a person says whether the change needs the repository (`no_change` with
 * the reason; null takes it out of the plan). A repository with a merge request stays in it. On a phase item the
 * decision is the phase's own, and its "no change" is the work item's too (as a runner's is). When no repository waits
 * any more, a code task held for them is accepted. Returns what changed in the planned set of a top-level item.
 */
export async function putRepoScope(ctx: WorkCtx, me: Me, itemId: string, repoId: string, input: RepoScopeInput): Promise<ScopeChange> {
  const item = await lockItem(ctx.tx, itemId)
  if (!(await canSeeProject(ctx.tx, me, item.projectId))) throw notFound()
  if (!(await mayScope(ctx.tx, me, item))) throw forbidden()
  if (item.state !== 'active') throw invalidState()
  const links = await itemRepoLinks(ctx.tx, item.id)
  const link = links.find((l) => l.repoId === repoId)
  if (!link) throw notFound()
  const done = await reposWithMr(ctx.tx, item.id)
  if (input.scope !== 'change' && done.has(repoId)) throw new HttpError(409, { error: 'invalid_state', reason: 'repo_has_mr' })
  const wasPlanned = link.scope === 'change'
  const nowPlanned = input.scope === 'change'
  // A repository added once the code is done would never be worked (security review M1).
  if (nowPlanned && !wasPlanned && (await codeStepPassed(ctx.tx, item))) throw new HttpError(409, { error: 'invalid_state', reason: 'code_step_passed' })
  await setScope(ctx, item, repoId, { scope: input.scope, reason: input.reason || null, by: me.id, via: 'person' })
  // 1.79.0: what it waits for (other linked repositories only), or back to the order's default (null).
  if (input.after !== undefined) {
    const after = input.after === null ? null : [...new Set(input.after)]
    if (after && after.some((a) => a === repoId || !links.some((l) => l.repoId === a))) throw new HttpError(400, { error: 'invalid_state', reason: 'unknown_after' })
    await ctx.tx.update(workItemRepos).set({ scopeAfter: after }).where(and(eq(workItemRepos.workItemId, item.id), eq(workItemRepos.repoId, repoId)))
  }
  // An order that waits in a circle would never start (security review L5), whatever made it one: this `after`, or a
  // repository joining the plan that another's `after` (set while it was out) names (re-review L4). The whole change
  // is refused (the transaction rolls back).
  if (dependencyCycle(await itemRepoLinks(ctx.tx, item.id))) throw new HttpError(400, { error: 'invalid_state', reason: 'after_cycle' })
  // Out of the plan: nothing waits for it, so a PM's "go on" for it ends too.
  if (!nowPlanned && link.proceedAt) {
    await ctx.tx.update(workItemRepos).set({ proceedAt: null, proceedBy: null, proceedReason: null, proceedMrId: null, proceedHeadSha: null, proceedHeads: null }).where(and(eq(workItemRepos.workItemId, item.id), eq(workItemRepos.repoId, repoId)))
  }
  // A person decided: runners no longer wait for the AI's word on the repositories.
  if (item.reposDecidingAt) await ctx.tx.update(workItems).set({ reposDecidingAt: null }).where(eq(workItems.id, item.id))
  if (nowPlanned && !wasPlanned) {
    // 1.70.0: the repositories already worked before there was a plan are in it too, and a code task this round
    // already finished works the added one (instead of the add being refused at the code step).
    await planReposWithMr(ctx, item)
    await reopenCodeForRepos(ctx, item, 'person')
  }
  if (item.parentId && input.scope === 'no_change') {
    // The work item's plan learns it too (security review M2), as from a runner (no lock on the parent: one row).
    await noChangeToParent(ctx, item, repoId, { scope: 'no_change', reason: input.reason || null, by: me.id, via: 'phase' })
  }
  if (!nowPlanned) await acceptWhenAllRepos(ctx, item, 'repos_complete')
  // A phased item: the step may be done now (or need a phase for the repository).
  ctx.jobs.push({ name: 'phase-sync', id: item.parentId ?? item.id })
  return !item.parentId && wasPlanned !== nowPlanned ? { itemId: item.id, repoId, path: link.path, added: nowPlanned } : null
}

/** Did an older runner stop on the item's current code task (its latest word is `runner_upgrade_needed`)? */
async function upgradeNeededOn(db: Db, item: WorkItemRow): Promise<boolean> {
  const code = await db.transaction((tx) => activeCodeTask(tx, item))
  if (!code || code.state === 'accepted') return false
  const [last] = await db
    .select({ type: events.type, reason: events.reason })
    .from(events)
    .where(and(eq(events.taskId, code.id), inArray(events.type, ['ai.failed', 'ai.retried', 'task.accepted'])))
    .orderBy(desc(events.seq))
    .limit(1)
  return !!last && last.type === 'ai.failed' && last.reason === 'runner_upgrade_needed'
}

/** GET /work-items/:id/repos: each repository's part of the work (staff who see the project). */
export async function getItemRepos(db: Db, me: Me, itemId: string): Promise<WorkItemReposView> {
  if (!me.isStaff) throw forbidden()
  const [item] = await db.select().from(workItems).where(eq(workItems.id, itemId))
  if (!item || !(await canSeeProject(db, me, item.projectId))) throw notFound()
  const links = await itemRepoLinks(db, item.id)
  const phaseRows = await db.select().from(workItemPhases).where(eq(workItemPhases.workItemId, item.id)).orderBy(asc(workItemPhases.position))
  const live = phaseRows.filter((p) => p.state !== 'cancelled')
  const number = new Map(live.map((p, i) => [p.id, i + 1]))
  const childOf = new Map(phaseRows.filter((p) => p.childItemId && p.state !== 'cancelled').map((p) => [p.childItemId!, p]))
  const ids = [item.id, ...childOf.keys()]
  const mrs = await db.select().from(mergeRequests).where(inArray(mergeRequests.workItemId, ids)).orderBy(asc(mergeRequests.createdAt), asc(mergeRequests.id))
  const deciders = [...new Set(links.map((l) => l.scopeBy).filter((x): x is string => !!x))]
  const names = new Map(
    deciders.length ? (await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, deciders))).map((p) => [p.id, p.name]) : [],
  )
  const across = acrossRepos(links)
  const now = new Date()
  // 1.79.0: readiness of each planned repository for the ones after it, and what the next one waits for.
  const readiness = across ? await readinessByRepo(db, item.id, now) : new Map()
  const deciders2 = [...new Set(links.map((l) => l.proceedBy).filter((x): x is string => !!x && !names.has(x)))]
  if (deciders2.length) for (const p of await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, deciders2))) names.set(p.id, p.name)
  const repos = links.map((l) => {
    const mine = mrs.filter((m) => m.repoId === l.repoId && m.state !== 'closed')
    const allMine = mrs.filter((m) => m.repoId === l.repoId)
    let status: RepoWorkStatus
    if (mine.some((m) => m.state === 'opened')) status = 'in_review'
    else if (mine.some((m) => m.state === 'merged')) status = 'merged'
    else if (l.scope === 'no_change') status = 'no_change'
    else if (l.scope === 'change' || links.length === 1) status = 'pending'
    else status = 'undecided'
    return {
      repoId: l.repoId,
      path: l.path,
      webUrl: l.webUrl,
      role: l.role,
      scope: l.scope,
      reason: l.scopeReason,
      order: l.scopeOrder,
      decidedBy: l.scopeSource ? { kind: l.scopeSource, name: l.scopeBy ? (names.get(l.scopeBy) ?? null) : null } : null,
      status,
      after: l.scopeAfter,
      readiness: across && l.scope === 'change' ? (readiness.get(l.repoId)?.readiness ?? 'no_mr') : null,
      proceeded: l.proceedAt
        ? {
            by: l.proceedBy ? (names.get(l.proceedBy) ?? null) : null,
            at: l.proceedAt.toISOString(),
            reason: l.proceedReason ?? '',
            // The merge request changed since (a new push, another merge request): it no longer holds.
            expired: !proceedHolds(l, readiness.get(l.repoId)?.open ?? []),
          }
        : null,
      phases: live
        .filter((p) => p.repoIds.includes(l.repoId) || (!p.repoIds.length && links.length === 1))
        .map((p) => ({ number: number.get(p.id)!, title: p.title, state: p.state })),
      mrs: allMine.map((m) => {
        const p = m.workItemId && m.workItemId !== item.id ? childOf.get(m.workItemId) : undefined
        return {
          id: m.id,
          mrIid: m.mrIid,
          url: m.url,
          state: m.state as 'opened',
          pipeline: m.pipeline as 'none',
          pipelineKnown: pipelineKnown(m),
          draft: m.draft,
          sourceBranch: m.sourceBranch,
          phaseNumber: p ? (number.get(p.id) ?? null) : null,
        }
      }),
    }
  })
  const pending = across ? repos.filter((r) => r.scope === 'change' && r.status === 'pending').length : 0
  const canEdit = item.state === 'active' && (await mayScope(db, me, item))
  // An older runner stopped on this item or one of its phases (security review L6): the PM must upgrade it.
  let runnerUpgrade = false
  for (const id of ids) {
    const [row] = id === item.id ? [item] : await db.select().from(workItems).where(eq(workItems.id, id))
    if (row && row.state === 'active' && (await upgradeNeededOn(db, row))) {
      runnerUpgrade = true
      break
    }
  }
  // The AI's repository decision for an item without phases: under way (runners wait), too slow, or none.
  let decision: { state: 'deciding' | 'timed_out' | 'failed'; since: string | null; reason?: string | null } | null = null
  if (item.reposDecidingAt) decision = { state: reposDeciding(item.reposDecidingAt, new Date()) ? 'deciding' : 'timed_out', since: item.reposDecidingAt.toISOString() }
  else if (!plannedRepos(links).length && links.length >= 2) {
    const [ev] = await db
      .select({ type: events.type, at: events.createdAt, reason: events.reason })
      .from(events)
      .where(and(eq(events.workItemId, item.id), inArray(events.type, ['work_item.repos_planned', 'work_item.repos_plan_failed'])))
      .orderBy(desc(events.seq))
      .limit(1)
    if (ev?.type === 'work_item.repos_plan_failed') decision = { state: 'failed', since: ev.at.toISOString(), reason: ['no_ai', 'failed', 'none', 'late'].includes(ev.reason ?? '') ? ev.reason : null }
  }
  // 1.70.0: where the plan stands when nothing is planned, so the card says what really happens next.
  const def = await db.transaction((tx) => definitionOf(tx, item))
  const passed = item.state === 'active' ? stepAfterCode(def, item.currentStepKey) : true
  let unplanned: 'before_code' | 'code_ran' | 'past_code' | 'no_ai' | null = null
  if (!plannedRepos(links).length && links.length >= 2) {
    const [proj] = await db.select({ noAi: projects.noAi }).from(projects).where(eq(projects.id, item.projectId))
    const codeKeys = def.steps.flatMap((s) => s.tasks.filter((t) => t.capability === 'code-change').map((t) => t.key))
    // Code ran: a code task was accepted or a runner started on one (a task only created has not run).
    const [ran] = codeKeys.length
      ? await db
          .select({ id: tasks.id })
          .from(tasks)
          .where(
            and(
              eq(tasks.workItemId, item.id),
              inArray(tasks.templateTaskKey, codeKeys),
              sql`(${tasks.state} = 'accepted' or exists (select 1 from ${agentRuns} r where r.task_id = ${tasks.id}))`,
            ),
          )
          .limit(1)
      : []
    if (passed) unplanned = 'past_code'
    else if (proj?.noAi) unplanned = 'no_ai'
    else if (ran || mrs.some((m) => m.state !== 'closed')) unplanned = 'code_ran'
    else unplanned = 'before_code'
  }
  const waiting = item.state === 'active' ? await upstreamWait(db, item, now) : null
  const canProceed = item.state === 'active' && across && (await isPmOrLead(db, me, item))
  // Merge requests the coordinator stopped fixing by itself (a person decides), while still open.
  const asked = await db
    .select({ payload: events.payload, reason: events.reason })
    .from(events)
    .where(and(eq(events.workItemId, item.id), eq(events.type, 'code.mr_needs_person')))
  const fixesExhausted = asked
    .filter((a) => a.reason === 'fixes_exhausted')
    .map((a) => a.payload as { mergeRequestId?: string; attempts?: number })
    .flatMap((p) => {
      const m = mrs.find((x) => x.id === p.mergeRequestId && x.state === 'opened' && x.pipeline === 'failed')
      const path = m ? links.find((l) => l.repoId === m.repoId)?.path : undefined
      return m && path ? [{ mrId: m.id, path, mrIid: m.mrIid, attempts: p.attempts ?? 0 }] : []
    })
  return WorkItemReposView.parse({ repos, canEdit, canAdd: canEdit && !passed, pending, planned: plannedRepos(links).length, runnerUpgrade, decision, unplanned, waiting, canProceed, fixesExhausted })
}

// --- Upstream: what a run builds on -----------------------------------------------------------------------------

export type UpstreamRepo = {
  repoId: string
  path: string
  webUrl: string
  defaultBranch: string | null
  host: string | null
  connection: string | null
  /** The branch to read it at: the earlier work's merge request branch while open, the default branch once merged. */
  ref: string
  state: 'opened' | 'merged'
  mrUrl: string
  /** Where it comes from: an earlier phase (number and title) or an earlier run of this item. */
  from: string
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host.toLowerCase()
  } catch {
    return null
  }
}

/** The phases a phase depends on, directly or through others (live ones only). */
function dependencyClosure(p: typeof workItemPhases.$inferSelect, all: (typeof workItemPhases.$inferSelect)[]): (typeof workItemPhases.$inferSelect)[] {
  const byId = new Map(all.map((x) => [x.id, x]))
  const out = new Map<string, typeof workItemPhases.$inferSelect>()
  const stack = [...p.dependsOn]
  while (stack.length) {
    const id = stack.pop()!
    const d = byId.get(id)
    if (!d || out.has(id) || d.state === 'cancelled') continue
    out.set(id, d)
    stack.push(...d.dependsOn)
  }
  return [...out.values()].sort((a, b) => a.position - b.position)
}

/**
 * What a run of the item builds on in other repositories: for a phase, the merge requests of the phases it depends on
 * (directly or not) in repositories other than its own; for an item across repositories, its own merge requests in
 * repositories other than `working` (the one this run works). Read at the merge request's branch while it is open,
 * at the default branch once merged.
 */
export async function upstreamFor(db: Conn, item: { id: string; parentId: string | null }, working: string | null): Promise<UpstreamRepo[]> {
  const own = new Set((await db.select({ repoId: workItemRepos.repoId }).from(workItemRepos).where(eq(workItemRepos.workItemId, item.id))).map((r) => r.repoId))
  const sources: { workItemId: string; from: string }[] = []
  if (item.parentId) {
    const all = await db.select().from(workItemPhases).where(eq(workItemPhases.workItemId, item.parentId)).orderBy(asc(workItemPhases.position))
    const p = all.find((x) => x.childItemId === item.id)
    if (!p) return []
    const live = all.filter((x) => x.state !== 'cancelled')
    for (const d of dependencyClosure(p, all)) if (d.childItemId) sources.push({ workItemId: d.childItemId, from: `phase ${live.indexOf(d) + 1}: ${d.title}` })
  } else {
    sources.push({ workItemId: item.id, from: 'an earlier run of this work item' })
  }
  if (!sources.length) return []
  const rows = await db
    .select({ mr: mergeRequests, repo: projectRepos, connection: codeHostConnections.slug })
    .from(mergeRequests)
    .innerJoin(projectRepos, eq(projectRepos.id, mergeRequests.repoId))
    .leftJoin(codeHostConnections, eq(codeHostConnections.id, projectRepos.connectionId))
    .where(and(inArray(mergeRequests.workItemId, sources.map((s) => s.workItemId)), inArray(mergeRequests.state, ['opened', 'merged'])))
    .orderBy(desc(mergeRequests.createdAt))
  const out = new Map<string, UpstreamRepo>()
  for (const r of rows) {
    // A phase's own repository starts from its base already (stacked or after the merge); this run's repo too.
    if (r.repo.id === working || (item.parentId && own.has(r.repo.id))) continue
    if (out.has(r.repo.id)) continue
    const merged = r.mr.state === 'merged'
    const ref = merged ? (r.mr.targetBranch ?? r.repo.defaultBranch) : r.mr.sourceBranch
    if (!ref) continue
    out.set(r.repo.id, {
      repoId: r.repo.id,
      path: r.repo.pathWithNamespace,
      webUrl: r.repo.webUrl,
      defaultBranch: r.repo.defaultBranch,
      host: hostOf(r.repo.webUrl),
      connection: r.connection ?? null,
      ref,
      state: merged ? 'merged' : 'opened',
      mrUrl: r.mr.url,
      from: sources.find((s) => s.workItemId === r.mr.workItemId)?.from ?? '',
    })
  }
  return [...out.values()].sort((a, b) => a.path.localeCompare(b.path))
}

// --- The runner's result on an item across repositories ---------------------------------------------------------

/**
 * A runner's result on the (locked) item's code task, before it is accepted. `go`: accept it (no repository waits, or
 * the item works one repository). `held`: this run did its repository, others still wait: the task stays open for the
 * next run, which works the next one (`code.repos_pending`). `needs_person`: the run changed nothing in a repository
 * the work needs and did not say why: the AI gives up on it (`ai.failed`, reason `repo_untouched`), a person decides
 * (says it needs no change, or sends it to the AI again). A run that says why (`YODA-NO-CHANGE: …`) marks its
 * repository `no_change` with that reason, shown on the task page.
 */
export async function holdForRepos(
  ctx: WorkCtx,
  item: WorkItemRow,
  task: { id: string; projectId: string; workItemId: string },
  run: { id: string },
  input: { text: string; repoId?: string | null },
): Promise<'go' | 'held' | 'needs_person'> {
  const { tx } = ctx
  const links = await itemRepoLinks(tx, item.id)
  if (!(await checksRepos(tx, item, links))) return 'go'
  let pending = await pendingRepos(tx, item.id)
  // 1.80.0: a later round visits the repositories that already have their merge request too, one run each.
  const round = await roundRepos(tx, item, task.id)
  if (!pending.length && !round.length) return 'go'
  const upNext = [...pending, ...round]
  // The repository the run worked: as the runner reports it, else the first waiting one (what runCode gave it).
  const worked = (input.repoId && links.find((l) => l.repoId === input.repoId)) || upNext.find((p) => p.defaultBranch) || upNext[0]!
  const base = { projectId: task.projectId, workItemId: task.workItemId, taskId: task.id }
  const rest = () => round.filter((r) => r.repoId !== worked.repoId && !pending.some((p) => p.repoId === r.repoId))
  if (round.some((r) => r.repoId === worked.repoId) && !pending.some((p) => p.repoId === worked.repoId)) {
    // The round's run on a repository with its merge request: pushed to it, or changed nothing (its feedback was not
    // about this one). Either way it is done for this round.
    if (!pending.length && !rest().length) return 'go'
  } else if (pending.some((p) => p.repoId === worked.repoId)) {
    const reason = noChangeReasonOf(input.text)
    if (!reason) {
      await tx.update(tasks).set({ state: 'open', updatedAt: sql`now()` }).where(eq(tasks.id, task.id))
      await recordEvent(ctx, {
        ...base,
        type: 'ai.failed',
        reason: 'repo_untouched',
        actorKind: 'system',
        payload: { runId: run.id, repoId: worked.repoId, path: worked.path, text: input.text.slice(0, 20000) },
      })
      return 'needs_person'
    }
    await setScope(ctx, item, worked.repoId, { scope: 'no_change', reason, by: null, via: 'runner', runId: run.id })
    // A phase's repository: the work item's plan learns it too.
    if (item.parentId) await noChangeToParent(ctx, item, worked.repoId, { scope: 'no_change', reason, by: null, via: 'phase', runId: run.id })
    pending = await pendingRepos(tx, item.id)
    if (!pending.length && !rest().length) return 'go'
  } else if (input.repoId && (await fixFocusOf(tx, task.id))?.repoId === input.repoId) {
    // 1.79.0: the run fixed an earlier repository's merge request (its pipeline failed): the fix is pushed to that
    // merge request's branch; the task stays held for the repositories still waiting (below).
  } else if (input.repoId) {
    // The run worked a repository that no longer waits and got no new merge request from it (an imported branch's
    // repository again, or a fallback past a planned repository with no default branch). Sending the task again
    // would work the same repository forever (security review B1): a person takes it from here.
    const [started] = await tx.select({ at: agentRuns.startedAt }).from(agentRuns).where(eq(agentRuns.id, run.id))
    const [fresh] = started
      ? await tx
          .select({ id: mergeRequests.id })
          .from(mergeRequests)
          .where(and(eq(mergeRequests.workItemId, item.id), eq(mergeRequests.repoId, worked.repoId), inArray(mergeRequests.state, ['opened', 'merged']), gte(mergeRequests.createdAt, started.at)))
          .limit(1)
      : []
    if (!fresh) {
      await tx.update(tasks).set({ state: 'open', updatedAt: sql`now()` }).where(eq(tasks.id, task.id))
      await recordEvent(ctx, {
        ...base,
        type: 'ai.failed',
        reason: 'repo_not_pending',
        actorKind: 'system',
        payload: { runId: run.id, repoId: worked.repoId, path: worked.path, pending: pending.map((p) => p.path), text: input.text.slice(0, 4000) },
      })
      return 'needs_person'
    }
  }
  await tx.update(tasks).set({ state: 'open', updatedAt: sql`now()` }).where(eq(tasks.id, task.id))
  await recordEvent(ctx, {
    ...base,
    type: 'code.repos_pending',
    actorKind: 'system',
    payload: { runId: run.id, worked: worked.path, workedRepoId: worked.repoId, pending: [...pending, ...rest()].map((p) => p.path), text: input.text.slice(0, 4000) },
  })
  // 1.79.0: the next repository starts only once the ones it waits for are ready. Their health (conflicts) is read
  // again now, and the wait is recorded so the task page says why nothing runs (docs/design/repo-order-and-mr-watch.md).
  const open = await tx
    .select({ id: mergeRequests.id })
    .from(mergeRequests)
    .where(and(eq(mergeRequests.workItemId, item.id), eq(mergeRequests.state, 'opened')))
  for (const m of open) if (!ctx.jobs.some((j) => j.name === 'code-mr-health' && j.id === m.id)) ctx.jobs.push({ name: 'code-mr-health', id: m.id })
  const wait = await upstreamWait(tx, item, new Date(), { codeTaskId: task.id })
  if (wait) await noteUpstreamWait(ctx, item, wait)
  return 'held'
}

/**
 * A runner older than 1.67.0 worked one repository of an item across repositories: it always works the first one, so
 * sending it again would never reach the others. The AI gives up on the task (`ai.failed`, reason
 * `runner_upgrade_needed`) and the project's PMs are told that the runner must be upgraded (or a person does the
 * rest); the task page shows it too. The item is locked by the caller.
 */
export async function runnerUpgradeNeeded(
  ctx: WorkCtx,
  item: WorkItemRow,
  task: { id: string; projectId: string; workItemId: string },
  run: { id: string },
  runner: { id: string; name: string; version: string | null },
): Promise<void> {
  const pending = (await pendingRepos(ctx.tx, item.id)).map((p) => p.path)
  await ctx.tx.update(tasks).set({ state: 'open', updatedAt: sql`now()` }).where(eq(tasks.id, task.id))
  await recordEvent(ctx, {
    projectId: task.projectId,
    workItemId: task.workItemId,
    taskId: task.id,
    type: 'ai.failed',
    reason: 'runner_upgrade_needed',
    actorKind: 'system',
    payload: { runId: run.id, runner: runner.name, version: runner.version, pending },
  })
  const pms = await ctx.tx
    .select({ id: projectMembers.personId })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, item.projectId), sql`(${projectMembers.roles} && ARRAY['PM']::text[])`))
  for (const personId of [...new Set(pms.map((r) => r.id))].sort()) {
    await notify(ctx, {
      personId,
      kind: 'work_item_stuck',
      title: `อัปเกรด runner ${runner.name} เพื่อทำงานหลาย repository · ${item.title}`.slice(0, 200),
      body: `runner ${runner.name} (รุ่น ${runner.version ?? 'ไม่ทราบ'}) ทำงานได้ทีละ repository แรกเท่านั้น งานนี้ยังรอ ${pending.join(', ')} อัปเกรด runner เป็น 1.67.0 ขึ้นไปแล้วส่งให้ AI ทำต่อ หรือให้คนทำส่วนที่เหลือ`,
      link: `/work-items/${item.id}`,
      dedupeKey: `runner-upgrade:${item.id}:${runner.id}`,
    })
  }
}
