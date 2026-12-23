import { GitLabStatus, IssueImport, IssueInboxImport, RepoDevProfileInput, RepoRoleInput, RepoLink, WorkItemCreate, WorkItemReposPut } from '@yoda/shared'
import { and, eq, inArray, isNotNull, notInArray, sql } from 'drizzle-orm'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { forbidden, gitlabNotConnected, HttpError, invalidState, issueNotFound, notFound, repoNotFound, requireAdmin, requireStaff } from '../auth/plugin.js'
import { codeHostConnections, gitlabSettings, projectRepos, projects, workItemRepos, workItems } from '../db/schema.js'
import { HostError } from '../code-hosts/host.js'
import { OutboundError } from '../settings/outbound.js'
import { RateLimiter } from '../settings/rate-limit.js'
import { latestMergedMrs } from '../gitlab/effects.js'
import { importedText } from '../gitlab/import.js'
import { devStarted, listProjectRepos, repoHasIssues, toRepo, workItemCode } from '../gitlab/repos.js'
import { queueIssueSync } from '../gitlab/sync.js'
import { handleWebhook, tokenMatches } from '../gitlab/webhook.js'
import {
  anyConnected,
  clientFor,
  hostFor,
  hostForRepo,
  repoRef,
  connectionById,
  defaultConnection,
  ensureLegacyConnection,
  hostScope,
  inScope,
  legacyConnection,
  legacyVia,
  listConnections,
  normaliseBaseUrl,
  hostKey,
  rememberBotUser,
  type ResolvedConnection,
} from '../code-hosts/connections.js'
import { recordEvent, runWork } from '../work/context.js'
import { canSeeProject, getWorkItemDetail } from '../work/queries.js'
import { createWorkItem, isPmOrAdmin, lockItem } from '../work/engine.js'
import { requireDirectStart } from '../requests/service.js'
import { importIssuesToInbox, issuePage } from '../requests/issues.js'
import type { HostIssue } from '../code-hosts/host.js'
import { canManageProject } from '../projects/access.js'
import { checkEvidenceUrl } from '../test-env/service.js'
import { checkEnvImport } from '../projects/check-env-import.js'
import { lockProject } from '../projects/access.js'

const IdParams = z.object({ id: z.string().uuid() })
const RepoParams = z.object({ id: z.string().uuid(), repoId: z.string().uuid() })
const STATUS_TIMEOUT_MS = 5_000
const WEBHOOK_BODY_LIMIT = 1024 * 1024
const EventUuid = z.string().trim().min(1).max(200)

/**
 * Why a code host call failed, for the log (1.62: `gitlab_unavailable` alone sent admins on a long search). Host and
 * outbound errors carry a short code and no address, URL or token (e.g. "refused by the outbound rules
 * (https_required)"); anything else is named only, since its message may hold the URL.
 */
export function hostFailure(err: unknown): string {
  if (err instanceof OutboundError) return `outbound ${err.code}`
  if (err instanceof HostError) return `${err.code}${err.status ? ` (HTTP ${err.status})` : ''}: ${err.message}`
  return err instanceof Error ? err.name : 'unknown error'
}

