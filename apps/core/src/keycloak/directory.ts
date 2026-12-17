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
import { normalHost, OutboundError, resolveOutbound, type OutboundPolicy } from '../settings/outbound.js'
import type { SettingActor, SettingsStore } from '../settings/store.js'
import { DEFAULT_STAFF_GROUP, KeycloakAdmin, KeycloakError } from './admin.js'
import type { DirectoryState } from './directory-state.js'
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
 * - Import at first sign-in only (1.91.1, the default): both periodic syncs are off, and nothing a save, test, view,
 *   turning it on or the staff group's read-back does imports a person (checked against a real Keycloak in
 *   keycloak-ldap.e2e.test.ts): the staff group's read-back is a group-mapper sync, which imports the group only.
 *   Only the admin's Sync buttons, or a periodic changed-users sync the admin turns on, import people who have not
 *   signed in.
 * - Tests go through Keycloak's own `testLDAPConnection`, after core's outbound rules check the host as for any
 *   settings test (§8.5): private addresses are the normal case; metadata, link-local, loopback (outside dev),
 *   compose service and container names and their addresses are refused. The check runs again before a sync and
 *   when the provider is turned on. Keycloak resolves the name again itself when it connects (core cannot pin the
 *   address for it), so a name whose answer changes between the two is not caught: the admin's own DNS is trusted.
 * - Staff by AD group: a `group-ldap-mapper` imports that one group (by its RDN), and the staff group setting becomes
 *   its Keycloak path. A top-level Keycloak group of that name that this mapper did not import (no
 *   `yoda.directory.group` attribute naming the DN) is never taken over. Employee ID: a `user-attribute-ldap-mapper` fills `employee_id` (1.73), read only and always
 *   read from the directory.
 * - Keycloak does not say when a users DN does not exist (a sync finds nobody): a group-mapper sync does, so a
 *   short-lived mapper (`yoda-dn-check`) looks at the users DN after a save that changed it.
 * - The last manual sync's counts, and the hold on employee-ID links after a change of their source (M2), are in
 *   Yoda's database (directory-state.ts), not in realm attributes.
 */

export const PROVIDER_NAME = 'yoda-directory'
export const STAFF_MAPPER = 'yoda-staff-group'
export const EMPLOYEE_MAPPER = 'employee_id'
export const DN_CHECK_MAPPER = 'yoda-dn-check'
/** On the Keycloak group the staff mapper imported: the AD group's DN (so a same-named local group is never taken). */
export const GROUP_MARK_ATTR = 'yoda.directory.group'
const STORAGE_TYPE = 'org.keycloak.storage.UserStorageProvider'
const MAPPER_TYPE = 'org.keycloak.storage.ldap.mappers.LDAPStorageMapper'
/** What Keycloak returns for a secret it keeps, and accepts back as "unchanged". */
export const SECRET_MASK = '**********'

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
  // Keycloak's own refusal to use the saved password for another server or bind DN (1.90.2): not a wrong password.
  if (/CredentialReentryRequired/i.test(m)) return 'bind_password_required'
  // InvalidName: the directory refused the bind DN's form (LDAP error 34), e.g. a bare username (1.90.2).
  if (/Authentication|InvalidCredentials|credential|InvalidName/i.test(m)) return 'bind_failed'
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
  // DN escapes: \, \+ \" \\ \< \> \; \= and \XX hex, a run of which is UTF-8 (a Thai name written in hex).
  const value = rdn
    .slice(eq + 1)
    .trim()
    .replace(/(?:\\[0-9A-Fa-f]{2})+|\\(.)/g, (m: string, ch: string | undefined) => (ch !== undefined ? ch : Buffer.from(m.replace(/\\/g, ''), 'hex').toString('utf8')))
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
    // No periodic full sync ever; a periodic changed-users sync only when the admin turned import at first sign-in
    // off (1.91.1): its first run, and every later one, imports whoever the users DN and filter match.
    fullSyncPeriod: -1,
    changedSyncPeriod: !f.importOnSignIn && f.changedSyncMinutes > 0 ? f.changedSyncMinutes * 60 : -1,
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
    // Never kept from a provider made in the console (security review of 1.88.0, L2): it logs the bind in clear.
    connectionTrace: false,
  })
}

