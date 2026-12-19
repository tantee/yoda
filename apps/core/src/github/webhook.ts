import { createHmac, timingSafeEqual } from 'node:crypto'
import { and, eq, inArray, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import { inScope, type RepoScope } from '../code-hosts/connections.js'
import type { Tx } from '../db/client.js'
import { codeHostConnections, codeHostInstallations, gitlabDeliveries, mergeRequests, projectRepos } from '../db/schema.js'
import { upsertDeployment } from '../gitlab/environments.js'
import { markSourcesChanged, pushedFiles } from '../knowledge/due.js'
import { RELATIONS_SCAN_DEBOUNCE_SECONDS, touchesRelationFiles } from '../relations/detect.js'
import { infraMrMerged, infraPipelineResult } from '../infra/changes.js'
import { markInfraSourcesChanged } from '../infra/collect.js'
import { queueSweepForRepos } from '../test-env/service.js'
import { recordIssueNote, recordMrNote, upsertMergeRequest, type WebhookResult } from '../gitlab/webhook.js'
import { runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { changeRequestOf } from './host.js'

/**
 * GitHub webhooks (docs/design/code-hosts-proposal.md §4.3, §7.3): one connection's deliveries at
 * `/webhooks/github/<id>` (routes/github.ts verifies the signature first), turned into the same records as GitLab's:
 * pull requests through `upsertMergeRequest` (so the MR-driven step logic is unchanged), issue comments through
 * the note path, checks into a `code-checks-refresh` job, deployments into the environments, and App installations.
 */

const OK: WebhookResult = { ok: true }
const IGNORED: WebhookResult = { ok: true, ignored: true }
const DUPLICATE: WebhookResult = { ok: true, duplicate: true }

/** `X-Hub-Signature-256: sha256=<hex>` over the raw body, compared in constant time; no secret → never matches. */
export function signatureMatches(secret: string | null | undefined, raw: Buffer, header: unknown): boolean {
  if (!secret || typeof header !== 'string' || !header.startsWith('sha256=')) return false
  const given = Buffer.from(header.slice(7), 'hex')
  const want = createHmac('sha256', secret).update(raw).digest()
  return given.length === want.length && timingSafeEqual(given, want)
}

/** GitHub's web links are https: anything else (a `javascript:` URL) is refused before it can become a portal link. */
const httpsUrl = z.string().url().max(500).refine((u) => /^https:\/\//i.test(u))
const Repo = z.object({ id: z.number().int(), full_name: z.string().max(300).regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/), html_url: httpsUrl })

const PullEvent = z.object({
  action: z.string(),
  repository: Repo,
  pull_request: z.object({
    number: z.number().int().positive(),
    html_url: httpsUrl,
    title: z.string(),
    body: z.string().nullish(),
    state: z.string(),
    merged: z.boolean().nullish(),
    merged_at: z.string().nullish(),
    merge_commit_sha: z.string().max(64).nullish(),
    draft: z.boolean().nullish(),
    head: z.object({ ref: z.string(), sha: z.string(), repo: z.object({ id: z.number().int() }).nullish() }),
    base: z.object({ ref: z.string(), repo: z.object({ id: z.number().int() }) }),
    user: z.object({ id: z.number().int(), login: z.string().max(255) }).nullish(),
  }),
})

const CommentEvent = z.object({
  action: z.string(),
  repository: Repo,
  issue: z.object({ number: z.number().int(), pull_request: z.unknown().optional() }),
  comment: z.object({ id: z.number().int(), body: z.string().nullish(), user: z.object({ id: z.number().int(), login: z.string() }) }),
})

/** D10: a pull request review (its summary) or a review comment on a line. */
const ReviewEvent = z.object({
  action: z.string(),
  repository: Repo,
  pull_request: z.object({ number: z.number().int().positive() }),
  review: z.object({ id: z.number().int(), body: z.string().nullish(), html_url: httpsUrl.nullish().catch(null), user: z.object({ id: z.number().int(), login: z.string() }) }),
})
const ReviewCommentEvent = z.object({
  action: z.string(),
  repository: Repo,
  pull_request: z.object({ number: z.number().int().positive() }),
  comment: z.object({
    id: z.number().int(),
    body: z.string().nullish(),
    path: z.string().nullish(),
    line: z.number().int().nullish(),
    original_line: z.number().int().nullish(),
    html_url: httpsUrl.nullish().catch(null),
    user: z.object({ id: z.number().int(), login: z.string() }),
  }),
})

const ChecksEvent = z.object({
  repository: Repo,
  check_suite: z.object({ head_sha: z.string() }).nullish(),
  check_run: z.object({ head_sha: z.string() }).nullish(),
  workflow_run: z.object({ head_sha: z.string(), head_branch: z.string().nullish(), status: z.string().nullish(), conclusion: z.string().nullish(), id: z.number().int().nullish() }).nullish(),
  sha: z.string().nullish(),
})

const DeploymentStatusEvent = z.object({
  repository: Repo,
  deployment_status: z.object({ state: z.string(), environment_url: z.string().nullish(), target_url: z.string().nullish(), created_at: z.string() }),
  deployment: z.object({ ref: z.string(), sha: z.string(), environment: z.string().min(1).max(255), production_environment: z.boolean().nullish() }),
})

const PushEvent = z.object({
  ref: z.string(),
  repository: Repo.extend({ default_branch: z.string().nullish() }),
  commits: z
    .array(z.object({ added: z.array(z.string()).nullish(), modified: z.array(z.string()).nullish(), removed: z.array(z.string()).nullish() }))
    .max(1000)
    .default([]),
})

const Installation = z.object({
  id: z.number().int(),
  account: z.object({ login: z.string().max(255), type: z.string().max(40) }),
  repository_selection: z.string().max(20).nullish(),
  suspended_at: z.string().nullish(),
})
const InstallationEvent = z.object({ action: z.string(), installation: Installation })

export type GitHubVia = { connectionId: string; scope: RepoScope }

const reposOf = (tx: Tx, externalId: number, scope: RepoScope) =>
  tx.select().from(projectRepos).where(and(eq(projectRepos.externalId, externalId), inScope(scope)))

/** A push to a repo's default branch marks knowledge citing a changed file due for review (agent tasks §5.4). */
async function onPush(ctx: WorkCtx, e: z.infer<typeof PushEvent>, scope: RepoScope): Promise<WebhookResult> {
  const repos = await reposOf(ctx.tx, e.repository.id, scope)
  const files = pushedFiles(e.commits)
  if (!repos.length || !files.length) return IGNORED
  for (const repo of repos) {
    const branch = repo.defaultBranch ?? e.repository.default_branch
    if (!branch || e.ref !== `refs/heads/${branch}`) continue
    await markSourcesChanged(ctx.tx, repo, files)
    await markInfraSourcesChanged(ctx, repo, files)
    // Work across projects (1.105.0): a changed manifest or contract is looked at again (relation suggestions).
    if (touchesRelationFiles(files)) ctx.jobs.push({ name: 'relations-scan', id: repo.projectId, opts: { startAfterSeconds: RELATIONS_SCAN_DEBOUNCE_SECONDS } })
  }
  return OK
}

/** A renamed or transferred repo: its path and web URL follow (matching is by id). */
async function followRename(tx: Tx, repo: z.infer<typeof Repo>, scope: RepoScope): Promise<void> {
  await tx
    .update(projectRepos)
    .set({ pathWithNamespace: repo.full_name, webUrl: repo.html_url })
    .where(and(eq(projectRepos.externalId, repo.id), inScope(scope), ne(projectRepos.pathWithNamespace, repo.full_name)))
}

async function onPullRequest(ctx: WorkCtx, e: z.infer<typeof PullEvent>, scope: RepoScope): Promise<WebhookResult> {
  await followRename(ctx.tx, e.repository, scope)
  const cr = changeRequestOf({ ...e.pull_request, body: e.pull_request.body ?? '', draft: e.pull_request.draft ?? false, merged: e.pull_request.merged ?? false })
  const rows = await upsertMergeRequest(ctx, {
    scope,
    externalId: e.repository.id,
    iid: cr.number,
    title: cr.title,
    url: cr.url,
    state: cr.state,
    sourceBranch: cr.sourceBranch,
    description: cr.body,
    // A pull request from a fork is never linked (head repo ≠ base repo), as a GitLab fork MR.
    sourceProjectId: cr.sourceRepoExternalId,
    headSha: cr.headSha,
    mergeCommitSha: cr.mergeCommitSha ?? null,
    draft: cr.draft,
    author: cr.author ?? null,
  })
  // An infra change as code was merged: its workflows now apply it; the merge must land the approved head (§6.1).
  if (cr.state === 'merged') {
    const shas = { head: cr.headSha, merge: cr.mergeCommitSha ?? null }
    for (const repo of await reposOf(ctx.tx, e.repository.id, scope)) await infraMrMerged(ctx, repo.id, cr.number, shas)
  }
  if (rows === null) return IGNORED
  // New commits: the earlier checks no longer apply until the new ones report.
  if (e.action === 'synchronize') ctx.jobs.push(...rows.map((id) => ({ name: 'code-checks-refresh' as const, id })))
  return OK
}

async function onChecks(ctx: WorkCtx, e: z.infer<typeof ChecksEvent>, scope: RepoScope): Promise<WebhookResult> {
  const sha = e.check_suite?.head_sha ?? e.check_run?.head_sha ?? e.workflow_run?.head_sha ?? e.sha
  if (!sha) return IGNORED
  const repos = await reposOf(ctx.tx, e.repository.id, scope)
  if (!repos.length) return IGNORED
  // A finished workflow run of the default branch: the pipeline of an infra change as code's merge commit (§6.1).
  const run = e.workflow_run
  if (run?.status === 'completed' && run.head_branch && (run.conclusion === 'success' || run.conclusion === 'failure')) {
    for (const repo of repos) await infraPipelineResult(ctx, repo.id, run.head_branch, run.head_sha, run.conclusion === 'success', `workflow run ${run.id ?? ''} ${run.conclusion}`.trim())
  }
  const mrs = await ctx.tx
    .select({ id: mergeRequests.id })
    .from(mergeRequests)
    .where(and(inArray(mergeRequests.repoId, repos.map((r) => r.id)), eq(mergeRequests.headSha, sha), eq(mergeRequests.state, 'opened')))
  for (const m of mrs) if (!ctx.jobs.some((j) => j.name === 'code-checks-refresh' && j.id === m.id)) ctx.jobs.push({ name: 'code-checks-refresh', id: m.id })
  return mrs.length ? OK : IGNORED
}

async function onDeploymentStatus(ctx: WorkCtx, e: z.infer<typeof DeploymentStatusEvent>, scope: RepoScope): Promise<WebhookResult> {
  if (e.deployment_status.state !== 'success') return IGNORED
  const repos = await reposOf(ctx.tx, e.repository.id, scope)
  if (!repos.length) return IGNORED
  const url = e.deployment_status.environment_url || null
  const at = new Date(e.deployment_status.created_at)
  const deployment = {
    name: e.deployment.environment,
    externalUrl: url && /^https?:\/\//i.test(url) ? url : null,
    tier: e.deployment.production_environment ? 'production' : null,
    ref: e.deployment.ref,
    sha: e.deployment.sha,
    status: 'success',
    deployedAt: Number.isNaN(at.getTime()) ? new Date() : at,
  }
  for (const repo of repos) await upsertDeployment(ctx.tx, repo.id, deployment)
  await queueSweepForRepos(ctx, repos.map((r) => r.id))
  return OK
}

async function onInstallation(ctx: WorkCtx, connectionId: string, e: z.infer<typeof InstallationEvent>): Promise<WebhookResult> {
  const i = e.installation
  const key = and(eq(codeHostInstallations.connectionId, connectionId), eq(codeHostInstallations.installationId, i.id))
  if (e.action === 'deleted') {
    await ctx.tx.delete(codeHostInstallations).where(key)
    return OK
  }
  const suspendedAt = e.action === 'suspend' ? new Date() : e.action === 'unsuspend' ? null : i.suspended_at ? new Date(i.suspended_at) : null
  await upsertInstallation(ctx.tx, connectionId, { id: i.id, accountLogin: i.account.login, accountType: i.account.type, repositorySelection: i.repository_selection ?? 'selected', suspendedAt })
  return OK
}

export async function upsertInstallation(
  tx: Tx,
  connectionId: string,
  i: { id: number; accountLogin: string; accountType: string; repositorySelection: string; suspendedAt: Date | null },
): Promise<void> {
  const values = { accountLogin: i.accountLogin, accountType: i.accountType, repositorySelection: i.repositorySelection, suspendedAt: i.suspendedAt, updatedAt: new Date() }
  await tx
    .insert(codeHostInstallations)
    .values({ connectionId, installationId: i.id, ...values })
    .onConflictDoUpdate({ target: [codeHostInstallations.connectionId, codeHostInstallations.installationId], set: values })
}

/**
 * Handles one verified delivery. The delivery id is stored (per connection) in the same transaction as its effects,
 * so a failed delivery is not marked seen and a redelivery is processed.
 */
export async function handleGitHubWebhook(
  deps: WorkDeps,
  delivery: string,
  event: string,
  body: unknown,
  botUserId: number | null,
  via: GitHubVia,
): Promise<WebhookResult> {
  return runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const key = `github:${via.connectionId}:${delivery}`
    const fresh = await ctx.tx.insert(gitlabDeliveries).values({ eventUuid: key }).onConflictDoNothing().returning({ u: gitlabDeliveries.eventUuid })
    if (!fresh.length) return DUPLICATE
    let result = IGNORED
    if (event === 'ping') result = OK
    else if (event === 'pull_request') {
      const p = PullEvent.safeParse(body)
      if (p.success) result = await onPullRequest(ctx, p.data, via.scope)
    } else if (event === 'issue_comment') {
      const p = CommentEvent.safeParse(body)
      // A pull request's conversation is an issue with `pull_request` set: its comments are review comments (D10);
      // an edit updates the comment and bumps its version (review of #112).
      if (p.success && (p.data.action === 'created' || p.data.action === 'edited') && p.data.issue.pull_request) {
        const c = p.data.comment
        result = await recordMrNote(ctx, via.scope, botUserId, {
          host: 'github',
          repoExternalId: p.data.repository.id,
          mrNumber: p.data.issue.number,
          noteId: `comment:${c.id}`,
          body: c.body ?? '',
          author: { id: c.user.id, login: c.user.login },
          path: null,
          line: null,
          url: null,
        })
      } else if (p.success && p.data.action === 'created' && !p.data.issue.pull_request) {
        const c = p.data.comment
        result = await recordIssueNote(ctx, via.scope, botUserId, {
          host: 'github',
          repoExternalId: p.data.repository.id,
          issueNumber: p.data.issue.number,
          noteId: c.id,
          body: c.body ?? '',
          author: { id: c.user.id, login: c.user.login },
        })
      }
    } else if (event === 'pull_request_review') {
      const p = ReviewEvent.safeParse(body)
      if (p.success && (p.data.action === 'submitted' || p.data.action === 'edited') && p.data.review.body?.trim()) {
        const r = p.data.review
        result = await recordMrNote(ctx, via.scope, botUserId, {
          host: 'github',
          repoExternalId: p.data.repository.id,
          mrNumber: p.data.pull_request.number,
          noteId: `review:${r.id}`,
          body: r.body ?? '',
          author: { id: r.user.id, login: r.user.login },
          path: null,
          line: null,
          url: r.html_url ?? null,
        })
      }
    } else if (event === 'pull_request_review_comment') {
      const p = ReviewCommentEvent.safeParse(body)
      if (p.success && (p.data.action === 'created' || p.data.action === 'edited')) {
        const c = p.data.comment
        result = await recordMrNote(ctx, via.scope, botUserId, {
          host: 'github',
          repoExternalId: p.data.repository.id,
          mrNumber: p.data.pull_request.number,
          noteId: String(c.id),
          body: c.body ?? '',
          author: { id: c.user.id, login: c.user.login },
          path: c.path ?? null,
          line: c.line ?? c.original_line ?? null,
          url: c.html_url ?? null,
        })
      }
    } else if (event === 'check_suite' || event === 'check_run' || event === 'status' || event === 'workflow_run') {
      const p = ChecksEvent.safeParse(body)
      if (p.success) result = await onChecks(ctx, p.data, via.scope)
    } else if (event === 'deployment_status') {
      const p = DeploymentStatusEvent.safeParse(body)
      if (p.success) result = await onDeploymentStatus(ctx, p.data, via.scope)
    } else if (event === 'push') {
      const p = PushEvent.safeParse(body)
      if (p.success) result = await onPush(ctx, p.data, via.scope)
    } else if (event === 'installation') {
      const p = InstallationEvent.safeParse(body)
      if (p.success) result = await onInstallation(ctx, via.connectionId, p.data)
    } else if (event === 'installation_repositories') {
      const p = InstallationEvent.safeParse(body)
      if (p.success) result = await onInstallation(ctx, via.connectionId, { ...p.data, action: 'updated' })
    }
    await ctx.tx.update(codeHostConnections).set({ lastWebhookAt: sql`now()` }).where(eq(codeHostConnections.id, via.connectionId))
    return result
  })
}
