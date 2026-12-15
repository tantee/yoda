import type {
  DirectoryConnection,
  DirectoryForm,
  DirectoryOffBody,
  DirectoryProvider,
  DirectorySaveBody,
  DirectorySyncResult,
  DirectoryTestBody,
  DirectoryTestResult,
  DirectoryView,
} from '@yoda/shared'
import { OutboundError, resolveOutbound, type OutboundPolicy } from '../settings/outbound.js'
import type { SettingActor, SettingsStore } from '../settings/store.js'
import { DEFAULT_STAFF_GROUP, KeycloakAdmin, KeycloakError } from './admin.js'
import type { Truststore } from './truststore.js'

/**
 * The built-in Keycloak's directory (System settings → Sign-in → Directory; docs/operations.md, section 4c): one LDAP
 * user-federation provider in the `yoda` realm, made and changed through the admin API as core's service account
 * (`manage-realm`), so the admin never needs the admin console for it.
 *
 * - Keycloak is the source of truth: the provider, its mappers and the bind password live there, and every view is
 *   read back from it. Yoda keeps no copy of the password; a test or save without a new one uses Keycloak's
 *   (`componentId` with its mask), and only against the server it was saved for (8.6: a changed URL or bind DN
 *   needs the password again).
 * - Edit mode is always READ_ONLY (Yoda never writes to the directory) and imports are on, so users and their
 *   attributes are in Keycloak; passwords stay in the directory.
 * - Tests go through Keycloak's own `testLDAPConnection`, after core's outbound rules check the host as for any
 *   settings test (§8.5): private addresses are the normal case; metadata, link-local, loopback (outside dev) and
 *   compose service names are refused.
 * - Staff by AD group: a `group-ldap-mapper` imports that one group (by its RDN), and the staff group setting becomes
 *   its Keycloak path. Employee ID: a `user-attribute-ldap-mapper` fills `employee_id` (1.73), read only and always
 *   read from the directory.
 * - Keycloak does not say when a users DN does not exist (a sync finds nobody): a group-mapper sync does, so a
 *   short-lived mapper (`yoda-dn-check`) looks at the users DN after a save that changed it.
 * - The last manual sync's counts are kept in the realm attribute `yoda.directory.lastSync`.
 */

export const PROVIDER_NAME = 'yoda-directory'
export const STAFF_MAPPER = 'yoda-staff-group'
export const EMPLOYEE_MAPPER = 'employee_id'
export const DN_CHECK_MAPPER = 'yoda-dn-check'
export const LAST_SYNC_ATTR = 'yoda.directory.lastSync'
const STORAGE_TYPE = 'org.keycloak.storage.UserStorageProvider'
const MAPPER_TYPE = 'org.keycloak.storage.ldap.mappers.LDAPStorageMapper'
/** What Keycloak returns for a secret it keeps, and accepts back as "unchanged". */
export const SECRET_MASK = '**********'
/** Compose names Keycloak itself could reach that settings tests never may (besides outbound.ts's list). */
const EXTRA_BLOCKED_HOSTS = new Set(['keycloak', 'proxy', 'init', 'caddy'])

type Config = Record<string, string[]>
export type Component = { id: string; name: string; providerId: string; providerType: string; parentId?: string; config: Config }

export class DirectoryError extends Error {
  constructor(
    readonly code: string,
    readonly status = 422,
  ) {
    super(`directory: ${code}`)
    this.name = 'DirectoryError'
  }
}

const one = (c: Config | undefined, k: string): string | undefined => c?.[k]?.[0]
const cfg = (o: Record<string, string | number | boolean>): Config => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, [String(v)]]))

/** Keycloak's test error (its `errorMessage`) as Yoda's code. */
export function testCode(message: string | undefined): string {
  const m = message ?? ''
  if (/UnknownHost/i.test(m)) return 'host_unknown'
  if (/SSL|TLS|certificate|PKIX|handshake/i.test(m)) return 'tls_untrusted'
  if (/Authentication|InvalidCredentials|credential/i.test(m)) return 'bind_failed'
  if (/SocketReset|Connect|Communication|Timeout|timed out|unreachable|refused|NoRoute/i.test(m)) return 'connect_failed'
  return 'failed'
}

