import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app.js'
import { settingsAudit } from '../src/db/schema.js'
import { KeycloakAdmin } from '../src/keycloak/admin.js'
import { DN_CHECK_MAPPER, EMPLOYEE_MAPPER, filterValue, PROVIDER_NAME, splitDn, STAFF_MAPPER, staffMapperConfig, testCode } from '../src/keycloak/directory.js'
import { KeycloakSync } from '../src/keycloak/sync.js'
import { parseCaPem, Truststore, TruststoreError } from '../src/keycloak/truststore.js'
import { masterKey, type MasterKeyLoad } from '../src/settings/crypto.js'
import { SettingsStore } from '../src/settings/store.js'
import { fakeKeycloak, type FakeKeycloak } from './fake-keycloak.js'
import { resetDb, testDb, testDeps } from './helpers.js'
import { signToken } from './jwt.js'

// System settings → Sign-in → Directory (AD/LDAP) for the built-in Keycloak (keycloak/directory.ts, docs/operations.md
// section 4c), against the in-memory Keycloak and its simulated directory. Placeholder names and passwords only;
// the host names resolve through a stub (never real DNS).

const KEY: MasterKeyLoad = { status: 'ok', key: masterKey(Buffer.alloc(32, 0x6c)) }
const KC_URL = 'http://keycloak:8080/auth'
const BIND_PW = 'BindPassword-placeholder'
const quiet = () => ({ warn: vi.fn(), info: vi.fn() })
const ADDRESSES: Record<string, string> = {
  'dc01.example.org': '10.20.0.10',
  'closed.example.org': '10.20.0.11',
  'meta.example.org': '169.254.169.254',
}
const lookup = async (host: string) => {
  const a = ADDRESSES[host]
  if (!a) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
  return [{ address: a, family: 4 }]
}

type Who = { token: string }
let app: FastifyInstance
let store: SettingsStore
let kc: FakeKeycloak
let boss: Who
let trustDir: string

async function signIn(username: string, authAgoS = 30): Promise<Who> {
  const token = await signToken({ sub: `sub-${username}`, preferred_username: username, name: username, groups: [], auth_time: Math.floor(Date.now() / 1000) - authAgoS })
  await app.inject({ url: '/me', headers: { authorization: `Bearer ${token}` } })
  return { token }
}
const h = (w: Who) => ({ authorization: `Bearer ${w.token}` })

async function boot(opts: { keycloak?: boolean; env?: NodeJS.ProcessEnv } = {}) {
  const db = await testDb()
  store = await SettingsStore.open({ db, env: { PORTAL_URL: 'https://portal.example.org', STAFF_GROUP: '', ...opts.env }, masterKey: KEY, log: quiet(), channel: `settings_test_${randomUUID().slice(0, 8)}` })
  if (!store.fromEnv('oidc.staffGroup')) await store.apply([{ key: 'oidc.staffGroup', value: '/yoda-staff' }], { personId: null, label: 'seed', source: 'ui' })
  const deps = await testDeps()
  kc = fakeKeycloak()
  trustDir = mkdtempSync(join(tmpdir(), 'yoda-trust-'))
  const keycloak = { url: KC_URL, clientSecretFile: '/unused', truststoreDir: trustDir }
  const sync = new KeycloakSync(new KeycloakAdmin(KC_URL, kc.secret, { fetch: kc.fetch }), { store, config: () => ({ ...deps.config, keycloak }), log: quiet() })
  const config = { ...deps.config, bootstrapAdmins: ['boss'], ...(opts.keycloak === false ? {} : { keycloak }) }
  // deps.config follows the store's staff group, as LiveSettings does in production.
  Object.defineProperty(config, 'staffGroup', { get: () => store.get('oidc.staffGroup'), enumerable: true })
  app = await buildApp({ ...deps, config, settings: store, outbound: { lookup }, keycloak: opts.keycloak === false ? null : sync })
  boss = await signIn('boss')
  // The realm's staff group as the wizard leaves it: made and the default group.
  const g = await sync.admin.ensureGroup('/yoda-staff')
  kc.state.defaults.add(g.id)
}

beforeEach(async () => {
  await resetDb(await testDb())
})
afterEach(async () => {
  await app?.close()
})

