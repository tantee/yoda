/**
 * The built-in Keycloak's admin API, as core uses it (docs/operations.md, section 4c; installer proposal §7.3).
 *
 * Core signs in as the `yoda-core` service account of the `yoda` realm (client credentials; the secret init put in
 * core's own bootstrap directory and in the realm import). Its roles reach this one realm only: the master realm and
 * its admin stay with people (the admin console), never with core. Everything goes to Keycloak inside the compose
 * network (http://keycloak:8080/auth), never through the public name.
 *
 * `reconcile` is idempotent and runs on every start, when the public URL or the staff group changes, and every few
 * minutes (keycloak/sync.ts):
 *
 * - always: the realm's frontend URL (`<public URL>/auth`, so tokens carry the issuer Yoda checks), the portal's
 *   public client `yoda-portal` (PKCE S256, redirect URIs, post-logout URIs and web origin from the public URL, no
 *   implicit or password grant), its `groups` mapper (full path, access token) and `auth_time` mapper, and the
 *   staff group;
 * - once (a realm attribute marks it): the defaults an owner may change later in the admin console, which are never
 *   applied again: the staff group as the default group of new users, the password policy, brute-force
 *   protection, no self-registration, the Yoda login theme and Thai as the default language.
 */

export const REALM = 'yoda'
export const PORTAL_CLIENT_ID = 'yoda-portal'
export const CORE_CLIENT_ID = 'yoda-core'
/** The staff group the wizard offers for the built-in Keycloak (everyone in it by default). */
export const DEFAULT_STAFF_GROUP = '/yoda-staff'
/** Applied once; the owner may change it in the admin console. */
export const PASSWORD_POLICY = 'length(12) and maxLength(128) and notUsername and notEmail'
/** The realm attribute that says the one-time defaults were applied (their version). */
export const DEFAULTS_MARK = 'yoda.defaults'
const DEFAULTS_VERSION = '1'

export type KeycloakErrorCode =
  | 'unreachable'
  | 'auth_failed'
  | 'forbidden'
  | 'not_found'
  | 'user_exists'
  | 'password_policy'
  | 'invalid_response'
  | 'bad_group'
  | `http_${number}`

export class KeycloakError extends Error {
  constructor(
    readonly code: KeycloakErrorCode,
    /** Keycloak's own error text (never a credential); shown to the admin for a password-policy refusal. */
    readonly detail?: string,
  ) {
    super(`keycloak: ${code}${detail ? ` (${detail})` : ''}`)
    this.name = 'KeycloakError'
  }
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

/** The issuer Yoda checks tokens against: the public URL, Keycloak's path, the realm. */
export const builtinIssuer = (publicUrl: string) => `${publicUrl.replace(/\/+$/, '')}/auth/realms/${REALM}`
/** Where core fetches the signing keys (inside the compose network); also the marker of built-in sign-in. */
export const builtinJwksUrl = (keycloakUrl: string) => `${keycloakUrl.replace(/\/+$/, '')}/realms/${REALM}/protocol/openid-connect/certs`
/** The admin console, for people (master realm). */
export const adminConsoleUrl = (publicUrl: string) => `${publicUrl.replace(/\/+$/, '')}/auth/admin/`

/** `/a/b` → ['a', 'b']; null for anything that is not a group path. */
export function groupSegments(path: string): string[] | null {
  if (!path.startsWith('/')) return null
  const parts = path.slice(1).split('/')
  return parts.length && parts.every((p) => p.length > 0 && p.length <= 255) ? parts : null
}

type Group = { id: string; name: string; path?: string; subGroups?: Group[] }
type Mapper = { id?: string; name: string; protocol: string; protocolMapper: string; config: Record<string, string> }
type Client = { id: string; clientId: string; [k: string]: unknown }

export type NewUser = { username: string; password: string; email?: string | null; firstName?: string | null; lastName?: string | null }

export class KeycloakAdmin {
  private token: { value: string; until: number } | null = null
  private readonly fetch: FetchLike
  private readonly timeoutMs: number
  private readonly now: () => number

  constructor(
    /** `http://keycloak:8080/auth` */
    readonly baseUrl: string,
    private readonly clientSecret: string,
    opts: { fetch?: FetchLike; timeoutMs?: number; now?: () => number } = {},
  ) {
    this.fetch = opts.fetch ?? ((u, i) => fetch(u, i))
    this.timeoutMs = opts.timeoutMs ?? 10_000
    this.now = opts.now ?? Date.now
  }

