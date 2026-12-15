import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { FastifyInstance, LightMyRequestResponse } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app.js'
import { loadConfig } from '../src/config.js'
import { departmentSettings, people, settingsAudit } from '../src/db/schema.js'
import { funMode } from '../src/routes/admin.js'
import { builtinIssuer, builtinJwksUrl, DEFAULTS_MARK, DISPLAY_NAME_HTML, FUN_MODE_ATTR, groupSegments, KeycloakAdmin, KeycloakError, PASSWORD_POLICY, themeUpgrade } from '../src/keycloak/admin.js'
import { builtinActive, KeycloakSync, readClientSecret } from '../src/keycloak/sync.js'
import { issueSetupToken } from '../src/local/setup-token.js'
import { totpCodeAt } from '../src/local/totp.js'
import { masterKey, type MasterKeyLoad } from '../src/settings/crypto.js'
import { SettingsStore } from '../src/settings/store.js'
import { fakeKeycloak, type FakeKeycloak } from './fake-keycloak.js'
import { resetDb, testDb, testDeps } from './helpers.js'
import { localJwks, signToken } from './jwt.js'
import { LiveSettings } from '../src/settings/live.js'

// The built-in Keycloak (installer proposal §7.3, phase 5; docs/operations.md section 4c): core's admin client
// against an in-memory admin API, the sync that follows the public URL, and the setup wizard's built-in path.
// Placeholder values only.

const KC_URL = 'http://keycloak:8080/auth'
const quiet = () => ({ warn: vi.fn(), info: vi.fn() })

