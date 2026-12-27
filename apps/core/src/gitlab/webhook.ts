import type { MergeRequestState, PipelineStatus } from '@yoda/shared'
import { RESOLVE_BRANCH } from '@yoda/shared'
import { timingSafeEqual } from 'node:crypto'
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { markSourcesChanged, pushedFiles } from '../knowledge/due.js'
import { RELATIONS_SCAN_DEBOUNCE_SECONDS, touchesRelationFiles } from '../relations/detect.js'
import { infraMrMerged, infraPipelineResult } from '../infra/changes.js'
import { markInfraSourcesChanged } from '../infra/collect.js'
import type { Tx } from '../db/client.js'
import { codeHostConnections, events, gitlabDeliveries, gitlabSettings, knowledgeEntries, mergeRequests, projectRepos, tasks, workItemRepos, workItems } from '../db/schema.js'
import { createEntry } from '../knowledge/service.js'
import { PORTAL_NOTE_MARKER, stripCommentMarkers } from './issue-section.js'
import { recordReviewComment } from '../work/review-comments.js'
import { notify } from '../notifications/service.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { templateById } from '../workflow/seed.js'
import { upsertDeployment } from './environments.js'
import { queueSweepForRepos } from '../test-env/service.js'
import { inScope, type RepoScope } from '../code-hosts/connections.js'
import { PIPELINE_STATES, type HostChangeRequest } from '../code-hosts/host.js'
import { queueHealth, queueTargetHealth } from '../streams/health.js'
import { afterMrChange } from '../work/repo-order.js'

export type WebhookResult = { ok: true; duplicate?: true; ignored?: true }

const OK: WebhookResult = { ok: true }
const IGNORED: WebhookResult = { ok: true, ignored: true }
const DUPLICATE: WebhookResult = { ok: true, duplicate: true }

const NOTE_EXCERPT = 500
const NOTE_BODY = 4_000
const MAX_SCAN = 100_000

