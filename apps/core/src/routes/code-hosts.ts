import {
  CodeHostCreate,
  CodeHostPatch,
  CodeHostTestInput,
  RepoSearchResult,
  type ProjectCodeHost,
  type CodeHostConnection,
  type SettingsTestResult,
} from '@yoda/shared'
import { randomUUID } from 'node:crypto'
import { and, eq, ne } from 'drizzle-orm'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { forbidden, gitlabNotConnected, HttpError, invalidState, notFound, requireAdmin, requireStaff } from '../auth/plugin.js'
import {
  clientFor,
  connectionById,
  connectionView,
  ensureLegacyConnection,
  hostScope,
  inScope,
  listConnections,
  normaliseBaseUrl,
  rememberBotUser,
  repoCounts,
  sealSecret,
  type ResolvedConnection,
} from '../code-hosts/connections.js'
import type { Tx } from '../db/client.js'
import { codeHostConnections, projectRepos } from '../db/schema.js'
import { GitLabError } from '../gitlab/client.js'
import { canManageProject } from '../projects/access.js'
import { fingerprint } from '../settings/crypto.js'
import { RateLimiter } from '../settings/rate-limit.js'
import type { SettingsStore } from '../settings/store.js'
import { runSettingsTest } from '../settings/tests.js'
import { canSeeProject } from '../work/queries.js'
import { actorOf, recentlyAuthenticated } from './admin-settings.js'

/**
 * Code host connections (docs/design/code-hosts-proposal.md §6, §7; phase 1: GitLab). Admins only, except the
 * repository search, which a project's managers use.
 *
 * - Secrets are write-only: a response says whether one is set, never the value. Setting or clearing one needs a
 *   recent sign-in (as in System settings), and every write is in the settings audit with fingerprints only.
 * - A changed base URL clears the saved token unless a new one comes in the same save (a token is never sent to a
 *   host it was not entered for).
 * - The legacy connection (the single GitLab of 1.8.x) takes only its name, scope label and enabled flag here: its
 *   URL, token and webhook secret are the `gitlab.*` settings (System settings, env locks).
 * - Every call to a host goes through the outbound rules (`safeFetch`), tests included.
 */

const IdParams = z.object({ id: z.string().uuid() })
const SearchQuery = z.object({
  connectionId: z.string().uuid(),
  search: z.string().trim().max(100).default(''),
  page: z.coerce.number().int().min(1).max(50).default(1),
})
const settingsUnavailable = () => new HttpError(503, { error: 'settings_unavailable' })
const reauthRequired = () => new HttpError(401, { error: 'reauth_required' })
const invalid = (key: string, message: string) => new HttpError(422, { error: 'invalid_settings', issues: [{ key, message }] })

