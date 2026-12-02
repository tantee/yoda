import {
  CodeHostCreate,
  CodeHostPatch,
  CodeHostTestInput,
  codeHostWebhookPath,
  GITHUB_COM,
  GitHubManifestComplete,
  GitHubManifestStart,
  githubTokenKind,
  RepoSearchResult,
  type GitHubManifestForm,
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
  hostFor,
  connectionById,
  connectionView,
  ensureLegacyConnection,
  githubHostFor,
  installationsOf,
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
import { HostError } from '../code-hosts/host.js'
import { canManageProject } from '../projects/access.js'
import { GitHubClient, githubApiUrl, type GitHubAuth } from '../github/client.js'
import { GitHubHost } from '../github/host.js'
import { upsertInstallation } from '../github/webhook.js'
import { deriveKey } from '../settings/crypto.js'
import { codeHostInstallations } from '../db/schema.js'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { outboundFetch } from '../settings/outbound.js'
import { and as andWhere, notInArray } from 'drizzle-orm'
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
    const installations = await installationsOf(q)
    return (await listConnections(app.deps, q)).map((c) => connectionView(app.deps, c, counts.get(c.row.id) ?? 0, installations))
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

  const fetchOutbound = (url: string, init: RequestInit) => outboundFetch(app.deps.outbound ?? {}, { timeoutMs: 10_000 })(url, init)
  const githubApi = () => app.deps.githubApiUrl ?? githubApiUrl(GITHUB_COM)

  /** Runs one test step: its time, and a short code on failure (never a server's text). */
  type StepDetail = Record<string, string | number | boolean | string[] | null>
  type StepOut = { ok: boolean; code?: string; warning?: boolean; detail?: StepDetail }
  async function step(id: string, fn: () => Promise<{ ok: boolean; code?: string; warning?: boolean; detail?: StepDetail }>): Promise<SettingsTestResult["checks"][number]> {
    const started = performance.now()
    const ms = () => Math.round(performance.now() - started)
    try {
      const r = await fn()
      return { id, ok: r.ok, ms: ms(), ...(r.code ? { code: r.code } : {}), ...(r.warning ? { warning: true } : {}), ...(r.detail ? { detail: r.detail } : {}) }
    } catch (err) {
      const e = err as { code?: string; status?: number | null; message?: string }
      const refused = /outbound rules \(([a-z_]+)\)/.exec(e.message ?? '')?.[1]
      const code = refused ?? (e.status === 401 || e.status === 403 ? 'auth_rejected' : e.status === null ? 'unreachable' : 'failed')
      return { id, ok: false, ms: ms(), code }
    }
  }

  /**
   * GitHub's test: who the credential acts as (`GET /user`, or the App's own `GET /app`), then what it may do: a
   * classic token needs the `repo` scope, a fine-grained one is listed as such; a token that expires within 30 days
   * is a warning. A saved App is tested with its key; a typed token replaces the saved credential for the test.
   */
  async function githubTest(saved: ResolvedConnection | null, token: string | undefined, tokenTyped: boolean): Promise<SettingsTestResult> {
    const app_ = saved?.row.credentialType === 'app' && !tokenTyped
    if (!token) return { action: 'gitlab', ok: false, checks: [{ id: 'user', ok: false, ms: 0, code: 'secret_required' }] }
    const auth: GitHubAuth = app_ ? { kind: 'app', appId: saved!.row.appId!, privateKey: token } : { kind: 'token', token }
    const client = new GitHubClient({ apiUrl: githubApi(), auth, policy: app.deps.outbound ?? {}, retryBaseMs: 200 })
    let headers: Headers | null = null
    const checks = [
      await step('user', async () => {
        if (app_) {
          const r = await client.request<{ slug: string }>('GET', '/app', undefined, { as: 'app' })
          return { ok: true, detail: { username: `${r.data.slug}[bot]`.slice(0, 64) } }
        }
        const r = await client.request<{ login: string }>('GET', '/user')
        headers = r.headers
        return { ok: true, detail: { username: String(r.data.login).slice(0, 64) } }
      }),
    ]
    if (!checks[0]!.ok) return { action: 'gitlab', ok: false, checks }
    checks.push(
      await step('scopes', async (): Promise<StepOut> => {
        if (app_) {
          const n = (await client.request<unknown[]>('GET', '/app/installations?per_page=100', undefined, { as: 'app' })).data.length
          return { ok: true, detail: { installations: n } }
        }
        const h = headers as Headers | null
        const expiry = h?.get('github-authentication-token-expiration') ?? null
        const left = expiry ? Date.parse(expiry.replace(' UTC', 'Z').replace(' ', 'T')) - Date.now() : NaN
        const raw = h?.get('x-oauth-scopes')
        if (githubTokenKind(token) === 'classic_pat' && raw !== null && raw !== undefined) {
          const scopes = raw.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 20)
          if (!scopes.includes('repo')) return { ok: false, code: 'missing_scope', detail: { scopes, expiresAt: expiry } }
          if (left < 30 * 86_400_000) return { ok: true, warning: true, code: 'expires_soon', detail: { scopes, expiresAt: expiry } }
          return { ok: true, detail: { scopes, expiresAt: expiry } }
        }
        if (left < 30 * 86_400_000) return { ok: true, warning: true, code: 'expires_soon', detail: { scopes: ['fine-grained'], expiresAt: expiry } }
        return { ok: true, detail: { scopes: ['fine-grained'], expiresAt: expiry } }
      }),
    )
    return { action: 'gitlab', ok: checks.every((c) => c.ok), checks }
  }

  // --- GitHub App manifest flow (§6.2) ------------------------------------------------------------------------

  const STATE_TTL_MS = 60 * 60_000
  function stateKey(s: SettingsStore): Buffer {
    const k = s.withKey((mk) => deriveKey(mk, 'yoda-code-host-github-manifest'))
    if (!k) throw new HttpError(503, { error: 'secrets_unavailable' })
    return k
  }
  type ManifestState = { d: string; n: string; s: string; a: string; e: number }
  function signState(s: SettingsStore, st: ManifestState): string {
    const body = Buffer.from(JSON.stringify(st)).toString('base64url')
    return `${body}.${createHmac('sha256', stateKey(s)).update(body).digest('base64url')}`
  }
  function readState(s: SettingsStore, raw: string, adminId: string): ManifestState {
    const [body, sig] = raw.split('.')
    const want = createHmac('sha256', stateKey(s)).update(body ?? '').digest()
    const given = Buffer.from(sig ?? '', 'base64url')
    if (!body || given.length !== want.length || !timingSafeEqual(given, want)) throw invalid('state', 'invalid')
    const st = JSON.parse(Buffer.from(body, 'base64url').toString()) as ManifestState
    // Bound to the admin who started it, and to GitHub's hour for the code.
    if (st.a !== adminId || st.e < Date.now()) throw invalid('state', 'expired')
    return st
  }

  /** The permissions and events a Yoda App asks for (§7.4). Contents write is only ever used for runner tokens (phase 3). */
  const APP_PERMISSIONS = {
    metadata: 'read',
    contents: 'write',
    issues: 'write',
    pull_requests: 'write',
    checks: 'read',
    statuses: 'read',
    actions: 'read',
    deployments: 'read',
  }
  // `push`: knowledge citing a changed file becomes due for review (1.21.0); an App made earlier asks for it once an admin adds the event.
  const APP_EVENTS = ['pull_request', 'issue_comment', 'check_suite', 'check_run', 'status', 'workflow_run', 'deployment_status', 'push']

  app.post('/admin/code-hosts/github/manifest', async (request, reply): Promise<GitHubManifestForm> => {
    requireAdmin(request)
    const s = store()
    limit(writeLimit, request, reply)
    const input = GitHubManifestStart.parse(request.body)
    if (!recentlyAuthenticated(request)) throw reauthRequired()
    const [taken] = await db().select({ id: codeHostConnections.id }).from(codeHostConnections).where(eq(codeHostConnections.slug, input.slug))
    if (taken) throw invalid('slug', 'taken')
    const portal = app.deps.config.portalUrl.replace(/\/+$/, '')
    const draftId = randomUUID()
    const state = signState(s, { d: draftId, n: input.name, s: input.slug, a: request.me.id, e: Date.now() + STATE_TTL_MS })
    const manifest = {
      name: input.appName,
      url: portal,
      hook_attributes: { url: `${portal}${codeHostWebhookPath('github', draftId)}`, active: true },
      redirect_url: `${portal}/admin/code-hosts/github/callback`,
      public: false,
      default_permissions: APP_PERMISSIONS,
      default_events: APP_EVENTS,
    }
    const where = input.owner.type === 'org' ? `/organizations/${encodeURIComponent(input.owner.login)}/settings/apps/new` : '/settings/apps/new'
    return { action: `${GITHUB_COM}${where}?state=${encodeURIComponent(state)}`, manifest: JSON.stringify(manifest), state }
  })

  /**
   * GitHub redirected back with a code: it is exchanged (once, within GitHub's hour) for the App's id, slug, client
   * id, private key and webhook secret. The key and secret are sealed; the client secret is dropped (Yoda does not
   * act on behalf of users). The connection gets the id its webhook URL was made with.
   */
  app.post('/admin/code-hosts/github/manifest/complete', async (request, reply) => {
    requireAdmin(request)
    const s = store()
    limit(writeLimit, request, reply)
    const { code, state } = GitHubManifestComplete.parse(request.body)
    if (!recentlyAuthenticated(request)) throw reauthRequired()
    const st = readState(s, state, request.me.id)
    const [exists] = await db().select({ id: codeHostConnections.id }).from(codeHostConnections).where(eq(codeHostConnections.id, st.d))
    if (exists) throw invalidState('used')
    type Conversion = { id: number; slug: string; client_id: string; pem: string; webhook_secret: string | null }
    let conv: Conversion
    try {
      const res = await fetchOutbound(`${githubApi()}/app-manifests/${encodeURIComponent(code)}/conversions`, {
        method: 'POST',
        headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
      })
      if (!res.ok) throw new HttpError(res.status === 404 || res.status === 422 ? 422 : 502, { error: res.status === 404 || res.status === 422 ? 'invalid_settings' : 'gitlab_unavailable', ...(res.status === 404 || res.status === 422 ? { issues: [{ key: 'code', message: 'expired' }] } : {}) })
      conv = (await res.json()) as Conversion
    } catch (err) {
      if (err instanceof HttpError) throw err
      throw new HttpError(502, { error: 'gitlab_unavailable' })
    }
    if (!conv?.id || !conv.slug || !conv.pem || !conv.webhook_secret) throw new HttpError(502, { error: 'gitlab_unavailable' })
    const key = seal(s, st.d, 'token', conv.pem)
    const secret = seal(s, st.d, 'webhook_secret', conv.webhook_secret)
    await db().transaction(async (tx) => {
      const [taken] = await tx.select({ id: codeHostConnections.id }).from(codeHostConnections).where(eq(codeHostConnections.slug, st.s))
      const slug = taken ? `${st.s.slice(0, 33)}-${st.d.slice(0, 6)}` : st.s
      const [dflt] = await tx.select({ id: codeHostConnections.id }).from(codeHostConnections).where(eq(codeHostConnections.isDefault, true)).for('update')
      await tx.insert(codeHostConnections).values({
        id: st.d,
        slug,
        name: st.n,
        type: 'github',
        baseUrl: GITHUB_COM,
        credentialType: 'app',
        appId: String(conv.id),
        appSlug: conv.slug.slice(0, 100),
        clientId: (conv.client_id ?? '').slice(0, 100) || null,
        tokenBlob: key.blob,
        tokenKeyId: key.keyId,
        webhookSecretBlob: secret.blob,
        webhookSecretKeyId: secret.keyId,
        isDefault: !dflt,
        createdBy: request.me.id,
      })
      await s.audit(
        {
          action: 'code_host.created',
          actor: actorOf(request),
          key: `code_host:${slug}`,
          newValue: { type: 'github', credentialType: 'app', appId: String(conv.id), appSlug: conv.slug, name: st.n, keyFp: fp(s, st.d, 'token', conv.pem), webhookSecretFp: fp(s, st.d, 'webhook_secret', conv.webhook_secret!) },
          result: 'ok',
        },
        tx,
      )
    })
    return reply.status(201).send({ connection: await view(st.d), installUrl: `${GITHUB_COM}/apps/${encodeURIComponent(conv.slug)}/installations/new` })
  })

  /** Reads where a GitHub App is installed (also kept current by its `installation` webhooks). */
  app.post('/admin/code-hosts/:id/installations/refresh', async (request, reply): Promise<CodeHostConnection> => {
    requireAdmin(request)
    limit(testLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    const c = await connectionById(app.deps, id)
    if (!c) throw notFound()
    if (c.row.credentialType !== 'app') throw invalidState('not_app')
    const host = githubHostFor(app.deps, c)
    if (!host) throw gitlabNotConnected()
    type Inst = { id: number; account: { login: string; type: string }; repository_selection?: string; suspended_at?: string | null }
    let list: Inst[]
    try {
      list = (await host.client.request<Inst[]>('GET', '/app/installations?per_page=100', undefined, { as: 'app' })).data
    } catch {
      throw new HttpError(502, { error: 'gitlab_unavailable' })
    }
    await db().transaction(async (tx) => {
      for (const i of list) {
        await upsertInstallation(tx, id, {
          id: i.id,
          accountLogin: i.account.login.slice(0, 255),
          accountType: i.account.type.slice(0, 40),
          repositorySelection: (i.repository_selection ?? 'selected').slice(0, 20),
          suspendedAt: i.suspended_at ? new Date(i.suspended_at) : null,
        })
      }
      await tx
        .delete(codeHostInstallations)
        .where(andWhere(eq(codeHostInstallations.connectionId, id), list.length ? notInArray(codeHostInstallations.installationId, list.map((i) => i.id)) : undefined))
    })
    return view(id)
  })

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
        type: input.type,
        baseUrl,
        credentialType: input.type === 'github' ? githubTokenKind(input.token) : 'access_token',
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
          newValue: { type: input.type, baseUrl, name: input.name, isDefault: makeDefault, tokenFp: fp(s, id, 'token', input.token), webhookSecretFp: fp(s, id, 'webhook_secret', input.webhookSecret) },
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
        // GitHub Enterprise Server is phase 4: a GitHub connection stays on github.com.
        if (row.type === 'github' && u !== GITHUB_COM) throw invalid('baseUrl', 'github_com_only')
        if (u !== row.baseUrl) {
          set.baseUrl = changed.baseUrl = u
          urlChanged = true
        }
      }
      if (patch.token) {
        const t = seal(s, id, 'token', patch.token)
        Object.assign(set, { tokenBlob: t.blob, tokenKeyId: t.keyId })
        // A GitHub token's kind follows the new token (an App's token field is its private key).
        if (row.type === 'github' && row.credentialType !== 'app') set.credentialType = githubTokenKind(patch.token)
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
    const type = saved?.row.type ?? input.type
    const result = type === 'github' ? await githubTest(saved, token, input.token !== undefined) : await runSettingsTest('gitlab', ctx)
    await s.recordTest('gitlab', 'gitlab', result.ok ? 'ok' : (result.checks.find((c) => !c.ok)?.code ?? 'failed'), actorOf(request))
    if (saved && !urlMoved && input.token === undefined) {
      await db().update(codeHostConnections).set({ lastTestAt: new Date(), lastTestOk: result.ok }).where(eq(codeHostConnections.id, saved.row.id))
      const user = result.checks.find((c) => c.id === 'user' && c.ok)?.detail?.username
      if (type === 'github' && result.ok) {
        // An App's bot id is read with one of its installations' tokens (the App JWT cannot read users).
        const host = githubHostFor(app.deps, saved)
        if (host && saved.row.credentialType === 'app') host.setInstallations((await installationsOf(db(), saved.row.id)).filter((i) => !i.suspendedAt).map((i) => i.installationId))
        const me = await host?.whoami().catch(() => null)
        if (me) await rememberBotUser(db(), saved.row.id, { id: me.id, username: me.login })
      }
      if (type === 'gitlab' && typeof user === 'string') {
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
      .map((c) => ({
        id: c.row.id,
        slug: c.row.slug,
        name: c.row.name,
        type: c.row.type as 'gitlab' | 'github',
        host: c.host,
        baseUrl: c.baseUrl,
        isDefault: c.row.isDefault,
        credentialType: c.row.credentialType as ProjectCodeHost['credentialType'],
        connected: hostFor(app.deps, c) !== null,
      }))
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
    const host = hostFor(app.deps, conn)
    if (!host) throw gitlabNotConnected()
    if (host instanceof GitHubHost) host.setInstallations((await installationsOf(db(), conn.row.id)).filter((i) => !i.suspendedAt).map((i) => i.installationId))
    let found
    try {
      found = await host.searchRepos({ search: q.search, page: q.page })
    } catch (err) {
      if (err instanceof HostError && err.code === 'forbidden') throw gitlabNotConnected()
      throw new HttpError(502, { error: 'gitlab_unavailable' })
    }
    const scope = await hostScope(app.deps, conn.row.id)
    const linked = new Set(
      (await db().select({ gid: projectRepos.externalId }).from(projectRepos).where(and(eq(projectRepos.projectId, id), inScope(scope)))).map((r) => r.gid),
    )
    return {
      items: found.items
        .filter((p) => /^https?:\/\//i.test(p.webUrl))
        .map((p) => ({
          externalId: p.externalId,
          path: p.path.slice(0, 300),
          webUrl: p.webUrl,
          defaultBranch: p.defaultBranch,
          lastActivityAt: p.lastActivityAt,
          linked: linked.has(p.externalId),
        })),
      more: found.more,
    }
  })
}