/** Constant-time compare of `X-Gitlab-Token` with the configured secret; no secret configured → never matches. */
export function tokenMatches(secret: string | undefined, given: unknown): boolean {
  if (!secret || typeof given !== 'string') return false
  const a = Buffer.from(secret, 'utf8')
  const b = Buffer.from(given, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/** Work items are referenced from branch names by the first 8 hex digits of their id: `yoda/<shortId>-…`. */
export const workItemShortId = (id: string) => id.slice(0, 8).toLowerCase()

const KEYWORD = /\b(?:clos(?:e|es|ed|ing)|fix(?:es|ed|ing)?|resolv(?:e|es|ed|ing))\b:?\s*/giu
const REF = /([\w.-]+(?:\/[\w.-]+)+)?#(\d+)\b/uy
const SEP = /(?:\s*,\s*(?:and\s+)?|\s+and\s+|\s*&\s*)/iuy

/**
 * Issue iids an MR description closes in its own project: `Closes #12`, `fixes #3, #4 and #5`,
 * `resolves group/proj#9` (only when `group/proj` is this project). Mentions without a keyword don't count.
 */
export function closingRefs(description: string, projectPath: string): number[] {
  const text = description.slice(0, MAX_SCAN)
  const path = projectPath.toLowerCase()
  const out: number[] = []
  for (const m of text.matchAll(KEYWORD)) {
    let pos = m.index + m[0].length
    for (;;) {
      REF.lastIndex = pos
      const r = REF.exec(text)
      if (!r) break
      const iid = Number(r[2])
      if ((!r[1] || r[1].toLowerCase() === path) && Number.isSafeInteger(iid) && !out.includes(iid)) out.push(iid)
      pos = REF.lastIndex
      SEP.lastIndex = pos
      if (!SEP.exec(text)) break
      pos = SEP.lastIndex
    }
  }
  return out
}

/** Untrusted text from GitLab: HTML comment markers (which could fake the portal's issue markers) are removed. */
export function sanitizeNote(text: string): string {
  return stripCommentMarkers(text).trim()
}

function clip(text: string, max: number): string {
  const chars = Array.from(text)
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`
}

const Project = z.object({ id: z.number().int() })
const httpUrl = z.string().url().refine((u) => /^https?:\/\//i.test(u))

const MrHook = z.object({
  object_kind: z.literal('merge_request'),
  project: Project,
  /** Who triggered the event: on `open` that is the author. */
  user: z.object({ username: z.string().max(255) }).nullish(),
  object_attributes: z.object({
    action: z.string().nullish(),
    iid: z.number().int().positive(),
    title: z.string(),
    url: httpUrl,
    state: z.string(),
    source_branch: z.string(),
    description: z.string().nullish(),
    /** The project the MR's branch lives in; a fork's id differs from `project.id` (the target). */
    source_project_id: z.number().int().nullish(),
    merge_commit_sha: z.string().max(64).nullish(),
    squash_commit_sha: z.string().max(64).nullish(),
    last_commit: z.object({ id: z.string().max(64) }).nullish(),
    /** Draft MRs (GitLab 13.x+; `work_in_progress` on older ones): a draft does not accept the code task (D12). */
    draft: z.boolean().nullish(),
    work_in_progress: z.boolean().nullish(),
  }),
})

const PipelineHook = z.object({
  object_kind: z.literal('pipeline'),
  project: Project,
  object_attributes: z.object({ id: z.number().int(), status: z.string(), ref: z.string().nullish(), sha: z.string().nullish() }),
  merge_request: z.object({ iid: z.number().int() }).nullish(),
})

const NoteHook = z.object({
  object_kind: z.literal('note'),
  project: Project,
  user: z.object({ id: z.number().int(), username: z.string() }),
  object_attributes: z.object({
    id: z.number().int(),
    note: z.string(),
    noteable_type: z.string(),
    system: z.boolean().nullish(),
    url: httpUrl.nullish().catch(null),
    /** A diff note's place (D10): the file and line on the new side, else the old. */
    position: z
      .object({ new_path: z.string().nullish(), new_line: z.number().int().nullish(), old_path: z.string().nullish(), old_line: z.number().int().nullish() })
      .nullish()
      .catch(null),
  }),
  issue: z.object({ iid: z.number().int() }).nullish(),
  merge_request: z.object({ iid: z.number().int() }).nullish(),
})

const PushCommit = z.object({
  added: z.array(z.string()).nullish(),
  modified: z.array(z.string()).nullish(),
  removed: z.array(z.string()).nullish(),
})

/** A push (GitLab sends at most 20 commits with their changed files). */
const PushHook = z.object({
  object_kind: z.literal('push'),
  project: Project.extend({ default_branch: z.string().nullish() }),
  ref: z.string(),
  commits: z.array(PushCommit).max(1000).default([]),
})

const DeploymentHook = z.object({
  object_kind: z.literal('deployment'),
  project: Project,
  status: z.string(),
  status_changed_at: z.string().nullish(),
  environment: z.string().min(1).max(255),
  environment_tier: z.string().nullish(),
  environment_external_url: z.string().nullish(),
  ref: z.string().nullish(),
  short_sha: z.string().nullish(),
  commit_url: z.string().nullish(),
})

/** GitLab's hook timestamps: `2021-04-28 21:50:00 +0200` or `… UTC`; ISO strings pass through. */
export function hookTime(s: string | null | undefined): Date | null {
  if (!s) return null
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.\d+)? ?(?:UTC|Z|([+-]\d{2}):?(\d{2}))$/.exec(s.trim())
  const d = m ? new Date(`${m[1]}T${m[2]}${m[3] ? `${m[3]}:${m[4]}` : 'Z'}`) : new Date(s)
  return Number.isNaN(d.getTime()) ? null : d
}

const MR_STATES: Record<string, MergeRequestState> = { opened: 'opened', locked: 'opened', reopened: 'opened', merged: 'merged', closed: 'closed' }

const lockKey = (ctx: WorkCtx, key: string) => ctx.tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`)

/**
 * Handles one verified delivery. The event UUID is stored in the same transaction as its effects, so a
 * delivery that failed is not marked seen and an admin's "Resend request" in GitLab is processed (GitLab does
 * not retry failed deliveries by itself). `botUserId`: the bot's id when known (cached, never fetched here);
 * notes by it, and notes carrying the portal's note marker, are ignored.
 */
export async function handleWebhook(
  deps: WorkDeps,
  eventUuid: string,
  body: unknown,
  botUserId: number | null,
  /**
   * The connection the delivery came through and the repos it speaks for (its host group, code-hosts/connections.ts):
   * a delivery never touches a repo linked through another GitLab.
   */
  via: { connectionId: string | null; scope: RepoScope; legacy: boolean },
): Promise<WebhookResult> {
  return runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const fresh = await ctx.tx.insert(gitlabDeliveries).values({ eventUuid }).onConflictDoNothing().returning({ u: gitlabDeliveries.eventUuid })
    if (!fresh.length) return DUPLICATE
    const kind = typeof body === 'object' && body !== null ? (body as { object_kind?: unknown }).object_kind : undefined
    let result = IGNORED
    if (kind === 'merge_request') {
      const p = MrHook.safeParse(body)
      if (p.success) result = await onMergeRequest(ctx, p.data, via.scope)
    } else if (kind === 'pipeline') {
      const p = PipelineHook.safeParse(body)
      if (p.success) result = await onPipeline(ctx, p.data, via.scope)
    } else if (kind === 'note') {
      const p = NoteHook.safeParse(body)
      if (p.success) result = await onNote(ctx, p.data, botUserId, via.scope)
    } else if (kind === 'deployment') {
      const p = DeploymentHook.safeParse(body)
      if (p.success) result = await onDeployment(ctx, p.data, via.scope)
    } else if (kind === 'push') {
      const p = PushHook.safeParse(body)
      if (p.success) result = await onPush(ctx, p.data, via.scope)
    }
    if (via.connectionId) await ctx.tx.update(codeHostConnections).set({ lastWebhookAt: sql`now()` }).where(eq(codeHostConnections.id, via.connectionId))
    // The 1.8.x status (kept for a rollback): the legacy connection's deliveries.
    if (via.legacy) await ctx.tx.update(gitlabSettings).set({ lastWebhookAt: sql`now()` }).where(eq(gitlabSettings.id, 1))
    return result
  })
}

