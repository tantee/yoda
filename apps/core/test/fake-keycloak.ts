import { randomUUID } from 'node:crypto'
import type { FetchLike } from '../src/keycloak/admin.js'

/**
 * An in-memory Keycloak admin API (the subset keycloak/admin.ts uses), behind a `fetch`: the client-credentials
 * token of `yoda-core`, the realm, groups by path, default groups, clients and their mappers, users and the user
 * profile, and the discovery document; and for the directory (keycloak/directory.ts) components (an LDAP provider and
 * its mappers), testLDAPConnection, user-storage and mapper syncs against a small simulated directory (`state.ldap`),
 * as the real one answers them (Keycloak 26.8). Placeholder values only; never a real Keycloak or directory.
 */
export type FakeKeycloak = ReturnType<typeof fakeKeycloak>

type Group = { id: string; name: string; path: string; parent: string | null; attributes?: Record<string, string[]> }
type User = {
  id: string
  username: string
  email?: string
  firstName?: string
  lastName?: string
  password?: string
  /** The last password was set as temporary (the person sets their own at the next sign-in). */
  temporary?: boolean
  enabled?: boolean
  emailVerified?: boolean
  groups: Set<string>
  federationLink?: string
  attributes?: Record<string, string[]>
  /** execute-actions-email calls: the actions and the query (client_id, redirect_uri, lifespan). */
  emails?: { actions: string[]; query: Record<string, string> }[]
  logouts?: number
}
type Component = { id: string; name: string; providerId: string; providerType: string; parentId: string; config: Record<string, string[]> }
/** The simulated directory: hosts that answer, the bind account, the DNs that exist, its users and groups. */
export type FakeLdap = {
  hosts: Set<string>
  /** Hosts that refuse the connection (SocketReset). */
  refusing: Set<string>
  /** TLS (ldaps:// or StartTLS) fails the handshake until the CA is trusted. */
  tlsTrusted: boolean
  bindDn: string
  /** The bind account's user principal name and down-level logon name, which AD also accepts in a simple bind. */
  bindUpn: string
  bindDownLevel: string
  bindPassword: string
  /** DNs that exist (lower case). */
  entries: Set<string>
  users: { username: string; dn: string; employeeID?: string }[]
  groups: { dn: string; cn: string; members: string[] }[]
  /** A directory that answers a group search with every group under the DN, whatever the filter (a hostile one). */
  ignoreGroupFilter?: boolean
}
const STORAGE = 'org.keycloak.storage.UserStorageProvider'
const MAPPER = 'org.keycloak.storage.ldap.mappers.LDAPStorageMapper'
const MASK = '**********'

