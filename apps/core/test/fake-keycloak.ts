import { randomUUID } from 'node:crypto'
import type { FetchLike } from '../src/keycloak/admin.js'

/**
 * An in-memory Keycloak admin API (the subset keycloak/admin.ts uses), behind a `fetch`: the client-credentials
 * token of `yoda-core`, the realm, groups by path, default groups, clients and their mappers, users and the user
 * profile, and the discovery document. Placeholder values only; never a real Keycloak.
 */
export type FakeKeycloak = ReturnType<typeof fakeKeycloak>

type Group = { id: string; name: string; path: string; parent: string | null }
type User = { id: string; username: string; email?: string; firstName?: string; lastName?: string; password?: string; groups: Set<string> }

export function fakeKeycloak(opts: { secret?: string; base?: string } = {}) {
  const base = opts.base ?? 'http://keycloak:8080/auth'
  const secret = opts.secret ?? 'CoreClientSecret0123456789abcdef'
  const realm: Record<string, unknown> & { attributes: Record<string, string> } = { realm: 'yoda', attributes: {} }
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
  const state = { realm, groups, defaults, clients, mappers, users, profile, calls }

  const json = (status: number, body?: unknown, headers: Record<string, string> = {}) =>
    new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

  const fetch: FetchLike = async (url, init) => {
    if (down) throw new TypeError('fetch failed')
    const u = new URL(url)
    const method = init?.method ?? 'GET'
    const path = decodeURIComponent(u.pathname.replace(new URL(base).pathname, ''))
    calls.push(`${method} ${path}`)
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
      const id = randomUUID()
      users.set(id, { id, username, email: body.email, firstName: body.firstName, lastName: body.lastName, groups: new Set([...defaults]) })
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
      return json(204)
    }
    const ug = /^\/users\/([^/]+)\/groups\/([^/]+)$/.exec(r)
    if (ug && method === 'PUT') {
      users.get(ug[1]!)?.groups.add(ug[2]!)
      return json(204)
    }
    const del = /^\/users\/([^/]+)$/.exec(r)
    if (del && method === 'DELETE') {
      users.delete(del[1]!)
      return json(204)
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
    setDown: (v: boolean) => {
      down = v
    },
    groupPaths: (ids: Iterable<string>) => [...ids].map((id) => groups.get(id)?.path),
    portalClient: () => [...clients.values()].find((c) => c.clientId === 'yoda-portal'),
    portalMappers: () => mappers.get([...clients.values()].find((c) => c.clientId === 'yoda-portal')?.id ?? '') ?? [],
  }
}