type RepoRow = typeof projectRepos.$inferSelect

/** A successful deployment updates the environment of every portal repo of its GitLab project (URL mapping). */
async function onDeployment(ctx: WorkCtx, hook: z.infer<typeof DeploymentHook>, scope: RepoScope): Promise<WebhookResult> {
  if (hook.status !== 'success') return IGNORED
  const repos = await reposOf(ctx.tx, hook.project.id, scope)
  if (!repos.length) return IGNORED
  const full = hook.commit_url?.match(/\/commit\/([0-9a-f]{40})(?:[/?#]|$)/i)?.[1]
  const deployment = {
    name: hook.environment,
    externalUrl: hook.environment_external_url ?? null,
    tier: hook.environment_tier ?? null,
    ref: hook.ref ?? null,
    sha: full ?? hook.short_sha ?? null,
    status: hook.status,
    deployedAt: hookTime(hook.status_changed_at) ?? new Date(),
  }
  for (const repo of repos) await upsertDeployment(ctx.tx, repo.id, deployment)
  await queueSweepForRepos(ctx, repos.map((r) => r.id))
  return OK
}

/**
 * A push to a repo's default branch: knowledge that cites a changed file becomes due for review at once (agent
 * tasks §5.4). Other branches change nothing.
 */
async function onPush(ctx: WorkCtx, hook: z.infer<typeof PushHook>, scope: RepoScope): Promise<WebhookResult> {
  const repos = await reposOf(ctx.tx, hook.project.id, scope)
  const files = pushedFiles(hook.commits)
  if (!repos.length || !files.length) return IGNORED
  for (const repo of repos) {
    const branch = repo.defaultBranch ?? hook.project.default_branch
    if (!branch || hook.ref !== `refs/heads/${branch}`) continue
    await markSourcesChanged(ctx.tx, repo, files)
    await markInfraSourcesChanged(ctx, repo, files)
    // Work across projects (1.104.0): a changed manifest or contract is looked at again (relation suggestions).
    if (touchesRelationFiles(files)) ctx.jobs.push({ name: 'relations-scan', id: repo.projectId, opts: { startAfterSeconds: RELATIONS_SCAN_DEBOUNCE_SECONDS } })
  }
  return OK
}

/** The portal repos of a GitLab project id on the scope's host (the same id on another GitLab is another project). */
const reposOf = (tx: Tx, externalId: number, scope: RepoScope) =>
  tx.select().from(projectRepos).where(and(eq(projectRepos.externalId, externalId), inScope(scope)))

/** The work item an MR belongs to: a closing reference to one of its issues, else the `yoda/<shortId>-` branch. */
async function matchWorkItem(tx: Tx, repo: RepoRow, description: string, branch: string): Promise<string | null> {
  const iids = closingRefs(description, repo.pathWithNamespace)
  if (iids.length) {
    const rows = await tx
      .select({ workItemId: workItemRepos.workItemId, iid: workItemRepos.issueIid })
      .from(workItemRepos)
      .where(and(eq(workItemRepos.repoId, repo.id), inArray(workItemRepos.issueIid, iids)))
    for (const iid of iids) {
      const hit = rows.find((r) => r.iid === iid)
      if (hit) return hit.workItemId
    }
  }
  // A conflict resolution's branch (phase D) is not the item's change: its MR merges into the item branch.
  if (RESOLVE_BRANCH.test(branch)) return null
  // 1.47.0: a branch imported into a work item (a merge request someone opens from it later links to that item).
  const [imported] = await tx
    .select({ workItemId: workItemRepos.workItemId })
    .from(workItemRepos)
    .where(and(eq(workItemRepos.repoId, repo.id), eq(workItemRepos.importedBranch, branch)))
    .limit(1)
  if (imported) return imported.workItemId
  const short = branch.match(/^yoda\/([0-9a-f]{8})-/i)?.[1]?.toLowerCase()
  if (short) {
    const rows = await tx
      .select({ workItemId: workItemRepos.workItemId })
      .from(workItemRepos)
      .where(and(eq(workItemRepos.repoId, repo.id), sql`${workItemRepos.workItemId}::text like ${`${short}%`}`))
      .limit(2)
    // An ambiguous prefix links nothing.
    if (rows.length === 1) return rows[0]!.workItemId
  }
  return null
}

const MR_EVENT = { opened: 'code.mr_opened', merged: 'code.mr_merged', closed: 'code.mr_closed' } as const

async function onMergeRequest(ctx: WorkCtx, hook: z.infer<typeof MrHook>, scope: RepoScope): Promise<WebhookResult> {
  const a = hook.object_attributes
  const linked = await recordMergeRequest(ctx, {
    externalId: hook.project.id,
    iid: a.iid,
    title: a.title,
    url: a.url,
    state: a.state,
    sourceBranch: a.source_branch,
    description: a.description ?? '',
    sourceProjectId: a.source_project_id ?? null,
    draft: a.draft ?? a.work_in_progress ?? undefined,
    scope,
    // The branch's head commit (a push moves it: a code review approved an earlier one is stale for a release merge).
    headSha: a.last_commit?.id ?? undefined,
    // The commit on the target branch: the merge commit, the squash commit, or (a fast-forward merge) the head.
    mergeCommitSha: a.state === 'merged' ? (a.merge_commit_sha ?? a.squash_commit_sha ?? a.last_commit?.id ?? null) : null,
    // GitLab's hook names the author only as the actor of the `open` event.
    author: a.action === 'open' ? (hook.user?.username ?? null) : null,
  })
  return linked === null ? IGNORED : OK
}

export type MergeRequestInput = {
  externalId: number
  iid: number
  title: string
  url: string
  /** GitLab's state (`opened`, `merged`, `closed`, `locked`, …). */
  state: string
  sourceBranch: string
  description: string
  /**
   * The project the MR's source branch lives in (GitLab's `source_project_id`); null when GitLab did not say. Only
   * an MR from the target project itself is recorded: a fork's (or an unknown source's) title and branch are
   * chosen by whoever forked, so it must never link to a work item or accept its code-change task.
   */
  sourceProjectId: number | null
  /** The GitLab the MR is on: its id is matched only against repos linked through that host's connections. */
  scope: RepoScope
  /** The head commit and draft flag, when the host gives them (GitHub; checks are per commit). */
  headSha?: string | null
  /** The commit that landed on the target branch, once merged (test environments). */
  mergeCommitSha?: string | null
  /**
   * 1.128.5: when it merged, for a merge Yoda read from the host some time after (kept in its event): it accepts no task
   * created since (`mergedAfter`, effects.ts). Absent from a webhook, which comes as it merges.
   */
  mergedAt?: string | null
  draft?: boolean
  /** The author's login on the host, when it said; kept once known (never overwritten). */
  author?: string | null
  /** The work item the MR belongs to in this repo, when the caller knows it (core opened the MR for a run). */
  linkTo?: { repoId: string; workItemId: string }
}

/**
 * What an MR's state on the host does in Yoda, whoever reported it: a webhook, or Yoda asking the host because no
 * webhook came (1.128.5, `code-mr-health`). Records it (`upsertMergeRequest`), and once merged moves the infra change
 * as code it carries: its pipeline now applies it, and the merge must land the approved head (§6.1).
 */
export async function recordMergeRequest(ctx: WorkCtx, a: MergeRequestInput): Promise<string[] | null> {
  const rows = await upsertMergeRequest(ctx, a)
  if (a.state === 'merged') {
    const shas = { head: a.headSha ?? null, merge: a.mergeCommitSha ?? null }
    for (const repo of await reposOf(ctx.tx, a.externalId, a.scope)) await infraMrMerged(ctx, repo.id, a.iid, shas)
  }
  return rows
}

/** A change request as an adapter read it, as `recordMergeRequest` takes it. */
export const changeRequestInput = (cr: HostChangeRequest, scope: RepoScope): MergeRequestInput => ({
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
  mergedAt: cr.state === 'merged' ? (cr.mergedAt ?? null) : null,
  draft: cr.draft,
  author: cr.author ?? null,
})

/**
 * Records an MR's current state, from a webhook or from reconciling with GitLab: upserts its row for every
 * portal repo of its GitLab project, records `code.mr_*` when its state changed or it got linked to a work
 * item, and queues `gitlab-mr-effect` for those (after commit). Null when the state or project is unknown.
 */
export async function upsertMergeRequest(ctx: WorkCtx, a: MergeRequestInput): Promise<string[] | null> {
  const state = MR_STATES[a.state]
  if (!state) return null
  const repos = await reposOf(ctx.tx, a.externalId, a.scope)
  if (!repos.length) return null
  if (a.sourceProjectId !== a.externalId) {
    await forkIgnored(ctx, repos, a)
    return null
  }
  const title = clip(a.title, 500)
  const sourceBranch = clip(a.sourceBranch, 255)
  const rows: string[] = []
  for (const repo of repos) {
    const match = a.linkTo?.repoId === repo.id ? a.linkTo.workItemId : await matchWorkItem(ctx.tx, repo, a.description, a.sourceBranch)
    const [inserted] = await ctx.tx
      .insert(mergeRequests)
      .values({ repoId: repo.id, mrIid: a.iid, workItemId: match, title, url: a.url, state, sourceBranch, headSha: a.headSha ?? null, mergeCommitSha: a.mergeCommitSha ?? null, authorLogin: a.author ? clip(a.author, 255) : null, draft: a.draft ?? false })
      .onConflictDoNothing()
      .returning()
    let row = inserted
    let prev: { state: string; workItemId: string | null; draft: boolean } | null = null
    if (!row) {
      const [old] = await ctx.tx
        .select()
        .from(mergeRequests)
        .where(and(eq(mergeRequests.repoId, repo.id), eq(mergeRequests.mrIid, a.iid)))
        .for('update')
      prev = old!
      ;[row] = await ctx.tx
        .update(mergeRequests)
        .set({
          title,
          url: a.url,
          // Merged is final: a late delivery of an earlier state never un-merges.
          state: old!.state === 'merged' ? 'merged' : state,
          sourceBranch,
          ...(a.headSha ? { headSha: a.headSha } : {}),
          ...(a.mergeCommitSha ? { mergeCommitSha: a.mergeCommitSha } : {}),
          ...(a.draft !== undefined ? { draft: a.draft } : {}),
          ...(a.author && !old!.authorLogin ? { authorLogin: clip(a.author, 255) } : {}),
          // Once linked, an MR stays linked (a later description edit may drop the reference).
          workItemId: match ?? old!.workItemId,
          updatedAt: sql`now()`,
        })
        .where(eq(mergeRequests.id, old!.id))
        .returning()
    }
    const mr = row!
    rows.push(mr.id)
    // Large projects §4.3: an open merge request's health (behind, conflicts, files) follows every event of it.
    if (mr.state === 'opened') queueHealth(ctx, [mr.id])
    // A merge moves its target: the other open ones into it are now behind.
    else if (mr.state === 'merged' && prev?.state !== 'merged') await queueTargetHealth(ctx, repo.id, mr.targetBranch)
    if (!mr.workItemId) continue
    const stateChanged = !prev || prev.state !== mr.state
    const newlyLinked = !prev || prev.workItemId !== mr.workItemId
    // A draft marked ready (D12): the effect runs again, so the ready change may accept the code task.
    const readied = !!prev?.draft && !mr.draft && mr.state === 'opened'
    if (!stateChanged && !newlyLinked) {
      if (readied && !ctx.jobs.some((j) => j.name === 'gitlab-mr-effect' && j.id === mr.id)) ctx.jobs.push({ name: 'gitlab-mr-effect', id: mr.id })
      continue
    }
    await recordEvent(ctx, {
      type: MR_EVENT[mr.state as MergeRequestState],
      projectId: repo.projectId,
      workItemId: mr.workItemId,
      taskId: null,
      payload: { mergeRequestId: mr.id, repoId: repo.id, path: repo.pathWithNamespace, mrIid: mr.mrIid, url: mr.url, state: mr.state, ...(mr.state === 'merged' && a.mergedAt ? { mergedAt: a.mergedAt } : {}) },
    })
    if (!ctx.jobs.some((j) => j.name === 'gitlab-mr-effect' && j.id === mr.id)) ctx.jobs.push({ name: 'gitlab-mr-effect', id: mr.id })
  }
  return rows
}

/**
 * An MR from another project (a fork) or from an unknown source: logged (ids only) and audited once per repo and
 * MR as `code.mr_fork_ignored`, never recorded as a merge request.
 */
async function forkIgnored(ctx: WorkCtx, repos: RepoRow[], a: MergeRequestInput): Promise<void> {
  console.warn(`gitlab: ignored MR !${a.iid} of project ${a.externalId} from source project ${a.sourceProjectId ?? 'unknown'} (not the target project)`)
  for (const repo of repos) {
    await lockKey(ctx, `gitlab-mr-fork:${repo.id}:${a.iid}`)
    const [seen] = await ctx.tx
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.projectId, repo.projectId),
          eq(events.type, 'code.mr_fork_ignored'),
          sql`${events.payload}->>'repoId' = ${repo.id}`,
          sql`${events.payload}->>'mrIid' = ${String(a.iid)}`,
        ),
      )
      .limit(1)
    if (seen) continue
    await recordEvent(ctx, {
      type: 'code.mr_fork_ignored',
      projectId: repo.projectId,
      workItemId: null,
      taskId: null,
      payload: { repoId: repo.id, path: repo.pathWithNamespace, mrIid: a.iid, sourceProjectId: a.sourceProjectId },
    })
  }
}