export function gitlabRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  // Listing and importing issues call the code host (an import up to 50 times): per person, so no one uses up the
  // connection's API quota for everyone (security review PR #223 L4).
  const issueListLimit = new RateLimiter([{ max: 30, windowMs: 60_000 }])
  const issueImportLimit = new RateLimiter([{ max: 5, windowMs: 60_000 }, { max: 30, windowMs: 3_600_000 }])
  function limit(limiter: RateLimiter, request: FastifyRequest, reply: FastifyReply) {
    const r = limiter.take(request.me.id)
    if (!r.ok) {
      reply.header('retry-after', String(r.retryAfter))
      throw new HttpError(429, { error: 'rate_limited', retryAfter: r.retryAfter })
    }
  }

  app.post(
    '/gitlab/webhook',
    {
      config: { public: true },
      bodyLimit: WEBHOOK_BODY_LIMIT,
      // Checked before the body is read; neither the secret nor the request headers are ever logged or echoed.
      onRequest: async (request) => {
        if (!tokenMatches(app.deps.config.gitlabWebhookSecret, request.headers['x-gitlab-token'])) throw new HttpError(401, { error: 'unauthorized' })
        // A disabled first connection refuses its webhooks on this URL too.
        const legacy = await legacyConnection(app.deps)
        if (legacy && !legacy.row.enabled) throw new HttpError(401, { error: 'unauthorized' })
      },
    },
    async (request) => {
      const eventUuid = EventUuid.parse(request.headers['x-gitlab-event-uuid'])
      // GitLab does not retry failed deliveries (and disables a hook that keeps failing), so this path never
      // calls GitLab: the bot's id comes from the client's cache (filled at boot or by the admin status page).
      // The 1.8.x URL reaches the legacy connection only (and repos linked before 1.9.0's backfill ran).
      return handleWebhook(app.deps, eventUuid, request.body, app.deps.gitlab?.botUser?.id ?? null, await legacyVia(app.deps))
    },
  )

  /**
   * One connection's webhook (`/api/webhooks/gitlab/<id>`): its own secret token. An unknown, disabled or GitHub
   * connection answers the same 401 as a wrong token, so ids cannot be probed. The legacy connection takes both
   * this URL and the 1.8.x one.
   */
  app.post(
    '/webhooks/gitlab/:connectionId',
    {
      config: { public: true },
      bodyLimit: WEBHOOK_BODY_LIMIT,
      onRequest: async (request) => {
        const id = (request.params as { connectionId?: string }).connectionId ?? ''
        const c = z.string().uuid().safeParse(id).success ? await connectionById(app.deps, id) : null
        const ok = !!c && c.row.enabled && c.row.type === 'gitlab' && tokenMatches(c.webhookSecret ?? undefined, request.headers['x-gitlab-token'])
        if (!ok) throw new HttpError(401, { error: 'unauthorized' })
        ;(request as { codeHost?: ResolvedConnection }).codeHost = c
      },
    },
    async (request) => {
      const c = (request as { codeHost?: ResolvedConnection }).codeHost!
      const eventUuid = EventUuid.parse(request.headers['x-gitlab-event-uuid'])
      const scope = await hostScope(app.deps, c.row.id)
      const client = clientFor(app.deps, c)
      const botUserId = client?.botUser?.id ?? (c.row.botUserId && /^\d+$/.test(c.row.botUserId) ? Number(c.row.botUserId) : null)
      return handleWebhook(app.deps, eventUuid, request.body, botUserId, { connectionId: c.row.id, scope, legacy: c.row.legacy })
    },
  )

  /**
   * The connection and path a link names: `url` → the enabled connection on its host (the default one when several
   * share it, else the first); `path` → `connectionId`, else the default connection.
   */
  async function linkTarget(link: RepoLink): Promise<{ conn: ResolvedConnection; path: string }> {
    if (link.url) {
      // A pasted browser URL may carry a query or fragment (`?ref=main`): only its origin and path count.
      let base: string | null = null
      try {
        const u = new URL(link.url)
        base = normaliseBaseUrl(`${u.protocol}//${u.host}${u.pathname}`)
      } catch {
        base = null
      }
      const host = hostKey(base)
      const all = (await listConnections(app.deps)).filter((c) => c.row.enabled && c.host === host && c.baseUrl)
      // The longest base URL that prefixes the link (GitLab under a relative URL root), default first among equals.
      const match = all
        .filter((c) => base!.startsWith(`${c.baseUrl!}/`))
        .sort((a, b) => b.baseUrl!.length - a.baseUrl!.length || Number(b.row.isDefault) - Number(a.row.isDefault))[0]
      if (!match) throw new HttpError(422, { error: 'no_connection_for_host' })
      let path = ''
      try {
        const rest = decodeURIComponent(base!.slice(match.baseUrl!.length + 1)).replace(/\.git$/, '')
        // GitHub: `owner/repo` and nothing after (`/tree/main`, `/pull/7`); GitLab: everything before `/-/`.
        path = (match.row.type === 'github' ? rest.split('/').slice(0, 2).join('/').replace(/\.git$/, '') : rest.split('/-/')[0]!).replace(/\/+$/, '')
      } catch {
        // A malformed escape: no path.
      }
      if (!path) throw repoNotFound()
      return { conn: match, path }
    }
    let conn = link.connectionId ? await connectionById(app.deps, link.connectionId) : await defaultConnection(app.deps)
    // A fresh install whose GitLab was set after boot: the legacy connection is made on first use.
    if (!conn && !link.connectionId && (await ensureLegacyConnection(app.deps))) conn = await defaultConnection(app.deps)
    if (!conn) throw link.connectionId ? notFound() : gitlabNotConnected()
    return { conn, path: link.path! }
  }

  app.get('/projects/:id/repos', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    if (!(await canSeeProject(db(), request.me, id))) throw notFound()
    return listProjectRepos(db(), id)
  })

  app.post('/projects/:id/repos', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const link = RepoLink.parse(request.body)
    const me = request.me
    if (!(await canSeeProject(db(), me, id))) throw notFound()
    if (!(await canManageProject(db(), me, id))) throw forbidden()
    const { conn, path } = await linkTarget(link)
    const host = hostFor(app.deps, conn)
    if (!host) throw gitlabNotConnected()
    let found
    try {
      found = await host.getRepo(path)
    } catch (err) {
      if (err instanceof HostError && (err.code === 'not_found' || err.code === 'forbidden')) throw repoNotFound()
      console.warn(`repos: linking a repo of project ${id} through ${conn.row.slug} failed: ${hostFailure(err)}`)
      throw new HttpError(502, { error: 'gitlab_unavailable' })
    }
    const row = await db().transaction(async (tx) => {
      // Exclusive: two links of the same project on one host (through two connections) serialise here.
      await lockProject(tx, id)
      const scope = await hostScope(app.deps, conn.row.id, tx)
      const [dup] = await tx
        .select({ id: projectRepos.id })
        .from(projectRepos)
        .where(and(eq(projectRepos.projectId, id), eq(projectRepos.externalId, found.externalId), inScope(scope)))
      if (dup) return null
      const [r] = await tx
        .insert(projectRepos)
        .values({
          projectId: id,
          externalId: found.externalId,
          pathWithNamespace: found.path,
          webUrl: found.webUrl,
          // An empty project has no default branch yet.
          defaultBranch: found.defaultBranch,
          installationId: found.installationId ?? null,
          addedBy: me.id,
          connectionId: conn.row.id,
        })
        .onConflictDoNothing()
        .returning()
      return r ?? null
    })
    if (!row) throw new HttpError(409, { error: 'invalid_state' })
    // Its environments (Yoda Reporter URL mapping) are read once now; webhooks and the nightly run keep them current.
    try {
      await app.deps.jobs.send('gitlab-env-sync', { id: row.id })
    } catch (err) {
      console.error(`jobs: failed to send gitlab-env-sync ${row.id}`, err)
    }
    // Work across projects (1.104.0): what the new repository publishes and uses (relation suggestions).
    try {
      await app.deps.jobs.send('relations-scan', { id: `now:${id}` })
    } catch (err) {
      console.error(`jobs: failed to send relations-scan ${id}`, err)
    }
    // 1.117.13: the linked repositories are read once by a runner agent to draft project knowledge for people to
    // confirm (queued after commit; never fails the link).
    try {
      await app.deps.jobs.send('knowledge-onboarding', { id })
    } catch (err) {
      console.error(`jobs: failed to send knowledge-onboarding ${id}`, err)
    }
    return reply.status(201).send(toRepo(row, { id: conn.row.id, slug: conn.row.slug, name: conn.row.name, type: conn.row.type }))
  })

  /** Changed repo links can complete "every repo merged": the item's latest merged MR re-runs its effect (after commit). */
  const queueMrEffects = async (ids: string[]) => {
    for (const mrId of ids) {
      try {
        await app.deps.jobs.send('gitlab-mr-effect', { id: mrId })
      } catch (err) {
        console.error(`jobs: failed to send gitlab-mr-effect ${mrId}`, err)
      }
    }
  }

  /** D11: a PM or admin sets (or clears) the repo's dev profile; a `.yoda/dev.yml` in the repository wins over it. */
  app.put('/projects/:id/repos/:repoId/dev-profile', async (request) => {
    requireStaff(request)
    const { id, repoId } = RepoParams.parse(request.params)
    const { devProfile } = RepoDevProfileInput.parse(request.body ?? {})
    const me = request.me
    if (!(await canSeeProject(db(), me, id))) throw notFound()
    if (!(await canManageProject(db(), me, id))) throw forbidden()
    // D13: screenshots only on a loopback or the project's test environment address, never production.
    if (devProfile?.url) await checkEvidenceUrl(db(), id, devProfile.url)
    const [row] = await db()
      .update(projectRepos)
      .set({ devProfile })
      .where(and(eq(projectRepos.id, repoId), eq(projectRepos.projectId, id)))
      .returning({ id: projectRepos.id })
    if (!row) throw notFound()
    return (await listProjectRepos(db(), id)).find((r) => r.id === repoId)
  })

  /**
   * 1.87.0: Import for the environment for checks (a PM or admin): a preview from the repository's committed example
   * files, secret-looking values blanked. Nothing is stored here, and nothing goes to the AI.
   */
  app.get('/projects/:id/repos/:repoId/check-env-import', async (request) => {
    requireStaff(request)
    const { id, repoId } = RepoParams.parse(request.params)
    const me = request.me
    if (!(await canSeeProject(db(), me, id))) throw notFound()
    if (!(await canManageProject(db(), me, id))) throw forbidden()
    const [repo] = await db().select().from(projectRepos).where(and(eq(projectRepos.id, repoId), eq(projectRepos.projectId, id)))
    if (!repo) throw notFound()
    const host = await hostForRepo(app.deps, repo)
    if (!host) throw gitlabNotConnected()
    return checkEnvImport(host, repoRef(repo), repo.defaultBranch, repo.devProfile?.checkEnv ?? [])
  })

  /** 1.67.0: the repository's role in the project (a PM or admin), read when a change is planned across repositories. */
  app.put('/projects/:id/repos/:repoId/role', async (request) => {
    requireStaff(request)
    const { id, repoId } = RepoParams.parse(request.params)
    const { role } = RepoRoleInput.parse(request.body ?? {})
    const me = request.me
    if (!(await canSeeProject(db(), me, id))) throw notFound()
    if (!(await canManageProject(db(), me, id))) throw forbidden()
    const [row] = await db()
      .update(projectRepos)
      .set({ role: role || null })
      .where(and(eq(projectRepos.id, repoId), eq(projectRepos.projectId, id)))
      .returning({ id: projectRepos.id })
    if (!row) throw notFound()
    return (await listProjectRepos(db(), id)).find((r) => r.id === repoId)
  })

  app.delete('/projects/:id/repos/:repoId', async (request, reply) => {
    requireStaff(request)
    const { id, repoId } = RepoParams.parse(request.params)
    const me = request.me
    if (!(await canSeeProject(db(), me, id))) throw notFound()
    if (!(await canManageProject(db(), me, id))) throw forbidden()
    const effects = await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      const { tx } = ctx
      await lockProject(tx, id)
      const [repo] = await tx.select({ id: projectRepos.id }).from(projectRepos).where(and(eq(projectRepos.id, repoId), eq(projectRepos.projectId, id)))
      if (!repo) throw notFound()
      if (await repoHasIssues(tx, repoId)) throw invalidState()
      const linked = await tx.select({ id: workItemRepos.workItemId }).from(workItemRepos).where(eq(workItemRepos.repoId, repoId))
      await tx.delete(projectRepos).where(eq(projectRepos.id, repoId))
      // Agent tasks may no longer write a repo that is not linked (phase 5); the change of policy is recorded.
      const [cur] = await tx.select({ ids: projects.agentWriteRepoIds }).from(projects).where(eq(projects.id, id))
      if (cur?.ids.includes(repoId)) {
        const after = cur.ids.filter((r) => r !== repoId)
        await tx.update(projects).set({ agentWriteRepoIds: after }).where(eq(projects.id, id))
        await recordEvent(ctx, {
          type: 'project.agent_write_changed',
          projectId: id,
          workItemId: null,
          taskId: null,
          payload: { repoIds: [...after].sort(), added: [], removed: [repoId], unlinked: true },
        })
      }
      // Work across projects (1.104.0): what the project publishes and uses without that repository.
      ctx.jobs.push({ name: 'relations-scan', id: `now:${id}` })
      return latestMergedMrs(tx, linked.map((l) => l.id))
    })
    await queueMrEffects(effects)
    return reply.status(204).send()
  })

  /**
   * A project member makes a work item from an existing issue in one of the project's repos. The issue is
   * fetched before the transaction; under the project lock the issue must not be linked to a work item yet.
   * Only that repo is linked (issue known), so the next sync appends the portal's section below the original body.
   */
  app.post('/projects/:id/import-issue', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { repoId, issueIid, templateKey } = IssueImport.parse(request.body)
    const me = request.me
    if (!(await canSeeProject(db(), me, id))) throw notFound()
    const [repo] = await db().select().from(projectRepos).where(and(eq(projectRepos.id, repoId), eq(projectRepos.projectId, id)))
    if (!repo) throw (await anyConnected(app.deps)) ? repoNotFound() : gitlabNotConnected()
    const host = await hostForRepo(app.deps, repo)
    if (!host) throw gitlabNotConnected()
    let found
    try {
      found = await host.getIssue(repoRef(repo), issueIid)
    } catch (err) {
      if (err instanceof HostError && (err.code === 'not_found' || err.code === 'forbidden')) throw issueNotFound()
      console.warn(`repos: importing issue ${issueIid} of repo ${repo.id} failed: ${hostFailure(err)}`)
      throw new HttpError(502, { error: 'gitlab_unavailable' })
    }
    const issue = { title: found.title, description: found.body, web_url: found.url, iid: found.number }
    const text = importedText(issue, repo.pathWithNamespace)
    const input = WorkItemCreate.parse({ ...text, templateKey: templateKey ?? 'bug-fix' })
    const workItemId = await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      // Exclusive: two imports of the same issue serialize here, so the second sees the first's link.
      await lockProject(ctx.tx, id)
      const [still] = await ctx.tx.select({ id: projectRepos.id }).from(projectRepos).where(and(eq(projectRepos.id, repoId), eq(projectRepos.projectId, id)))
      if (!still) throw repoNotFound()
      const [linked] = await ctx.tx
        .select({ w: workItemRepos.workItemId })
        .from(workItemRepos)
        .where(and(eq(workItemRepos.repoId, repoId), eq(workItemRepos.issueIid, issue.iid)))
        .limit(1)
      if (linked) throw invalidState()
      // D2: an import starts work, so with triage on only a PM (or an admin) imports; a member files a request.
      await requireDirectStart(ctx.tx, me, id)
      // An issue carries no request type: its words are not read for policy signals, only the workflow's own floors.
      const created = await createWorkItem(ctx, me, id, input, { repos: [{ repoId, issueIid: issue.iid, issueUrl: issue.web_url }], floor: { signals: false }, requestSource: host.type })
      await queueIssueSync(ctx, created, { withIssues: true })
      return created
    })
    return reply.status(201).send(await getWorkItemDetail(db(), me, workItemId))
  })

  /**
   * Request triage phase C (1.113.0, D12): open issues of one of the project's repositories, 20 a page, with what Yoda
   * already has of each (the request it was imported as, the work item that links it). Members of the project.
   */
  app.get('/projects/:id/repos/:repoId/issues', async (request, reply) => {
    requireStaff(request)
    limit(issueListLimit, request, reply)
    const { id, repoId } = RepoParams.parse(request.params)
    const q = z.object({ search: z.string().max(200).default(''), page: z.coerce.number().int().min(1).max(50).default(1) }).parse(request.query ?? {})
    const me = request.me
    if (!(await canSeeProject(db(), me, id))) throw notFound()
    const [repo] = await db().select().from(projectRepos).where(and(eq(projectRepos.id, repoId), eq(projectRepos.projectId, id)))
    if (!repo) throw (await anyConnected(app.deps)) ? repoNotFound() : gitlabNotConnected()
    const host = await hostForRepo(app.deps, repo)
    if (!host?.listOpenIssues) throw gitlabNotConnected()
    try {
      return await issuePage(db(), repo.id, await host.listOpenIssues(repoRef(repo), q))
    } catch (err) {
      if (err instanceof HostError && (err.code === 'not_found' || err.code === 'forbidden')) throw repoNotFound()
      console.warn(`repos: listing issues of repo ${repo.id} failed: ${hostFailure(err)}`)
      throw new HttpError(502, { error: 'gitlab_unavailable' })
    }
  })

  /** D12 "นำเข้าเป็นคำขอ": one request per issue in the project's inbox (never twice, never one a work item has). */
  app.post('/projects/:id/import-issues-to-inbox', async (request, reply) => {
    requireStaff(request)
    limit(issueImportLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    const { repoId, numbers } = IssueInboxImport.parse(request.body)
    const me = request.me
    if (!(await canSeeProject(db(), me, id))) throw notFound()
    const [repo] = await db().select().from(projectRepos).where(and(eq(projectRepos.id, repoId), eq(projectRepos.projectId, id)))
    if (!repo) throw (await anyConnected(app.deps)) ? repoNotFound() : gitlabNotConnected()
    const host = await hostForRepo(app.deps, repo)
    if (!host) throw gitlabNotConnected()
    const fetched: { number: number; issue: HostIssue | null }[] = []
    for (const n of [...new Set(numbers)]) {
      try {
        fetched.push({ number: n, issue: await host.getIssue(repoRef(repo), n) })
      } catch (err) {
        if (err instanceof HostError && (err.code === 'not_found' || err.code === 'forbidden')) fetched.push({ number: n, issue: null })
        else {
          console.warn(`repos: importing issue ${n} of repo ${repo.id} to the inbox failed: ${hostFailure(err)}`)
          throw new HttpError(502, { error: 'gitlab_unavailable' })
        }
      }
    }
    return runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => importIssuesToInbox(ctx, me, id, { id: repo.id, path: repo.pathWithNamespace, host: host.type }, fetched))
  })

  app.get('/work-items/:id/code', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const [item] = await db().select().from(workItems).where(eq(workItems.id, id))
    if (!item || !(await canSeeProject(db(), request.me, item.projectId))) throw notFound()
    return workItemCode(db(), item, await anyConnected(app.deps))
  })

  /**
   * PM/admin sets the work item's repos at any time: added repos get an issue (queued after commit once the Dev
   * step started); a repo can be removed only while its issue does not exist yet (409 otherwise).
   */
  app.put('/work-items/:id/repos', async (request) => {
    requireStaff(request)
    const connected = await anyConnected(app.deps)
    const { id } = IdParams.parse(request.params)
    const { repoIds } = WorkItemReposPut.parse(request.body)
    const me = request.me
    const wanted = [...new Set(repoIds)]
    const { code, effects, sync } = await db().transaction(async (tx) => {
      const [ref] = await tx.select({ projectId: workItems.projectId }).from(workItems).where(eq(workItems.id, id))
      if (!ref || !(await canSeeProject(tx, me, ref.projectId))) throw notFound()
      if (!(await isPmOrAdmin(tx, me, ref.projectId))) throw forbidden()
      // Lock order project → work item; the share lock keeps the project's repos from being deleted meanwhile.
      await lockProject(tx, ref.projectId, 'share')
      const item = await lockItem(tx, id)
      if (wanted.length) {
        const own = await tx.select({ id: projectRepos.id }).from(projectRepos).where(and(eq(projectRepos.projectId, item.projectId), inArray(projectRepos.id, wanted)))
        if (own.length !== wanted.length) throw repoNotFound()
      }
      const dropped = and(eq(workItemRepos.workItemId, id), wanted.length ? notInArray(workItemRepos.repoId, wanted) : undefined)
      // A repo whose issue already exists stays linked (the issue would be orphaned).
      const withIssue = await tx.select({ r: workItemRepos.repoId }).from(workItemRepos).where(and(dropped, isNotNull(workItemRepos.issueIid))).limit(1)
      if (withIssue.length) throw invalidState()
      // 1.47.0: the repo of an imported branch stays while the branch is imported (unlink it first).
      const withImport = await tx.select({ r: workItemRepos.repoId }).from(workItemRepos).where(and(dropped, isNotNull(workItemRepos.importedBranch))).limit(1)
      if (withImport.length) throw invalidState('imported_branch')
      await tx.delete(workItemRepos).where(dropped)
      const added = wanted.length
        ? await tx.insert(workItemRepos).values(wanted.map((repoId) => ({ workItemId: id, repoId }))).onConflictDoNothing().returning({ r: workItemRepos.repoId })
        : []
      // A repo added after the Dev step started gets its issue now (before Dev, the step's start creates them).
      const sync = added.length > 0 && (await devStarted(tx, item))
      return { code: await workItemCode(tx, item, connected), effects: await latestMergedMrs(tx, [id]), sync }
    })
    await queueMrEffects(effects)
    if (sync) {
      try {
        await app.deps.jobs.send('gitlab-issue-sync', { id })
      } catch (err) {
        console.error(`jobs: failed to send gitlab-issue-sync ${id}`, err)
      }
    }
    return code
  })

  app.get('/admin/gitlab', async (request): Promise<GitLabStatus> => {
    requireAdmin(request)
    const [settings] = await db().select({ at: gitlabSettings.lastWebhookAt }).from(gitlabSettings).where(eq(gitlabSettings.id, 1))
    const lastWebhookAt = settings?.at?.toISOString() ?? null
    const gitlab = app.deps.gitlab
    if (!gitlab) return { configured: false, reachable: null, botUsername: null, lastWebhookAt }
    try {
      const user = await Promise.race([
        gitlab.currentUser(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), STATUS_TIMEOUT_MS).unref()),
      ])
      const legacy = await legacyConnection(app.deps)
      if (legacy) await rememberBotUser(db(), legacy.row.id, user)
      return { configured: true, reachable: true, botUsername: user.username, lastWebhookAt }
    } catch {
      return { configured: true, reachable: false, botUsername: null, lastWebhookAt }
    }
  })
}