/** Who changed the provider when the change was not made from Yoda (the drift check). */
const CONSOLE_ACTOR: SettingActor = { personId: null, label: 'Keycloak admin console', source: 'ui' }
const UNFINISHED_ACTOR: SettingActor = { personId: null, label: 'Yoda (a directory save that did not complete)', source: 'ui' }

/** The keys Yoda always enforces on the provider, also when it only turns it on or off. */
const ENFORCED: Config = cfg({ editMode: 'READ_ONLY', syncRegistrations: false, connectionTrace: false })

/** The host and port of an LDAP URL, for the audit log (never a password: the URL has no user part). */
export function urlTarget(connectionUrl: string): string {
  try {
    const u = new URL(connectionUrl.replace(/^ldap(s?):/i, 'http$1:'))
    return `${/^ldaps:/i.test(connectionUrl) ? 'ldaps' : 'ldap'}://${u.hostname}:${u.port || (/^ldaps:/i.test(connectionUrl) ? '636' : '389')}`
  } catch {
    return ''
  }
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
  const full = Number(one(c, 'fullSyncPeriod') ?? -1)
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
    // A periodic full sync set in the admin console counts as automatic too (Yoda's next save turns it off).
    importOnSignIn: !(changed > 0) && !(full > 0),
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
  /** What Yoda keeps in its own database (last sync, employee-ID link hold). */
  state: DirectoryState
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

  async view(): Promise<DirectoryView> {
    const base = {
      available: true,
      staffGroup: this.d.staffGroup(),
      staffGroupLocked: this.d.store.fromEnv('oidc.staffGroup'),
      ca: this.d.truststore.view(),
      employeeIdLinks: await this.d.state.employeeIdLinks(),
      claimLinksHeldSince: (await this.d.state.claimLinksHeld())?.since ?? null,
    }
    const lastSync = await this.d.state.lastSync()
    try {
      const { ours, others } = await this.providers()
      let provider: DirectoryProvider | null = null
      if (ours) {
        const mappers = await this.mappers(ours.id)
        if (await this.drift(ours, mappers)) base.claimLinksHeldSince = (await this.d.state.claimLinksHeld())?.since ?? base.claimLinksHeldSince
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
        lastSync,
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
    host = normalHost(host.replace(/^\[|\]$/g, ''))
    try {
      await resolveOutbound(host, this.d.policy)
    } catch (err) {
      if (err instanceof OutboundError) throw new DirectoryError(err.code === 'dns_failed' || err.code === 'invalid_url' ? 'host_unknown' : 'blocked_address')
      throw err
    }
  }

  /**
   * The saved password may only go to the server and account it was saved for: a changed URL or bind DN needs a new
   * one (8.6). Returns the provider to use the saved password with, or null when a new one is given.
   */
  private savedPasswordFor(body: DirectoryConnection & { bindPassword?: string | undefined }, ours: Component | null): Component | null {
    if (body.bindPassword) return null
    if (!ours || !one(ours.config, 'bindCredential')) throw new DirectoryError('bind_password_required')
    const sameUrl = (one(ours.config, 'connectionUrl') ?? '').replace(/\/$/, '').toLowerCase() === body.connectionUrl.replace(/\/$/, '').toLowerCase()
    const sameDn = (one(ours.config, 'bindDn') ?? '') === body.bindDn
    if (!sameUrl || !sameDn) throw new DirectoryError('bind_password_required')
    return ours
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
      // Keycloak hands out the saved password only for its own URL and bind DN, compared as it stores them (a URL
      // made in the console may end in a slash): the URL goes as stored (1.90.2), else Keycloak refuses with
      // CredentialReentryRequired.
      let connectionUrl = body.connectionUrl.replace(/\/$/, '')
      if (action === 'bind' || !body.bindPassword) {
        try {
          const saved = this.savedPasswordFor(body, provider)
          if (saved) {
            componentId = saved.id
            credential = SECRET_MASK
            connectionUrl = one(saved.config, 'connectionUrl') ?? connectionUrl
          }
        } catch (err) {
          if (action === 'bind') throw err
        }
      }
      const r = await this.kc.request<{ errorMessage?: string }>(
        'POST',
        '/testLDAPConnection',
        {
          action: action === 'bind' ? 'testAuthentication' : 'testConnection',
          connectionUrl,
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
  async save(
    body: DirectorySaveBody,
    actor: SettingActor,
  ): Promise<{ warnings: string[]; created: boolean; changed: string[]; employeeId: { from: string; to: string; links: number } | null }> {
    // As Keycloak will read back: no periodic sync is import at first sign-in, whichever way the body said it.
    const signInOnly = body.importOnSignIn || body.changedSyncMinutes <= 0
    body = { ...body, importOnSignIn: signInOnly, changedSyncMinutes: signInOnly ? 0 : body.changedSyncMinutes }
    const { ours } = await this.providers()
    const prevMappers = ours ? await this.mappers(ours.id) : []
    // A console change since Yoda's last save is held first, as any other (R4).
    if (ours) await this.drift(ours, prevMappers)
    const prevForm = ours ? formOf(ours, prevMappers) : null
    // Where employee_id comes from links people to HR records (security review of 1.88.0, M2): a change of the
    // attribute, or of the server while it is on, is the admin's deliberate act and holds automatic links after.
    const prevAttr = prevForm?.employeeIdAttribute ?? ''
    const sameServer = !prevForm || prevForm.connectionUrl.replace(/\/$/, '').toLowerCase() === body.connectionUrl.replace(/\/$/, '').toLowerCase()
    const employeeChange = prevAttr !== body.employeeIdAttribute || (!!body.employeeIdAttribute && !sameServer)
    const links = employeeChange ? await this.d.state.employeeIdLinks() : 0
    if (employeeChange && (prevAttr || body.employeeIdAttribute) && !body.confirmEmployeeIdChange) throw new DirectoryError('employee_id_confirm', 409)
    // The staff group: a name Keycloak paths can hold, and never a local group this mapper did not import (L3).
    const prevStaff = prevMappers.find((m) => m.name === STAFF_MAPPER)
    if (body.staffGroupDn) await this.checkStaffGroup(body.staffGroupDn, staffOf(prevStaff))
    const t = await this.test({ ...body, action: 'bind' }, ours)
    if (!t.ok) throw new DirectoryError(t.code ?? 'failed')
    const realm = await this.realm()
    const warnings: string[] = []
    const changed: string[] = []
    if (/^ldap:/i.test(body.connectionUrl) && !body.startTls) warnings.push('cleartext_bind')
    // The hold is written first, before Keycloak changes anything (security re-review R1): a save that fails
    // halfway (a directory that stalls a search until core times out) leaves links held, never unheld. Only an HR
    // admin releases it.
    if (employeeChange && body.employeeIdAttribute) {
      // The source this save sets, recorded with the hold as pending: a save that stops halfway is then named as
      // Yoda's in the HR log at the next view, not as a console change (re-review 2, N4).
      const target = urlTarget(body.connectionUrl)
      await this.d.state.holdClaimLinks({ from: prevAttr, to: body.employeeIdAttribute, host: target, links }, actor, undefined, { attribute: body.employeeIdAttribute, target, pending: true })
    }
    const config = providerConfig(body, ours ? one(ours.config, 'enabled') !== 'false' : true)
    let id: string
    if (ours) {
      const next: Config = { ...ours.config, ...config, bindCredential: [body.bindPassword ?? SECRET_MASK] }
      // Keeping the saved password: the URL stays as Keycloak has it (the same server, as the test checked), else
      // Keycloak refuses the change without the password again (1.90.2).
      if (!body.bindPassword && ours.config.connectionUrl) next.connectionUrl = ours.config.connectionUrl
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
      const typed = splitDn(body.staffGroupDn)!.value
      const found = mapperId ? await this.syncMapper(id, mapperId) : 0
      let path = `/${typed}`
      if (found >= 1) {
        // What the sync imported, read back (R2): exactly one top-level group named as the DN says, in any case
        // (LDAP compares cn without case), new or already marked by this mapper. A directory that answers with
        // another group, or several, gets the mapper removed: it never fills a group the admin did not name.
        const named = await this.topGroupsNamed(typed)
        const g = found === 1 && named.length === 1 ? named[0]! : null
        const mark = g ? (await this.groupAttrs(g.id))[GROUP_MARK_ATTR]?.[0] : undefined
        if (!g || (mark !== undefined && mark.toLowerCase() !== body.staffGroupDn.toLowerCase())) {
          if (mapperId) await this.kc.request('DELETE', `/components/${encodeURIComponent(mapperId)}`, undefined, { allow: [404] })
          throw new DirectoryError('staff_group_mismatch')
        }
        path = g.path
        await this.markStaffGroup(g.id, body.staffGroupDn)
      }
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
          if (g.path.toLowerCase() === path.toLowerCase()) continue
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
      if (path && before.toLowerCase() === path.toLowerCase()) warnings.push(...(await this.resetStaffGroup(actor)))
    }
    let employeeId: { from: string; to: string; links: number } | null = null
    if (employeeChange && (prevAttr || body.employeeIdAttribute)) {
      employeeId = { from: prevAttr, to: body.employeeIdAttribute, links }
      changed.push('employeeIdSource')
      if (body.employeeIdAttribute) warnings.push('claim_links_held')
    }
    // What Yoda saved last, for the drift check (R4).
    await this.d.state.setEmployeeIdSource(body.employeeIdAttribute ? { attribute: body.employeeIdAttribute, target: urlTarget(body.connectionUrl) } : null)
    return { warnings, created: !ours, changed, employeeId }
  }

  /**
   * The employee-ID source as Keycloak has it now, against the one Yoda saved last (security re-review R4): a change
   * made in the admin console (the mapper's attribute, the provider's server) holds automatic links as a change from
   * here does, within one view or sync. True when it held them now.
   */
  private async drift(ours: Component, mappers: Component[]): Promise<boolean> {
    const now = { attribute: formOf(ours, mappers).employeeIdAttribute, target: urlTarget(one(ours.config, 'connectionUrl') ?? '') }
    const saved = await this.d.state.employeeIdSource()
    const current = now.attribute ? now : null
    const same = !!saved && !!current && saved.attribute === current.attribute && saved.target.toLowerCase() === current.target.toLowerCase()
    if (same) {
      // A Yoda save that stopped after Keycloak took the change: its hold stands; the source is now confirmed.
      if (saved.pending) await this.d.state.setEmployeeIdSource(current)
      return false
    }
    if (!saved && !current) return false
    if (!current) {
      // The mapper is gone: nothing reads an ID any more, so nothing to hold.
      await this.d.state.setEmployeeIdSource(null)
      return false
    }
    // Held first, with the new source in the same transaction (N2): a hold that fails leaves the drift to be seen
    // again. A mapper Yoda never recorded (a provider removed here and made again in the console) is a change too
    // (N3), and a Yoda save that did not complete is named as such (N4).
    const [actor, why] = !saved
      ? [CONSOLE_ACTOR, 'set up in the Keycloak admin console, not from Yoda']
      : saved.pending
        ? [UNFINISHED_ACTOR, 'left by a save from Yoda that did not complete']
        : [CONSOLE_ACTOR, 'changed in the Keycloak admin console, not from Yoda']
    const links = await this.d.state.employeeIdLinks()
    await this.d.state.holdClaimLinks({ from: saved?.attribute ?? '', to: current.attribute, host: current.target, links }, actor, why, current)
    return true
  }

  /**
   * The AD group's Keycloak name: no `/` (a path separator), never the built-in default, and no existing top-level
   * group of that name in any case (LDAP and the directory's cn ignore case) unless this mapper imported it: its
   * GROUP_MARK_ATTR names the same DN.
   */
  private async checkStaffGroup(dn: string, prev: { dn: string; path: string } | null): Promise<void> {
    const p = splitDn(dn)
    if (!p) throw new DirectoryError('staff_group_not_found')
    if (p.value.includes('/') || p.value.trim() !== p.value || !p.value.trim()) throw new DirectoryError('staff_group_invalid')
    if (`/${p.value}`.toLowerCase() === DEFAULT_STAFF_GROUP.toLowerCase()) throw new DirectoryError('staff_group_exists')
    for (const g of await this.topGroupsNamed(p.value)) {
      if (g.path.toLowerCase() === DEFAULT_STAFF_GROUP.toLowerCase()) throw new DirectoryError('staff_group_exists')
      const mark = (await this.groupAttrs(g.id))[GROUP_MARK_ATTR]?.[0]
      const ours = mark !== undefined ? mark.toLowerCase() === dn.toLowerCase() : !!prev && prev.path.toLowerCase() === g.path.toLowerCase() && prev.dn.toLowerCase() === dn.toLowerCase()
      if (!ours) throw new DirectoryError('staff_group_exists')
    }
  }

  /** The realm's top-level groups named `name`, compared without case (Keycloak's search is a substring match). */
  private async topGroupsNamed(name: string): Promise<{ id: string; path: string }[]> {
    const r = await this.kc.request<{ id: string; name: string; path?: string }[]>('GET', `/groups?search=${encodeURIComponent(name)}&max=500`)
    const want = name.toLowerCase()
    return (r.data ?? []).filter((g) => g.name.toLowerCase() === want && (g.path ?? `/${g.name}`).toLowerCase() === `/${want}`).map((g) => ({ id: g.id, path: g.path ?? `/${g.name}` }))
  }

  private async groupAttrs(id: string): Promise<Record<string, string[]>> {
    const g = await this.kc.request<{ attributes?: Record<string, string[]> }>('GET', `/groups/${encodeURIComponent(id)}`, undefined, { allow: [404] })
    return g.data?.attributes ?? {}
  }

  /** Marks the group the staff mapper imported with the AD group's DN. */
  private async markStaffGroup(groupId: string, dn: string): Promise<void> {
    const id = encodeURIComponent(groupId)
    const g = await this.kc.request<Record<string, unknown> & { attributes?: Record<string, string[]> }>('GET', `/groups/${id}`)
    if (g.data?.attributes?.[GROUP_MARK_ATTR]?.[0] === dn) return
    await this.kc.request('PUT', `/groups/${id}`, { ...g.data, attributes: { ...(g.data?.attributes ?? {}), [GROUP_MARK_ATTR]: [dn] } })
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
    // The saved name may resolve elsewhere now (L1): checked again before Keycloak connects.
    await this.checkHost(one(ours.config, 'connectionUrl') ?? '')
    await this.drift(ours, await this.mappers(ours.id))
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
    await this.d.state.setLastSync(result)
    return result
  }

  /** Disable or enable the provider, or remove it keeping or removing its users. */
  async off(mode: DirectoryOffBody['mode'], actor: SettingActor): Promise<{ warnings: string[] }> {
    const { ours } = await this.providers()
    if (!ours) throw new DirectoryError('not_configured', 409)
    const id = encodeURIComponent(ours.id)
    if (mode === 'disable' || mode === 'enable') {
      if (mode === 'enable') await this.checkHost(one(ours.config, 'connectionUrl') ?? '')
      // Read only and no connection trace, whatever the console set since (L2).
      await this.kc.request('PUT', `/components/${id}`, { ...ours, config: { ...ours.config, ...ENFORCED, enabled: [String(mode === 'enable')] } })
      return { warnings: [] }
    }
    const staff = staffOf((await this.mappers(ours.id)).find((m) => m.name === STAFF_MAPPER))
    if (mode === 'keep_users') await this.kc.request('POST', `/user-storage/${id}/unlink-users`)
    else await this.kc.request('POST', `/user-storage/${id}/remove-imported-users`)
    await this.kc.request('DELETE', `/components/${id}`, undefined, { allow: [404] })
    await this.d.state.setLastSync(null)
    await this.d.state.setEmployeeIdSource(null)
    return { warnings: staff && this.d.staffGroup().toLowerCase() === staff.path.toLowerCase() ? await this.resetStaffGroup(actor) : [] }
  }
}
