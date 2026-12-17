import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app.js'
import { eq } from 'drizzle-orm'
import { hrAudit, people, settingsAudit, staffProfiles } from '../src/db/schema.js'
import { claimLinksHeld, dbDirectoryState, resumeClaimLinks } from '../src/keycloak/directory-state.js'
import { KeycloakAdmin } from '../src/keycloak/admin.js'
import { Directory, DN_CHECK_MAPPER, EMPLOYEE_MAPPER, filterValue, PROVIDER_NAME, splitDn, STAFF_MAPPER, staffMapperConfig, testCode } from '../src/keycloak/directory.js'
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
  app = await buildApp({ ...deps, config, settings: store, outbound: { lookup, blockedNames: new Set(['yoda-keycloak-1', 'yoda-postgres-1']) }, keycloak: opts.keycloak === false ? null : sync })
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
  // An automatic changed-users sync, as before 1.91.1 (import at first sign-in only is the default; tested below).
  importOnSignIn: false,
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
    // The directory refused the bind DN's form (LDAP error 34); Keycloak refused to use the saved password (1.90.2).
    expect(testCode('InvalidName')).toBe('bind_failed')
    expect(testCode('CredentialReentryRequired')).toBe('bind_password_required')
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

  it('a trailing dot, another case or this install\'s container name is the same service (security review of 1.88.0, L1; R3)', async () => {
    await boot()
    for (const url of ['ldap://keycloak.:9000', 'ldap://KEYCLOAK:389', 'ldap://proxy.:389', 'ldap://yoda-keycloak-1:389', 'ldap://yoda-postgres-1.:389']) {
      const r = await test({ ...FORM, action: 'connection', connectionUrl: url })
      expect(r.json().ok, url).not.toBe(true)
      if (r.statusCode === 200) expect(r.json().code, url).toBe('blocked_address')
    }
    expect(kc.state.calls.filter((c) => c.includes('testLDAPConnection'))).toHaveLength(0)
    // A real host whose name looks like a container's is not refused by name (re-review R3).
    ADDRESSES['ldap-proxy-1'] = '10.20.0.13'
    kc.state.ldap.hosts.add('ldap-proxy-1')
    expect((await test({ ...FORM, action: 'connection', connectionUrl: 'ldap://ldap-proxy-1:389' })).json()).toMatchObject({ ok: true })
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

  it('Test connection does not check the password; Test sign-in does, typed or saved (1.90.2)', async () => {
    await boot()
    // As Keycloak does: testConnection only reaches the server, so a wrong password still passes it.
    expect((await test({ ...FORM, action: 'connection', bindPassword: 'wrong-placeholder' })).json()).toMatchObject({ ok: true })
    expect((await test({ ...FORM, action: 'bind', bindPassword: 'wrong-placeholder' })).json()).toMatchObject({ ok: false, code: 'bind_failed' })
    expect((await save({ ...FORM, bindPassword: BIND_PW })).statusCode).toBe(200)
    const sent = () => kc.state.calls.filter((c) => c.includes('testLDAPConnection')).length
    // The box empty: the saved password, through the provider's id and Keycloak's mask.
    const before = sent()
    expect((await test({ ...FORM, action: 'bind' })).json()).toEqual({ ok: true, action: 'bind', code: null })
    expect(sent()).toBe(before + 1)
    // Typed: that one, right or wrong.
    expect((await test({ ...FORM, action: 'bind', bindPassword: BIND_PW })).json()).toMatchObject({ ok: true })
    expect((await test({ ...FORM, action: 'bind', bindPassword: 'wrong-placeholder' })).json()).toMatchObject({ ok: false, code: 'bind_failed' })
    // Another bind DN with the box empty: the password again, never the saved one.
    expect((await test({ ...FORM, action: 'bind', bindDn: 'CN=someone-else,OU=Services,DC=example,DC=org' })).json().code).toBe('bind_password_required')
  })

  it('an AD bind account by its UPN or DOMAIN\\name: tested, saved, audited; a bare sign-in name is refused (1.90.2)', async () => {
    await boot()
    for (const bindDn of ['yoda-bind@example.org', 'EXAMPLE\\yoda-bind']) {
      expect((await test({ ...FORM, action: 'bind', bindDn, bindPassword: BIND_PW })).json(), bindDn).toMatchObject({ ok: true })
      expect((await test({ ...FORM, action: 'bind', bindDn, bindPassword: 'wrong-placeholder' })).json().code, bindDn).toBe('bind_failed')
      expect((await save({ ...FORM, bindDn, bindPassword: BIND_PW })).statusCode, bindDn).toBe(200)
      expect(kc.provider()!.config.bindDn).toEqual([bindDn])
      // The box empty: the saved password, for the same account.
      expect((await test({ ...FORM, action: 'bind', bindDn })).json(), bindDn).toMatchObject({ ok: true })
      expect((await save({ ...FORM, bindDn, changedSyncMinutes: 30 })).statusCode, bindDn).toBe(200)
    }
    const rows = await (await testDb()).select().from(settingsAudit)
    expect(rows.some((r) => JSON.stringify(r.newValue).includes('EXAMPLE\\\\yoda-bind'))).toBe(true)
    const bare = await test({ ...FORM, action: 'bind', bindDn: '014281', bindPassword: BIND_PW })
    expect(bare.statusCode).toBe(400)
    expect(bare.json().issues[0].path).toEqual(['bindDn'])
  })

  it('a first save with or without the employee ID, and a resave, need no confirmation flag; a non-boolean one is refused by name (1.90.2)', async () => {
    await boot()
    const { confirmEmployeeIdChange: _c, ...plain } = { ...FORM, confirmEmployeeIdChange: true }
    expect((await save({ ...plain, bindPassword: BIND_PW })).statusCode).toBe(200)
    expect((await save({ ...plain, changedSyncMinutes: 30 })).statusCode).toBe(200)
    // Turning the employee ID on is confirmed (M2); the flag as the portal now always sends it.
    expect((await save({ ...plain, employeeIdAttribute: 'employeeID', confirmEmployeeIdChange: false })).json()).toMatchObject({ error: 'invalid_state', reason: 'employee_id_confirm' })
    expect((await save({ ...plain, employeeIdAttribute: 'employeeID', confirmEmployeeIdChange: true })).statusCode).toBe(200)
    // What the card sent before 1.90.2 (the click event as the flag): a 400 that names the field.
    const r = await save({ ...plain, confirmEmployeeIdChange: { isTrusted: true } })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ error: 'validation', issues: [{ path: ['confirmEmployeeIdChange'], code: 'invalid_type' }] })
  })

  it('Keycloak refusing a change: its reason in the answer, never only "failed" (1.90.2)', async () => {
    await boot()
    kc.refuseOn((method, path) => (method === 'POST' && path === '/admin/realms/yoda/components' ? 'Could not create component: example reason' : null))
    const r = await save({ ...FORM, bindPassword: BIND_PW })
    expect(r.statusCode).toBe(422)
    expect(r.json()).toEqual({ error: 'directory_failed', reason: 'keycloak_http_400', detail: 'Could not create component: example reason' })
    expect(r.body).not.toContain(BIND_PW)
  })

  it('a provider made in the console with a trailing slash on its URL: the saved password still works (1.90.2)', async () => {
    await boot()
    expect((await save({ ...FORM, bindPassword: BIND_PW })).statusCode).toBe(200)
    const p = kc.provider()!
    p.config.connectionUrl = [`${FORM.connectionUrl}/`]
    expect((await test({ ...FORM, action: 'bind' })).json()).toEqual({ ok: true, action: 'bind', code: null })
    // A save that keeps the password keeps Keycloak's URL as it is (Keycloak refuses a changed one without it).
    expect((await save({ ...FORM, changedSyncMinutes: 30 })).statusCode).toBe(200)
    expect(kc.provider()!.config.connectionUrl).toEqual([`${FORM.connectionUrl}/`])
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

  it('imports people at their first sign-in only by default (1.91.1): no periodic sync, and a save imports nobody', async () => {
    await boot()
    const { importOnSignIn: _omit, ...plain } = FORM
    // Not given: on. Both of Keycloak's periodic syncs off, whatever period the body still carries.
    const res = await save({ ...plain, bindPassword: BIND_PW, staffGroupDn: 'CN=Yoda Staff,OU=Groups,DC=example,DC=org', employeeIdAttribute: 'employeeID' , confirmEmployeeIdChange: true })
    expect(res.statusCode).toBe(200)
    expect(kc.provider()!.config).toMatchObject({ changedSyncPeriod: ['-1'], fullSyncPeriod: ['-1'] })
    expect(res.json().view.provider).toMatchObject({ importOnSignIn: true, changedSyncMinutes: 0 })
    // The staff group's read-back syncs that group's mapper only; no user sync of any kind.
    const userSyncs = () => kc.state.calls.filter((c) => /\/user-storage\/[^/]+\/sync/.test(c))
    expect(kc.state.calls.some((c) => /\/mappers\/[^/]+\/sync/.test(c))).toBe(true)
    expect(userSyncs()).toEqual([])
    expect((await post('state', { mode: 'disable' })).statusCode).toBe(200)
    expect((await post('state', { mode: 'enable' })).statusCode).toBe(200)
    expect((await get()).statusCode).toBe(200)
    expect(userSyncs()).toEqual([])
    // Off, with a period: Keycloak's changed-users sync every hour (never a full one); the audit log says which.
    expect((await save({ ...FORM, staffGroupDn: 'CN=Yoda Staff,OU=Groups,DC=example,DC=org', employeeIdAttribute: 'employeeID' })).statusCode).toBe(200)
    expect(kc.provider()!.config).toMatchObject({ changedSyncPeriod: ['3600'], fullSyncPeriod: ['-1'] })
    expect((await get()).json().provider).toMatchObject({ importOnSignIn: false, changedSyncMinutes: 60 })
    const rows = (await store.auditPage({ category: 'signin', limit: 50 })).rows.filter((x) => x.action === 'directory.save')
    expect(rows.map((x) => (x.newValue as { importOnSignIn: boolean }).importOnSignIn).sort()).toEqual([false, true])
    // Off without a period is the same as on.
    expect((await save({ ...FORM, staffGroupDn: 'CN=Yoda Staff,OU=Groups,DC=example,DC=org', employeeIdAttribute: 'employeeID', changedSyncMinutes: 0 })).statusCode).toBe(200)
    expect(kc.provider()!.config).toMatchObject({ changedSyncPeriod: ['-1'], fullSyncPeriod: ['-1'] })
    expect((await get()).json().provider).toMatchObject({ importOnSignIn: true })
    // A periodic full sync set in the admin console reads back as automatic; Yoda's next save turns it off.
    kc.provider()!.config.fullSyncPeriod = ['86400']
    expect((await get()).json().provider).toMatchObject({ importOnSignIn: false, changedSyncMinutes: 0 })
    expect((await save({ ...plain, staffGroupDn: 'CN=Yoda Staff,OU=Groups,DC=example,DC=org', employeeIdAttribute: 'employeeID' })).statusCode).toBe(200)
    expect(kc.provider()!.config).toMatchObject({ changedSyncPeriod: ['-1'], fullSyncPeriod: ['-1'] })
    expect(userSyncs()).toEqual([])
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
    // Where employee_id comes from links HR records (M2): the admin confirms the change, told what it affects.
    const unconfirmed = await save({ ...FORM, bindPassword: BIND_PW, employeeIdAttribute: 'employeeID' })
    expect(unconfirmed.statusCode).toBe(409)
    expect(unconfirmed.json()).toMatchObject({ error: 'invalid_state', reason: 'employee_id_confirm', count: 0 })
    expect(kc.provider()).toBeUndefined()
    const res = await save({ ...FORM, bindPassword: BIND_PW, employeeIdAttribute: 'employeeID', confirmEmployeeIdChange: true })
    expect(res.json(), JSON.stringify(res.json())).toHaveProperty('warnings', ['claim_links_held'])
    expect(res.json().view.claimLinksHeldSince).toEqual(expect.any(String))
    const m = kc.providerMappers().find((x) => x.name === EMPLOYEE_MAPPER)!
    expect(m).toMatchObject({ providerId: 'user-attribute-ldap-mapper' })
    expect(m.config).toMatchObject({ 'user.model.attribute': ['employee_id'], 'ldap.attribute': ['employeeID'], 'read.only': ['true'], 'always.read.value.from.ldap': ['true'] })
    const r = (await post('sync', { kind: 'full' })).json()
    expect(r).toMatchObject({ ok: true, kind: 'full', added: 2 })
    expect([...kc.state.users.values()].find((u) => u.username === 'somchai')!.attributes).toEqual({ employee_id: ['E1001'] })
    expect((await get()).json().provider.employeeIdAttribute).toBe('employeeID')
    expect((await save({ ...FORM, employeeIdAttribute: '' })).json()).toMatchObject({ reason: 'employee_id_confirm' })
    await save({ ...FORM, employeeIdAttribute: '', confirmEmployeeIdChange: true })
    expect(kc.providerMappers().find((x) => x.name === EMPLOYEE_MAPPER)).toBeUndefined()
    // Audited with the attributes, never a password; the hold is in the HR log.
    const rows = (await store.auditPage({ category: 'signin', limit: 50 })).rows.filter((r) => r.action === 'directory.employee_id')
    expect(rows.map((r) => r.newValue)).toEqual([
      expect.objectContaining({ from: 'employeeID', to: '', links: 0, held: false }),
      expect.objectContaining({ from: '', to: 'employeeID', target: 'ldaps://dc01.example.org:636', held: true }),
    ])
    expect(JSON.stringify(rows)).not.toContain(BIND_PW)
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
      config: {
        vendor: ['ad'],
        connectionUrl: ['ldaps://dc01.example.org:636'],
        bindDn: [FORM.bindDn],
        bindCredential: [BIND_PW],
        usersDn: [FORM.usersDn],
        usernameLDAPAttribute: ['sAMAccountName'],
        editMode: ['WRITABLE'],
        connectionTrace: ['true'],
        kerberosRealm: ['EXAMPLE.ORG'],
      },
    })
    expect((await get()).json().provider).toMatchObject({ id: 'console-made', vendor: 'ad', bindPasswordSet: true })
    expect((await save({ ...FORM })).statusCode).toBe(200)
    // Its own keys stay; read only and no connection trace (it logs the bind in clear) are Yoda's (L2).
    expect(kc.state.components.get('console-made')!.config).toMatchObject({ kerberosRealm: ['EXAMPLE.ORG'], bindCredential: [BIND_PW], changedSyncPeriod: ['3600'], editMode: ['READ_ONLY'], connectionTrace: ['false'] })
    // Changed in the console again, then turned off and on: read only again.
    const c = kc.state.components.get('console-made')!
    kc.state.components.set('console-made', { ...c, config: { ...c.config, editMode: ['WRITABLE'], connectionTrace: ['true'] } })
    await post('state', { mode: 'disable' })
    await post('state', { mode: 'enable' })
    expect(kc.state.components.get('console-made')!.config).toMatchObject({ editMode: ['READ_ONLY'], connectionTrace: ['false'], enabled: ['true'] })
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

describe('security review of 1.88.0', () => {
  let pem = ''
  const reviewCa = () => (pem ||= makeCa(mkdtempSync(join(tmpdir(), 'yoda-ca-')), 'Review Root CA'))

  it('M1: a restart needs a recent sign-in, a change waiting for it, and 10 minutes since the last, whoever asks', async () => {
    await boot()
    // Nothing waits for a restart: refused, and nothing is written.
    expect((await post('restart')).json()).toMatchObject({ error: 'invalid_state', reason: 'restart_not_needed' })
    expect(existsSync(join(trustDir, 'restart-request'))).toBe(false)
    await post('ca', { pem: reviewCa() })
    // An old sign-in cannot restart Keycloak.
    const old = await signIn('boss', 3600)
    expect((await post('restart', {}, old)).json()).toMatchObject({ error: 'reauth_required' })
    expect((await post('restart')).json().ca.restart).toBe('requested')
    // Another change at once: the cooldown holds for every admin, with when to try again.
    await post('ca', { pem: reviewCa() })
    const again = await post('restart', {}, await signIn('boss'))
    expect(again.statusCode).toBe(409)
    expect(again.json()).toMatchObject({ reason: 'restart_cooldown', retryAfter: expect.any(Number) })
    expect(Number(again.headers['retry-after'])).toBeGreaterThan(500)
    const rows = (await store.auditPage({ category: 'signin', limit: 50 })).rows.filter((r) => r.action === 'directory.restart')
    expect(rows.map((r) => r.result)).toEqual(['restart_cooldown', 'requested', 'restart_not_needed'])
  })

  it('M1: one request at a time (a lock file), and a stale lock does not block for ever', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yoda-trust-'))
    let now = new Date('2026-12-15T08:00:00Z')
    const t = new Truststore(dir, () => now)
    t.replace(reviewCa())
    writeFileSync(join(dir, 'restart.lock'), '')
    expect(() => t.requestRestart()).toThrow(/restart_busy/)
    utimesSync(join(dir, 'restart.lock'), new Date(now.getTime() - 120_000), new Date(now.getTime() - 120_000))
    t.requestRestart()
    expect(existsSync(join(dir, 'restart.lock'))).toBe(false)
    now = new Date(now.getTime() + 11 * 60_000)
    t.replace(reviewCa())
    t.requestRestart()
    expect(t.view().restart).toBe('requested')
    // Temporary files are never left in certs/ (Keycloak reads it).
    expect(readdirSync(join(dir, 'certs')).every((f) => f.endsWith('.pem'))).toBe(true)
  })

  it('M2: a change of the employee-ID source is confirmed with the links it affects, audited, and holds claim links', async () => {
    await boot()
    await save({ ...FORM, bindPassword: BIND_PW })
    // One record linked by the claim already.
    const db = await testDb()
    const [p] = await db.insert(people).values({ keycloakSub: 'sub-somchai', username: 'somchai', displayName: 'somchai' }).returning()
    await db.insert(staffProfiles).values({ employeeId: 'E1001', displayName: 'สมชาย', personId: p!.id, linkSource: 'claim' })
    expect((await get()).json()).toMatchObject({ employeeIdLinks: 1, claimLinksHeldSince: null })
    expect((await save({ ...FORM, employeeIdAttribute: 'employeeID' })).json()).toMatchObject({ reason: 'employee_id_confirm', count: 1 })
    const ok = await save({ ...FORM, employeeIdAttribute: 'employeeID', confirmEmployeeIdChange: true })
    expect(ok.json().warnings).toContain('claim_links_held')
    const held = await claimLinksHeld({ db })
    expect(held).toMatchObject({ from: '', to: 'employeeID', host: 'ldaps://dc01.example.org:636', byName: 'boss' })
    const hrRows = await db.select().from(hrAudit).where(eq(hrAudit.action, 'claim_links_hold'))
    expect(hrRows[0]!.before).toMatchObject({ attribute: null, links: 1 })
    // The same attribute again: no confirmation, no new hold. A new server with it on: a change again.
    expect((await save({ ...FORM, employeeIdAttribute: 'employeeID' })).statusCode).toBe(200)
    expect((await save({ ...FORM, connectionUrl: 'ldaps://DC01.example.org:636', employeeIdAttribute: 'employeeID' })).statusCode).toBe(200)
    ADDRESSES['dc02.example.org'] = '10.20.0.12'
    kc.state.ldap.hosts.add('dc02.example.org')
    expect((await save({ ...FORM, connectionUrl: 'ldaps://dc02.example.org:636', bindPassword: BIND_PW, employeeIdAttribute: 'employeeID' })).json()).toMatchObject({ reason: 'employee_id_confirm' })
  })

  it('R1 (re-review): the hold is written before Keycloak changes; a save that fails after the server moved stays held', async () => {
    await boot()
    const db = await testDb()
    await save({ ...FORM, bindPassword: BIND_PW, employeeIdAttribute: 'employeeID', confirmEmployeeIdChange: true })
    const [hrAdmin] = await db.insert(people).values({ keycloakSub: 'sub-hr', username: 'hr', displayName: 'hr' }).returning()
    expect(await resumeClaimLinks({ db } as never, hrAdmin!.id, 'checked the source')).toBe(true)
    expect(await claimLinksHeld({ db })).toBeNull()
    // A second server; the DN-check sync then stalls until core gives up (as a directory that hangs a search).
    ADDRESSES['dc02.example.org'] = '10.20.0.12'
    kc.state.ldap.hosts.add('dc02.example.org')
    kc.failOn((method, path) => method === 'POST' && /\/mappers\/[^/]+\/sync/.test(path))
    const r = await save({ ...FORM, connectionUrl: 'ldaps://dc02.example.org:636', bindPassword: BIND_PW, employeeIdAttribute: 'employeeID', confirmEmployeeIdChange: true })
    expect(r.statusCode).toBe(422)
    expect(r.json()).toMatchObject({ reason: 'keycloak_unreachable' })
    // Keycloak already moved to dc02, and the links are held, with nobody able to release them but an HR admin.
    expect(kc.provider()!.config.connectionUrl).toEqual(['ldaps://dc02.example.org:636'])
    expect(await claimLinksHeld({ db })).toMatchObject({ from: 'employeeID', to: 'employeeID', host: 'ldaps://dc02.example.org:636' })
    kc.failOn(null)
    const again = await save({ ...FORM, connectionUrl: 'ldaps://dc02.example.org:636', employeeIdAttribute: 'employeeID' })
    expect(again.statusCode).toBe(200)
    expect(await claimLinksHeld({ db })).not.toBeNull()
  })

  it('R4 (re-review): the employee-ID mapper changed in the admin console is held at the next view', async () => {
    await boot()
    const db = await testDb()
    await save({ ...FORM, bindPassword: BIND_PW, employeeIdAttribute: 'employeeID', confirmEmployeeIdChange: true })
    const [hrAdmin] = await db.insert(people).values({ keycloakSub: 'sub-hr', username: 'hr', displayName: 'hr' }).returning()
    await resumeClaimLinks({ db } as never, hrAdmin!.id, 'checked the source')
    // Viewing again with nothing changed holds nothing.
    expect((await get()).json().claimLinksHeldSince).toBeNull()
    const mapper = kc.providerMappers().find((m) => m.name === EMPLOYEE_MAPPER)!
    mapper.config['ldap.attribute'] = ['employeeNumber']
    expect((await get()).json().claimLinksHeldSince).toEqual(expect.any(String))
    expect(await claimLinksHeld({ db })).toMatchObject({ from: 'employeeID', to: 'employeeNumber', host: 'ldaps://dc01.example.org:636' })
    const rows = await db.select().from(hrAudit).where(eq(hrAudit.action, 'claim_links_hold'))
    expect(rows.map((x) => x.reason)).toContainEqual(expect.stringContaining('Keycloak admin console'))
  })

  it('R2 (re-review): the takeover check ignores case, as LDAP does; the group the directory answered is checked', async () => {
    await boot()
    // A local "Yoda Staff" and a DN that names it in lower case: still the local group.
    await app.deps.keycloak!.admin.ensureGroup('/Yoda Staff')
    expect((await save({ ...FORM, bindPassword: BIND_PW, staffGroupDn: 'CN=yoda staff,OU=Groups,DC=example,DC=org' })).json()).toMatchObject({ reason: 'staff_group_exists' })
    expect((await save({ ...FORM, bindPassword: BIND_PW, staffGroupDn: 'CN=YODA-STAFF,OU=Groups,DC=example,DC=org' })).json()).toMatchObject({ reason: 'staff_group_exists' })
  })

  it('R2 (re-review): a DN typed in another case uses the group the directory has; a different answer removes the mapper', async () => {
    await boot()
    const dn = 'CN=yoda staff,OU=Groups,DC=example,DC=org'
    expect((await save({ ...FORM, bindPassword: BIND_PW, staffGroupDn: dn })).statusCode).toBe(200)
    expect(store.get('oidc.staffGroup')).toBe('/Yoda Staff')
    expect([...kc.state.groups.values()].filter((g) => g.path.toLowerCase() === '/yoda staff').map((g) => g.path)).toEqual(['/Yoda Staff'])
    // A directory that answers with every group (a filter it does not apply): refused, and the mapper is gone.
    kc.state.ldap.groups.push({ dn: 'CN=Other,OU=Groups,DC=example,DC=org', cn: 'Other', members: [] })
    kc.state.ldap.ignoreGroupFilter = true
    const r = await save({ ...FORM, staffGroupDn: 'CN=Staff Two,OU=Groups,DC=example,DC=org' })
    expect(r.json()).toMatchObject({ reason: 'staff_group_mismatch' })
    expect(kc.providerMappers().map((m) => m.name)).not.toContain(STAFF_MAPPER)
  })

  const hrResume = async () => {
    const db = await testDb()
    const [hr] = await db.insert(people).values({ keycloakSub: `sub-hr-${randomUUID().slice(0, 6)}`, username: `hr-${randomUUID().slice(0, 6)}`, displayName: 'hr' }).returning()
    return resumeClaimLinks({ db } as never, hr!.id, 'checked the source')
  }
  const holdReasons = async () => (await (await testDb()).select().from(hrAudit).where(eq(hrAudit.action, 'claim_links_hold'))).map((r) => r.reason ?? '')

  it('N2 (re-review 2): a hold that fails records no new source, so the drift is seen again', async () => {
    await boot()
    await save({ ...FORM, bindPassword: BIND_PW, employeeIdAttribute: 'employeeID', confirmEmployeeIdChange: true })
    await hrResume()
    kc.providerMappers().find((m) => m.name === EMPLOYEE_MAPPER)!.config['ldap.attribute'] = ['employeeNumber']
    const real = dbDirectoryState(app.deps)
    const broken = { ...real, holdClaimLinks: async () => Promise.reject(new Error('database down')) }
    const dir = new Directory({ admin: app.deps.keycloak!.admin, store, policy: { lookup }, truststore: new Truststore(trustDir), staffGroup: () => String(store.get('oidc.staffGroup') ?? ''), state: broken })
    await expect(dir.sync('full')).rejects.toThrow(/database down/)
    expect(await real.employeeIdSource()).toMatchObject({ attribute: 'employeeID' })
    expect(await claimLinksHeld({ db: await testDb() })).toBeNull()
    // With the database back, the next view holds.
    expect((await get()).json().claimLinksHeldSince).toEqual(expect.any(String))
    expect(await real.employeeIdSource()).toMatchObject({ attribute: 'employeeNumber' })
  })

  it('N3 (re-review 2): a provider removed here and made again in the console with an employee-ID mapper is held', async () => {
    await boot()
    await save({ ...FORM, bindPassword: BIND_PW, employeeIdAttribute: 'employeeID', confirmEmployeeIdChange: true })
    await hrResume()
    expect((await post('state', { mode: 'keep_users' })).statusCode).toBe(200)
    kc.state.components.set('console-made', {
      id: 'console-made',
      name: 'ldap',
      providerId: 'ldap',
      providerType: 'org.keycloak.storage.UserStorageProvider',
      parentId: 'realm-0000-placeholder',
      config: { vendor: ['ad'], connectionUrl: ['ldaps://dc01.example.org:636'], bindDn: [FORM.bindDn], bindCredential: [BIND_PW], usersDn: [FORM.usersDn], usernameLDAPAttribute: ['sAMAccountName'] },
    })
    kc.state.components.set('console-employee', {
      id: 'console-employee',
      name: 'employee',
      providerId: 'user-attribute-ldap-mapper',
      providerType: 'org.keycloak.storage.ldap.mappers.LDAPStorageMapper',
      parentId: 'console-made',
      config: { 'user.model.attribute': ['employee_id'], 'ldap.attribute': ['description'] },
    })
    expect((await get()).json().claimLinksHeldSince).toEqual(expect.any(String))
    expect(await claimLinksHeld({ db: await testDb() })).toMatchObject({ from: '', to: 'description', byName: 'Keycloak admin console' })
    expect(await holdReasons()).toContainEqual(expect.stringContaining('set up in the Keycloak admin console'))
  })

  it('N4 (re-review 2): a Yoda save that did not complete is never blamed on the console', async () => {
    await boot()
    await save({ ...FORM, bindPassword: BIND_PW, employeeIdAttribute: 'employeeID', confirmEmployeeIdChange: true })
    await hrResume()
    ADDRESSES['dc02.example.org'] = '10.20.0.12'
    kc.state.ldap.hosts.add('dc02.example.org')
    const dc02 = { ...FORM, connectionUrl: 'ldaps://dc02.example.org:636', bindPassword: BIND_PW, employeeIdAttribute: 'employeeID', confirmEmployeeIdChange: true }
    // Failed after Keycloak moved (R1's case): the next view confirms the source; after a resume nothing holds again.
    kc.failOn((method, path) => method === 'POST' && /\/mappers\/[^/]+\/sync/.test(path))
    expect((await save(dc02)).statusCode).toBe(422)
    kc.failOn(null)
    await get()
    await hrResume()
    expect((await get()).json().claimLinksHeldSince).toBeNull()
    // Failed before Keycloak changed: the next view holds, naming Yoda's unfinished save.
    const id = kc.provider()!.id
    kc.failOn((method, path) => method === 'PUT' && path.endsWith(`/components/${id}`))
    expect((await save({ ...dc02, connectionUrl: 'ldaps://dc01.example.org:636' })).statusCode).toBe(422)
    kc.failOn(null)
    await hrResume()
    expect((await get()).json().claimLinksHeldSince).toEqual(expect.any(String))
    expect(await claimLinksHeld({ db: await testDb() })).toMatchObject({ byName: 'Yoda (a directory save that did not complete)' })
    expect(await holdReasons()).not.toContainEqual(expect.stringContaining('admin console'))
  })

  it('L3: the AD group never takes over a local group, the default staff group, or a name with a slash', async () => {
    await boot()
    // A local group of the same name, made in Keycloak.
    await app.deps.keycloak!.admin.ensureGroup('/Yoda Staff')
    const r = await save({ ...FORM, bindPassword: BIND_PW, staffGroupDn: 'CN=Yoda Staff,OU=Groups,DC=example,DC=org' })
    expect(r.json()).toMatchObject({ error: 'directory_failed', reason: 'staff_group_exists' })
    expect(kc.provider()).toBeUndefined()
    expect((await save({ ...FORM, bindPassword: BIND_PW, staffGroupDn: 'CN=yoda-staff,OU=Groups,DC=example,DC=org' })).json()).toMatchObject({ reason: 'staff_group_exists' })
    expect((await save({ ...FORM, bindPassword: BIND_PW, staffGroupDn: 'CN=a/b,OU=Groups,DC=example,DC=org' })).json()).toMatchObject({ reason: 'staff_group_invalid' })
    // A Thai name written in hex is read as UTF-8.
    expect(splitDn('CN=\\E0\\B8\\9A\\E0\\B8\\B8\\E0\\B8\\84,OU=G,DC=x')).toMatchObject({ value: 'บุค' })
  })

  it('L3: a group the mapper imported is marked, so saving again keeps it', async () => {
    await boot()
    const dn = 'CN=Yoda Staff,OU=Groups,DC=example,DC=org'
    expect((await save({ ...FORM, bindPassword: BIND_PW, staffGroupDn: dn })).statusCode).toBe(200)
    const g = [...kc.state.groups.values()].find((x) => x.path === '/Yoda Staff')!
    expect(g.attributes).toEqual({ 'yoda.directory.group': [dn] })
    expect((await save({ ...FORM, staffGroupDn: dn, changedSyncMinutes: 15 })).statusCode).toBe(200)
  })

  it('L4 and L5: the target and bind DN are in the audit log (never the password); ldap:// without StartTLS warns', async () => {
    await boot()
    await test({ ...FORM, action: 'bind', bindPassword: BIND_PW })
    const r = await save({ ...FORM, connectionUrl: 'ldap://dc01.example.org', bindPassword: BIND_PW })
    expect(r.json().warnings).toEqual(['cleartext_bind'])
    const rows = (await store.auditPage({ category: 'signin', limit: 50 })).rows
    expect(rows.find((x) => x.action === 'directory.save')!.newValue).toMatchObject({ target: 'ldap://dc01.example.org:389', bindDn: FORM.bindDn, warnings: ['cleartext_bind'] })
    expect(rows.find((x) => x.action === 'test')!.newValue).toMatchObject({ test: 'directory.bind', target: 'ldaps://dc01.example.org:636', bindDn: FORM.bindDn })
    expect(JSON.stringify(rows)).not.toContain(BIND_PW)
  })

  it('L7: the last sync is in Yoda\'s database; realm attributes are never written by the directory', async () => {
    await boot()
    await save({ ...FORM, bindPassword: BIND_PW })
    const puts = () => kc.state.calls.filter((c) => /^PUT \S*\/admin\/realms\/yoda$/.test(c))
    const before = puts().length
    await post('sync', { kind: 'full' })
    expect(puts()).toHaveLength(before)
    expect(kc.state.realm.attributes).not.toHaveProperty('yoda.directory.lastSync')
    expect((await get()).json().lastSync).toMatchObject({ kind: 'full', ok: true })
  })
})