const FORM = {
  vendor: 'ad',
  connectionUrl: 'ldaps://dc01.example.org:636',
  startTls: false,
  bindDn: 'CN=yoda-bind,OU=Services,DC=example,DC=org',
  usersDn: 'OU=Staff,DC=example,DC=org',
  usernameAttribute: 'sAMAccountName',
  searchScope: 'subtree',
  userFilter: '',
  changedSyncMinutes: 60,
  staffGroupDn: '',
  employeeIdAttribute: '',
}
const get = (who: Who = boss) => app.inject({ url: '/admin/keycloak/directory', headers: h(who) })
const test = (payload: object, who: Who = boss) => app.inject({ method: 'POST', url: '/admin/keycloak/directory/test', headers: h(who), payload })
const save = (payload: object, who: Who = boss) => app.inject({ method: 'PUT', url: '/admin/keycloak/directory', headers: h(who), payload })
const post = (url: string, payload: object = {}, who: Who = boss) => app.inject({ method: 'POST', url: `/admin/keycloak/directory/${url}`, headers: h(who), payload })

describe('directory helpers', () => {
  it('maps Keycloak test errors to codes the portal explains', () => {
    expect(testCode('UnknownHost')).toBe('host_unknown')
    expect(testCode('SocketReset')).toBe('connect_failed')
    expect(testCode('SSLHandshakeFailed')).toBe('tls_untrusted')
    expect(testCode('AuthenticationFailure')).toBe('bind_failed')
    expect(testCode('something new')).toBe('failed')
  })

  it('splits a group DN at its first unescaped comma and escapes the filter value', () => {
    expect(splitDn('CN=Yoda Staff,OU=Groups,DC=example,DC=org')).toEqual({ attr: 'CN', value: 'Yoda Staff', parent: 'OU=Groups,DC=example,DC=org' })
    expect(splitDn('CN=IT\\, Dev,OU=Groups,DC=example,DC=org')).toEqual({ attr: 'CN', value: 'IT, Dev', parent: 'OU=Groups,DC=example,DC=org' })
    expect(splitDn('CN=only')).toBeNull()
    expect(filterValue('a*(b)\\')).toBe('a\\2a\\28b\\29\\5c')
    const conf = staffMapperConfig('CN=Yoda (IT),OU=Groups,DC=example,DC=org', 'ad')!
    expect(conf['groups.ldap.filter']).toEqual(['(cn=Yoda \\28IT\\29)'])
    expect(conf['groups.dn']).toEqual(['OU=Groups,DC=example,DC=org'])
    expect(conf.mode).toEqual(['READ_ONLY'])
  })
})

describe('GET /admin/keycloak/directory', () => {
  it('admins only', async () => {
    await boot()
    const staff = await signIn('staff1')
    expect((await get(staff)).statusCode).toBe(403)
    expect((await test({ ...FORM, action: 'connection' }, staff)).statusCode).toBe(403)
  })

  it('with an organisation\'s own Keycloak: unavailable, and the rest refuses', async () => {
    await boot({ keycloak: false })
    const v = (await get()).json()
    expect(v).toMatchObject({ available: false, provider: null })
    expect((await test({ ...FORM, action: 'connection' })).statusCode).toBe(409)
  })

  it('nothing set up yet: no provider, the default group and the CA folder', async () => {
    await boot()
    const v = (await get()).json()
    expect(v).toMatchObject({ available: true, reachable: true, provider: null, staffGroup: '/yoda-staff', defaultGroups: ['/yoda-staff'], ca: { available: true, certs: [], restart: 'none' } })
  })

  it('Keycloak down: says so', async () => {
    await boot()
    kc.setDown(true)
    expect((await get()).json()).toMatchObject({ reachable: false, error: 'unreachable' })
  })
})