/** The work item's current code-change (`implement`) task, latest attempt first. */
export async function implementTask(tx: Tx, workItemId: string): Promise<{ id: string; assigneeId: string | null; itemTitle: string } | null> {
  const [item] = await tx.select({ templateId: workItems.templateId, title: workItems.title }).from(workItems).where(eq(workItems.id, workItemId))
  if (!item) return null
  const def = await templateById(tx, item.templateId)
  const keys = (def?.steps ?? []).flatMap((s) => s.tasks.filter((t) => t.capability === 'code-change').map((t) => t.key))
  if (!keys.length) return null
  const [t] = await tx
    .select({ id: tasks.id, assigneeId: tasks.assigneeId })
    .from(tasks)
    .where(and(eq(tasks.workItemId, workItemId), isNull(tasks.supersededAt), inArray(tasks.templateTaskKey, keys)))
    .orderBy(desc(tasks.attempt), desc(tasks.createdAt))
    .limit(1)
  return t ? { ...t, itemTitle: item.title } : null
}

/**
 * A merge/pull request's CI reached `status`: a failure is recorded once per pipeline (`code.pipeline`) and the
 * implement task's assignee is told. `pipelineKey` is GitLab's pipeline id, or `checks:<sha>` for GitHub checks.
 */
export async function pipelineResult(
  ctx: WorkCtx,
  repo: RepoRow,
  mr: typeof mergeRequests.$inferSelect,
  status: PipelineStatus,
  pipelineKey: number | string,
): Promise<void> {
  // 1.79.0: work waiting for this merge request (the next repository, a later phase) re-checks it (repo-order.ts).
  if (mr.workItemId && status !== 'pending' && status !== 'running') await afterMrChange(ctx, mr.id)
  if (status !== 'failed' || !mr.workItemId) return
  await lockKey(ctx, `gitlab-pipeline:${mr.id}:${pipelineKey}`)
  const [seen] = await ctx.tx
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.type, 'code.pipeline'),
        eq(events.workItemId, mr.workItemId),
        sql`${events.payload}->>'mergeRequestId' = ${mr.id}`,
        sql`${events.payload}->>'pipelineId' = ${String(pipelineKey)}`,
      ),
    )
    .limit(1)
  if (!seen) {
    // D10: one automatic fix attempt per failed pipeline (the job checks the setting and the daily limit).
    if (!ctx.jobs.some((j) => j.name === 'code-auto-fix' && j.id === mr.id)) ctx.jobs.push({ name: 'code-auto-fix', id: mr.id })
    await recordEvent(ctx, {
      type: 'code.pipeline',
      projectId: repo.projectId,
      workItemId: mr.workItemId,
      taskId: null,
      payload: { mergeRequestId: mr.id, repoId: repo.id, path: repo.pathWithNamespace, mrIid: mr.mrIid, pipelineId: pipelineKey, status },
    })
  }
  const task = await implementTask(ctx.tx, mr.workItemId)
  if (task?.assigneeId) {
    await notify(ctx, {
      personId: task.assigneeId,
      kind: 'work_item_stuck',
      title: clip(`ไปป์ไลน์ไม่ผ่าน: ${mr.title}`, 300),
      body: task.itemTitle,
      link: `/todo/${task.id}`,
      dedupeKey: `pipeline:${mr.id}:${pipelineKey}`,
    })
  }
}

