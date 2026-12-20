import { createSign } from 'node:crypto'
import { HostError, type HostErrorCode } from '../code-hosts/host.js'
import { OutboundError, outboundFetch, type OutboundPolicy } from '../settings/outbound.js'

/**
 * GitHub's REST API (docs/design/code-hosts-proposal.md §4, phase 2). Every request goes through the outbound rules
 * (`safeFetch`): DNS pinned, no redirects. Errors are `GitHubError`s whose message never carries a token or URL.
 *
 * Credentials: a personal access token (fine-grained or classic), or a GitHub App: an RS256 JWT signed with the App's
 * private key (10 minutes) for `/app` calls, and installation tokens (1 hour, cached until 5 minutes before they
 * expire) for everything else. Core asks for installation tokens without `contents: write`, so core itself cannot
 * push (only phase 3's runner tokens carry it, narrowed to one repository). The one exception is the release
 * actions a person confirms (large-project phase C: update a branch, merge, create a branch, tag, release): those
 * calls ask for `contents: write` for their one repository (`GitHubHost.asWrite`).
 */

export class GitHubError extends HostError {
  constructor(message: string, status: number | null, code: HostErrorCode) {
    super(message, status, code)
    this.name = 'GitHubError'
  }
}

export type GitHubAuth = { kind: 'token'; token: string } | { kind: 'app'; appId: string; privateKey: string }

export type GitHubClientOptions = {
  /** `https://api.github.com` (GitHub Enterprise Server: `<base>/api/v3`, phase 4). */
  apiUrl: string
  auth: GitHubAuth
  policy: OutboundPolicy
  fetch?: typeof fetch
  timeoutMs?: number
  retryBaseMs?: number
  /** The clock (tests). */
  now?: () => number
}

/** What core's own installation tokens may do: everything it calls, but no `contents: write` (§5.4). */
export const CORE_PERMISSIONS: Record<string, string> = {
  metadata: 'read',
  contents: 'read',
  issues: 'write',
  pull_requests: 'write',
  checks: 'read',
  statuses: 'read',
  actions: 'read',
  deployments: 'read',
} as const

/**
 * The fallback when GitHub refuses `CORE_PERMISSIONS` (an App made by hand without checks, statuses, actions or
 * deployments, or an installation that has not accepted them yet): issues and pull requests only. Never the
 * installation's own permissions, which include `contents: write` for a Yoda App.
 */
export const CORE_PERMISSIONS_MINIMAL: Record<string, string> = { metadata: 'read', issues: 'write', pull_requests: 'write' }

/** A call made as the App (`app`), or with an installation token: its id, narrowed to repos and permissions. */
export type GitHubAs = 'app' | number | { installation: number; repositoryIds?: number[]; permissions?: Record<string, string> }

const MAX_RETRIES = 2
const MAX_RETRY_AFTER_MS = 30_000
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
const API_VERSION = '2022-11-28'

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url')

function codeFor(status: number): HostErrorCode {
  if (status === 401 || status === 403) return 'forbidden'
  if (status === 404 || status === 410) return 'not_found'
  if (status === 429 || status >= 500) return 'unavailable'
  return 'bad_request'
}

export type GitHubResponse<T> = { data: T; status: number; headers: Headers }

export class GitHubClient {
  readonly apiUrl: string
  private readonly auth: GitHubAuth
  private readonly fetchFn: typeof fetch
  private readonly timeoutMs: number
  private readonly retryBaseMs: number
  private readonly now: () => number
  private readonly installationTokens = new Map<string, { token: string; expiresAt: number }>()

  constructor(opts: GitHubClientOptions) {
    this.apiUrl = opts.apiUrl.replace(/\/+$/, '')
    this.auth = opts.auth
    this.timeoutMs = opts.timeoutMs ?? 10_000
    this.retryBaseMs = opts.retryBaseMs ?? 500
    this.now = opts.now ?? Date.now
    this.fetchFn = opts.fetch ?? outboundFetch(opts.policy, { timeoutMs: this.timeoutMs, maxBytes: MAX_RESPONSE_BYTES })
  }

  get isApp(): boolean {
    return this.auth.kind === 'app'
  }