describe('tests through Keycloak\'s testLDAPConnection', () => {
  it('connection and bind pass; each failure has its code; every test is audited without the password', async () => {
    await boot()
    expect((await test({ ...FORM, action: 'connection' })).json()).toEqual({ ok: true, action: 'connection', code: null })
    expect((await test({ ...FORM, action: 'bind', bindPassword: BIND_PW })).json()).toEqual({ ok: true, action: 'bind', code: null })
    expect((await test({ ...FORM, action: 'bind', bindPassword: 'wrong-placeholder' })).json().code).toBe('bind_failed')
    expect((await test({ ...FORM, action: 'connection', connectionUrl: 'ldaps://nohost.example.org' })).json().code).toBe('host_unknown')
    expect((await test({ ...FORM, action: 'connection', connectionUrl: 'ldap://closed.example.org:389' })).json().code).toBe('connect_failed')
    kc.state.ldap.tlsTrusted = false
    expect((await test({ ...FORM, action: 'connection' })).json().code).toBe('tls_untrusted')
    expect((await test({ ...FORM, action: 'bind', bindPassword: BIND_PW, connectionUrl: 'ldap://dc01.example.org', startTls: true })).json().code).toBe('tls_untrusted')
    const rows = await (await testDb()).select().from(settingsAudit)
    expect(rows.filter((r) => r.action === 'test').length).toBeGreaterThanOrEqual(7)
    expect(JSON.stringify(rows)).not.toContain(BIND_PW)
  })

  it('core\'s outbound rules first: metadata and compose names never reach Keycloak', async () => {
    await boot()
    expect((await test({ ...FORM, action: 'connection', connectionUrl: 'ldap://meta.example.org' })).json().code).toBe('blocked_address')
    expect((await test({ ...FORM, action: 'connection', connectionUrl: 'ldap://169.254.169.254' })).json().code).toBe('blocked_address')
    expect((await test({ ...FORM, action: 'connection', connectionUrl: 'ldap://keycloak:389' })).json().code).toBe('blocked_address')
    expect((await test({ ...FORM, action: 'connection', connectionUrl: 'ldap://postgres:5432' })).json().code).toBe('blocked_address')
    expect((await test({ ...FORM, action: 'connection', connectionUrl: 'ldap://127.0.0.1:389' })).json().code).toBe('blocked_address')
    // A private address is the normal case.
    expect((await test({ ...FORM, action: 'connection', connectionUrl: 'ldap://10.20.0.10' })).json().code).toBe('host_unknown')
    expect(kc.state.calls.filter((c) => c.includes('testLDAPConnection'))).toHaveLength(1)
  })

  it('refuses a malformed URL and StartTLS on ldaps://', async () => {
    await boot()
    expect((await test({ ...FORM, action: 'connection', connectionUrl: 'https://dc01.example.org' })).statusCode).toBe(400)
    expect((await test({ ...FORM, action: 'connection', startTls: true })).statusCode).toBe(400)
  })

  it('bind without a password before anything is saved: bind_password_required', async () => {
    await boot()
    expect((await test({ ...FORM, action: 'bind' })).json().code).toBe('bind_password_required')
  })
})