export function codeHostRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  const store = (): SettingsStore => app.deps.settings ?? (() => { throw settingsUnavailable() })()
  const writeLimit = new RateLimiter([{ max: 30, windowMs: 60_000 }])
  const testLimit = new RateLimiter([{ max: 10, windowMs: 60_000 }])
  const searchLimit = new RateLimiter([{ max: 60, windowMs: 60_000 }])

  function limit(limiter: RateLimiter, request: FastifyRequest, reply: { header(k: string, v: string): unknown }) {
    const r = limiter.take(request.me.id)
    if (!r.ok) {
      reply.header('retry-after', String(r.retryAfter))
      throw new HttpError(429, { error: 'rate_limited', retryAfter: r.retryAfter })
    }
  }

  const fp = (s: SettingsStore, id: string, field: string, value: string) => s.withKey((mk) => fingerprint(mk, `code_host:${id}:${field}`, value))

  async function views(q: Tx | typeof app.deps.db = db()): Promise<CodeHostConnection[]> {
    const counts = await repoCounts(q)
    return (await listConnections(app.deps, q)).map((c) => connectionView(app.deps, c, counts.get(c.row.id) ?? 0))
  }

  async function view(id: string): Promise<CodeHostConnection> {
    const found = (await views()).find((v) => v.id === id)
    if (!found) throw notFound()
    return found
  }

  function seal(s: SettingsStore, id: string, field: 'token' | 'webhook_secret', value: string) {
    const sealed = sealSecret({ settings: s }, id, field, value)
    if (!sealed) throw new HttpError(503, { error: 'secrets_unavailable' })
    return sealed
  }

  function baseUrlOf(raw: string): string {
    const u = normaliseBaseUrl(raw)
    if (!u) throw invalid('baseUrl', 'invalid_url')
    return u
  }

  app.get('/admin/code-hosts', async (request): Promise<CodeHostConnection[]> => {
    requireAdmin(request)
    // Normally made at boot; also here for a GitLab set up since (idempotent).
    await ensureLegacyConnection(app.deps)
    return views()
  })

  app.post('/admin/code-hosts', async (request, reply): Promise<CodeHostConnection> => {
    requireAdmin(request)
    const s = store()
    limit(writeLimit, request, reply)
    const input = CodeHostCreate.parse(request.body)
    if (!recentlyAuthenticated(request)) throw reauthRequired()
    const baseUrl = baseUrlOf(input.baseUrl)
    // The first GitLab (1.8.x settings) exists before a second one, so it stays the default.
    await ensureLegacyConnection(app.deps)
    const id = randomUUID()
    const token = seal(s, id, 'token', input.token)
    const secret = seal(s, id, 'webhook_secret', input.webhookSecret)
    const actor = actorOf(request)
    await db().transaction(async (tx) => {
      const [taken] = await tx.select({ id: codeHostConnections.id }).from(codeHostConnections).where(eq(codeHostConnections.slug, input.slug))
      if (taken) throw invalid('slug', 'taken')
      const [dflt] = await tx.select({ id: codeHostConnections.id }).from(codeHostConnections).where(eq(codeHostConnections.isDefault, true)).for('update')
      const makeDefault = input.isDefault === true || !dflt
      if (makeDefault && dflt) await tx.update(codeHostConnections).set({ isDefault: false }).where(eq(codeHostConnections.id, dflt.id))
      await tx.insert(codeHostConnections).values({
        id,
        slug: input.slug,
        name: input.name,
        type: 'gitlab',
        baseUrl,
        credentialType: input.credentialType,
        scopeLabel: input.scopeLabel ?? null,
        tokenBlob: token.blob,
        tokenKeyId: token.keyId,
        webhookSecretBlob: secret.blob,
        webhookSecretKeyId: secret.keyId,
        isDefault: makeDefault,
        createdBy: request.me.id,
      })
      await s.audit(
        {
          action: 'code_host.created',
          actor,
          key: `code_host:${input.slug}`,
          newValue: { type: 'gitlab', baseUrl, name: input.name, isDefault: makeDefault, tokenFp: fp(s, id, 'token', input.token), webhookSecretFp: fp(s, id, 'webhook_secret', input.webhookSecret) },
          result: 'ok',
        },
        tx,
      )
    })
    return reply.status(201).send(await view(id))
  })

  app.patch('/admin/code-hosts/:id', async (request, reply): Promise<CodeHostConnection> => {
    requireAdmin(request)
    const s = store()
    limit(writeLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    const patch = CodeHostPatch.parse(request.body)
    const secrets = patch.token !== undefined || patch.webhookSecret !== undefined
    if (secrets && !recentlyAuthenticated(request)) throw reauthRequired()
    await db().transaction(async (tx) => {
      const [row] = await tx.select().from(codeHostConnections).where(eq(codeHostConnections.id, id)).for('update')
      if (!row) throw notFound()
      if (row.version !== patch.version) throw invalidState('version')
      if (row.legacy && (patch.slug !== undefined || patch.baseUrl !== undefined || secrets)) throw invalid('legacy', 'edit_in_gitlab_settings')
      if (patch.slug !== undefined && patch.slug !== row.slug) {
        const [taken] = await tx.select({ id: codeHostConnections.id }).from(codeHostConnections).where(and(eq(codeHostConnections.slug, patch.slug), ne(codeHostConnections.id, id)))
        if (taken) throw invalid('slug', 'taken')
      }
      const set: Partial<typeof codeHostConnections.$inferInsert> = {}
      const changed: Record<string, unknown> = {}
      if (patch.name !== undefined && patch.name !== row.name) set.name = changed.name = patch.name
      if (patch.slug !== undefined && patch.slug !== row.slug) set.slug = changed.slug = patch.slug
      if (patch.scopeLabel !== undefined && patch.scopeLabel !== row.scopeLabel) set.scopeLabel = changed.scopeLabel = patch.scopeLabel
      if (patch.enabled !== undefined && patch.enabled !== row.enabled) set.enabled = changed.enabled = patch.enabled
      let urlChanged = false
      if (patch.baseUrl !== undefined) {
        const u = baseUrlOf(patch.baseUrl)
        if (u !== row.baseUrl) {
          set.baseUrl = changed.baseUrl = u
          urlChanged = true
        }
      }
      if (patch.token) {
        const t = seal(s, id, 'token', patch.token)
        Object.assign(set, { tokenBlob: t.blob, tokenKeyId: t.keyId })
        changed.tokenFp = fp(s, id, 'token', patch.token)
      } else if (patch.token === null || (urlChanged && row.tokenBlob)) {
        // Cleared, or the URL moved without a new token: the old token is not sent to the new host.
        Object.assign(set, { tokenBlob: null, tokenKeyId: null })
        changed.tokenFp = null
      }
      if (patch.webhookSecret) {
        const w = seal(s, id, 'webhook_secret', patch.webhookSecret)
        Object.assign(set, { webhookSecretBlob: w.blob, webhookSecretKeyId: w.keyId })
        changed.webhookSecretFp = fp(s, id, 'webhook_secret', patch.webhookSecret)
      } else if (patch.webhookSecret === null) {
        Object.assign(set, { webhookSecretBlob: null, webhookSecretKeyId: null })
        changed.webhookSecretFp = null
      }
      if (!Object.keys(set).length) return
      if (urlChanged) Object.assign(set, { botUserId: null, botLogin: null, lastTestAt: null, lastTestOk: null })
      await tx
        .update(codeHostConnections)
        .set({ ...set, version: row.version + 1, updatedAt: new Date() })
        .where(eq(codeHostConnections.id, id))
      await s.audit({ action: 'code_host.updated', actor: actorOf(request), key: `code_host:${set.slug ?? row.slug}`, newValue: changed, result: 'ok' }, tx)
    })
    return view(id)
  })

  app.post('/admin/code-hosts/:id/default', async (request, reply): Promise<CodeHostConnection[]> => {
    requireAdmin(request)
    const s = store()
    limit(writeLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    await db().transaction(async (tx) => {
      const rows = await tx.select().from(codeHostConnections).for('update')
      const row = rows.find((r) => r.id === id)
      if (!row) throw notFound()
      if (row.isDefault) return
      await tx.update(codeHostConnections).set({ isDefault: false }).where(eq(codeHostConnections.isDefault, true))
      await tx.update(codeHostConnections).set({ isDefault: true, version: row.version + 1, updatedAt: new Date() }).where(eq(codeHostConnections.id, id))
      await s.audit({ action: 'code_host.default', actor: actorOf(request), key: `code_host:${row.slug}`, result: 'ok' }, tx)
    })
    return views()
  })

  app.delete('/admin/code-hosts/:id', async (request, reply) => {
    requireAdmin(request)
    const s = store()
    limit(writeLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    await db().transaction(async (tx) => {
      const [row] = await tx.select().from(codeHostConnections).where(eq(codeHostConnections.id, id)).for('update')
      if (!row) throw notFound()
      if (row.legacy) throw new HttpError(409, { error: 'connection_in_use', reason: 'legacy' })
      const [repo] = await tx.select({ id: projectRepos.id }).from(projectRepos).where(eq(projectRepos.connectionId, id)).limit(1)
      if (repo) throw new HttpError(409, { error: 'connection_in_use', reason: 'repos' })
      await tx.delete(codeHostConnections).where(eq(codeHostConnections.id, id))
      // The default moves to the oldest remaining connection, so a bare path still has somewhere to go.
      if (row.isDefault) {
        const [next] = await tx.select({ id: codeHostConnections.id }).from(codeHostConnections).orderBy(codeHostConnections.createdAt).limit(1)
        if (next) await tx.update(codeHostConnections).set({ isDefault: true }).where(eq(codeHostConnections.id, next.id))
      }
      await s.audit({ action: 'code_host.deleted', actor: actorOf(request), key: `code_host:${row.slug}`, result: 'ok' }, tx)
    })
    return reply.status(204).send()
  })

  /**
   * Tests a draft or a saved connection through the outbound rules: reachability and `GET /user`, then the token's
   * scopes and expiry. A saved token is used only with the saved URL. A saved connection's result is kept.
   */
  app.post('/admin/code-hosts/test', async (request, reply): Promise<SettingsTestResult> => {
    requireAdmin(request)
    const s = store()
    limit(testLimit, request, reply)
    const input = CodeHostTestInput.parse(request.body)
    let saved: ResolvedConnection | null = null
    if (input.id) {
      saved = await connectionById(app.deps, input.id)
      if (!saved) throw notFound()
    }
    const draftUrl = input.baseUrl !== undefined ? baseUrlOf(input.baseUrl) : undefined
    const url = draftUrl ?? saved?.baseUrl ?? undefined
    const urlMoved = draftUrl !== undefined && draftUrl !== saved?.baseUrl
    const token = input.token ?? (urlMoved ? undefined : (saved?.token ?? undefined))
    const ctx = {
      get: ((key: string) => (key === 'gitlab.url' ? url : key === 'gitlab.token' ? token : undefined)) as Parameters<typeof runSettingsTest>[1]['get'],
      policy: app.deps.outbound ?? {},
      storage: app.deps.storage,
    }
    const result = await runSettingsTest('gitlab', ctx)
    await s.recordTest('gitlab', 'gitlab', result.ok ? 'ok' : (result.checks.find((c) => !c.ok)?.code ?? 'failed'), actorOf(request))
    if (saved && !urlMoved && input.token === undefined) {
      await db().update(codeHostConnections).set({ lastTestAt: new Date(), lastTestOk: result.ok }).where(eq(codeHostConnections.id, saved.row.id))
      const user = result.checks.find((c) => c.id === 'user' && c.ok)?.detail?.username
      if (typeof user === 'string') {
        // The status check's client knows the id; remember the login now and the id on the next status call.
        const client = clientFor(app.deps, saved)
        const me = await client?.currentUser().catch(() => null)
        if (me) await rememberBotUser(db(), saved.row.id, me)
      }
    }
    return result
  })

  /** The enabled connections a project's managers can link repos through (no secrets, no status). */
  app.get('/projects/:id/code-hosts', async (request): Promise<ProjectCodeHost[]> => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    if (!(await canSeeProject(db(), request.me, id))) throw notFound()
    if (!(await canManageProject(db(), request.me, id))) throw forbidden()
    await ensureLegacyConnection(app.deps)
    return (await listConnections(app.deps))
      .filter((c) => c.row.enabled)
      .map((c) => ({ id: c.row.id, slug: c.row.slug, name: c.row.name, type: c.row.type as 'gitlab', host: c.host, baseUrl: c.baseUrl, isDefault: c.row.isDefault, connected: clientFor(app.deps, c) !== null }))
  })

  /** A project's managers search the repos a connection can see (the "Link a repository" dialog). */
  app.get('/projects/:id/repo-search', async (request, reply): Promise<RepoSearchResult> => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const q = SearchQuery.parse(request.query)
    const me = request.me
    if (!(await canSeeProject(db(), me, id))) throw notFound()
    if (!(await canManageProject(db(), me, id))) throw forbidden()
    limit(searchLimit, request, reply)
    const conn = await connectionById(app.deps, q.connectionId)
    if (!conn) throw notFound()
    const client = clientFor(app.deps, conn)
    if (!client) throw gitlabNotConnected()
    let found
    try {
      found = await client.searchProjects({ search: q.search, page: q.page })
    } catch (err) {
      if (err instanceof GitLabError && err.code === 'forbidden') throw gitlabNotConnected()
      throw new HttpError(502, { error: 'gitlab_unavailable' })
    }
    const scope = await hostScope(app.deps, conn.row.id)
    const linked = new Set(
      (await db().select({ gid: projectRepos.gitlabProjectId }).from(projectRepos).where(and(eq(projectRepos.projectId, id), inScope(scope)))).map((r) => r.gid),
    )
    return {
      items: found.items
        .filter((p) => /^https?:\/\//i.test(p.web_url))
        .map((p) => ({
          externalId: p.id,
          path: p.path_with_namespace.slice(0, 300),
          webUrl: p.web_url,
          defaultBranch: p.default_branch,
          lastActivityAt: p.last_activity_at,
          linked: linked.has(p.id),
        })),
      more: found.more,
    }
  })
}