describe('KeycloakAdmin.reconcile', () => {
  let kc: FakeKeycloak
  let admin: KeycloakAdmin
  beforeEach(() => {
    kc = fakeKeycloak()
    admin = new KeycloakAdmin(KC_URL, kc.secret, { fetch: kc.fetch })
  })

  it('configures a fresh realm: frontend URL, the portal client with PKCE, both mappers, the staff group as default, policies', async () => {
    const r = await admin.reconcile({ publicUrl: 'https://portal.example.org', staffGroup: '/yoda-staff' })
    expect(r.changed).toEqual(expect.arrayContaining(['frontendUrl', 'defaults', 'defaultGroup', 'userProfile', 'client', 'mapper:groups', 'mapper:auth_time', 'mapper:employee_id', 'userProfile:employee_id']))
    const realm = kc.state.realm
    expect(realm.attributes.frontendUrl).toBe('https://portal.example.org/auth')
    expect(realm).toMatchObject({ bruteForceProtected: true, registrationAllowed: false, passwordPolicy: PASSWORD_POLICY, defaultLocale: 'th', sslRequired: 'external' })
    expect(kc.groupPaths(kc.state.defaults)).toEqual(['/yoda-staff'])
    // Email and names optional: no "update your profile" page for staff without an email.
    expect(kc.state.profile.attributes.filter((a) => a.required)).toEqual([])
    const client = kc.portalClient()!
    expect(client).toMatchObject({
      publicClient: true,
      standardFlowEnabled: true,
      implicitFlowEnabled: false,
      directAccessGrantsEnabled: false,
      redirectUris: ['https://portal.example.org/*'],
      webOrigins: ['https://portal.example.org'],
      attributes: { 'pkce.code.challenge.method': 'S256', 'post.logout.redirect.uris': 'https://portal.example.org/*' },
    })
    const mappers = kc.portalMappers()
    expect(mappers.find((m) => m.name === 'groups')).toMatchObject({ protocolMapper: 'oidc-group-membership-mapper', config: { 'full.path': 'true', 'access.token.claim': 'true', 'claim.name': 'groups' } })
    expect(mappers.find((m) => m.name === 'auth_time')).toMatchObject({ config: { 'user.session.note': 'AUTH_TIME', 'access.token.claim': 'true', 'claim.name': 'auth_time' } })
    // Staff directory (D6): the directory's employee ID reaches the access token, and the profile keeps the attribute.
    expect(mappers.find((m) => m.name === 'employee_id')).toMatchObject({ protocolMapper: 'oidc-usermodel-attribute-mapper', config: { 'user.attribute': 'employee_id', 'claim.name': 'employee_id', 'access.token.claim': 'true' } })
    expect(kc.state.profile.attributes.find((a) => a.name === 'employee_id')).toMatchObject({ permissions: { edit: ['admin'] } })
  })

  it('is idempotent, and never re-applies the one-time defaults an owner may have changed', async () => {
    await admin.reconcile({ publicUrl: 'https://portal.example.org', staffGroup: '/yoda-staff' })
    // The owner changes the policy and removes the default group in the admin console.
    kc.state.realm.passwordPolicy = 'length(16)'
    kc.state.defaults.clear()
    const again = await admin.reconcile({ publicUrl: 'https://portal.example.org', staffGroup: '/yoda-staff' })
    expect(again.changed).toEqual([])
    expect(kc.state.realm.passwordPolicy).toBe('length(16)')
    expect(kc.state.defaults.size).toBe(0)
  })

  describe('the Yoda themes and languages (docs/design/keycloak-theme.md)', () => {
    const YODA = { loginTheme: 'yoda', accountTheme: 'yoda', emailTheme: 'yoda' }

    it('a new realm gets the login, account and email themes, Thai by default with English, and the display names', async () => {
      await admin.reconcile({ publicUrl: 'https://portal.example.org', staffGroup: '/yoda-staff' })
      expect(kc.state.realm).toMatchObject({
        ...YODA,
        internationalizationEnabled: true,
        supportedLocales: ['th', 'en'],
        defaultLocale: 'th',
        displayName: 'Yoda',
        displayNameHtml: DISPLAY_NAME_HTML,
      })
      expect(kc.state.realm.attributes[DEFAULTS_MARK]).toBe('2')
      // The HTML display name is Yoda's own (the login theme skips it): the mark from the portal on the same host.
      expect(DISPLAY_NAME_HTML).toContain('class="yoda-dn"')
      expect(DISPLAY_NAME_HTML).toContain('src="/favicon.svg"')
    })

    it('upgrades a 1.6.0 realm (defaults version 1, login theme only) once: account and email themes, names', async () => {
      Object.assign(kc.state.realm, { loginTheme: 'yoda', internationalizationEnabled: true, supportedLocales: ['th', 'en'], defaultLocale: 'th', passwordPolicy: 'length(16)' })
      kc.state.realm.attributes[DEFAULTS_MARK] = '1'
      const r = await admin.reconcile({ publicUrl: 'https://portal.example.org', staffGroup: '/yoda-staff' })
      expect(r.changed).toContain('themes')
      expect(r.changed).not.toContain('defaults')
      expect(kc.state.realm).toMatchObject({ ...YODA, displayName: 'Yoda', displayNameHtml: DISPLAY_NAME_HTML, defaultLocale: 'th' })
      expect(kc.state.realm.attributes[DEFAULTS_MARK]).toBe('2')
      // The other one-time defaults are not applied again (the owner's policy stays).
      expect(kc.state.realm.passwordPolicy).toBe('length(16)')
      // Once: an owner who then picks Keycloak's account console keeps it.
      kc.state.realm.accountTheme = 'keycloak.v3'
      const again = await admin.reconcile({ publicUrl: 'https://portal.example.org', staffGroup: '/yoda-staff' })
      expect(again.changed).toEqual([])
      expect(kc.state.realm.accountTheme).toBe('keycloak.v3')
    })

    it('the upgrade keeps an owner\'s own theme, names and languages, and only adds Thai and English', async () => {
      Object.assign(kc.state.realm, {
        loginTheme: 'yoda-plain',
        accountTheme: 'hospital',
        emailTheme: 'keycloak',
        displayName: 'Yoda · Example hospital',
        displayNameHtml: '<img src="https://www.example.org/logo.png" alt="Example hospital">',
        internationalizationEnabled: true,
        supportedLocales: ['en', 'de'],
        defaultLocale: 'en',
      })
      kc.state.realm.attributes[DEFAULTS_MARK] = '1'
      await admin.reconcile({ publicUrl: 'https://portal.example.org', staffGroup: '/yoda-staff' })
      expect(kc.state.realm).toMatchObject({
        loginTheme: 'yoda-plain',
        accountTheme: 'hospital',
        emailTheme: 'yoda',
        displayName: 'Yoda · Example hospital',
        displayNameHtml: '<img src="https://www.example.org/logo.png" alt="Example hospital">',
        defaultLocale: 'en',
      })
      expect(kc.state.realm.supportedLocales).toEqual(['th', 'en', 'de'])
    })

    it('themeUpgrade: nothing to change on a realm that has it all', () => {
      expect(themeUpgrade({ ...YODA, displayName: 'Yoda', displayNameHtml: 'x', internationalizationEnabled: true, supportedLocales: ['en', 'th'], defaultLocale: 'th' })).toEqual({})
      expect(themeUpgrade({ internationalizationEnabled: false, supportedLocales: [] })).toMatchObject({ ...YODA, internationalizationEnabled: true, supportedLocales: ['th', 'en'], defaultLocale: 'th' })
      // A default language the realm no longer offers falls back to Thai.
      expect(themeUpgrade({ ...YODA, displayName: 'Y', displayNameHtml: 'Y', internationalizationEnabled: true, supportedLocales: ['th', 'en'], defaultLocale: 'de' })).toEqual({ defaultLocale: 'th' })
    })

    it('a realm marked by a later Yoda (a downgrade) is left alone', async () => {
      kc.state.realm.attributes[DEFAULTS_MARK] = '3'
      const r = await admin.reconcile({ publicUrl: 'https://portal.example.org', staffGroup: '/yoda-staff' })
      expect(r.changed).not.toContain('defaults')
      expect(r.changed).not.toContain('themes')
      expect(kc.state.realm.loginTheme).toBeUndefined()
    })

    it('copies the portal\'s fun switch into the realm attribute the login theme reads, every time it differs', async () => {
      await admin.reconcile({ publicUrl: 'https://portal.example.org', staffGroup: '/yoda-staff', funMode: true })
      expect(kc.state.realm.attributes[FUN_MODE_ATTR]).toBe('true')
      const off = await admin.reconcile({ publicUrl: 'https://portal.example.org', staffGroup: '/yoda-staff', funMode: false })
      expect(off.changed).toEqual(['funMode'])
      expect(kc.state.realm.attributes[FUN_MODE_ATTR]).toBe('false')
      // Other attributes stay (the frontend URL, the defaults mark).
      expect(kc.state.realm.attributes.frontendUrl).toBe('https://portal.example.org/auth')
      expect(kc.state.realm.attributes[DEFAULTS_MARK]).toBe('2')
      expect((await admin.reconcile({ publicUrl: 'https://portal.example.org', staffGroup: '/yoda-staff', funMode: false })).changed).toEqual([])
      // Not passed: left as it is.
      expect((await admin.reconcile({ publicUrl: 'https://portal.example.org', staffGroup: '/yoda-staff' })).changed).toEqual([])
      expect(kc.state.realm.attributes[FUN_MODE_ATTR]).toBe('false')
    })
  })

  it('keeps employee_id admin-edit only (the claim links staff records) and warns when users may edit undeclared attributes', async () => {
    await admin.reconcile({ publicUrl: 'https://portal.example.org', staffGroup: '/yoda-staff' })
    // An owner (or an external realm) lets users edit it: the next reconcile takes that back.
    kc.state.profile.attributes.find((a) => a.name === 'employee_id')!.permissions = { view: ['admin', 'user'], edit: ['admin', 'user'] }
    kc.state.profile.unmanagedAttributePolicy = 'ENABLED'
    const r = await admin.reconcile({ publicUrl: 'https://portal.example.org', staffGroup: '/yoda-staff' })
    expect(r.changed).toEqual(['userProfile:employee_id'])
    expect(r.warnings).toEqual(['unmanaged_attributes_editable'])
    expect(kc.state.profile.attributes.find((a) => a.name === 'employee_id')!.permissions).toEqual({ view: ['admin', 'user'], edit: ['admin'] })
    // The owner's unmanaged-attribute choice is theirs: kept, and warned about only.
    expect(kc.state.profile.unmanagedAttributePolicy).toBe('ENABLED')
    kc.state.profile.unmanagedAttributePolicy = 'ADMIN_EDIT'
    expect(await admin.reconcile({ publicUrl: 'https://portal.example.org', staffGroup: '/yoda-staff' })).toEqual({ changed: [], warnings: [] })
  })

  it('follows a new public URL: frontend URL, redirect URIs, web origin; a token from before is renewed once', async () => {
    await admin.reconcile({ publicUrl: 'https://portal.example.org', staffGroup: '/yoda-staff' })
    kc.expireTokens()
    const r = await admin.reconcile({ publicUrl: 'https://yoda.example.org/', staffGroup: '/yoda-staff' })
    expect(r.changed).toEqual(['frontendUrl', 'client'])
    expect(kc.state.realm.attributes.frontendUrl).toBe('https://yoda.example.org/auth')
    expect(kc.portalClient()).toMatchObject({ redirectUris: ['https://yoda.example.org/*'], webOrigins: ['https://yoda.example.org'] })
    expect((await admin.discovery()).issuer).toBe('https://yoda.example.org/auth/realms/yoda')
  })

  it('creates nested staff groups with their parents', async () => {
    const g = await admin.ensureGroup('/hospital/it/yoda')
    expect(g.path).toBe('/hospital/it/yoda')
    expect([...kc.state.groups.values()].map((x) => x.path).sort()).toEqual(['/hospital', '/hospital/it', '/hospital/it/yoda'])
    expect(groupSegments('no-slash')).toBeNull()
    await expect(admin.ensureGroup('//x')).rejects.toMatchObject({ code: 'bad_group' })
  })

  it('creates a user with a password in the staff group; a retry with the same name sets the password again', async () => {
    await admin.reconcile({ publicUrl: 'https://portal.example.org', staffGroup: '/yoda-staff' })
    const a = await admin.createUser({ username: 'somchai', password: 'correct-horse-battery', email: 'somchai@example.org' }, '/yoda-staff')
    expect(a.existed).toBe(false)
    const b = await admin.createUser({ username: 'somchai', password: 'another-long-password' }, '/yoda-staff')
    expect(b).toEqual({ id: a.id, existed: true })
    const u = kc.state.users.get(a.id)!
    expect(u.password).toBe('another-long-password')
    expect(kc.groupPaths(u.groups)).toEqual(['/yoda-staff'])
  })

  it('a password the policy refuses: password_policy with Keycloak\'s reason, and the new user is removed again', async () => {
    await admin.reconcile({ publicUrl: 'https://portal.example.org', staffGroup: '/yoda-staff' })
    const err = await admin.createUser({ username: 'nurse1', password: 'short' }, '/yoda-staff').catch((e) => e)
    expect(err).toBeInstanceOf(KeycloakError)
    expect(err).toMatchObject({ code: 'password_policy', detail: expect.stringContaining('minimum length 12') })
    expect([...kc.state.users.values()].map((x) => x.username)).toEqual([])
  })

  it('names the failure: a wrong secret, Keycloak down', async () => {
    await expect(new KeycloakAdmin(KC_URL, 'wrong', { fetch: kc.fetch }).reconcile({ publicUrl: 'https://portal.example.org', staffGroup: '/yoda-staff' })).rejects.toMatchObject({ code: 'auth_failed' })
    kc.setDown(true)
    await expect(admin.discovery()).rejects.toMatchObject({ code: 'unreachable' })
  })
})