describe('save', () => {
  it('needs a recent sign-in', async () => {
    await boot()
    const old = await signIn('boss', 3600)
    expect((await save({ ...FORM, bindPassword: BIND_PW }, old)).json()).toMatchObject({ error: 'reauth_required' })
    expect(kc.provider()).toBeUndefined()
  })

  it('a wrong password changes nothing', async () => {
    await boot()
    const res = await save({ ...FORM, bindPassword: 'wrong-placeholder' })
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({ error: 'directory_failed', reason: 'bind_failed' })
    expect(kc.provider()).toBeUndefined()
  })

  it('creates a READ_ONLY provider with Keycloak keeping the password; the view reads it back (password only as "set")', async () => {
    await boot()
    const res = await save({ ...FORM, bindPassword: BIND_PW })
    expect(res.statusCode).toBe(200)
    const p = kc.provider()!
    expect(p).toMatchObject({ name: PROVIDER_NAME, providerId: 'ldap', parentId: 'realm-0000-placeholder' })
    expect(p.config).toMatchObject({
      editMode: ['READ_ONLY'],
      vendor: ['ad'],
      usernameLDAPAttribute: ['sAMAccountName'],
      uuidLDAPAttribute: ['objectGUID'],
      bindCredential: [BIND_PW],
      changedSyncPeriod: ['3600'],
      fullSyncPeriod: ['-1'],
      importEnabled: ['true'],
      searchScope: ['2'],
      useTruststoreSpi: ['always'],
    })
    expect(p.config.customUserSearchFilter).toBeUndefined()
    const v = res.json().view
    expect(v.provider).toMatchObject({ ...FORM, enabled: true, bindPasswordSet: true, staffGroupPath: null })
    expect(JSON.stringify(res.json())).not.toContain(BIND_PW)
    // The users DN check leaves no mapper behind.
    expect(kc.providerMappers().map((m) => m.name)).not.toContain(DN_CHECK_MAPPER)
    expect(res.json().warnings).toEqual([])
    // Nothing of the password in Yoda's database.
    const db = await testDb()
    expect(JSON.stringify(await db.select().from(settingsAudit))).not.toContain(BIND_PW)
  })

  it('an update without a password keeps Keycloak\'s; a changed server or bind DN needs it again (8.6)', async () => {
    await boot()
    await save({ ...FORM, bindPassword: BIND_PW })
    expect((await save({ ...FORM, usernameAttribute: 'userPrincipalName', changedSyncMinutes: 0 })).statusCode).toBe(200)
    expect(kc.provider()!.config).toMatchObject({ bindCredential: [BIND_PW], usernameLDAPAttribute: ['userPrincipalName'], changedSyncPeriod: ['-1'] })
    // Keycloak's own username mapper follows.
    expect(kc.providerMappers().find((m) => m.name === 'username')!.config['ldap.attribute']).toEqual(['userPrincipalName'])
    const moved = await save({ ...FORM, connectionUrl: 'ldaps://closed.example.org:636' })
    expect(moved.json()).toMatchObject({ reason: 'bind_password_required' })
    expect((await test({ ...FORM, action: 'bind', bindDn: 'CN=other,DC=example,DC=org' })).json().code).toBe('bind_password_required')
    // The saved password works for a test of the saved server.
    expect((await test({ ...FORM, action: 'bind' })).json().ok).toBe(true)
  })

  it('a users DN the directory does not have: saved, with the warning', async () => {
    await boot()
    const res = await save({ ...FORM, bindPassword: BIND_PW, usersDn: 'OU=Nobody,DC=example,DC=org' })
    expect(res.statusCode).toBe(200)
    expect(res.json().warnings).toEqual(['users_dn_not_found'])
    expect(kc.providerMappers().map((m) => m.name)).not.toContain(DN_CHECK_MAPPER)
  })

  it('employee ID: a read-only mapper to employee_id, always read from the directory; removed when cleared', async () => {
    await boot()
    await save({ ...FORM, bindPassword: BIND_PW, employeeIdAttribute: 'employeeID' })
    const m = kc.providerMappers().find((x) => x.name === EMPLOYEE_MAPPER)!
    expect(m).toMatchObject({ providerId: 'user-attribute-ldap-mapper' })
    expect(m.config).toMatchObject({ 'user.model.attribute': ['employee_id'], 'ldap.attribute': ['employeeID'], 'read.only': ['true'], 'always.read.value.from.ldap': ['true'] })
    const r = (await post('sync', { kind: 'full' })).json()
    expect(r).toMatchObject({ ok: true, kind: 'full', added: 2 })
    expect([...kc.state.users.values()].find((u) => u.username === 'somchai')!.attributes).toEqual({ employee_id: ['E1001'] })
    expect((await get()).json().provider.employeeIdAttribute).toBe('employeeID')
    await save({ ...FORM, employeeIdAttribute: '' })
    expect(kc.providerMappers().find((x) => x.name === EMPLOYEE_MAPPER)).toBeUndefined()
  })

  it('staff by AD group: the group mapper, the staff group follows, and the default group is removed on request', async () => {
    await boot()
    const res = await save({ ...FORM, bindPassword: BIND_PW, staffGroupDn: 'CN=Yoda Staff,OU=Groups,DC=example,DC=org', removeDefaultGroup: true })
    expect(res.statusCode).toBe(200)
    expect(res.json().warnings).toEqual([])
    const m = kc.providerMappers().find((x) => x.name === STAFF_MAPPER)!
    expect(m.config).toMatchObject({ 'groups.dn': ['OU=Groups,DC=example,DC=org'], 'groups.ldap.filter': ['(cn=Yoda Staff)'], mode: ['READ_ONLY'], 'user.roles.retrieve.strategy': ['LOAD_GROUPS_BY_MEMBER_ATTRIBUTE_RECURSIVELY'] })
    expect(store.get('oidc.staffGroup')).toBe('/Yoda Staff')
    expect(kc.groupPaths(kc.state.defaults)).toEqual([])
    const v = res.json().view
    expect(v.provider).toMatchObject({ staffGroupDn: 'CN=Yoda Staff,OU=Groups,DC=example,DC=org', staffGroupPath: '/Yoda Staff' })
    expect(v.staffGroup).toBe('/Yoda Staff')
    // Cleared again: the mapper goes and the staff group returns to the built-in default.
    const back = await save({ ...FORM, staffGroupDn: '' })
    expect(back.json().warnings).toEqual(['staff_group_reset'])
    expect(store.get('oidc.staffGroup')).toBe('/yoda-staff')
    expect(kc.providerMappers().find((x) => x.name === STAFF_MAPPER)).toBeUndefined()
  })

  it('a staff group the directory does not have: the setting stays, with the warning; the default group stays', async () => {
    await boot()
    const res = await save({ ...FORM, bindPassword: BIND_PW, staffGroupDn: 'CN=Nobody,OU=Groups,DC=example,DC=org', removeDefaultGroup: true })
    expect(res.json().warnings).toEqual(['staff_group_not_found'])
    expect(store.get('oidc.staffGroup')).toBe('/yoda-staff')
    expect(kc.groupPaths(kc.state.defaults)).toEqual(['/yoda-staff'])
  })

  it('the staff group set in env: saved, with staff_group_locked', async () => {
    await boot({ env: { STAFF_GROUP: '/it-dev' } })
    const res = await save({ ...FORM, bindPassword: BIND_PW, staffGroupDn: 'CN=Yoda Staff,OU=Groups,DC=example,DC=org' })
    expect(res.json().warnings).toEqual(['staff_group_locked'])
    expect((await get()).json().staffGroupLocked).toBe(true)
  })

  it('a provider made in the admin console is adopted (the only one); its other settings stay', async () => {
    await boot()
    kc.state.components.set('console-made', {
      id: 'console-made',
      name: 'ldap',
      providerId: 'ldap',
      providerType: 'org.keycloak.storage.UserStorageProvider',
      parentId: 'realm-0000-placeholder',
      config: { vendor: ['ad'], connectionUrl: ['ldaps://dc01.example.org:636'], bindDn: [FORM.bindDn], bindCredential: [BIND_PW], usersDn: [FORM.usersDn], usernameLDAPAttribute: ['sAMAccountName'], editMode: ['READ_ONLY'], kerberosRealm: ['EXAMPLE.ORG'] },
    })
    expect((await get()).json().provider).toMatchObject({ id: 'console-made', vendor: 'ad', bindPasswordSet: true })
    expect((await save({ ...FORM })).statusCode).toBe(200)
    expect(kc.state.components.get('console-made')!.config).toMatchObject({ kerberosRealm: ['EXAMPLE.ORG'], bindCredential: [BIND_PW], changedSyncPeriod: ['3600'] })
  })
})