async function onPipeline(ctx: WorkCtx, hook: z.infer<typeof PipelineHook>, scope: RepoScope): Promise<WebhookResult> {
  const status = PIPELINE_STATES[hook.object_attributes.status]
  if (!status) return IGNORED
  const repos = await reposOf(ctx.tx, hook.project.id, scope)
  if (!repos.length) return IGNORED
  const pipelineId = hook.object_attributes.id
  const ref = hook.object_attributes.ref ?? null
  // The default branch's pipeline after an infra change as code merged: its result is the apply (§6.1).
  const sha = hook.object_attributes.sha ?? null
  if (!hook.merge_request && ref && sha && (status === 'success' || status === 'failed')) {
    for (const repo of repos) await infraPipelineResult(ctx, repo.id, ref, sha, status === 'success', `pipeline ${pipelineId} ${status}`)
  }
  let matched = false
  for (const repo of repos) {
    const which = hook.merge_request
      ? eq(mergeRequests.mrIid, hook.merge_request.iid)
      : ref
        ? and(eq(mergeRequests.sourceBranch, ref), eq(mergeRequests.state, 'opened'))
        : undefined
    if (!which) continue
    const mrs = await ctx.tx
      .update(mergeRequests)
      // 1.79.2 (security review M1): a webhook never makes a merge request ready by itself. A branch pipeline matched by
      // ref, or a late or rerun pipeline, can say "success" while the merge request's own head pipeline failed: a
      // success is recorded as not known for any commit (`pipeline_checking`) until the host's head pipeline confirms
      // it. A failure or a running pipeline only ever holds work back, so it is recorded for its commit.
      .set({ pipeline: status, ...pipelineRead(status === 'success' ? null : sha), updatedAt: sql`now()` })
      .where(and(eq(mergeRequests.repoId, repo.id), which))
      .returning()
    for (const mr of mrs) {
      matched = true
      // Every pipeline webhook of an open merge request asks the host for its head pipeline (`code-mr-health`): the last
      // webhook to arrive is not necessarily the head's state.
      if (mr.state === 'opened') queueHealth(ctx, [mr.id])
      await pipelineResult(ctx, repo, mr, status, pipelineId)
    }
  }
  return matched ? OK : IGNORED
}