describe('built-in Keycloak config', () => {
  const base = { DATABASE_URL: 'postgres://yoda:x@postgres:5432/yoda', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 'b' }
  it('is off unless YODA_KEYCLOAK_ENABLED=true, with the internal URL and secret file by default', () => {
    expect(loadConfig(base).keycloak).toBeUndefined()
    expect(loadConfig({ ...base, YODA_KEYCLOAK_ENABLED: 'yes' }).keycloak).toBeUndefined()
    expect(loadConfig({ ...base, YODA_KEYCLOAK_ENABLED: 'true', YODA_KEYCLOAK_URL: '', YODA_KEYCLOAK_CLIENT_SECRET_FILE: '' }).keycloak).toEqual({
      url: 'http://keycloak:8080/auth',
      clientSecretFile: '/var/lib/yoda/core/keycloak-client-secret',
      truststoreDir: '/var/lib/yoda-keycloak-truststore',
    })
  })

  it('counts as in use only when the JWKS URL is its internal certs URL', () => {
    const keycloak = { url: KC_URL, clientSecretFile: '/x' }
    expect(builtinActive({ keycloak, oidcJwksUrl: builtinJwksUrl(KC_URL) })).toBe(true)
    expect(builtinActive({ keycloak, oidcJwksUrl: undefined })).toBe(false)
    expect(builtinActive({ oidcJwksUrl: builtinJwksUrl(KC_URL) })).toBe(false)
    expect(builtinIssuer('https://portal.example.org/')).toBe('https://portal.example.org/auth/realms/yoda')
  })

  it('reads the client secret file, refusing anything that is not one plain token', () => {
    expect(readClientSecret('/f', () => 'AbcdefGhijklmnop0123\n')).toBe('AbcdefGhijklmnop0123')
    expect(readClientSecret('/f', () => 'short')).toBeNull()
    expect(
      readClientSecret('/f', () => {
        throw Object.assign(new Error('x'), { code: 'ENOENT' })
      }),
    ).toBeNull()
  })
})