describe('sync and turning it off', () => {
  it('sync all, then changed users: the counts, kept as the last sync; audited', async () => {
    await boot()
    expect((await post('sync', { kind: 'full' })).statusCode).toBe(409)
    await save({ ...FORM, bindPassword: BIND_PW })
    expect((await post('sync', { kind: 'full' })).json()).toMatchObject({ ok: true, added: 2, updated: 0, removed: 0, failed: 0, code: null })
    expect((await post('sync', { kind: 'changed' })).json()).toMatchObject({ ok: true, kind: 'changed', added: 0 })
    expect((await get()).json().lastSync).toMatchObject({ kind: 'changed', ok: true })
    kc.state.ldap.tlsTrusted = false
    expect((await post('sync', { kind: 'full' })).json()).toMatchObject({ ok: false, code: 'tls_untrusted' })
    const rows = await (await testDb()).select().from(settingsAudit)
    expect(rows.filter((r) => r.action === 'directory.sync')).toHaveLength(3)
    // The Sign-in audit panel shows them.
    const page = (await app.inject({ url: '/admin/settings/audit?category=signin', headers: h(boss) })).json()
    expect(page.entries.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(['directory.sync', 'directory.save']))
  })

  it('disable and enable keep everything', async () => {
    await boot()
    await save({ ...FORM, bindPassword: BIND_PW })
    await post('sync', { kind: 'full' })
    expect((await post('state', { mode: 'disable' })).json().view.provider.enabled).toBe(false)
    expect(kc.state.users.size).toBe(2)
    expect((await post('state', { mode: 'enable' })).json().view.provider.enabled).toBe(true)
  })

  it('remove keeping users: they stay as local accounts; the staff group returns to the default', async () => {
    await boot()
    await save({ ...FORM, bindPassword: BIND_PW, staffGroupDn: 'CN=Yoda Staff,OU=Groups,DC=example,DC=org' })
    await post('sync', { kind: 'full' })
    const old = await signIn('boss', 3600)
    expect((await post('state', { mode: 'keep_users' }, old)).statusCode).toBe(401)
    const res = await post('state', { mode: 'keep_users' })
    expect(res.json()).toMatchObject({ view: { provider: null, lastSync: null }, warnings: ['staff_group_reset'] })
    expect(kc.state.users.size).toBe(2)
    expect([...kc.state.users.values()].every((u) => !u.federationLink)).toBe(true)
    expect(store.get('oidc.staffGroup')).toBe('/yoda-staff')
  })

  it('remove with its users: the imported users go too', async () => {
    await boot()
    await save({ ...FORM, bindPassword: BIND_PW })
    await post('sync', { kind: 'full' })
    expect((await post('state', { mode: 'remove_users' })).json().view.provider).toBeNull()
    expect(kc.state.users.size).toBe(0)
    expect(kc.state.components.size).toBe(0)
  })
})