async function onNote(ctx: WorkCtx, hook: z.infer<typeof NoteHook>, botUserId: number | null, scope: RepoScope): Promise<WebhookResult> {
  const a = hook.object_attributes
  if (a.system) return IGNORED
  if (a.noteable_type === 'MergeRequest' && hook.merge_request) {
    const pos = a.position
    return recordMrNote(ctx, scope, botUserId, {
      host: 'gitlab',
      repoExternalId: hook.project.id,
      mrNumber: hook.merge_request.iid,
      noteId: String(a.id),
      body: a.note,
      author: { id: hook.user.id, login: hook.user.username },
      path: pos?.new_path ?? pos?.old_path ?? null,
      line: pos?.new_line ?? pos?.old_line ?? null,
      url: a.url ?? null,
    })
  }
  if (a.noteable_type !== 'Issue' || !hook.issue) return IGNORED
  return recordIssueNote(ctx, scope, botUserId, {
    host: 'gitlab',
    repoExternalId: hook.project.id,
    issueNumber: hook.issue.iid,
    noteId: a.id,
    body: a.note,
    author: { id: hook.user.id, login: hook.user.username },
  })
}

export type MrNote = {
  host: 'gitlab' | 'github'
  repoExternalId: number
  mrNumber: number
  /** The host's comment id (a GitHub review's is `review:<id>`, kept apart from its review comments). */
  noteId: string
  body: string
  author: { id: number; login: string }
  path: string | null
  line: number | null
  url: string | null
}