// ── The setup wizard's built-in path, against the test database ─────────────────────────────────────────────────

const KEY: MasterKeyLoad = { status: 'ok', key: masterKey(Buffer.alloc(32, 0x5a)) }
const UA = { 'user-agent': 'vitest-browser' }
const BG_LOGIN = 'river-copper-lantern-71'
let app: FastifyInstance
let store: SettingsStore
let kc: FakeKeycloak
let sync: KeycloakSync
let clock: Date
let tokenFile: string

async function boot(opts: { keycloak?: boolean; env?: NodeJS.ProcessEnv; live?: boolean } = {}) {
  const db = await testDb()
  store = await SettingsStore.open({ db, env: { PORTAL_URL: 'https://portal.example.org', ...opts.env }, masterKey: KEY, log: quiet(), channel: `settings_test_${randomUUID().slice(0, 8)}` })
  const deps = await testDeps()
  kc = fakeKeycloak()
  const keycloak = opts.keycloak === false ? undefined : { url: KC_URL, clientSecretFile: '/unused' }
  const config = () => ({ ...deps.config, keycloak, oidcJwksUrl: store.get('oidc.jwksUrl'), oidcIssuer: store.get('oidc.issuer'), portalUrl: store.get('org.publicUrl')!, staffGroup: store.get('oidc.staffGroup')! })
  sync = new KeycloakSync(new KeycloakAdmin(KC_URL, kc.secret, { fetch: kc.fetch }), { store, config, log: quiet(), retryMs: 60_000, funMode: () => funMode(db) })
  const all = {
    ...deps,
    config: { ...deps.config, devSkipSetup: false, ...(keycloak ? { keycloak } : {}) },
    settings: store,
    outbound: { allowLoopback: true },
    now: () => clock,
    setupTokenFile: tokenFile,
    keycloak: opts.keycloak === false ? null : sync,
  }
  // As in server.ts: deps.config follows the store (the issuer the wizard set), the signing keys stay the test's.
  if (opts.live) {
    const { config: base, jwks: _jwks, ...rest } = all
    const live = new LiveSettings({ store, base: { ...base, oidcIssuer: undefined, oidcJwksUrl: undefined }, build: { jwks: () => localJwks } })
    app = await buildApp(live.attach(rest) as never)
    return
  }
  app = await buildApp(all)
}