// A throwaway CA made with openssl for these tests only (never committed: the key lives in a temp folder).
function makeCa(dir: string, cn: string, opts: { ca?: boolean; days?: number } = {}): string {
  const key = join(dir, `${cn}.key`)
  const crt = join(dir, `${cn}.pem`)
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', String(opts.days ?? 2), '-subj', `/CN=${cn}`,
    '-addext', opts.ca === false ? 'basicConstraints=critical,CA:FALSE' : 'basicConstraints=critical,CA:TRUE',
  ], { stdio: 'ignore' })
  return readFileSync(crt, 'utf8')
}

describe('internal CA for the directory (the keycloak-truststore volume)', () => {
  const work = mkdtempSync(join(tmpdir(), 'yoda-ca-'))
  const root = makeCa(work, 'Example Root CA')
  const leaf = makeCa(work, 'not-a-ca', { ca: false })

  it('parseCaPem: CA certificates only, no keys, not expired', () => {
    expect(parseCaPem(root, new Date())).toHaveLength(1)
    expect(() => parseCaPem(leaf, new Date())).toThrow(TruststoreError)
    expect(() => parseCaPem(`${root}\n-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n`, new Date())).toThrow(/private_key/)
    expect(() => parseCaPem('hello', new Date())).toThrow(/not_pem/)
    expect(() => parseCaPem(root, new Date(Date.now() + 10 * 86_400_000))).toThrow(/expired/)
  })

  it('upload: written for Keycloak, shown with subject, expiry and fingerprint; a restart is needed, then requested', async () => {
    await boot()
    const old = await signIn('boss', 3600)
    expect((await post('ca', { pem: root }, old)).statusCode).toBe(401)
    expect((await post('ca', { pem: leaf })).json()).toMatchObject({ error: 'directory_failed', reason: 'ca_not_ca' })
    const v = (await post('ca', { pem: root })).json()
    expect(v.ca).toMatchObject({ available: true, restart: 'needed', certs: [{ subject: 'CN=Example Root CA', ca: true }] })
    expect(v.ca.certs[0].fingerprint256).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/)
    expect(readdirSync(join(trustDir, 'certs'))).toEqual(['yoda-directory-ca-1.pem'])
    expect(readFileSync(join(trustDir, 'certs', 'yoda-directory-ca-1.pem'), 'utf8')).toContain('BEGIN CERTIFICATE')
    const r = (await post('restart')).json()
    expect(r.ca.restart).toBe('requested')
    expect(Number(readFileSync(join(trustDir, 'restart-request'), 'utf8'))).toBeGreaterThan(1_700_000_000)
    // A TLS test that passes afterwards: in use.
    await test({ ...FORM, action: 'connection' })
    expect((await get()).json().ca.restart).toBe('none')
    const rows = await (await testDb()).select().from(settingsAudit)
    expect(rows.map((x) => x.action)).toEqual(expect.arrayContaining(['directory.ca', 'directory.restart']))
  })

  it('remove: the files go, and a restart is needed again', async () => {
    await boot()
    await post('ca', { pem: root })
    await post('restart')
    const v = (await app.inject({ method: 'DELETE', url: '/admin/keycloak/directory/ca', headers: h(boss) })).json()
    expect(v.ca).toMatchObject({ certs: [], restart: 'needed' })
    expect(readdirSync(join(trustDir, 'certs'))).toEqual([])
  })

  it('no truststore volume (an older compose file): unavailable, and the upload refuses', () => {
    const t = new Truststore(join(tmpdir(), `missing-${randomUUID()}`))
    expect(t.view()).toMatchObject({ available: false })
    expect(() => t.replace(root)).toThrow(/unavailable/)
    expect(existsSync(t.dir!)).toBe(false)
    writeFileSync(join(work, 'x'), '')
  })
})