/**
 * D10: a review comment on a work item's merge request (a GitLab MR note or diff note, a GitHub pull request review,
 * review comment or conversation comment) is recorded on the item as a code review comment, with its file and line.
 * It never reaches the AI on its own: a member selects comments to send. The portal's own and the bot's are ignored.
 */
export async function recordMrNote(ctx: WorkCtx, scope: RepoScope, botUserId: number | null, n: MrNote): Promise<WebhookResult> {
  if (n.body.includes(PORTAL_NOTE_MARKER) || (botUserId !== null && n.author.id === botUserId)) return IGNORED
  const mrs = await ctx.tx
    .select({ id: mergeRequests.id, workItemId: mergeRequests.workItemId })
    .from(mergeRequests)
    .innerJoin(projectRepos, eq(projectRepos.id, mergeRequests.repoId))
    .where(and(eq(projectRepos.externalId, n.repoExternalId), eq(mergeRequests.mrIid, n.mrNumber), inScope(scope)))
  let recorded = false
  for (const mr of mrs) {
    if (!mr.workItemId) continue
    const author = clip(n.author.login.replace(/[^\w.\-[\]]/g, ''), 100)
    if (await recordReviewComment(ctx.tx, { mergeRequestId: mr.id, workItemId: mr.workItemId, externalId: n.noteId, author, body: n.body, path: n.path, line: n.line, url: n.url })) recorded = true
  }
  return recorded ? OK : IGNORED
}