const cookieOf = (res: LightMyRequestResponse, name: string) => {
  const raw = ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith(`${name}=`))
  return raw ? raw.split(';')[0]! : null
}

async function setupSession(): Promise<Record<string, string>> {
  const { token } = await issueSetupToken(await testDb(), { file: tokenFile, now: clock, log: () => {} })
  const res = await app.inject({ method: 'POST', url: '/setup/session', headers: UA, payload: { token } })
  expect(res.statusCode).toBe(200)
  return { ...UA, cookie: cookieOf(res, 'yoda_setup')!, 'x-yoda-csrf': res.json().csrf }
}

async function createBreakGlass(h: Record<string, string>): Promise<Record<string, string>> {
  const enrol = (await app.inject({ method: 'POST', url: '/setup/totp', headers: h })).json()
  const res = await app.inject({ method: 'POST', url: '/setup/admin', headers: h, payload: { username: 'admin', password: BG_LOGIN, totpCode: totpCodeAt(enrol.secret, clock.getTime()) } })
  expect(res.statusCode).toBe(200)
  return { ...UA, cookie: cookieOf(res, 'yoda_setup')!, 'x-yoda-csrf': res.json().session.csrf }
}

const post = (h: Record<string, string>, url: string, payload: unknown = {}) => app.inject({ method: 'POST', url, headers: h, payload: payload as object })
const progress = async (h: Record<string, string>) => (await app.inject({ url: '/setup/progress', headers: h })).json()