/** The first RDN of a DN, split at the first comma that is not escaped: `CN=Yoda Staff,OU=G,DC=x` → CN, Yoda Staff. */
export function splitDn(dn: string): { attr: string; value: string; parent: string } | null {
  let i = 0
  for (; i < dn.length; i++) {
    if (dn[i] === '\\') {
      i++
      continue
    }
    if (dn[i] === ',') break
  }
  const rdn = dn.slice(0, i)
  const parent = dn.slice(i + 1).trim()
  const eq = rdn.indexOf('=')
  if (eq < 1 || !parent || rdn.includes('+')) return null
  const attr = rdn.slice(0, eq).trim()
  // DN escapes: \, \+ \" \\ \< \> \; \= and \XX hex.
  const value = rdn
    .slice(eq + 1)
    .trim()
    .replace(/\\([0-9A-Fa-f]{2})|\\(.)/g, (_m, hex: string | undefined, ch: string | undefined) => (hex ? String.fromCharCode(parseInt(hex, 16)) : ch!))
  if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(attr) || !value) return null
  return { attr, value, parent }
}

/** RFC 4515 escaping of a value inside a filter. */
export const filterValue = (v: string) => v.replace(/[\\*()\u0000]/g, (c) => `\\${c.charCodeAt(0).toString(16).padStart(2, '0')}`)
const unfilter = (v: string) => v.replace(/\\([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)))
/** DN escaping of an attribute value (RFC 4514). */
const dnValue = (v: string) => v.replace(/[,+"\\<>;=]/g, (c) => `\\${c}`).replace(/^([ #])/, '\\$1').replace(/ $/, '\\ ')

const VENDOR = {
  ad: { rdn: 'cn', uuid: 'objectGUID', classes: 'person, organizationalPerson, user', groupClasses: 'group', strategy: 'LOAD_GROUPS_BY_MEMBER_ATTRIBUTE_RECURSIVELY' },
  other: { rdn: 'uid', uuid: 'entryUUID', classes: 'inetOrgPerson, organizationalPerson', groupClasses: 'groupOfNames', strategy: 'LOAD_GROUPS_BY_MEMBER_ATTRIBUTE' },
} as const

/** The provider's config for the form's values (everything Yoda decides; other keys an owner set are kept). */
export function providerConfig(f: DirectoryForm, enabled: boolean): Config {
  const v = VENDOR[f.vendor]
  return cfg({
    enabled,
    priority: 0,
    vendor: f.vendor,
    connectionUrl: f.connectionUrl.replace(/\/$/, ''),
    startTls: f.startTls,
    bindDn: f.bindDn,
    authType: 'simple',
    usersDn: f.usersDn,
    usernameLDAPAttribute: f.usernameAttribute,
    rdnLDAPAttribute: v.rdn,
    uuidLDAPAttribute: v.uuid,
    userObjectClasses: v.classes,
    searchScope: f.searchScope === 'one' ? 1 : 2,
    customUserSearchFilter: f.userFilter,
    editMode: 'READ_ONLY',
    syncRegistrations: false,
    importEnabled: true,
    batchSizeForSync: 1000,
    fullSyncPeriod: -1,
    changedSyncPeriod: f.changedSyncMinutes > 0 ? f.changedSyncMinutes * 60 : -1,
    cachePolicy: 'DEFAULT',
    useTruststoreSpi: 'always',
    connectionPooling: true,
    connectionTimeout: 10_000,
    readTimeout: 30_000,
    pagination: true,
    trustEmail: false,
    validatePasswordPolicy: false,
    allowKerberosAuthentication: false,
    useKerberosForPasswordAuthentication: false,
  })
}

/** The group mapper for one AD group (its RDN value as the Keycloak group name, under the realm's top level). */
export function staffMapperConfig(dn: string, vendor: DirectoryForm['vendor']): Config | null {
  const p = splitDn(dn)
  if (!p) return null
  const v = VENDOR[vendor]
  return cfg({
    'groups.dn': p.parent,
    'group.name.ldap.attribute': p.attr.toLowerCase(),
    'group.object.classes': v.groupClasses,
    'preserve.group.inheritance': false,
    'ignore.missing.groups': false,
    'membership.ldap.attribute': 'member',
    'membership.attribute.type': 'DN',
    'membership.user.ldap.attribute': vendor === 'ad' ? 'cn' : 'uid',
    'groups.ldap.filter': `(${p.attr.toLowerCase()}=${filterValue(p.value)})`,
    mode: 'READ_ONLY',
    'user.roles.retrieve.strategy': v.strategy,
    'memberof.ldap.attribute': 'memberOf',
    'drop.non.existing.groups.during.sync': false,
    'groups.path': '/',
  })
}

/** The AD group's DN and Keycloak path, read back from the mapper Yoda made. */
function staffOf(m: Component | undefined): { dn: string; path: string } | null {
  const filter = one(m?.config, 'groups.ldap.filter') ?? ''
  const parent = one(m?.config, 'groups.dn')
  const f = /^\(([A-Za-z][A-Za-z0-9-]*)=(.+)\)$/.exec(filter)
  if (!f || !parent) return null
  const value = unfilter(f[2]!)
  return { dn: `${f[1]!.toUpperCase()}=${dnValue(value)},${parent}`, path: `/${value}` }
}

function formOf(p: Component, mappers: Component[]): DirectoryForm {
  const c = p.config
  const changed = Number(one(c, 'changedSyncPeriod') ?? -1)
  const employee = mappers.find((m) => m.name === EMPLOYEE_MAPPER || (m.providerId === 'user-attribute-ldap-mapper' && one(m.config, 'user.model.attribute') === 'employee_id'))
  return {
    vendor: one(c, 'vendor') === 'ad' ? 'ad' : 'other',
    connectionUrl: one(c, 'connectionUrl') ?? '',
    startTls: one(c, 'startTls') === 'true',
    bindDn: one(c, 'bindDn') ?? '',
    usersDn: one(c, 'usersDn') ?? '',
    usernameAttribute: one(c, 'usernameLDAPAttribute') ?? '',
    searchScope: one(c, 'searchScope') === '1' ? 'one' : 'subtree',
    userFilter: one(c, 'customUserSearchFilter') ?? '',
    changedSyncMinutes: changed > 0 ? Math.max(1, Math.round(changed / 60)) : 0,
    staffGroupDn: staffOf(mappers.find((m) => m.name === STAFF_MAPPER))?.dn ?? '',
    employeeIdAttribute: one(employee?.config, 'ldap.attribute') ?? '',
  }
}

type SyncRep = { ignored?: boolean; added?: number; updated?: number; removed?: number; failed?: number; status?: string }

export type DirectoryDeps = {
  admin: KeycloakAdmin
  store: SettingsStore
  policy: OutboundPolicy
  truststore: Truststore
  /** The staff group in effect (config, after env). */
  staffGroup: () => string
  now?: () => Date
}

export class Directory {
  constructor(private readonly d: DirectoryDeps) {}

  private now(): Date {
    return this.d.now?.() ?? new Date()
  }

  private get kc(): KeycloakAdmin {
    return this.d.admin
  }

  /** The LDAP providers in the realm: Yoda's (by name; else the only one, made in the console), and the others. */
  async providers(): Promise<{ ours: Component | null; others: Component[] }> {
    const r = await this.kc.request<Component[]>('GET', `/components?type=${encodeURIComponent(STORAGE_TYPE)}`)
    const ldap = (r.data ?? []).filter((c) => c.providerId === 'ldap')
    const ours = ldap.find((c) => c.name === PROVIDER_NAME) ?? (ldap.length === 1 ? ldap[0]! : null)
    return { ours, others: ldap.filter((c) => c !== ours) }
  }

  private async mappers(id: string): Promise<Component[]> {
    const r = await this.kc.request<Component[]>('GET', `/components?parent=${encodeURIComponent(id)}&type=${encodeURIComponent(MAPPER_TYPE)}`)
    return r.data ?? []
  }

  private async defaultGroups(): Promise<{ id: string; path: string }[]> {
    const r = await this.kc.request<{ id: string; path: string }[]>('GET', '/default-groups')
    return (r.data ?? []).map((g) => ({ id: g.id, path: g.path }))
  }

  private async realm(): Promise<{ id: string; attributes?: Record<string, string> }> {
    const r = await this.kc.request<{ id: string; attributes?: Record<string, string> }>('GET', '')
    if (!r.data?.id) throw new KeycloakError('invalid_response')
    return r.data
  }

  private async lastSync(attrs: Record<string, string> | undefined): Promise<DirectorySyncResult | null> {
    try {
      const v = attrs?.[LAST_SYNC_ATTR]
      return v ? (JSON.parse(v) as DirectorySyncResult) : null
    } catch {
      return null
    }
  }

  async view(): Promise<DirectoryView> {
    const base = {
      available: true,
      staffGroup: this.d.staffGroup(),
      staffGroupLocked: this.d.store.fromEnv('oidc.staffGroup'),
      ca: this.d.truststore.view(),
    }
    try {
      const realm = await this.realm()
      const { ours, others } = await this.providers()
      let provider: DirectoryProvider | null = null
      if (ours) {
        const mappers = await this.mappers(ours.id)
        const at = Number(one(ours.config, 'lastSync') ?? 0)
        provider = {
          ...formOf(ours, mappers),
          id: ours.id,
          enabled: one(ours.config, 'enabled') !== 'false',
          bindPasswordSet: !!one(ours.config, 'bindCredential'),
          staffGroupPath: staffOf(mappers.find((m) => m.name === STAFF_MAPPER))?.path ?? null,
          keycloakSyncAt: at > 0 ? new Date(at * 1000).toISOString() : null,
        }
      }
      return {
        ...base,
        reachable: true,
        error: null,
        provider,
        otherProviders: others.map((o) => o.name),
        lastSync: await this.lastSync(realm.attributes),
        defaultGroups: (await this.defaultGroups()).map((g) => g.path),
      }
    } catch (err) {
      return { ...base, reachable: false, error: err instanceof KeycloakError ? err.code : 'failed', provider: null, otherProviders: [], lastSync: null, defaultGroups: [] }
    }
  }

  /** Core's outbound rules for the host Keycloak is about to connect to (§8.5). */
  async checkHost(connectionUrl: string): Promise<void> {
    let host: string
    try {
      host = new URL(connectionUrl.replace(/^ldaps?:/i, 'http:')).hostname
    } catch {
      throw new DirectoryError('host_unknown')
    }
    if (EXTRA_BLOCKED_HOSTS.has(host.toLowerCase())) throw new DirectoryError('blocked_address')
    try {
      await resolveOutbound(host, this.d.policy)
    } catch (err) {
      if (err instanceof OutboundError) throw new DirectoryError(err.code === 'dns_failed' ? 'host_unknown' : err.code === 'invalid_url' ? 'host_unknown' : 'blocked_address')
      throw err
    }
  }

  /**
   * The saved password may only go to the server and account it was saved for: a changed URL or bind DN needs a new
   * one (8.6). Returns the provider id to use the saved password with, or null when a new one is given.
   */
  private savedPasswordFor(body: DirectoryConnection & { bindPassword?: string | undefined }, ours: Component | null): string | null {
    if (body.bindPassword) return null
    if (!ours || !one(ours.config, 'bindCredential')) throw new DirectoryError('bind_password_required')
    const sameUrl = (one(ours.config, 'connectionUrl') ?? '').replace(/\/$/, '').toLowerCase() === body.connectionUrl.replace(/\/$/, '').toLowerCase()
    const sameDn = (one(ours.config, 'bindDn') ?? '') === body.bindDn
    if (!sameUrl || !sameDn) throw new DirectoryError('bind_password_required')
    return ours.id
  }

  /** Test connection (`connection`) or Test sign-in as the bind DN (`bind`), through Keycloak. */
  async test(body: DirectoryTestBody, ours?: Component | null): Promise<DirectoryTestResult> {
    const action = body.action
    try {
      await this.checkHost(body.connectionUrl)
      const provider = ours === undefined ? (await this.providers()).ours : ours
      // Test connection needs no password: it binds only when it has one.
      let componentId: string | null = null
      let credential = body.bindPassword ?? ''
      if (action === 'bind' || !body.bindPassword) {
        try {
          componentId = this.savedPasswordFor(body, provider)
          if (componentId) credential = SECRET_MASK
        } catch (err) {
          if (action === 'bind') throw err
        }
      }
      const r = await this.kc.request<{ errorMessage?: string }>(
        'POST',
        '/testLDAPConnection',
        {
          action: action === 'bind' ? 'testAuthentication' : 'testConnection',
          connectionUrl: body.connectionUrl.replace(/\/$/, ''),
          bindDn: body.bindDn,
          bindCredential: credential,
          ...(componentId ? { componentId } : {}),
          useTruststoreSpi: 'always',
          connectionTimeout: '10000',
          startTls: String(body.startTls),
          authType: action === 'connection' && !credential ? 'none' : 'simple',
        },
        { allow: [400, 500] },
      )
      if (r.status >= 400) return { ok: false, action, code: testCode(r.data?.errorMessage) }
      // A TLS connection that works: Keycloak trusts the certificates in place now.
      if (/^ldaps:/i.test(body.connectionUrl) || body.startTls) this.d.truststore.confirm()
      return { ok: true, action, code: null }
    } catch (err) {
      if (err instanceof DirectoryError) return { ok: false, action, code: err.code }
      if (err instanceof KeycloakError) return { ok: false, action, code: err.code === 'unreachable' ? 'keycloak_unreachable' : 'failed' }
      throw err
    }
  }

  /**
   * Creates or updates the provider and its mappers. The bind is tested first (nothing changes when it fails);
   * returns warnings for what was saved but needs the admin: `users_dn_not_found`, `staff_group_not_found`,
   * `staff_group_locked`, `staff_group_reset`.
   */
  async save(body: DirectorySaveBody, actor: SettingActor): Promise<{ warnings: string[]; created: boolean; changed: string[] }> {
    const { ours } = await this.providers()
    const t = await this.test({ ...body, action: 'bind' }, ours)
    if (!t.ok) throw new DirectoryError(t.code ?? 'failed')
    const realm = await this.realm()
    const warnings: string[] = []
    const changed: string[] = []
    const prevForm = ours ? formOf(ours, await this.mappers(ours.id)) : null
    const config = providerConfig(body, ours ? one(ours.config, 'enabled') !== 'false' : true)
    let id: string
    if (ours) {
      const next: Config = { ...ours.config, ...config, bindCredential: [body.bindPassword ?? SECRET_MASK] }
      if (!body.userFilter) delete next.customUserSearchFilter
      await this.kc.request('PUT', `/components/${encodeURIComponent(ours.id)}`, { ...ours, config: next })
      id = ours.id
      for (const k of Object.keys(body) as (keyof DirectoryForm)[]) {
        if (prevForm && k in prevForm && JSON.stringify(prevForm[k]) !== JSON.stringify(body[k])) changed.push(k)
      }
      if (body.bindPassword) changed.push('bindPassword')
    } else {
      const next: Config = { ...config, bindCredential: [body.bindPassword!] }
      if (!body.userFilter) delete next.customUserSearchFilter
      const r = await this.kc.request('POST', '/components', { name: PROVIDER_NAME, providerId: 'ldap', providerType: STORAGE_TYPE, parentId: realm.id, config: next })
      id = (r.location ?? '').split('/').pop() ?? ''
      if (!id) id = (await this.providers()).ours?.id ?? ''
      if (!id) throw new KeycloakError('invalid_response')
      changed.push('created')
    }

    const mappers = await this.mappers(id)
    // The username mapper Keycloak made follows the username attribute.
    const username = mappers.find((m) => m.providerId === 'user-attribute-ldap-mapper' && one(m.config, 'user.model.attribute') === 'username')
    if (username && one(username.config, 'ldap.attribute') !== body.usernameAttribute) {
      await this.kc.request('PUT', `/components/${encodeURIComponent(username.id)}`, { ...username, config: { ...username.config, 'ldap.attribute': [body.usernameAttribute] } })
    }

    // Employee ID (1.73): read only, always from the directory.
    const employee = mappers.find((m) => m.name === EMPLOYEE_MAPPER || (m.providerId === 'user-attribute-ldap-mapper' && one(m.config, 'user.model.attribute') === 'employee_id'))
    if (body.employeeIdAttribute) {
      const conf = cfg({
        'user.model.attribute': 'employee_id',
        'ldap.attribute': body.employeeIdAttribute,
        'read.only': true,
        'always.read.value.from.ldap': true,
        'is.mandatory.in.ldap': false,
        'is.binary.attribute': false,
        'attribute.force.default': false,
      })
      if (!employee) await this.kc.request('POST', '/components', { name: EMPLOYEE_MAPPER, providerId: 'user-attribute-ldap-mapper', providerType: MAPPER_TYPE, parentId: id, config: conf })
      else if (Object.entries(conf).some(([k, v]) => one(employee.config, k) !== v[0])) await this.kc.request('PUT', `/components/${encodeURIComponent(employee.id)}`, { ...employee, config: { ...employee.config, ...conf } })
    } else if (employee) {
      await this.kc.request('DELETE', `/components/${encodeURIComponent(employee.id)}`, undefined, { allow: [404] })
    }

    // Is the users DN there? Only when it (or the server) changed.
    if (!prevForm || prevForm.usersDn !== body.usersDn || prevForm.connectionUrl !== body.connectionUrl) {
      if (!(await this.dnExists(id, body.usersDn, body.vendor))) warnings.push('users_dn_not_found')
    }

    // Staff by AD group.
    const staff = mappers.find((m) => m.name === STAFF_MAPPER)
    const before = this.d.staffGroup()
    const locked = this.d.store.fromEnv('oidc.staffGroup')
    if (body.staffGroupDn) {
      const conf = staffMapperConfig(body.staffGroupDn, body.vendor)
      if (!conf) throw new DirectoryError('staff_group_not_found')
      let mapperId = staff?.id
      if (!staff) {
        const r = await this.kc.request('POST', '/components', { name: STAFF_MAPPER, providerId: 'group-ldap-mapper', providerType: MAPPER_TYPE, parentId: id, config: conf })
        mapperId = (r.location ?? '').split('/').pop() ?? (await this.mappers(id)).find((m) => m.name === STAFF_MAPPER)?.id
      } else if (Object.entries(conf).some(([k, v]) => one(staff.config, k) !== v[0])) {
        await this.kc.request('PUT', `/components/${encodeURIComponent(staff.id)}`, { ...staff, config: { ...staff.config, ...conf } })
      }
      const path = `/${splitDn(body.staffGroupDn)!.value}`
      const found = mapperId ? await this.syncMapper(id, mapperId) : 0
      if (found < 1) warnings.push('staff_group_not_found')
      else if (before !== path) {
        if (locked) warnings.push('staff_group_locked')
        else {
          await this.d.store.apply([{ key: 'oidc.staffGroup', value: path }], actor)
          changed.push('staffGroup')
        }
      }
      if (body.removeDefaultGroup && found >= 1) {
        for (const g of await this.defaultGroups()) {
          if (g.path === path) continue
          if (g.path === before || g.path === DEFAULT_STAFF_GROUP) {
            await this.kc.request('DELETE', `/default-groups/${encodeURIComponent(g.id)}`, undefined, { allow: [404] })
            changed.push('defaultGroup')
          }
        }
      }
    } else if (staff) {
      const path = staffOf(staff)?.path
      await this.kc.request('DELETE', `/components/${encodeURIComponent(staff.id)}`, undefined, { allow: [404] })
      changed.push('staffGroupMapper')
      if (path && before === path) warnings.push(...(await this.resetStaffGroup(actor)))
    }
    return { warnings, created: !ours, changed }
  }

  /** The staff group was the AD group: back to the built-in default (its members were the directory's). */
  private async resetStaffGroup(actor: SettingActor): Promise<string[]> {
    if (this.d.store.fromEnv('oidc.staffGroup')) return ['staff_group_locked']
    await this.d.store.apply([{ key: 'oidc.staffGroup', value: DEFAULT_STAFF_GROUP }], actor)
    return ['staff_group_reset']
  }

  /** Syncs one mapper from the directory; the groups it found (imported or updated), or -1 when the DN is missing. */
  private async syncMapper(providerId: string, mapperId: string): Promise<number> {
    const r = await this.kc.request<SyncRep & { errorMessage?: string }>(
      'POST',
      `/user-storage/${encodeURIComponent(providerId)}/mappers/${encodeURIComponent(mapperId)}/sync?direction=fedToKeycloak`,
      undefined,
      { allow: [400, 500] },
    )
    if (r.status >= 400) return -1
    return (r.data?.added ?? 0) + (r.data?.updated ?? 0)
  }

  /** Whether `dn` exists in the directory: a group mapper rooted there, matching nothing, syncs without an error. */
  private async dnExists(providerId: string, dn: string, vendor: DirectoryForm['vendor']): Promise<boolean> {
    for (const m of (await this.mappers(providerId)).filter((x) => x.name === DN_CHECK_MAPPER)) {
      await this.kc.request('DELETE', `/components/${encodeURIComponent(m.id)}`, undefined, { allow: [404] })
    }
    const r = await this.kc.request('POST', '/components', {
      name: DN_CHECK_MAPPER,
      providerId: 'group-ldap-mapper',
      providerType: MAPPER_TYPE,
      parentId: providerId,
      config: cfg({
        'groups.dn': dn,
        'group.name.ldap.attribute': 'cn',
        'group.object.classes': VENDOR[vendor].groupClasses,
        'preserve.group.inheritance': false,
        'ignore.missing.groups': true,
        'membership.ldap.attribute': 'member',
        'membership.attribute.type': 'DN',
        'membership.user.ldap.attribute': 'uid',
        'groups.ldap.filter': '(cn=yoda-dn-check-matches-nothing)',
        mode: 'READ_ONLY',
        'user.roles.retrieve.strategy': 'LOAD_GROUPS_BY_MEMBER_ATTRIBUTE',
        'memberof.ldap.attribute': 'memberOf',
        'drop.non.existing.groups.during.sync': false,
        'groups.path': '/',
      }),
    })
    const id = (r.location ?? '').split('/').pop() ?? (await this.mappers(providerId)).find((m) => m.name === DN_CHECK_MAPPER)?.id
    if (!id) return true
    try {
      return (await this.syncMapper(providerId, id)) >= 0
    } finally {
      await this.kc.request('DELETE', `/components/${encodeURIComponent(id)}`, undefined, { allow: [404] })
    }
  }

  /** Sync all users (`full`) or the changed ones; the counts Keycloak returns, kept as the last sync. */
  async sync(kind: 'full' | 'changed'): Promise<DirectorySyncResult> {
    const { ours } = await this.providers()
    if (!ours) throw new DirectoryError('not_configured', 409)
    const r = await this.kc.request<SyncRep & { errorMessage?: string }>(
      'POST',
      `/user-storage/${encodeURIComponent(ours.id)}/sync?action=${kind === 'full' ? 'triggerFullSync' : 'triggerChangedUsersSync'}`,
      undefined,
      { allow: [400, 500] },
    )
    const ok = r.status < 400 && !r.data?.ignored
    const result: DirectorySyncResult = {
      at: this.now().toISOString(),
      kind,
      ok,
      added: r.data?.added ?? 0,
      updated: r.data?.updated ?? 0,
      removed: r.data?.removed ?? 0,
      failed: r.data?.failed ?? 0,
      code: r.status >= 400 ? testCode(r.data?.errorMessage) : r.data?.ignored ? 'sync_running' : null,
    }
    const realm = await this.realm()
    await this.kc.request('PUT', '', { attributes: { ...(realm.attributes ?? {}), [LAST_SYNC_ATTR]: JSON.stringify(result) } })
    return result
  }

  /** Disable or enable the provider, or remove it keeping or removing its users. */
  async off(mode: DirectoryOffBody['mode'], actor: SettingActor): Promise<{ warnings: string[] }> {
    const { ours } = await this.providers()
    if (!ours) throw new DirectoryError('not_configured', 409)
    const id = encodeURIComponent(ours.id)
    if (mode === 'disable' || mode === 'enable') {
      await this.kc.request('PUT', `/components/${id}`, { ...ours, config: { ...ours.config, enabled: [String(mode === 'enable')] } })
      return { warnings: [] }
    }
    const staff = staffOf((await this.mappers(ours.id)).find((m) => m.name === STAFF_MAPPER))
    if (mode === 'keep_users') await this.kc.request('POST', `/user-storage/${id}/unlink-users`)
    else await this.kc.request('POST', `/user-storage/${id}/remove-imported-users`)
    await this.kc.request('DELETE', `/components/${id}`, undefined, { allow: [404] })
    const realm = await this.realm()
    if (realm.attributes?.[LAST_SYNC_ATTR] !== undefined) {
      const attrs = { ...realm.attributes }
      delete attrs[LAST_SYNC_ATTR]
      await this.kc.request('PUT', '', { attributes: attrs })
    }
    return { warnings: staff && this.d.staffGroup() === staff.path ? await this.resetStaffGroup(actor) : [] }
  }
}