  private get admin() {
    return `${this.baseUrl}/admin/realms/${REALM}`
  }

  private async send(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs) })
    } catch {
      throw new KeycloakError('unreachable')
    }
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.until > this.now()) return this.token.value
    const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: CORE_CLIENT_ID, client_secret: this.clientSecret })
    const res = await this.send(`${this.baseUrl}/realms/${REALM}/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    })
    if (res.status === 401 || res.status === 400) throw new KeycloakError('auth_failed')
    if (res.status === 404) throw new KeycloakError('not_found', `realm ${REALM}`)
    if (!res.ok) throw new KeycloakError(`http_${res.status}`)
    const json = (await res.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null
    if (typeof json?.access_token !== 'string') throw new KeycloakError('invalid_response')
    const ttl = typeof json.expires_in === 'number' ? json.expires_in : 60
    // Renewed 30 s before it runs out.
    this.token = { value: json.access_token, until: this.now() + Math.max(5, ttl - 30) * 1000 }
    return json.access_token
  }

  /** One admin API call; `path` is under /admin/realms/yoda. Returns the response (2xx), else throws. */
  private async call(method: string, path: string, body?: unknown, opts: { allow?: number[] } = {}): Promise<Response> {
    const once = async () => {
      const token = await this.accessToken()
      return this.send(`${this.admin}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
    }
    let res = await once()
    // A token issued before the realm's frontend URL changed carries the old issuer, which Keycloak now refuses:
    // one new token, then the call again.
    if (res.status === 401) {
      this.token = null
      res = await once()
    }
    if (res.ok || opts.allow?.includes(res.status)) return res
    if (res.status === 401) {
      this.token = null
      throw new KeycloakError('auth_failed')
    }
    if (res.status === 403) throw new KeycloakError('forbidden', `${method} ${path.split('?')[0]}`)
    if (res.status === 404) throw new KeycloakError('not_found', path.split('?')[0])
    if (res.status === 409) throw new KeycloakError('user_exists')
    const err = (await res.json().catch(() => null)) as { errorMessage?: unknown; error?: unknown; error_description?: unknown } | null
    const text = [err?.errorMessage, err?.error_description, err?.error].find((x) => typeof x === 'string') as string | undefined
    if (res.status === 400 && text && /password|invalidPassword/i.test(text)) throw new KeycloakError('password_policy', text)
    throw new KeycloakError(`http_${res.status}`, text)
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.call(method, path, body)
    const j = (await res.json().catch(() => undefined)) as T | undefined
    if (j === undefined) throw new KeycloakError('invalid_response')
    return j
  }

  /** The realm's discovery document, fetched inside the compose network (the issuer in it follows the frontend URL). */
  async discovery(): Promise<{ issuer: string; jwks_uri?: string }> {
    const res = await this.send(`${this.baseUrl}/realms/${REALM}/.well-known/openid-configuration`, { method: 'GET' })
    if (res.status === 404) throw new KeycloakError('not_found', `realm ${REALM}`)
    if (!res.ok) throw new KeycloakError(`http_${res.status}`)
    const doc = (await res.json().catch(() => null)) as { issuer?: unknown; jwks_uri?: unknown } | null
    if (typeof doc?.issuer !== 'string') throw new KeycloakError('invalid_response')
    return { issuer: doc.issuer, ...(typeof doc.jwks_uri === 'string' ? { jwks_uri: doc.jwks_uri } : {}) }
  }

  /** The group at `path`, created (with its parents) when missing. */
  async ensureGroup(path: string): Promise<Group> {
    const segs = groupSegments(path)
    if (!segs) throw new KeycloakError('bad_group', path)
    const found = await this.call('GET', `/group-by-path/${segs.map(encodeURIComponent).join('/')}`, undefined, { allow: [404] })
    if (found.ok) return (await found.json()) as Group
    let parent: Group | null = null
    for (let i = 0; i < segs.length; i++) {
      const sub = `/${segs.slice(0, i + 1).map(encodeURIComponent).join('/')}`
      const r = await this.call('GET', `/group-by-path${sub}`, undefined, { allow: [404] })
      if (r.ok) {
        parent = (await r.json()) as Group
        continue
      }
      const created = await this.call('POST', parent ? `/groups/${parent.id}/children` : '/groups', { name: segs[i] }, { allow: [409] })
      if (created.status === 409) {
        const again = await this.call('GET', `/group-by-path${sub}`)
        parent = (await again.json()) as Group
      } else {
        const loc = created.headers.get('location') ?? ''
        const id = loc.split('/').pop() ?? ''
        parent = id ? { id, name: segs[i]!, path: `/${segs.slice(0, i + 1).join('/')}` } : ((await (await this.call('GET', `/group-by-path${sub}`)).json()) as Group)
      }
    }
    return parent!
  }

  private async portalClient(): Promise<Client | null> {
    const list = await this.json<Client[]>('GET', `/clients?clientId=${encodeURIComponent(PORTAL_CLIENT_ID)}`)
    return list.find((c) => c.clientId === PORTAL_CLIENT_ID) ?? null
  }

  /**
   * Applies the realm settings Yoda depends on (see the file comment); returns what it changed (names only).
   * `publicUrl` is the portal's origin (https://portal.example.org).
   */
  async reconcile(input: { publicUrl: string; staffGroup: string }): Promise<{ changed: string[] }> {
    const publicUrl = new URL(input.publicUrl).origin
    const changed: string[] = []
    const realm = await this.json<{ attributes?: Record<string, string> }>('GET', '')
    const attrs = realm.attributes ?? {}
    const frontendUrl = `${publicUrl}/auth`
    const firstTime = attrs[DEFAULTS_MARK] !== DEFAULTS_VERSION

    // The staff group first: the one-time defaults make it the default group.
    const group = await this.ensureGroup(input.staffGroup)

    const update: Record<string, unknown> = {}
    if (attrs.frontendUrl !== frontendUrl) {
      update.attributes = { ...attrs, frontendUrl }
      changed.push('frontendUrl')
    }
    if (firstTime) {
      Object.assign(update, {
        attributes: { ...attrs, frontendUrl, [DEFAULTS_MARK]: DEFAULTS_VERSION },
        registrationAllowed: false,
        // No email is set up in this realm (SMTP is the owner's to add): no self-service reset.
        resetPasswordAllowed: false,
        loginWithEmailAllowed: true,
        duplicateEmailsAllowed: false,
        sslRequired: 'external',
        passwordPolicy: PASSWORD_POLICY,
        bruteForceProtected: true,
        permanentLockout: false,
        failureFactor: 10,
        waitIncrementSeconds: 60,
        maxFailureWaitSeconds: 900,
        maxDeltaTimeSeconds: 43200,
        quickLoginCheckMilliSeconds: 1000,
        minimumQuickLoginWaitSeconds: 60,
        internationalizationEnabled: true,
        supportedLocales: ['th', 'en'],
        defaultLocale: 'th',
        loginTheme: 'yoda',
      })
      changed.push('defaults')
    }
    if (Object.keys(update).length) {
      await this.call('PUT', '', update)
      // Tokens from before carry the previous issuer.
      if (update.attributes) this.token = null
    }
    if (firstTime) {
      await this.call('PUT', `/default-groups/${group.id}`)
      changed.push('defaultGroup')
      // Email and names optional (Keycloak's profile requires them, and asks every user without them at the first
      // sign-in): staff accounts made by an admin often have no email.
      const profile = await this.json<{ attributes?: { name: string; required?: unknown }[] }>('GET', '/users/profile')
      let relaxed = false
      for (const attr of profile.attributes ?? []) {
        if (['email', 'firstName', 'lastName'].includes(attr.name) && attr.required) {
          delete attr.required
          relaxed = true
        }
      }
      if (relaxed) {
        await this.call('PUT', '/users/profile', profile)
        changed.push('userProfile')
      }
    }

    // The portal's client: created, or brought back to what Yoda needs (other fields an owner set are kept).
    const want = {
      clientId: PORTAL_CLIENT_ID,
      name: 'Yoda portal',
      enabled: true,
      protocol: 'openid-connect',
      publicClient: true,
      standardFlowEnabled: true,
      implicitFlowEnabled: false,
      directAccessGrantsEnabled: false,
      serviceAccountsEnabled: false,
      rootUrl: publicUrl,
      baseUrl: '/',
      redirectUris: [`${publicUrl}/*`],
      webOrigins: [publicUrl],
    }
    const wantAttrs = { 'pkce.code.challenge.method': 'S256', 'post.logout.redirect.uris': `${publicUrl}/*` }
    let client = await this.portalClient()
    if (!client) {
      await this.call('POST', '/clients', { ...want, attributes: wantAttrs })
      client = await this.portalClient()
      if (!client) throw new KeycloakError('invalid_response')
      changed.push('client')
    } else {
      const cur = client as Record<string, unknown>
      const curAttrs = (cur.attributes ?? {}) as Record<string, string>
      const differs =
        Object.entries(want).some(([k, v]) => JSON.stringify(cur[k]) !== JSON.stringify(v)) || Object.entries(wantAttrs).some(([k, v]) => curAttrs[k] !== v)
      if (differs) {
        await this.call('PUT', `/clients/${client.id}`, { ...cur, ...want, attributes: { ...curAttrs, ...wantAttrs } })
        changed.push('client')
      }
    }

    // Its mappers: the groups claim (full path) and auth_time (re-authentication checks it, 8.6).
    const mappers = await this.json<Mapper[]>('GET', `/clients/${client.id}/protocol-mappers/models`)
    for (const m of PORTAL_MAPPERS) {
      const cur = mappers.find((x) => x.name === m.name)
      if (!cur) {
        await this.call('POST', `/clients/${client.id}/protocol-mappers/models`, m)
        changed.push(`mapper:${m.name}`)
      } else if (cur.protocolMapper !== m.protocolMapper || Object.entries(m.config).some(([k, v]) => cur.config?.[k] !== v)) {
        await this.call('PUT', `/clients/${client.id}/protocol-mappers/models/${cur.id}`, { ...cur, ...m, id: cur.id, config: { ...cur.config, ...m.config } })
        changed.push(`mapper:${m.name}`)
      }
    }
    return { changed }
  }

  /**
   * A new user with a password (not temporary) in the staff group; when the username exists already (a retried
   * wizard step), that user gets the password and the group. Returns the user's id (the token's `sub`).
   */
  async createUser(u: NewUser, staffGroup: string): Promise<{ id: string; existed: boolean }> {
    const group = await this.ensureGroup(staffGroup)
    const rep = {
      username: u.username,
      enabled: true,
      ...(u.email ? { email: u.email, emailVerified: true } : {}),
      ...(u.firstName ? { firstName: u.firstName } : {}),
      ...(u.lastName ? { lastName: u.lastName } : {}),
      requiredActions: [],
    }
    let id = ''
    let existed = false
    const res = await this.call('POST', '/users', rep, { allow: [409] })
    if (res.status === 409) {
      existed = true
      const list = await this.json<{ id: string; username: string }[]>('GET', `/users?username=${encodeURIComponent(u.username)}&exact=true`)
      const found = list.find((x) => x.username === u.username.toLowerCase())
      if (!found) throw new KeycloakError('user_exists')
      id = found.id
    } else {
      id = (res.headers.get('location') ?? '').split('/').pop() ?? ''
      if (!id) {
        const list = await this.json<{ id: string; username: string }[]>('GET', `/users?username=${encodeURIComponent(u.username)}&exact=true`)
        id = list[0]?.id ?? ''
      }
      if (!id) throw new KeycloakError('invalid_response')
    }
    try {
      await this.call('PUT', `/users/${id}/reset-password`, { type: 'password', value: u.password, temporary: false })
    } catch (err) {
      // A new user whose password the policy refused is removed again, so the next try starts clean.
      if (!existed) await this.call('DELETE', `/users/${id}`, undefined, { allow: [404] }).catch(() => {})
      throw err
    }
    await this.call('PUT', `/users/${id}/groups/${group.id}`)
    return { id, existed }
  }
}

const PORTAL_MAPPERS: Mapper[] = [
  {
    name: 'groups',
    protocol: 'openid-connect',
    protocolMapper: 'oidc-group-membership-mapper',
    config: { 'claim.name': 'groups', 'full.path': 'true', 'access.token.claim': 'true', 'id.token.claim': 'true', 'userinfo.token.claim': 'true', 'introspection.token.claim': 'true' },
  },
  {
    name: 'auth_time',
    protocol: 'openid-connect',
    protocolMapper: 'oidc-usersessionmodel-note-mapper',
    config: { 'user.session.note': 'AUTH_TIME', 'claim.name': 'auth_time', 'jsonType.label': 'long', 'access.token.claim': 'true', 'id.token.claim': 'true', 'introspection.token.claim': 'true' },
  },
]