beforeEach(async () => {
  await resetDb(await testDb())
  clock = new Date('2026-11-30T03:00:00Z')
  tokenFile = join(mkdtempSync(join(tmpdir(), 'yoda-kc-')), 'setup-token')
})

afterEach(async () => {
  sync?.stop()
  await app?.close()
})

describe('setup wizard: the built-in Keycloak', () => {
  async function ready(o: { live?: boolean } = {}) {
    await boot(o)
    let h = await setupSession()
    expect((await app.inject({ method: 'PUT', url: '/setup/settings/general', headers: h, payload: { changes: { 'org.name': 'Example Hospital' } } })).statusCode).toBe(200)
    h = await createBreakGlass(h)
    return h
  }

  it('says whether it is there; without --with-keycloak the choice is unavailable and the routes refuse', async () => {
    await boot({ keycloak: false })
    const h = await setupSession()
    expect((await app.inject({ url: '/setup/keycloak', headers: h })).json()).toMatchObject({ available: false, active: false, defaultStaffGroup: '/yoda-staff' })
    expect((await post(h, '/setup/keycloak/use')).json()).toMatchObject({ error: 'invalid_state', reason: 'keycloak_unavailable' })
    expect((await post(h, '/setup/keycloak/admin', { username: 'somchai', password: 'correct-horse-battery' })).json()).toMatchObject({ reason: 'keycloak_unavailable' })
  })

  it('needs the setup session', async () => {
    await boot()
    expect((await app.inject({ url: '/setup/keycloak', headers: UA })).statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url: '/setup/keycloak/use', headers: UA, payload: {} })).statusCode).toBe(401)
  })

  it('use: points sign-in at it, configures the realm from the public URL, checks the issuer; the sign-in step is done', async () => {
    const h = await ready()
    const res = await post(h, '/setup/keycloak/use')
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ ok: true, checks: [{ id: 'realm', ok: true }, { id: 'discovery', ok: true }] })
    expect(store.get('oidc.issuer')).toBe('https://portal.example.org/auth/realms/yoda')
    expect(store.get('oidc.jwksUrl')).toBe(builtinJwksUrl(KC_URL))
    expect(store.get('oidc.clientId')).toBe('yoda-portal')
    expect(store.get('oidc.staffGroup')).toBe('/yoda-staff')
    expect(kc.portalClient()).toMatchObject({ redirectUris: ['https://portal.example.org/*'] })
    expect(kc.groupPaths(kc.state.defaults)).toEqual(['/yoda-staff'])
    expect((await progress(h)).steps.signin).toBe('done')
    expect((await app.inject({ url: '/setup/keycloak', headers: h })).json()).toMatchObject({
      available: true,
      active: true,
      issuer: 'https://portal.example.org/auth/realms/yoda',
      adminConsole: 'https://portal.example.org/auth/admin/',
      lastSync: { ok: true, code: null },
    })
  })

  it('use: the background sync running meanwhile never makes another group the default (one key reloads at a time)', async () => {
    const h = await ready()
    sync.start()
    await sync.idle()
    expect((await post(h, '/setup/keycloak/use', { staffGroup: '/hospital/yoda' })).json()).toMatchObject({ ok: true })
    await new Promise((r) => setTimeout(r, 400))
    await sync.idle()
    expect(kc.groupPaths(kc.state.defaults)).toEqual(['/hospital/yoda'])
    expect([...kc.state.groups.values()].map((g) => g.path)).not.toContain('/it-dev')
  })

  it('use: a Keycloak that does not answer fails the step and says why', async () => {
    const h = await ready()
    kc.setDown(true)
    const res = await post(h, '/setup/keycloak/use')
    expect(res.json()).toMatchObject({ ok: false, checks: [{ id: 'realm', ok: false, code: 'unreachable' }] })
    expect((await progress(h)).steps.signin).toBe('todo')
  })

  it('use: refuses before the organisation step saved a public URL', async () => {
    await boot({ env: { PORTAL_URL: '' } })
    const h = await setupSession()
    expect((await post(h, '/setup/keycloak/use')).json()).toMatchObject({ error: 'invalid_state', reason: 'no_public_url' })
  })

  it('admin: creates the first administrator in Keycloak and makes them the first portal admin (the claim is done)', async () => {
    const h = await ready()
    expect((await post(h, '/setup/keycloak/admin', { username: 'somchai', password: 'correct-horse-battery' })).json()).toMatchObject({ reason: 'keycloak_not_in_use' })
    await post(h, '/setup/keycloak/use')
    const res = await post(h, '/setup/keycloak/admin', { username: 'Somchai', password: 'correct-horse-battery', email: 'somchai@example.org', firstName: 'Somchai', lastName: 'Jaidee' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ ok: true, username: 'somchai' })
    const user = [...kc.state.users.values()].find((u) => u.username === 'somchai')!
    expect(user).toMatchObject({ email: 'somchai@example.org', password: 'correct-horse-battery' })
    expect(kc.groupPaths(user.groups)).toEqual(['/yoda-staff'])
    const [p] = await (await testDb()).select().from(people).where(eq(people.username, 'somchai'))
    expect(p).toMatchObject({ keycloakSub: user.id, isAdmin: true, displayName: 'Somchai Jaidee', email: 'somchai@example.org' })
    const pr = await progress(h)
    expect(pr.steps.claim).toBe('done')
    expect(pr.claimed).toMatchObject({ username: 'somchai' })
    const audit = await (await testDb()).select().from(settingsAudit).where(eq(settingsAudit.action, 'setup.claimed'))
    expect(audit[0]).toMatchObject({ newValue: { username: 'somchai', via: 'keycloak' } })
    // The password is never audited or logged anywhere.
    expect(JSON.stringify(await (await testDb()).select().from(settingsAudit))).not.toContain('correct-horse-battery')
  })

  it('admin: a password Keycloak\'s policy refuses is 422 weak_password with its reason; nothing is claimed', async () => {
    const h = await ready()
    await post(h, '/setup/keycloak/use')
    const short = await post(h, '/setup/keycloak/admin', { username: 'somchai', password: 'short' })
    expect(short.statusCode).toBe(400)
    // 12+ characters pass our schema; the realm's policy (not the username) refuses this one.
    const res = await post(h, '/setup/keycloak/admin', { username: 'somchai-long-name', password: 'somchai-long-name' })
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({ error: 'weak_password', reason: 'keycloak_policy', issues: [{ key: 'password', message: expect.stringContaining('username') }] })
    expect((await progress(h)).claimed).toBeNull()
  })

  it('the token Keycloak then issues is accepted by the API after setup (issuer from the public URL, staff by the group)', async () => {
    const h = await ready({ live: true })
    await post(h, '/setup/keycloak/use')
    const created = (await post(h, '/setup/keycloak/admin', { username: 'somchai', password: 'correct-horse-battery' })).json()
    expect(created.ok).toBe(true)
    await post(h, '/setup/recovery-kit')
    expect((await post(h, '/setup/complete')).json()).toEqual({ done: true })
    const user = [...kc.state.users.values()][0]!
    const token = await signToken({ sub: user.id, preferred_username: 'somchai', groups: ['/yoda-staff'], iss: 'https://portal.example.org/auth/realms/yoda' })
    const me = await app.inject({ url: '/me', headers: { authorization: `Bearer ${token}` } })
    expect(me.statusCode).toBe(200)
    expect(me.json()).toMatchObject({ username: 'somchai', isAdmin: true, isStaff: true })
  })
})