export type IssueNote = { host: 'gitlab' | 'github'; repoExternalId: number; issueNumber: number; noteId: number; body: string; author: { id: number; login: string } }

/**
 * A developer's comment on a portal issue (GitLab note, GitHub issue comment): a `code.note` event and a draft
 * knowledge entry, once per comment. The portal's own comments (by marker, or by the bot's id) are ignored.
 */
export async function recordIssueNote(ctx: WorkCtx, scope: RepoScope, botUserId: number | null, n: IssueNote): Promise<WebhookResult> {
  // The portal's own notes: by marker always, by author once the bot's id is cached.
  if (n.body.includes(PORTAL_NOTE_MARKER) || (botUserId !== null && n.author.id === botUserId)) return IGNORED
  const text = sanitizeNote(n.body)
  if (!text) return IGNORED
  const links = await ctx.tx
    .select({ workItemId: workItemRepos.workItemId, repo: projectRepos })
    .from(workItemRepos)
    .innerJoin(projectRepos, eq(projectRepos.id, workItemRepos.repoId))
    .where(and(eq(projectRepos.externalId, n.repoExternalId), eq(workItemRepos.issueIid, n.issueNumber), inScope(scope)))
  if (!links.length) return IGNORED
  const author = clip(n.author.login.replace(/[^\w.\-[\]]/g, ''), 100)
  const hostName = n.host === 'github' ? 'GitHub' : 'GitLab'
  const sourceRef = n.host === 'github' ? `github-comment:${n.repoExternalId}:${n.noteId}` : `gitlab-note:${n.repoExternalId}:${n.noteId}`
  for (const { workItemId, repo } of links) {
    // One entry per note, however often the host delivers it.
    await lockKey(ctx, `${sourceRef}:${workItemId}`)
    const [seen] = await ctx.tx
      .select({ id: knowledgeEntries.id })
      .from(knowledgeEntries)
      .where(and(eq(knowledgeEntries.workItemId, workItemId), eq(knowledgeEntries.sourceKind, n.host), eq(knowledgeEntries.sourceRef, sourceRef)))
      .limit(1)
    if (seen) continue
    await recordEvent(ctx, {
      type: 'code.note',
      projectId: repo.projectId,
      workItemId,
      taskId: null,
      payload: { repoId: repo.id, path: repo.pathWithNamespace, issueIid: n.issueNumber, noteId: n.noteId, author, host: n.host, excerpt: clip(text, NOTE_EXCERPT) },
    })
    // A draft for staff to review. Developer comment text never reaches an AI prompt or embedding as is: noAi,
    // and unreviewed code host drafts are excluded from every AI input even if the flag is cleared.
    await createEntry(ctx, null, {
      scope: 'work_item',
      workItemId,
      type: 'progress',
      title: clip(`${hostName} ${repo.pathWithNamespace}#${n.issueNumber}: @${author}`, 300),
      body: clip(text, NOTE_BODY),
      noAi: true,
      status: 'draft',
      sourceKind: n.host,
      sourceRef,
    })
  }
  return OK
}

/**
 * 1.79.2: the columns recording that a pipeline state was read for commit `sha` now (`pipelineShaAt` keeps the first
 * read of that commit; the grace period for "no pipeline" counts from it). A state without its commit is not trusted.
 */
export function pipelineRead(sha: string | null) {
  return {
    pipelineSha: sha,
    pipelineShaAt: sha ? sql`case when ${mergeRequests.pipelineSha} = ${sha} then coalesce(${mergeRequests.pipelineShaAt}, now()) else now() end` : null,
    pipelineCheckedAt: sql`now()`,
  }
}
