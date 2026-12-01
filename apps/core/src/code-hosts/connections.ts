import { codeHostWebhookPath, LEGACY_GITLAB_WEBHOOK_PATH, type CodeHostConnection } from '@yoda/shared'
import { createHash } from 'node:crypto'
import { and, asc, count, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { codeHostConnections, codeHostInstallations, projectRepos } from '../db/schema.js'
import type { Config } from '../config.js'
import { GitLabClient } from '../gitlab/client.js'
import { GitLabHost } from '../gitlab/host.js'
import { GitHubClient, githubApiUrl } from '../github/client.js'
import { GitHubHost } from '../github/host.js'
import type { CodeHost, HostRepoRef } from './host.js'
import type { OutboundPolicy } from '../settings/outbound.js'
import type { SettingsStore } from '../settings/store.js'

/**
 * Code host connections (docs/design/code-hosts-proposal.md §3, phase 1: GitLab only).
 *
 * - A connection is a base URL plus a credential. Several may share a host (one group access token per group):
 *   they form a **host group**, and a webhook through any of them serves repos linked through all of them.
 * - Secrets are sealed with the settings master key (`SettingsStore.seal`, AAD `code_host:<id>:<field>`), never
 *   returned, and re-wrapped by a master key rotation (local/master-key.ts).
 * - The **legacy** connection is the single GitLab of 1.8.x: its URL, token and webhook secret are the `gitlab.*`
 *   settings (environment or stored, so env locks and the settings audit keep working) and its client is the
 *   settings-built `deps.gitlab`. A repo with no connection yet (before the boot backfill) is treated as legacy.
 * - Rows are read on every use (single-row queries); only the clients are cached, by URL and token, so a change on
 *   another core instance applies on the next call.
 */

export type CodeHostDeps = {
  db: Db
  config: Config
  /** The legacy connection's client (settings-built); null when `gitlab.url` / `gitlab.token` are not set. */
  gitlab: GitLabClient | null
  settings?: SettingsStore
  outbound?: OutboundPolicy
  /** Replaces `https://api.github.com` (tests point it at a fake GitHub). */
  githubApiUrl?: string
}

type Conn = Db | Tx
export type ConnectionRow = typeof codeHostConnections.$inferSelect

export const LEGACY_SLUG = 'gitlab'

export type ResolvedConnection = {
  row: ConnectionRow
  baseUrl: string | null
  /** The origin shared by a host group (`https://gitlab.example.org:443`); null without a URL. */
  host: string | null
  token: string | null
  webhookSecret: string | null
  /** A stored secret that the master key does not open. */
  secretUnreadable: boolean
}

export const codeHostAad = (id: string, field: 'token' | 'webhook_secret') => `code_host:${id}:${field}`

/**
 * A base URL as stored: http(s), no credentials, query or fragment, no trailing slash. A path is kept (GitLab under
 * a relative URL root). Null when the input is not such a URL.
 */
export function normaliseBaseUrl(raw: string): string | null {
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  if (u.username || u.password || u.search || u.hash) return null
  const path = u.pathname.replace(/\/+$/, '')
  return `${u.protocol}//${u.host.toLowerCase()}${path}`
}

/** The origin with the default port made explicit, so `https://h` and `https://h:443` group together. */
export function hostKey(baseUrl: string | null | undefined): string | null {
  if (!baseUrl) return null
  try {
    const u = new URL(baseUrl)
    const port = u.port || (u.protocol === 'https:' ? '443' : '80')
    return `${u.protocol}//${u.hostname.toLowerCase()}:${port}`
  } catch {
    return null
  }
}

function openSecret(deps: CodeHostDeps, id: string, field: 'token' | 'webhook_secret', blob: Buffer | null, keyId: string | null): { value: string | null; unreadable: boolean } {
  if (!blob || !keyId) return { value: null, unreadable: false }
  const value = deps.settings?.open(codeHostAad(id, field), blob, keyId) ?? null
  return { value, unreadable: value === null }
}

export function resolveConnection(deps: CodeHostDeps, row: ConnectionRow): ResolvedConnection {
  if (row.legacy) {
    const baseUrl = deps.config.gitlabUrl ?? null
    return {
      row,
      baseUrl,
      host: hostKey(baseUrl),
      token: deps.config.gitlabToken ?? null,
      webhookSecret: deps.config.gitlabWebhookSecret ?? null,
      secretUnreadable: false,
    }
  }
  const token = openSecret(deps, row.id, 'token', row.tokenBlob, row.tokenKeyId)
  const secret = openSecret(deps, row.id, 'webhook_secret', row.webhookSecretBlob, row.webhookSecretKeyId)
  return {
    row,
    baseUrl: row.baseUrl,
    host: hostKey(row.baseUrl),
    token: token.value,
    webhookSecret: secret.value,
    secretUnreadable: token.unreadable || secret.unreadable,
  }
}

/** Seals a secret for a connection's row; null when the master key is not usable (or there is no store). */
export function sealSecret(deps: Pick<CodeHostDeps, 'settings'>, id: string, field: 'token' | 'webhook_secret', value: string): { blob: Buffer; keyId: string } | null {
  return deps.settings?.seal(codeHostAad(id, field), value) ?? null
}

export async function listConnections(deps: CodeHostDeps, q: Conn = deps.db): Promise<ResolvedConnection[]> {
  const rows = await q.select().from(codeHostConnections).orderBy(asc(codeHostConnections.createdAt), asc(codeHostConnections.id))
  return rows.map((r) => resolveConnection(deps, r))
}

export async function connectionById(deps: CodeHostDeps, id: string, q: Conn = deps.db): Promise<ResolvedConnection | null> {
  const [row] = await q.select().from(codeHostConnections).where(eq(codeHostConnections.id, id))
  return row ? resolveConnection(deps, row) : null
}

export async function legacyConnection(deps: CodeHostDeps, q: Conn = deps.db): Promise<ResolvedConnection | null> {
  const [row] = await q.select().from(codeHostConnections).where(eq(codeHostConnections.legacy, true))
  return row ? resolveConnection(deps, row) : null
}

export async function defaultConnection(deps: CodeHostDeps, q: Conn = deps.db): Promise<ResolvedConnection | null> {
  const [row] = await q.select().from(codeHostConnections).where(eq(codeHostConnections.isDefault, true))
  return row ? resolveConnection(deps, row) : null
}

const clientCache = new WeakMap<Db, Map<string, { key: string; client: GitLabClient }>>()

/** The client for a connection: null when it is disabled or has no URL or token it can read. */
export function clientFor(deps: CodeHostDeps, c: ResolvedConnection): GitLabClient | null {
  if (!c.row.enabled) return null
  if (c.row.legacy) return deps.gitlab
  if (!c.baseUrl || !c.token || c.row.type !== 'gitlab') return null
  let byId = clientCache.get(deps.db)
  if (!byId) clientCache.set(deps.db, (byId = new Map()))
  const key = `${c.baseUrl}\0${createHash('sha256').update(c.token).digest('hex')}`
  const hit = byId.get(c.row.id)
  if (hit?.key === key) return hit.client
  const client = new GitLabClient({ baseUrl: c.baseUrl, token: c.token, policy: deps.outbound ?? {} })
  if (c.row.botUserId && c.row.botLogin && /^\d+$/.test(c.row.botUserId)) client.botUser = { id: Number(c.row.botUserId), username: c.row.botLogin }
  byId.set(c.row.id, { key, client })
  return client
}

/** The host adapter for a connection (`CodeHost`): null when it is disabled or not set up. */
export function hostFor(deps: CodeHostDeps, c: ResolvedConnection): CodeHost | null {
  if (c.row.type === 'gitlab') {
    const client = clientFor(deps, c)
    return client ? new GitLabHost(client) : null
  }
  return githubHostFor(deps, c)
}

const githubCache = new WeakMap<Db, Map<string, { key: string; client: GitHubClient }>>()

/** A GitHub connection's adapter; the client (and its installation tokens) is cached by URL and credential. */
export function githubHostFor(deps: CodeHostDeps, c: ResolvedConnection): GitHubHost | null {
  if (!c.row.enabled || c.row.type !== 'github' || !c.baseUrl || !c.token) return null
  if (c.row.credentialType === 'app' && !c.row.appId) return null
  let byId = githubCache.get(deps.db)
  if (!byId) githubCache.set(deps.db, (byId = new Map()))
  const key = `${c.baseUrl}\0${c.row.credentialType}\0${c.row.appId ?? ''}\0${createHash('sha256').update(c.token).digest('hex')}`
  let client = byId.get(c.row.id)?.key === key ? byId.get(c.row.id)!.client : null
  if (!client) {
    client = new GitHubClient({
      apiUrl: deps.githubApiUrl ?? githubApiUrl(c.baseUrl),
      auth: c.row.credentialType === 'app' ? { kind: 'app', appId: c.row.appId!, privateKey: c.token } : { kind: 'token', token: c.token },
      policy: deps.outbound ?? {},
    })
    byId.set(c.row.id, { key, client })
  }
  const bot = c.row.botUserId && c.row.botLogin && /^\d+$/.test(c.row.botUserId) ? { id: Number(c.row.botUserId), login: c.row.botLogin } : null
  return new GitHubHost(client, { appSlug: c.row.appSlug, bot })
}

/** The host adapter for a repo's calls (its connection's; the legacy GitLab for a repo linked before 1.9.0). */
export async function hostForRepo(deps: CodeHostDeps, repo: { connectionId: string | null }, q: Conn = deps.db): Promise<CodeHost | null> {
  if (!repo.connectionId) return deps.gitlab ? new GitLabHost(deps.gitlab) : null
  const c = await connectionById(deps, repo.connectionId, q)
  return c ? hostFor(deps, c) : null
}

/** How core addresses a linked repo on its host. */
export const repoRef = (r: { externalId: number; pathWithNamespace: string; installationId?: number | null }): HostRepoRef => ({
  externalId: r.externalId,
  path: r.pathWithNamespace,
  installationId: r.installationId ?? null,
})

/** The client for a repo's calls: its connection's, or the legacy client for a repo linked before 1.9.0. */
export async function clientForRepo(deps: CodeHostDeps, repo: { connectionId: string | null }, q: Conn = deps.db): Promise<GitLabClient | null> {
  if (!repo.connectionId) return deps.gitlab
  const c = await connectionById(deps, repo.connectionId, q)
  return c ? clientFor(deps, c) : null
}

/** True when any connection (or the legacy settings) can make calls: what "GitLab connected" means now. */
export async function anyConnected(deps: CodeHostDeps, q: Conn = deps.db): Promise<boolean> {
  const all = await listConnections(deps, q)
  if (all.some((c) => hostFor(deps, c) !== null)) return true
  // Before the legacy row exists (repos not backfilled yet), the settings-built client still counts.
  return deps.gitlab !== null && !all.some((c) => c.row.legacy)
}

/** The connections a webhook through `connectionId` speaks for: its host group (and repos not yet backfilled, for legacy). */
export type RepoScope = { ids: string[]; unassigned: boolean }

export async function hostScope(deps: CodeHostDeps, connectionId: string, q: Conn = deps.db): Promise<RepoScope> {
  const all = await listConnections(deps, q)
  const me = all.find((c) => c.row.id === connectionId)
  if (!me) return { ids: [], unassigned: false }
  const group = me.host ? all.filter((c) => c.host === me.host) : [me]
  return { ids: group.map((c) => c.row.id), unassigned: group.some((c) => c.row.legacy) }
}

/** `project_repos` rows inside a scope. */
export function inScope(scope: RepoScope): SQL {
  const parts: SQL[] = []
  if (scope.ids.length) parts.push(inArray(projectRepos.connectionId, scope.ids))
  if (scope.unassigned) parts.push(isNull(projectRepos.connectionId))
  return parts.length ? or(...parts)! : sql`false`
}

/**
 * Creates the legacy connection the first time core runs 1.9.0 where a GitLab is (or was) used: `gitlab.url` set,
 * a legacy client injected (tests), or repos already linked. Then puts every repo without a connection on it.
 * Idempotent; serialised by an advisory lock so two instances booting together create one row.
 */
export async function ensureLegacyConnection(deps: CodeHostDeps): Promise<string | null> {
  return deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('code-hosts:legacy'))`)
    let [legacy] = await tx.select({ id: codeHostConnections.id }).from(codeHostConnections).where(eq(codeHostConnections.legacy, true))
    if (!legacy) {
      const [repos] = await tx.select({ n: count() }).from(projectRepos)
      const used = !!deps.config.gitlabUrl || deps.gitlab !== null || (repos?.n ?? 0) > 0
      if (!used) return null
      const [taken] = await tx.select({ id: codeHostConnections.id }).from(codeHostConnections).where(eq(codeHostConnections.slug, LEGACY_SLUG))
      const [dflt] = await tx.select({ id: codeHostConnections.id }).from(codeHostConnections).where(eq(codeHostConnections.isDefault, true))
      ;[legacy] = await tx
        .insert(codeHostConnections)
        .values({ slug: taken ? `${LEGACY_SLUG}-legacy` : LEGACY_SLUG, name: 'GitLab', type: 'gitlab', legacy: true, isDefault: !dflt })
        .returning({ id: codeHostConnections.id })
    }
    await tx.update(projectRepos).set({ connectionId: legacy!.id }).where(isNull(projectRepos.connectionId))
    return legacy!.id
  })
}

/** Legacy `gitlab.*` keys the environment sets (locked in the UI). */
function envLocked(deps: CodeHostDeps): string[] {
  const s = deps.settings
  if (!s) return []
  return (['gitlab.url', 'gitlab.token', 'gitlab.webhookSecret'] as const).filter((k) => s.fromEnv(k))
}

export async function repoCounts(q: Conn): Promise<Map<string, number>> {
  const rows = await q.select({ id: projectRepos.connectionId, n: count() }).from(projectRepos).groupBy(projectRepos.connectionId)
  return new Map(rows.filter((r) => r.id).map((r) => [r.id!, r.n]))
}

export type InstallationRow = typeof codeHostInstallations.$inferSelect

export async function installationsOf(q: Conn, connectionId?: string): Promise<InstallationRow[]> {
  const rows = await q
    .select()
    .from(codeHostInstallations)
    .where(connectionId ? eq(codeHostInstallations.connectionId, connectionId) : undefined)
    .orderBy(asc(codeHostInstallations.accountLogin), asc(codeHostInstallations.installationId))
  return rows
}

export function connectionView(deps: CodeHostDeps, c: ResolvedConnection, repoCount: number, installations: InstallationRow[] = []): CodeHostConnection {
  const r = c.row
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    type: r.type as 'gitlab' | 'github',
    baseUrl: c.baseUrl,
    host: c.host,
    credentialType: r.credentialType as CodeHostConnection['credentialType'],
    scopeLabel: r.scopeLabel,
    isDefault: r.isDefault,
    enabled: r.enabled,
    legacy: r.legacy,
    runnerCredentials: 'runner',
    tokenSet: !!c.token || (!r.legacy && !!r.tokenBlob),
    webhookSecretSet: !!c.webhookSecret || (!r.legacy && !!r.webhookSecretBlob),
    secretUnreadable: c.secretUnreadable,
    envLocked: r.legacy ? envLocked(deps) : [],
    botLogin: r.botLogin,
    lastWebhookAt: r.lastWebhookAt?.toISOString() ?? null,
    lastTestAt: r.lastTestAt?.toISOString() ?? null,
    lastTestOk: r.lastTestOk,
    repoCount,
    webhookPath: codeHostWebhookPath(r.type as 'gitlab' | 'github', r.id),
    legacyWebhookPath: r.legacy ? LEGACY_GITLAB_WEBHOOK_PATH : null,
    appSlug: r.appSlug,
    installations: installations
      .filter((i) => i.connectionId === r.id)
      .map((i) => ({ id: i.installationId, accountLogin: i.accountLogin, accountType: i.accountType, repositorySelection: i.repositorySelection, suspended: i.suspendedAt !== null })),
    version: r.version,
    updatedAt: r.updatedAt.toISOString(),
  }
}

/** Keeps the bot user a test or status check saw, for webhooks (which never call GitLab). */
export async function rememberBotUser(q: Conn, id: string, user: { id: number; username: string }): Promise<void> {
  await q
    .update(codeHostConnections)
    .set({ botUserId: String(user.id), botLogin: user.username.slice(0, 255) })
    .where(and(eq(codeHostConnections.id, id), or(sql`${codeHostConnections.botUserId} is distinct from ${String(user.id)}`, sql`${codeHostConnections.botLogin} is distinct from ${user.username.slice(0, 255)}`)))
}

/** The scope of a repo's own host: its connection's host group, or the legacy group for a repo not backfilled yet. */
export async function repoScope(deps: CodeHostDeps, connectionId: string | null, q: Conn = deps.db): Promise<RepoScope> {
  if (connectionId) return hostScope(deps, connectionId, q)
  const legacy = await legacyConnection(deps, q)
  return legacy ? hostScope(deps, legacy.row.id, q) : { ids: [], unassigned: true }
}

/** How a delivery through the 1.8.x webhook URL is handled: as the legacy connection's (and unbackfilled repos'). */
export async function legacyVia(deps: CodeHostDeps): Promise<{ connectionId: string | null; scope: RepoScope; legacy: true }> {
  const legacy = await legacyConnection(deps)
  return { connectionId: legacy?.row.id ?? null, scope: legacy ? await hostScope(deps, legacy.row.id) : { ids: [], unassigned: true }, legacy: true }
}