describe('KeycloakSync: the domain changes later', () => {
  it('a new public URL updates the realm first, then the issuer Yoda checks', async () => {
    await boot({ env: { PORTAL_URL: '' } })
    let h = await setupSession()
    await app.inject({ method: 'PUT', url: '/setup/settings/general', headers: h, payload: { changes: { 'org.name': 'Example Hospital', 'org.publicUrl': 'https://portal.example.org' } } })
    h = await createBreakGlass(h)
    await post(h, '/setup/keycloak/use')
    sync.start()
    await sync.idle()
    await store.apply([{ key: 'org.publicUrl', value: 'https://yoda.example.org' }], { personId: null, label: 'test', source: 'ui' })
    await vi.waitFor(async () => {
      await sync.idle()
      expect(store.get('oidc.issuer')).toBe('https://yoda.example.org/auth/realms/yoda')
    })
    expect(kc.state.realm.attributes.frontendUrl).toBe('https://yoda.example.org/auth')
    expect(kc.portalClient()).toMatchObject({ redirectUris: ['https://yoda.example.org/*'], webOrigins: ['https://yoda.example.org'] })
    const audit = await (await testDb()).select().from(settingsAudit).where(eq(settingsAudit.key, 'oidc.issuer'))
    expect(audit.at(-1)).toMatchObject({ actorLabel: 'system:keycloak' })
  })

  it('copies the portal\'s fun switch into the realm on each reconcile (the login theme reads it)', async () => {
    await boot({ env: { PORTAL_URL: '' } })
    let h = await setupSession()
    await app.inject({ method: 'PUT', url: '/setup/settings/general', headers: h, payload: { changes: { 'org.name': 'Example Hospital', 'org.publicUrl': 'https://portal.example.org' } } })
    h = await createBreakGlass(h)
    await post(h, '/setup/keycloak/use')
    await sync.run()
    expect(kc.state.realm.attributes['yoda.funMode']).toBe('true')
    const db = await testDb()
    await db.insert(departmentSettings).values({ id: 1, funMode: false }).onConflictDoUpdate({ target: departmentSettings.id, set: { funMode: false } })
    await sync.run()
    expect(kc.state.realm.attributes['yoda.funMode']).toBe('false')
    expect(kc.state.realm).toMatchObject({ loginTheme: 'yoda', accountTheme: 'yoda', emailTheme: 'yoda' })
  })

  it('does nothing while sign-in uses another Keycloak', async () => {
    await boot()
    sync.start()
    await sync.idle()
    expect(kc.state.calls).toEqual([])
    expect(sync.status()).toMatchObject({ available: true, active: false, issuer: null })
  })

  it('a reconcile that fails is kept in the status and leaves the issuer alone', async () => {
    await boot({ env: { PORTAL_URL: '' } })
    let h = await setupSession()
    await app.inject({ method: 'PUT', url: '/setup/settings/general', headers: h, payload: { changes: { 'org.name': 'Example Hospital', 'org.publicUrl': 'https://portal.example.org' } } })
    h = await createBreakGlass(h)
    await post(h, '/setup/keycloak/use')
    kc.setDown(true)
    await store.apply([{ key: 'org.publicUrl', value: 'https://yoda.example.org' }], { personId: null, label: 'test', source: 'ui' })
    await expect(sync.run()).rejects.toMatchObject({ code: 'unreachable' })
    expect(store.get('oidc.issuer')).toBe('https://portal.example.org/auth/realms/yoda')
    expect(sync.status().lastSync).toMatchObject({ ok: false, code: 'unreachable' })
  })
})