  /** The App's JWT (RS256, `iss` = App id, issued a minute back for clock skew, 9 minutes). */
  appJwt(): string {
    if (this.auth.kind !== 'app') throw new GitHubError('not a GitHub App connection', null, 'bad_request')
    const now = Math.floor(this.now() / 1000)
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
    const body = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: this.auth.appId }))
    let sig: string
    try {
      sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(this.auth.privateKey).toString('base64url')
    } catch {
      // A key that does not parse: never echo it.
      throw new GitHubError('GitHub App private key is not usable', null, 'forbidden')
    }
    return `${head}.${body}.${sig}`
  }

  private tokenKey(installationId: number, scope: { repositoryIds?: number[]; permissions?: Record<string, string> }): string {
    return `${installationId}:${scope.repositoryIds?.join(',') ?? '*'}:${JSON.stringify(scope.permissions ?? CORE_PERMISSIONS)}`
  }

  /**
   * An installation token, cached per installation and scope, always with explicit permissions (never the
   * installation's own) and, for repo calls, narrowed to that repository. When GitHub refuses `CORE_PERMISSIONS`
   * (422), `CORE_PERMISSIONS_MINIMAL` is asked for instead; anything else fails closed.
   */
  async installationToken(installationId: number, scope: { repositoryIds?: number[]; permissions?: Record<string, string> } = {}): Promise<string> {
    const permissions = scope.permissions ?? CORE_PERMISSIONS
    const key = this.tokenKey(installationId, scope)
    const hit = this.installationTokens.get(key)
    if (hit && hit.expiresAt - this.now() > 5 * 60_000) return hit.token
    const path = `/app/installations/${encodeURIComponent(String(installationId))}/access_tokens`
    const ask = (perms: Record<string, string>) =>
      this.request<{ token: string; expires_at: string }>('POST', path, { ...(scope.repositoryIds ? { repository_ids: scope.repositoryIds } : {}), permissions: perms }, { as: 'app' })
    let r: GitHubResponse<{ token: string; expires_at: string }>
    try {
      r = await ask(permissions)
    } catch (err) {
      if (!(err instanceof GitHubError) || err.status !== 422 || permissions !== CORE_PERMISSIONS) throw err
      r = await ask(CORE_PERMISSIONS_MINIMAL)
    }
    const expiresAt = Date.parse(r.data.expires_at)
    this.installationTokens.set(key, { token: r.data.token, expiresAt: Number.isNaN(expiresAt) ? this.now() + 50 * 60_000 : expiresAt })
    return r.data.token
  }

  private scopeOf(as: GitHubAs): { installation: number; repositoryIds?: number[]; permissions?: Record<string, string> } | null {
    if (as === 'app') return null
    return typeof as === 'number' ? { installation: as } : as
  }

  private async bearer(as: GitHubAs | undefined): Promise<string> {
    if (this.auth.kind === 'token') return this.auth.token
    if (as === 'app') return this.appJwt()
    if (as === undefined) throw new GitHubError('GitHub App call without an installation', null, 'bad_request')
    const sc = this.scopeOf(as)!
    return this.installationToken(sc.installation, { repositoryIds: sc.repositoryIds, permissions: sc.permissions })
  }

  /**
   * One API call. `as`: `app` (the App's JWT) or an installation id (its token); ignored for token connections.
   * GET/PATCH/PUT are retried on 429 and 5xx (with `Retry-After`); POST and DELETE only on 429 (never processed): a
   * DELETE answered 5xx may have been done, and a blind retry could delete a branch recreated meanwhile (1.110.0).
   */
  async request<T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown, opts: { as?: GitHubAs; accept?: string } = {}): Promise<GitHubResponse<T>> {
    const url = `${this.apiUrl}${path}`
    let token = await this.bearer(opts.as)
    let renewed = false
    for (let attempt = 0; ; attempt++) {
      let res: Response | null = null
      let refused: string | null = null
      try {
        res = await this.fetchFn(url, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            accept: opts.accept ?? 'application/vnd.github+json',
            'x-github-api-version': API_VERSION,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
      } catch (err) {
        res = null
        if (err instanceof OutboundError && err.code !== 'timeout' && err.code !== 'connect_failed' && err.code !== 'dns_failed') refused = err.code
      }
      if (refused) throw new GitHubError(`GitHub ${method} request refused by the outbound rules (${refused})`, null, 'unavailable')
      if (res && res.ok) {
        if (res.status === 204) return { data: undefined as T, status: 204, headers: res.headers }
        try {
          return { data: (await res.json()) as T, status: res.status, headers: res.headers }
        } catch {
          throw new GitHubError('GitHub returned an unreadable response', res.status, 'unavailable')
        }
      }
      const status = res ? res.status : null
      // A cached installation token GitHub no longer accepts (the installation was suspended, reinstalled or its
      // permissions changed): drop it and try once more with a new one.
      const sc = this.auth.kind === 'app' && opts.as !== undefined ? this.scopeOf(opts.as) : null
      if (status === 401 && sc && !renewed) {
        renewed = true
        this.installationTokens.delete(this.tokenKey(sc.installation, sc))
        await res?.body?.cancel().catch(() => {})
        token = await this.bearer(opts.as)
        attempt--
        continue
      }
      const code = status === null ? 'unavailable' : codeFor(status)
      const retryable = method === 'POST' || method === 'DELETE' ? status === 429 : code === 'unavailable'
      if (retryable && attempt < MAX_RETRIES) {
        const after = Number(res?.headers.get('retry-after'))
        const wait = Number.isFinite(after) && after >= 0 && res?.headers.get('retry-after') ? Math.min(after * 1000, MAX_RETRY_AFTER_MS) : this.retryBaseMs * 2 ** attempt
        await res?.body?.cancel().catch(() => {})
        await sleep(wait)
        continue
      }
      // GitHub's 422 body says why ("A pull request already exists"); only that short phrase is kept, for callers.
      let reason = ''
      if (res && status === 422) {
        try {
          const j = (await res.json()) as { errors?: { message?: string }[]; message?: string }
          reason = String(j.errors?.[0]?.message ?? j.message ?? '').slice(0, 120)
        } catch {
          reason = ''
        }
      } else await res?.body?.cancel().catch(() => {})
      const err = new GitHubError(status === null ? `GitHub ${method} request failed (network or timeout)` : `GitHub ${method} request failed with status ${status}`, status, code)
      ;(err as GitHubError & { reason?: string }).reason = reason
      throw err
    }
  }
}

/** The API base of a GitHub web URL: github.com → api.github.com; anything else (Enterprise Server) → `/api/v3`. */
export function githubApiUrl(baseUrl: string): string {
  const u = new URL(baseUrl)
  return u.hostname.toLowerCase() === 'github.com' ? 'https://api.github.com' : `${baseUrl.replace(/\/+$/, '')}/api/v3`
}