export function fakeKeycloak(opts: { secret?: string; base?: string } = {}) {
  const base = opts.base ?? 'http://keycloak:8080/auth'
  const secret = opts.secret ?? 'CoreClientSecret0123456789abcdef'
  const realm: Record<string, unknown> & { attributes: Record<string, string> } = { id: 'realm-0000-placeholder', realm: 'yoda', attributes: {} }
  const components = new Map<string, Component>()
  const ldap: FakeLdap = {
    hosts: new Set(['dc01.example.org']),
    refusing: new Set(['closed.example.org']),
    tlsTrusted: true,
    bindDn: 'CN=yoda-bind,OU=Services,DC=example,DC=org',
    bindUpn: 'yoda-bind@example.org',
    bindDownLevel: 'EXAMPLE\\yoda-bind',
    bindPassword: 'BindPassword-placeholder',
    entries: new Set(['ou=staff,dc=example,dc=org', 'ou=groups,dc=example,dc=org', 'cn=yoda staff,ou=groups,dc=example,dc=org']),
    users: [
      { username: 'somchai', dn: 'CN=somchai,OU=Staff,DC=example,DC=org', employeeID: 'E1001' },
      { username: 'malee', dn: 'CN=malee,OU=Staff,DC=example,DC=org', employeeID: 'E1002' },
    ],
    groups: [{ dn: 'CN=Yoda Staff,OU=Groups,DC=example,DC=org', cn: 'Yoda Staff', members: ['CN=somchai,OU=Staff,DC=example,DC=org'] }],
  }
  const groups = new Map<string, Group>()
  const defaults = new Set<string>()
  const clients = new Map<string, Record<string, unknown> & { id: string; clientId: string }>()
  const mappers = new Map<string, (Record<string, unknown> & { id: string; name: string })[]>()
  const users = new Map<string, User>()
  const profile = {
    attributes: [
      { name: 'username' },
      { name: 'email', required: { roles: ['user'] } },
      { name: 'firstName', required: { roles: ['user'] } },
      { name: 'lastName', required: { roles: ['user'] } },
    ] as { name: string; required?: unknown; permissions?: { view?: string[]; edit?: string[] } }[],
    unmanagedAttributePolicy: undefined as string | undefined,
  }
  const tokens = new Set<string>()
  const calls: string[] = []
  let down = false
  /** A request this returns true for fails as a network error (a directory that stalls until core times out). */
  let failOn: ((method: string, path: string) => boolean) | null = null
  /** A request this returns a message for is refused with 400 and that errorMessage (Keycloak's own refusal). */
  let refuseOn: ((method: string, path: string) => string | null) | null = null
  const state = { realm, groups, defaults, clients, mappers, users, profile, calls, components, ldap }
  const masked = (c: Component) => ({ ...c, config: { ...c.config, ...(c.config.bindCredential ? { bindCredential: [MASK] } : {}) } })
  const hostOf = (url: string) => new URL(url.replace(/^ldaps?:/i, 'http:')).hostname.toLowerCase()
  const ldapError = (m: string) => json(400, { errorMessage: m })
  const sameTarget = (c: Component, url: string, dn: string) =>
    (c.config.connectionUrl?.[0] ?? '').toLowerCase() === url.toLowerCase() && (c.config.bindDn?.[0] ?? '').toLowerCase() === dn.toLowerCase()
  /** Connecting as Keycloak does: unknown host, refused, TLS; then (when asked) the bind. */
  const connect = (c: { connectionUrl: string; startTls?: string; bindDn?: string; bindCredential?: string }, bind: boolean): Response | null => {
    const host = hostOf(c.connectionUrl)
    if (ldap.refusing.has(host)) return ldapError('SocketReset')
    if (!ldap.hosts.has(host)) return ldapError('UnknownHost')
    if ((/^ldaps:/i.test(c.connectionUrl) || c.startTls === 'true') && !ldap.tlsTrusted) return ldapError('SSLHandshakeFailed')
    const who = (c.bindDn ?? '').toLowerCase()
    if (bind && (![ldap.bindDn, ldap.bindUpn, ldap.bindDownLevel].some((n) => n.toLowerCase() === who) || c.bindCredential !== ldap.bindPassword)) return ldapError('AuthenticationFailure')
    return null
  }
  const providerConf = (p: Component) => Object.fromEntries(Object.entries(p.config).map(([k, v]) => [k, v[0]])) as Record<string, string> & { connectionUrl: string }
  const defaultMappers = (parentId: string) => {
    const p = components.get(parentId)!
    for (const [name, attr, ldapAttr] of [
      ['username', 'username', providerConf(p).usernameLDAPAttribute!],
      ['first name', 'firstName', 'givenName'],
      ['last name', 'lastName', 'sn'],
      ['email', 'email', 'mail'],
    ] as const) {
      const id = randomUUID()
      components.set(id, { id, name, providerId: 'user-attribute-ldap-mapper', providerType: MAPPER, parentId, config: { 'user.model.attribute': [attr], 'ldap.attribute': [ldapAttr] } })
    }
  }

  const json = (status: number, body?: unknown, headers: Record<string, string> = {}) =>
    new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

  const fetch: FetchLike = async (url, init) => {
    if (down) throw new TypeError('fetch failed')
    const u = new URL(url)
    const method = init?.method ?? 'GET'
    const path = decodeURIComponent(u.pathname.replace(new URL(base).pathname, ''))
    calls.push(`${method} ${path}`)
    if (failOn?.(method, path)) throw new TypeError('fetch failed')
    const refused = refuseOn?.(method, path)
    if (refused) return json(400, { errorMessage: refused })
    if (path === '/realms/yoda/protocol/openid-connect/token' && method === 'POST') {
      const p = new URLSearchParams(String(init?.body ?? ''))
      if (p.get('client_id') !== 'yoda-core' || p.get('client_secret') !== secret) return json(401, { error: 'unauthorized_client' })
      const t = randomUUID()
      tokens.add(t)
      return json(200, { access_token: t, expires_in: 300 })
    }
    if (path === '/realms/yoda/.well-known/openid-configuration') {
      const front = realm.attributes.frontendUrl ?? base
      return json(200, { issuer: `${front}/realms/yoda`, jwks_uri: `${front}/realms/yoda/protocol/openid-connect/certs` })
    }
    const auth = String((init?.headers as Record<string, string> | undefined)?.authorization ?? '')
    if (!tokens.has(auth.replace(/^Bearer /, ''))) return json(401, { error: 'HTTP 401 Unauthorized' })
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    const r = path.replace(/^\/admin\/realms\/yoda/, '')
    if (r === '' && method === 'GET') return json(200, realm)
    if (r === '' && method === 'PUT') {
      Object.assign(realm, body)
      return json(204)
    }
    if (r.startsWith('/group-by-path/') && method === 'GET') {
      const want = r.slice('/group-by-path'.length)
      const g = [...groups.values()].find((x) => x.path === want)
      return g ? json(200, g) : json(404, { error: 'Group path does not exist' })
    }
    if (r === '/groups' && method === 'GET') {
      // Keycloak 26: top-level groups whose name contains the search, without case.
      const q = (u.searchParams.get('search') ?? '').toLowerCase()
      return json(200, [...groups.values()].filter((g) => !g.parent && g.name.toLowerCase().includes(q)))
    }
    const one = /^\/groups\/([^/]+)$/.exec(r)
    if (one && method === 'GET') {
      const g = groups.get(one[1]!)
      return g ? json(200, g) : json(404)
    }
    if (one && method === 'PUT') {
      const g = groups.get(one[1]!)
      if (!g) return json(404)
      groups.set(g.id, { ...g, attributes: body.attributes ?? g.attributes })
      return json(204)
    }
    const child = /^\/groups\/([^/]+)\/children$/.exec(r)
    if ((r === '/groups' || child) && method === 'POST') {
      const parent = child ? groups.get(child[1]!) : null
      const path = `${parent ? parent.path : ''}/${body.name}`
      if ([...groups.values()].some((g) => g.path === path)) return json(409, { errorMessage: 'exists' })
      const id = randomUUID()
      groups.set(id, { id, name: body.name, path, parent: parent?.id ?? null })
      return json(201, undefined, { location: `${base}/admin/realms/yoda/groups/${id}` })
    }
    const dg = /^\/default-groups\/([^/]+)$/.exec(r)
    if (dg && method === 'PUT') {
      defaults.add(dg[1]!)
      return json(204)
    }
    if (r === '/users/profile' && method === 'GET') return json(200, profile)
    if (r === '/users/profile' && method === 'PUT') {
      profile.attributes = body.attributes
      profile.unmanagedAttributePolicy = body.unmanagedAttributePolicy
      return json(200, profile)
    }
    if (r === '/clients' && method === 'GET') return json(200, [...clients.values()].filter((c) => !u.searchParams.get('clientId') || c.clientId === u.searchParams.get('clientId')))
    if (r === '/clients' && method === 'POST') {
      const id = randomUUID()
      clients.set(id, { ...body, id })
      mappers.set(id, [])
      return json(201, undefined, { location: `${base}/admin/realms/yoda/clients/${id}` })
    }
    const cl = /^\/clients\/([^/]+)$/.exec(r)
    if (cl && method === 'PUT') {
      clients.set(cl[1]!, { ...body, id: cl[1]! })
      return json(204)
    }
    const pm = /^\/clients\/([^/]+)\/protocol-mappers\/models(?:\/([^/]+))?$/.exec(r)
    if (pm) {
      const list = mappers.get(pm[1]!) ?? []
      if (method === 'GET') return json(200, list)
      if (method === 'POST') {
        list.push({ ...body, id: randomUUID() })
        mappers.set(pm[1]!, list)
        return json(201)
      }
      if (method === 'PUT') {
        mappers.set(pm[1]!, list.map((m) => (m.id === pm[2] ? { ...body, id: pm[2]! } : m)))
        return json(204)
      }
    }
    if (r === '/users' && method === 'POST') {
      const username = String(body.username).toLowerCase()
      if ([...users.values()].some((x) => x.username === username)) return json(409, { errorMessage: 'User exists with same username' })
      const email = body.email ? String(body.email).toLowerCase() : undefined
      if (email && realm.duplicateEmailsAllowed !== true && [...users.values()].some((x) => x.email === email)) return json(409, { errorMessage: 'User exists with same email' })
      if (username.length < 3 || /[\s<>&"'$%!#?§,;:*~/\\|^=[\]{}()`]/.test(username)) return json(400, { field: 'username', errorMessage: 'error-username-invalid-character', params: ['username'] })
      const id = randomUUID()
      users.set(id, { id, username, email, firstName: body.firstName, lastName: body.lastName, enabled: body.enabled !== false, emailVerified: !!body.emailVerified, attributes: body.attributes, groups: new Set([...defaults]) })
      return json(201, undefined, { location: `${base}/admin/realms/yoda/users/${id}` })
    }
    if (r === '/users' && method === 'GET') {
      const name = u.searchParams.get('username')?.toLowerCase()
      return json(200, [...users.values()].filter((x) => x.username === name).map(({ id, username }) => ({ id, username })))
    }
    const reset = /^\/users\/([^/]+)\/reset-password$/.exec(r)
    if (reset && method === 'PUT') {
      const user = users.get(reset[1]!)
      if (!user) return json(404)
      const policy = String(realm.passwordPolicy ?? '')
      const min = /length\((\d+)\)/.exec(policy)?.[1]
      if (min && String(body.value).length < Number(min)) return json(400, { error: 'invalidPasswordMinLengthMessage', error_description: `Invalid password: minimum length ${min}.` })
      if (policy.includes('notUsername') && body.value === user.username) return json(400, { error: 'invalidPasswordNotUsernameMessage', error_description: 'Invalid password: must not be equal to the username.' })
      user.password = body.value
      user.temporary = body.temporary === true
      return json(204)
    }
    const ug = /^\/users\/([^/]+)\/groups\/([^/]+)$/.exec(r)
    if (ug && method === 'PUT') {
      users.get(ug[1]!)?.groups.add(ug[2]!)
      return json(204)
    }
    if (ug && method === 'DELETE') {
      const user = users.get(ug[1]!)
      if (!user?.groups.has(ug[2]!)) return json(404, { error: 'Not found' })
      user.groups.delete(ug[2]!)
      return json(204)
    }
    const ea = /^\/users\/([^/]+)\/execute-actions-email$/.exec(r)
    if (ea && method === 'PUT') {
      const user = users.get(ea[1]!)
      if (!user) return json(404, { error: 'User not found' })
      if (!user.email) return json(400, { errorMessage: 'User email missing' })
      if (!(realm.smtpServer as { host?: string } | undefined)?.host) return json(500, { errorMessage: 'Failed to send execute actions email' })
      ;(user.emails ??= []).push({ actions: body, query: Object.fromEntries(u.searchParams) })
      return json(204)
    }
    const lo = /^\/users\/([^/]+)\/logout$/.exec(r)
    if (lo && method === 'POST') {
      const user = users.get(lo[1]!)
      if (!user) return json(404)
      user.logouts = (user.logouts ?? 0) + 1
      return json(204)
    }
    const del = /^\/users\/([^/]+)$/.exec(r)
    if (del && method === 'DELETE') {
      users.delete(del[1]!)
      return json(204)
    }
    if (del && method === 'GET') {
      const user = users.get(del[1]!)
      if (!user) return json(404, { error: 'User not found' })
      const { groups: _g, password: _p, temporary: _t, emails: _e, logouts: _l, ...rep } = user
      return json(200, { ...rep, enabled: user.enabled !== false })
    }
    if (del && method === 'PUT') {
      const user = users.get(del[1]!)
      if (!user) return json(404, { error: 'User not found' })
      // As Keycloak 24+: a representation without the profile's attributes would clear them (a partial update).
      user.firstName = body.firstName
      user.lastName = body.lastName
      user.email = body.email
      user.attributes = body.attributes
      if (typeof body.enabled === 'boolean') user.enabled = body.enabled
      return json(204)
    }
    if (r === '/default-groups' && method === 'GET') return json(200, [...defaults].map((id) => groups.get(id)).filter(Boolean))
    const dgd = /^\/default-groups\/([^/]+)$/.exec(r)
    if (dgd && method === 'DELETE') {
      defaults.delete(dgd[1]!)
      return json(204)
    }
    if (r === '/testLDAPConnection' && method === 'POST') {
      const stored = body.componentId ? components.get(body.componentId) : undefined
      // As Keycloak 26.8: the saved password only for the URL and bind DN it was saved with (case aside, a trailing
      // slash counts); the mask without a component is tried as the password itself.
      if (body.bindCredential === MASK && stored && !sameTarget(stored, body.connectionUrl, body.bindDn)) return ldapError('CredentialReentryRequired')
      const credential = body.bindCredential === MASK ? (stored?.config.bindCredential?.[0] ?? MASK) : body.bindCredential
      const err = connect({ ...body, bindCredential: credential }, body.action === 'testAuthentication')
      return err ?? json(204)
    }
    if (r === '/components' && method === 'GET') {
      const type = u.searchParams.get('type')
      const parent = u.searchParams.get('parent')
      return json(200, [...components.values()].filter((c) => (!type || c.providerType === type) && (!parent || c.parentId === parent)).map(masked))
    }
    if (r === '/components' && method === 'POST') {
      const id = randomUUID()
      components.set(id, { ...body, id })
      if (body.providerId === 'ldap') defaultMappers(id)
      return json(201, undefined, { location: `${base}/admin/realms/yoda/components/${id}` })
    }
    const comp = /^\/components\/([^/]+)$/.exec(r)
    if (comp) {
      const cur = components.get(comp[1]!)
      if (!cur) return json(404, { error: 'Could not find component' })
      if (method === 'GET') return json(200, masked(cur))
      if (method === 'PUT') {
        const config = { ...body.config }
        if (config.bindCredential?.[0] === MASK && cur.config.bindCredential && !sameTarget(cur, config.connectionUrl?.[0] ?? '', config.bindDn?.[0] ?? '')) {
          return json(400, { errorMessage: 'Bind credentials must be re-entered when the Connection URL or Bind DN is changed.' })
        }
        if (config.bindCredential?.[0] === MASK) config.bindCredential = cur.config.bindCredential
        components.set(cur.id, { ...cur, ...body, id: cur.id, config })
        return json(204)
      }
      if (method === 'DELETE') {
        for (const c of [...components.values()]) if (c.parentId === cur.id) components.delete(c.id)
        components.delete(cur.id)
        if (cur.providerType === STORAGE) for (const x of [...users.values()]) if (x.federationLink === cur.id) users.delete(x.id)
        return json(204)
      }
    }
    const us = /^\/user-storage\/([^/]+)\/(sync|remove-imported-users|unlink-users)$/.exec(r)
    if (us && method === 'POST') {
      const p = components.get(us[1]!)
      if (!p) return json(404)
      if (us[2] === 'remove-imported-users') {
        for (const x of [...users.values()]) if (x.federationLink === p.id) users.delete(x.id)
        return json(204)
      }
      if (us[2] === 'unlink-users') {
        for (const x of users.values()) if (x.federationLink === p.id) delete x.federationLink
        return json(204)
      }
      const c = providerConf(p)
      const err = connect(c, true)
      if (err) return err
      let added = 0
      let updated = 0
      // A users DN that does not exist: Keycloak logs it and finds nobody.
      if (ldap.entries.has(c.usersDn!.toLowerCase())) {
        const employee = [...components.values()].find((m) => m.parentId === p.id && m.config['user.model.attribute']?.[0] === 'employee_id')
        for (const lu of ldap.users.filter((x) => x.dn.toLowerCase().endsWith(`,${c.usersDn!.toLowerCase()}`))) {
          const attrs: Record<string, string[]> = employee && lu.employeeID ? { employee_id: [lu.employeeID] } : {}
          const existing = [...users.values()].find((x) => x.username === lu.username)
          if (existing) {
            existing.attributes = attrs
            updated++
          } else {
            const id = randomUUID()
            users.set(id, { id, username: lu.username, groups: new Set([...defaults]), federationLink: p.id, attributes: attrs })
            added++
          }
        }
      }
      return json(200, { ignored: false, added, updated: u.searchParams.get('action') === 'triggerChangedUsersSync' ? 0 : updated, removed: 0, failed: 0, status: `${added} imported users, ${updated} updated users` })
    }
    const ms = /^\/user-storage\/([^/]+)\/mappers\/([^/]+)\/sync$/.exec(r)
    if (ms && method === 'POST') {
      const m = components.get(ms[2]!)
      const p = components.get(ms[1]!)
      if (!m || !p) return json(404)
      const err = connect(providerConf(p), true)
      if (err) return err
      const dn = m.config['groups.dn']![0]!.toLowerCase()
      if (!ldap.entries.has(dn)) return json(400, { errorMessage: 'UnknownError' })
      const f = /^\(([^=]+)=(.*)\)$/.exec(m.config['groups.ldap.filter']?.[0] ?? '')
      const want = f ? f[2]!.replace(/\\([0-9a-f]{2})/gi, (_x, h: string) => String.fromCharCode(parseInt(h, 16))) : null
      let added = 0
      let updated = 0
      // cn matches without case (caseIgnoreMatch); the group is named after the entry's own cn.
      for (const g of ldap.groups.filter((x) => x.dn.toLowerCase().endsWith(`,${dn}`) && (ldap.ignoreGroupFilter || !want || x.cn.toLowerCase() === want.toLowerCase()))) {
        const path = `/${g.cn}`
        if ([...groups.values()].some((x) => x.path === path)) updated++
        else {
          const id = randomUUID()
          groups.set(id, { id, name: g.cn, path, parent: null })
          added++
        }
      }
      return json(200, { ignored: false, added, updated, removed: 0, failed: 0, status: `${added} imported groups, ${updated} updated groups, 0 removed groups` })
    }
    return json(404, { error: `fake: no route ${method} ${r}` })
  }

  return {
    base,
    secret,
    fetch,
    state,
    /** Every token issued so far stops working (a frontend URL change does that in Keycloak). */
    expireTokens: () => tokens.clear(),
    failOn: (f: ((method: string, path: string) => boolean) | null) => {
      failOn = f
    },
    refuseOn: (f: ((method: string, path: string) => string | null) | null) => {
      refuseOn = f
    },
    setDown: (v: boolean) => {
      down = v
    },
    groupPaths: (ids: Iterable<string>) => [...ids].map((id) => groups.get(id)?.path),
    portalClient: () => [...clients.values()].find((c) => c.clientId === 'yoda-portal'),
    portalMappers: () => mappers.get([...clients.values()].find((c) => c.clientId === 'yoda-portal')?.id ?? '') ?? [],
    /** The LDAP provider and its mappers (by name), unmasked. */
    provider: () => [...components.values()].find((c) => c.providerType === STORAGE),
    providerMappers: () => {
      const p = [...components.values()].find((c) => c.providerType === STORAGE)
      return [...components.values()].filter((c) => c.parentId === p?.id)
    },
  }
}
