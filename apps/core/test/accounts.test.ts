import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { and, eq, like, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { failedPasswordRules, parsePasswordPolicy, passwordRuleOfKeycloak, type AccountsView, type Person } from '@yoda/shared'
import { buildApp } from '../src/app.js'
import { accountCredentialSets, calendarFeeds, departmentSettings, extensionGrants, hrAudit, hrGrants, orgUnits, people, settingsAudit, staffProfiles } from '../src/db/schema.js'
import { clearAccountStates } from '../src/keycloak/accounts.js'
import { KeycloakAdmin, builtinJwksUrl } from '../src/keycloak/admin.js'
import { KeycloakSync } from '../src/keycloak/sync.js'
import { masterKey, type MasterKeyLoad } from '../src/settings/crypto.js'
import { SettingsStore } from '../src/settings/store.js'
import { fakeKeycloak, type FakeKeycloak } from './fake-keycloak.js'
import { resetDb, testDb, testDeps } from './helpers.js'
import { signToken } from './jwt.js'

// Admin → People → เพิ่มบุคลากร (1.104.0): accounts in the built-in Keycloak through core's service account, against
// the in-memory Keycloak (test/fake-keycloak.ts). Placeholder names and passwords only.

const KEY: MasterKeyLoad = { status: 'ok', key: masterKey(Buffer.alloc(32, 0x5a)) }
const KC_URL = 'http://keycloak:8080/auth'
const TEMP_PW = 'Temporary-Placeholder-1'
const quiet = () => ({ warn: vi.fn(), info: vi.fn() })

type Who = { token: string; sub: string }
let app: FastifyInstance
let kc: FakeKeycloak
let boss: Who

async function signIn(username: string, opts: { authAgoS?: number; groups?: string[] } = {}): Promise<Who> {
  const sub = `sub-${username}`
  const token = await signToken({ sub, preferred_username: username, name: username, groups: opts.groups ?? [], auth_time: Math.floor(Date.now() / 1000) - (opts.authAgoS ?? 30) })
  await app.inject({ url: '/me', headers: { authorization: `Bearer ${token}` } })
  return { token, sub }
}
const h = (w: Who) => ({ authorization: `Bearer ${w.token}` })

async function boot(opts: { builtin?: boolean } = {}) {
  const db = await testDb()
  const store = await SettingsStore.open({ db, env: { PORTAL_URL: 'https://portal.example.org', STAFF_GROUP: '' }, masterKey: KEY, log: quiet(), channel: `settings_test_${randomUUID().slice(0, 8)}` })
  await store.apply([{ key: 'oidc.staffGroup', value: '/yoda-staff' }], { personId: null, label: 'seed', source: 'ui' })
  const deps = await testDeps()
  kc = fakeKeycloak()
  kc.state.realm.passwordPolicy = 'length(12) and maxLength(128) and notUsername(undefined) and notEmail(undefined)'
  const keycloak = { url: KC_URL, clientSecretFile: '/unused' }
  const builtin = opts.builtin !== false
  const kcConfig = () => ({ ...deps.config, portalUrl: 'https://portal.example.org', keycloak, ...(builtin ? { oidcJwksUrl: builtinJwksUrl(KC_URL) } : {}) })
  const sync = new KeycloakSync(new KeycloakAdmin(KC_URL, kc.secret, { fetch: kc.fetch }), { store, config: kcConfig, log: quiet() })
  const config = { ...deps.config, portalUrl: 'https://portal.example.org', bootstrapAdmins: ['boss', 'future.admin'], keycloak }
  Object.defineProperty(config, 'staffGroup', { get: () => store.get('oidc.staffGroup'), enumerable: true })
  app = await buildApp({ ...deps, config, settings: store, keycloak: sync })
  boss = await signIn('boss')
  const g = await sync.admin.ensureGroup('/yoda-staff')
  kc.state.defaults.add(g.id)
}

beforeEach(async () => {
  await resetDb(await testDb())
  clearAccountStates()
})
afterEach(async () => {
  await app?.close()
})

const view = (who: Who = boss) => app.inject({ url: '/admin/accounts', headers: h(who) })
const add = (payload: object, who: Who = boss) => app.inject({ method: 'POST', url: '/admin/accounts', headers: h(who), payload })
const userNamed = (name: string) => [...kc.state.users.values()].find((u) => u.username === name)
const staffGroupId = () => [...kc.state.groups.values()].find((g) => g.path === '/yoda-staff')!.id
const auditRows = async (action: string) => (await testDb()).select().from(settingsAudit).where(eq(settingsAudit.action, action))

const PERSON = { username: '014281', firstName: 'สมศรี', lastName: 'ใจดี', email: 'somsri@example.org', access: 'staff', method: 'password', password: TEMP_PW }

describe('password policy helpers', () => {
  it('reads a Keycloak policy and checks a password against it', () => {
    const rules = parsePasswordPolicy('length(12) and maxLength(128) and digits and upperCase(2) and notUsername(undefined) and notEmail and hashIterations(27500) and regexPattern([^ ]+)')
    expect(rules).toEqual([
      { kind: 'length', value: 12 },
      { kind: 'maxLength', value: 128 },
      { kind: 'digits', value: 1 },
      { kind: 'upperCase', value: 2 },
      { kind: 'notUsername', value: null },
      { kind: 'notEmail', value: null },
      { kind: 'regexPattern', value: '[^ ]+' },
    ])
    expect(failedPasswordRules(rules, 'short', { username: 'x' })).toEqual(['length', 'digits', 'upperCase'])
    expect(failedPasswordRules(rules, 'AB-placeholder-9', {})).toEqual([])
    expect(failedPasswordRules(rules, 'has space AB 1234', {})).toEqual(['regexPattern'])
    expect(failedPasswordRules(rules, 'somsri@example.org', { email: 'SOMSRI@example.org' })).toContain('notEmail')
    expect(parsePasswordPolicy(null)).toEqual([])
  })

  it('names the rule Keycloak refused by its message key or text', () => {
    expect(passwordRuleOfKeycloak('invalidPasswordMinLengthMessage')).toBe('length')
    expect(passwordRuleOfKeycloak('Invalid password: must not be equal to the username.')).toBe('notUsername')
    expect(passwordRuleOfKeycloak('invalidPasswordHistoryMessage')).toBe('passwordHistory')
    expect(passwordRuleOfKeycloak('something else')).toBeNull()
  })
})

describe('GET /admin/accounts', () => {
  it('tells the page what the built-in realm allows', async () => {
    await boot()
    const res = await view()
    expect(res.statusCode).toBe(200)
    const v = res.json<AccountsView>()
    expect(v).toMatchObject({ mode: 'builtin', reachable: true, canCreate: true, blocked: null, smtp: false, staffGroup: '/yoda-staff', directory: { connected: false, names: [] }, username: { min: 3, max: 64 } })
    expect(v.passwordPolicy.map((r) => r.kind)).toEqual(['length', 'maxLength', 'notUsername', 'notEmail'])
  })

  it('says when SMTP is set and a directory is connected; a directory that writes new users blocks the form', async () => {
    await boot()
    kc.state.realm.smtpServer = { host: 'smtp.example.org', from: 'yoda@example.org' }
    kc.state.components.set('ldap-1', { id: 'ldap-1', name: 'hospital-ad', providerId: 'ldap', providerType: 'org.keycloak.storage.UserStorageProvider', parentId: 'realm-0000-placeholder', config: { enabled: ['true'], editMode: ['READ_ONLY'], syncRegistrations: ['false'] } })
    let v = (await view()).json<AccountsView>()
    expect(v).toMatchObject({ smtp: true, canCreate: true, directory: { connected: true, names: ['hospital-ad'] } })
    kc.state.components.get('ldap-1')!.config = { enabled: ['true'], editMode: ['WRITABLE'], syncRegistrations: ['true'] }
    v = (await view()).json<AccountsView>()
    expect(v).toMatchObject({ canCreate: false, blocked: 'directory_writes' })
    const res = await add(PERSON)
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ reason: 'directory_writes' })
    expect(userNamed('014281')).toBeUndefined()
  })

  it('is external (a note, no form) when sign-in is not the built-in Keycloak, and refuses changes', async () => {
    await boot({ builtin: false })
    expect((await view()).json()).toMatchObject({ mode: 'external', canCreate: false })
    const res = await add(PERSON)
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ reason: 'builtin_keycloak_off' })
  })

  it('reports Keycloak down instead of failing the page', async () => {
    await boot()
    kc.setDown(true)
    expect((await view()).json()).toMatchObject({ mode: 'builtin', reachable: false, error: 'unreachable', canCreate: false })
  })

  it('is for Yoda administrators only (an HR admin is not one)', async () => {
    await boot()
    const hr = await signIn('hr-person', { groups: ['/yoda-staff'] })
    const db = await testDb()
    const [p] = await db.select().from(people).where(eq(people.username, 'hr-person'))
    await db.insert(departmentSettings).values({ id: 1, staffModule: true }).onConflictDoUpdate({ target: departmentSettings.id, set: { staffModule: true } })
    await db.insert(hrGrants).values({ personId: p!.id, grant: 'hr_admin' })
    expect((await view(hr)).statusCode).toBe(403)
    expect((await add(PERSON, hr)).statusCode).toBe(403)
  })
})

describe('POST /admin/accounts', () => {
  it('adds a staff member with a temporary password and a Yoda record, audited without the password', async () => {
    await boot()
    const res = await add(PERSON)
    expect(res.statusCode).toBe(201)
    const body = res.json()
    const u = userNamed('014281')!
    expect(body).toMatchObject({ keycloakId: u.id, username: '014281', method: 'password', access: 'staff', staffId: null })
    expect(u).toMatchObject({ firstName: 'สมศรี', lastName: 'ใจดี', email: 'somsri@example.org', password: TEMP_PW, temporary: true, enabled: true })
    expect(u.groups.has(staffGroupId())).toBe(true)
    // The Yoda record: there before the first sign-in, and marked so.
    const list = (await app.inject({ url: '/people', headers: h(boss) })).json<Person[]>()
    const p = list.find((x) => x.username === '014281')!
    expect(p).toMatchObject({ displayName: 'สมศรี ใจดี', isStaff: true, signedIn: false, keycloakId: u.id })
    expect(list.find((x) => x.username === 'boss')!.signedIn).toBe(true)
    const [row] = await (await testDb()).select().from(people).where(eq(people.id, body.personId))
    expect(row!.addedBy).not.toBeNull()
    // Audited: who added whom; never the password.
    const [a] = await auditRows('account.create')
    expect(a).toMatchObject({ result: 'ok', actorPerson: row!.addedBy })
    expect(a!.newValue).toMatchObject({ category: 'signin', username: '014281', access: 'staff', method: 'password', keycloakId: u.id })
    expect(JSON.stringify(a)).not.toContain(TEMP_PW)
    // The first sign-in is the same person (the token's sub is the Keycloak id), now signed in.
    const token = await signToken({ sub: u.id, preferred_username: '014281', name: 'สมศรี ใจดี', groups: ['/yoda-staff'] })
    await app.inject({ url: '/me', headers: { authorization: `Bearer ${token}` } })
    const after = (await app.inject({ url: '/people', headers: h(boss) })).json<Person[]>().filter((x) => x.username === '014281')
    expect(after).toHaveLength(1)
    expect(after[0]!.signedIn).toBe(true)
    // In the Sign-in category of the settings log.
    const log = await app.inject({ url: '/admin/settings/audit?category=signin', headers: h(boss) })
    expect(JSON.stringify(log.json())).toContain('account.create')
  })

  it('takes a requester out of the default staff group, and can skip the Yoda record', async () => {
    await boot()
    const res = await add({ ...PERSON, username: 'requester.one', email: null, access: 'requester', personRecord: false })
    expect(res.statusCode).toBe(201)
    expect(res.json()).toMatchObject({ personId: null })
    expect(userNamed('requester.one')!.groups.has(staffGroupId())).toBe(false)
    expect((await (await testDb()).select().from(people).where(eq(people.username, 'requester.one'))).length).toBe(0)
  })

  it('refuses a password the realm policy refuses, before Keycloak, with the rules', async () => {
    await boot()
    let res = await add({ ...PERSON, password: 'short' })
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({ error: 'account_failed', reason: 'password_policy', rules: ['length'] })
    // Never echoed back.
    expect(res.body).not.toContain('short')
    expect(userNamed('014281')).toBeUndefined()
    kc.state.realm.passwordPolicy = 'length(30)'
    res = await add({ ...PERSON, password: TEMP_PW })
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({ reason: 'password_policy', rules: ['length'] })
    expect(userNamed('014281')).toBeUndefined()
  })

  it('removes the account again when Keycloak refuses the password itself', async () => {
    await boot()
    kc.state.realm.passwordPolicy = 'passwordHistory(3)'
    kc.refuseOn((m, p) => (m === 'PUT' && p.endsWith('/reset-password') ? 'invalidPasswordBlacklistedMessage' : null))
    const res = await add(PERSON)
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({ reason: 'password_policy', rules: ['passwordBlacklist'] })
    expect(userNamed('014281')).toBeUndefined()
    const [a] = await auditRows('account.create')
    expect(a!.result).toBe('password_policy')
  })

  it('says which name is taken', async () => {
    await boot()
    expect((await add(PERSON)).statusCode).toBe(201)
    // Yoda's own row first (security review L4: two rows would share /recovery's grant by username) …
    let res = await add(PERSON)
    expect(res.json()).toMatchObject({ reason: 'username_in_yoda' })
    // … with or without a record now (R9) …
    res = await add({ ...PERSON, personRecord: false })
    expect(res.json()).toMatchObject({ reason: 'username_in_yoda' })
    // … and Keycloak's, for an account with no Yoda record yet.
    expect((await add({ ...PERSON, username: 'kc.only', email: null, personRecord: false })).statusCode).toBe(201)
    res = await add({ ...PERSON, username: 'kc.only', email: null, personRecord: false })
    expect(res.json()).toMatchObject({ reason: 'username_taken' })
    res = await add({ ...PERSON, username: 'other.person' })
    expect(res.json()).toMatchObject({ reason: 'email_taken' })
  })

  it('validates the username against the realm rules', async () => {
    await boot()
    expect((await add({ ...PERSON, username: 'a b' })).statusCode).toBe(400)
    expect((await add({ ...PERSON, username: 'ab' })).statusCode).toBe(400)
    // Upper case is kept as Keycloak keeps it: lower.
    expect((await add({ ...PERSON, username: 'Somsri.J', email: null })).statusCode).toBe(201)
    expect(userNamed('somsri.j')).toBeDefined()
    // A realm that allows less (its user profile): its bound.
    kc.state.profile.attributes = kc.state.profile.attributes.map((a) => (a.name === 'username' ? { ...a, validations: { length: { min: 6, max: 20 } } } : a)) as typeof kc.state.profile.attributes
    expect((await add({ ...PERSON, username: 'abcd', email: null })).json()).toMatchObject({ reason: 'username_invalid' })
  })

  it('sends the invite email when Keycloak can send email, else refuses it', async () => {
    await boot()
    let res = await add({ ...PERSON, method: 'invite', password: undefined })
    expect(res.json()).toMatchObject({ reason: 'smtp_off' })
    res = await add({ ...PERSON, method: 'invite', password: undefined, email: null })
    expect(res.statusCode).toBe(400)
    kc.state.realm.smtpServer = { host: 'smtp.example.org' }
    res = await add({ ...PERSON, method: 'invite', password: undefined })
    expect(res.statusCode).toBe(201)
    const u = userNamed('014281')!
    expect(u.password).toBeUndefined()
    expect(u.emails).toEqual([{ actions: ['UPDATE_PASSWORD'], query: { client_id: 'yoda-portal', redirect_uri: 'https://portal.example.org/', lifespan: String(3 * 24 * 3600) } }])
  })

  it('needs a recent sign-in and is rate-limited', async () => {
    await boot()
    const stale = await signIn('boss', { authAgoS: 3600 })
    const res = await add(PERSON, stale)
    expect(res.statusCode).toBe(401)
    expect(res.json()).toEqual({ error: 'reauth_required' })
    expect(userNamed('014281')).toBeUndefined()
    let last = 0
    for (let i = 0; i < 21; i++) last = (await add({ ...PERSON, username: `bulk${i}x`, email: null, password: 'short' })).statusCode
    expect(last).toBe(429)
  })

  it('makes the HR staff record too for an administrator who is an HR admin', async () => {
    await boot()
    const db = await testDb()
    const [me] = await db.select().from(people).where(eq(people.username, 'boss'))
    const record = { employeeId: '014281', position: 'นักวิชาการคอมพิวเตอร์', unitId: null as string | null }
    // Not an HR admin: refused before Keycloak.
    let res = await add({ ...PERSON, staffRecord: record })
    expect(res.json()).toMatchObject({ reason: 'staff_record_not_allowed' })
    expect(userNamed('014281')).toBeUndefined()
    await db.insert(departmentSettings).values({ id: 1, staffModule: true }).onConflictDoUpdate({ target: departmentSettings.id, set: { staffModule: true } })
    await db.insert(hrGrants).values({ personId: me!.id, grant: 'hr_admin', grantedBy: me!.id })
    const [unit] = await db.insert(orgUnits).values({ code: 'IT', nameTh: 'งานเทคโนโลยีสารสนเทศ' }).returning()
    record.unitId = unit!.id
    res = await add({ ...PERSON, staffRecord: record })
    expect(res.statusCode).toBe(201)
    const { personId, staffId } = res.json()
    const [s] = await db.select().from(staffProfiles).where(eq(staffProfiles.id, staffId))
    expect(s).toMatchObject({ employeeId: '014281', personId, position: 'นักวิชาการคอมพิวเตอร์', orgUnitId: unit!.id, linkSource: 'hr', createdBy: me!.id })
    expect(userNamed('014281')!.attributes).toEqual({ employee_id: ['014281'] })
    const [h1] = await db.select().from(hrAudit).where(and(eq(hrAudit.action, 'create'), eq(hrAudit.objectId, staffId)))
    expect(h1).toMatchObject({ actorId: me!.id, subjectPersonId: personId })
    // The same employee ID again: refused before Keycloak.
    res = await add({ ...PERSON, username: 'second.one', email: null, staffRecord: record })
    expect(res.json()).toMatchObject({ reason: 'employee_id_taken' })
    expect(userNamed('second.one')).toBeUndefined()
  })
})

describe('turning accounts off and on, and passwords', () => {
  async function added() {
    const res = await add(PERSON)
    return { personId: res.json().personId as string, kcId: res.json().keycloakId as string }
  }

  it('turns an account off (ending its sessions) and on, audited; never one\'s own', async () => {
    await boot()
    const { personId, kcId } = await added()
    let res = await app.inject({ method: 'POST', url: `/admin/accounts/${personId}/enabled`, headers: h(boss), payload: { enabled: false } })
    expect(res.statusCode).toBe(200)
    const u = kc.state.users.get(kcId)!
    expect(u.enabled).toBe(false)
    expect(u.logouts).toBe(1)
    // The whole representation went back: names and attributes kept.
    expect(u).toMatchObject({ firstName: 'สมศรี', email: 'somsri@example.org' })
    expect((await view()).json<AccountsView>().accounts).toEqual({ [kcId]: { enabled: false, directory: false } })
    res = await app.inject({ method: 'POST', url: `/admin/accounts/${personId}/enabled`, headers: h(boss), payload: { enabled: true } })
    expect(kc.state.users.get(kcId)!.enabled).toBe(true)
    expect((await auditRows('account.disable')).length).toBe(1)
    expect((await auditRows('account.enable')).length).toBe(1)
    const [me] = await (await testDb()).select().from(people).where(eq(people.username, 'boss'))
    kc.state.users.set('sub-boss', { id: 'sub-boss', username: 'boss', groups: new Set() })
    res = await app.inject({ method: 'POST', url: `/admin/accounts/${me!.id}/enabled`, headers: h(boss), payload: { enabled: false } })
    expect(res.statusCode).toBe(403)
  })

  it('sets a temporary password (policy checked, sessions ended) or sends the email; not for a directory account', async () => {
    await boot()
    const { personId, kcId } = await added()
    const url = `/admin/accounts/${personId}/password`
    let res = await app.inject({ method: 'POST', url, headers: h(boss), payload: { method: 'password', password: 'short' } })
    expect(res.json()).toMatchObject({ reason: 'password_policy', rules: ['length'] })
    const next = 'Another-Placeholder-2'
    res = await app.inject({ method: 'POST', url, headers: h(boss), payload: { method: 'password', password: next } })
    expect(res.statusCode).toBe(200)
    expect(kc.state.users.get(kcId)).toMatchObject({ password: next, temporary: true, logouts: 1 })
    res = await app.inject({ method: 'POST', url, headers: h(boss), payload: { method: 'invite' } })
    expect(res.json()).toMatchObject({ reason: 'smtp_off' })
    kc.state.realm.smtpServer = { host: 'smtp.example.org' }
    res = await app.inject({ method: 'POST', url, headers: h(boss), payload: { method: 'invite' } })
    expect(res.statusCode).toBe(200)
    expect(kc.state.users.get(kcId)!.emails).toHaveLength(1)
    // The email signs nobody out (R6): it changes nothing until the person uses it.
    expect(kc.state.users.get(kcId)!.logouts).toBe(1)
    // An account that is off gets no email (Keycloak refuses it): said before asking.
    kc.state.users.get(kcId)!.enabled = false
    res = await app.inject({ method: 'POST', url, headers: h(boss), payload: { method: 'invite' } })
    expect(res.json()).toMatchObject({ reason: 'account_off' })
    kc.state.users.get(kcId)!.enabled = true
    const rows = await (await testDb()).select().from(settingsAudit).where(like(settingsAudit.action, 'account.password%'))
    expect(rows.map((r) => `${r.action}:${r.result}`).sort()).toEqual(['account.password_email:account_off', 'account.password_email:ok', 'account.password_email:smtp_off', 'account.password_reset:ok', 'account.password_reset:password_policy'])
    expect(JSON.stringify(rows)).not.toContain(next)
    // A directory account: its password lives in AD/LDAP.
    kc.state.users.get(kcId)!.federationLink = 'ldap-1'
    res = await app.inject({ method: 'POST', url, headers: h(boss), payload: { method: 'password', password: next } })
    expect(res.json()).toMatchObject({ reason: 'directory_account' })
  })
})

describe('security review of 1.104.0', () => {
  const enable = (personId: string, enabled: boolean, who: Who = boss) =>
    app.inject({ method: 'POST', url: `/admin/accounts/${personId}/enabled`, headers: h(who), payload: { enabled } })
  const password = (personId: string, payload: object, who: Who = boss) =>
    app.inject({ method: 'POST', url: `/admin/accounts/${personId}/password`, headers: h(who), payload })
  async function personNamed(username: string) {
    const [p] = await (await testDb()).select().from(people).where(eq(people.username, username))
    return p!
  }
  async function hrOn() {
    await (await testDb()).insert(departmentSettings).values({ id: 1, staffModule: true }).onConflictDoUpdate({ target: departmentSettings.id, set: { staffModule: true } })
  }

  it('B1: never turns off, or types a password for, another administrator; the email to set one stays', async () => {
    await boot()
    kc.state.realm.smtpServer = { host: 'smtp.example.org' }
    const res = await add({ ...PERSON, username: 'other.admin', email: 'other.admin@example.org' })
    const { personId, keycloakId } = res.json() as { personId: string; keycloakId: string }
    await (await testDb()).update(people).set({ isAdmin: true }).where(eq(people.id, personId))
    expect((await view()).json<AccountsView>().guarded).toEqual({ [personId]: 'admin' })
    let r = await enable(personId, false)
    expect(r.statusCode).toBe(403)
    expect(r.json()).toMatchObject({ reason: 'admin_account' })
    expect(kc.state.users.get(keycloakId)!.enabled).not.toBe(false)
    r = await password(personId, { method: 'password', password: 'Another-Placeholder-2' })
    expect(r.json()).toMatchObject({ reason: 'admin_account' })
    expect(kc.state.users.get(keycloakId)!.password).toBe(TEMP_PW)
    r = await password(personId, { method: 'invite' })
    expect(r.statusCode).toBe(200)
    const rows = await (await testDb()).select().from(settingsAudit).where(like(settingsAudit.action, 'account.%'))
    expect(rows.map((x) => `${x.action}:${x.result}`)).toEqual(expect.arrayContaining(['account.disable:admin_account', 'account.password_reset:admin_account', 'account.password_email:ok']))
  })

  it('B1: a person with HR rights is only for an HR admin (D4)', async () => {
    await boot()
    await hrOn()
    const { personId } = (await add(PERSON)).json() as { personId: string }
    const db = await testDb()
    await db.insert(hrGrants).values({ personId, grant: 'hr_viewer' })
    // Not listed (R5): who holds HR rights is not every administrator's to see; the action refuses it.
    expect((await view()).json<AccountsView>().guarded).toEqual({})
    expect((await enable(personId, false)).json()).toMatchObject({ reason: 'hr_rights' })
    expect((await password(personId, { method: 'password', password: 'Another-Placeholder-2' })).json()).toMatchObject({ reason: 'hr_rights' })
    // An administrator who is an HR admin may.
    const me = await personNamed('boss')
    await db.insert(hrGrants).values({ personId: me.id, grant: 'hr_admin' })
    expect((await view()).json<AccountsView>().guarded).toEqual({})
    expect((await enable(personId, false)).statusCode).toBe(200)
    // Turning on again is never refused.
    await db.delete(hrGrants).where(eq(hrGrants.personId, me.id))
    expect((await enable(personId, true)).statusCode).toBe(200)
  })

  it('M1, R3: never makes an administrator; a pre-granted username is never added here, with or without a record', async () => {
    await boot()
    let r = await add({ ...PERSON, username: 'future.admin', email: null })
    expect(r.json()).toMatchObject({ reason: 'pregrant_pending' })
    expect(userNamed('future.admin')).toBeUndefined()
    // R3: without the Yoda record too, the typing administrator would know the first password of a future admin.
    r = await add({ ...PERSON, username: 'future.admin', email: null, personRecord: false })
    expect(r.statusCode).toBe(422)
    expect(r.json()).toMatchObject({ reason: 'pregrant_pending' })
    expect(userNamed('future.admin')).toBeUndefined()
    expect(await (await testDb()).select().from(people).where(eq(people.username, 'future.admin'))).toEqual([])
    const { personId } = (await add(PERSON)).json() as { personId: string }
    expect((await personNamed('014281')).isAdmin).toBe(false)
    const [row] = (await auditRows('account.create')).filter((x) => x.result === 'ok' && (x.newValue as { personId?: string }).personId === personId)
    expect(row!.newValue).toMatchObject({ isAdmin: false })
  })

  it('M2: an account turned off is refused by Yoda too, its Reporter grants revoked and feed links removed', async () => {
    await boot()
    const { personId, keycloakId } = (await add(PERSON)).json() as { personId: string; keycloakId: string }
    const token = await signToken({ sub: keycloakId, preferred_username: '014281', name: 'สมศรี ใจดี', groups: ['/yoda-staff'], auth_time: Math.floor(Date.now() / 1000) })
    expect((await app.inject({ url: '/me', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(200)
    const db = await testDb()
    const later = new Date(Date.now() + 86_400_000)
    await db.insert(extensionGrants).values({ personId, extensionId: 'placeholder-extension', browserLabel: 'Chrome', idleExpiresAt: later, absoluteExpiresAt: later })
    await db.insert(calendarFeeds).values({ personId, scope: 'me', tokenHash: 'placeholder-hash' })
    expect((await enable(personId, false)).statusCode).toBe(200)
    // A token issued before is refused for the minutes it has left.
    const refused = await app.inject({ url: '/me', headers: { authorization: `Bearer ${token}` } })
    expect(refused.statusCode).toBe(401)
    // R10: with its reason, so the portal says so instead of signing in again.
    expect(refused.json()).toEqual({ error: 'unauthorized', reason: 'account_disabled' })
    const [g] = await db.select().from(extensionGrants).where(eq(extensionGrants.personId, personId))
    expect(g).toMatchObject({ revokeReason: 'account_disabled' })
    expect(g!.revokedAt).not.toBeNull()
    expect(await db.select().from(calendarFeeds).where(eq(calendarFeeds.personId, personId))).toEqual([])
    expect((await personNamed('014281')).accountDisabledAt).not.toBeNull()
    const [row] = (await auditRows('account.disable')).filter((x) => x.result === 'ok')
    expect(row!.newValue).toMatchObject({ grantsRevoked: 1, feedsRemoved: 1 })
    // Keycloak's console turning it on again is not enough: the page shows it off in Yoda only (R2), and turning it
    // on clears both.
    kc.state.users.get(keycloakId)!.enabled = true
    clearAccountStates()
    expect((await view()).json<AccountsView>().accounts[keycloakId]).toEqual({ enabled: false, directory: false, partial: true })
    expect((await enable(personId, true)).statusCode).toBe(200)
    expect((await app.inject({ url: '/me', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(200)
    // Turning on when Keycloak refuses: nothing changes, the account stays on (and Yoda's flag clear).
    expect((await enable(personId, false)).statusCode).toBe(200)
    kc.setDown(true)
    expect((await enable(personId, true)).statusCode).toBe(422)
    expect((await personNamed('014281')).accountDisabledAt).not.toBeNull()
  })

  it('L1: adds nobody while a directory is set up but turned off', async () => {
    await boot()
    kc.state.components.set('ldap-1', { id: 'ldap-1', name: 'hospital-ad', providerId: 'ldap', providerType: 'org.keycloak.storage.UserStorageProvider', parentId: 'realm-0000-placeholder', config: { enabled: ['false'], editMode: ['READ_ONLY'], syncRegistrations: ['false'] } })
    expect((await view()).json<AccountsView>()).toMatchObject({ canCreate: false, blocked: 'directory_off' })
    const r = await add(PERSON)
    expect(r.statusCode).toBe(409)
    expect(r.json()).toMatchObject({ reason: 'directory_off' })
    expect(userNamed('014281')).toBeUndefined()
  })

  it('L3: a username never reads as an email', async () => {
    await boot()
    expect((await add({ ...PERSON, username: 'alice@hospital.org' })).statusCode).toBe(400)
  })

  it('L6: refusals after the administrator check are audited too', async () => {
    await boot()
    const stale = await signIn('boss', { authAgoS: 3600 })
    expect((await add(PERSON, stale)).statusCode).toBe(401)
    expect((await add({ ...PERSON, password: 'short' })).statusCode).toBe(422)
    const results = (await auditRows('account.create')).map((x) => x.result)
    expect(results).toEqual(expect.arrayContaining(['reauth_required', 'password_policy']))
    expect(JSON.stringify(await auditRows('account.create'))).not.toContain('short')
  })

  it('L7: the page reads an account from Keycloak once within the cache time', async () => {
    await boot()
    const { keycloakId } = (await add(PERSON)).json() as { keycloakId: string }
    kc.state.users.get(keycloakId)!.enabled = false
    clearAccountStates()
    expect((await view()).json<AccountsView>().accounts[keycloakId]).toEqual({ enabled: false, directory: false })
    // Changed behind Yoda's back: the cached state stands until it runs out (a change made here clears it at once).
    kc.state.users.get(keycloakId)!.enabled = true
    expect((await view()).json<AccountsView>().accounts[keycloakId]).toEqual({ enabled: false, directory: false })
  })

  it('L8: an address is verified only when the invite went there', async () => {
    await boot()
    await add(PERSON)
    expect(userNamed('014281')!.emailVerified).toBe(false)
    kc.state.realm.smtpServer = { host: 'smtp.example.org' }
    await add({ ...PERSON, username: 'invited.one', email: 'invited@example.org', method: 'invite', password: undefined })
    expect(userNamed('invited.one')!.emailVerified).toBe(true)
  })
})

describe('security re-review of 1.104.0', () => {
  const enable = (personId: string, enabled: boolean, who: Who = boss) =>
    app.inject({ method: 'POST', url: `/admin/accounts/${personId}/enabled`, headers: h(who), payload: { enabled } })
  const password = (personId: string, payload: object, who: Who = boss) =>
    app.inject({ method: 'POST', url: `/admin/accounts/${personId}/password`, headers: h(who), payload })
  async function personNamed(username: string) {
    const [p] = await (await testDb()).select().from(people).where(eq(people.username, username))
    return p!
  }

  it('R2: turning off commits Yoda first; if Keycloak fails it is off in Yoda only, and turning off again finishes it', async () => {
    await boot()
    const { personId, keycloakId } = (await add(PERSON)).json() as { personId: string; keycloakId: string }
    const db = await testDb()
    const later = new Date(Date.now() + 86_400_000)
    await db.insert(extensionGrants).values({ personId, extensionId: 'placeholder-extension', browserLabel: 'Chrome', idleExpiresAt: later, absoluteExpiresAt: later })
    // Keycloak takes no change: Yoda refuses the person anyway, their grant is revoked; the answer says so.
    kc.failOn((method, path) => method === 'PUT' && path.includes('/users/'))
    let r = await enable(personId, false)
    expect(r.statusCode).toBe(502)
    expect(r.json()).toEqual({ error: 'account_failed', reason: 'keycloak_partial' })
    const first = (await personNamed('014281')).accountDisabledAt
    expect(first).not.toBeNull()
    expect(kc.state.users.get(keycloakId)!.enabled).not.toBe(false)
    const [g] = await db.select().from(extensionGrants).where(eq(extensionGrants.personId, personId))
    expect(g!.revokeReason).toBe('account_disabled')
    expect((await view()).json<AccountsView>().accounts[keycloakId]).toEqual({ enabled: false, directory: false, partial: true })
    const [partial] = (await auditRows('account.disable')).filter((x) => x.result === 'keycloak_partial')
    expect(partial!.newValue).toMatchObject({ grantsRevoked: 1 })
    // Again with Keycloak back: finished there, the first time kept.
    kc.failOn(null)
    r = await enable(personId, false)
    expect(r.statusCode).toBe(200)
    expect(kc.state.users.get(keycloakId)!.enabled).toBe(false)
    expect((await personNamed('014281')).accountDisabledAt).toEqual(first)
    expect((await view()).json<AccountsView>().accounts[keycloakId]).toEqual({ enabled: false, directory: false })
  })

  it('R2: a sign-out that fails after the account is off is a warning, not a failure', async () => {
    await boot()
    const { personId, keycloakId } = (await add(PERSON)).json() as { personId: string; keycloakId: string }
    kc.failOn((method, path) => method === 'POST' && path.endsWith('/logout'))
    const r = await enable(personId, false)
    expect(r.statusCode).toBe(200)
    expect(kc.state.users.get(keycloakId)!.enabled).toBe(false)
    expect((await personNamed('014281')).accountDisabledAt).not.toBeNull()
    const [row] = (await auditRows('account.disable')).filter((x) => x.result === 'ok')
    expect(row!.newValue).toMatchObject({ warning: 'logout_failed' })
  })

  it('R4: every account added here and every password typed here is recorded against the administrator', async () => {
    await boot()
    kc.state.realm.smtpServer = { host: 'smtp.example.org' }
    const { personId, keycloakId } = (await add(PERSON)).json() as { personId: string; keycloakId: string }
    const { keycloakId: noRecord } = (await add({ ...PERSON, username: 'no.record', email: null, personRecord: false })).json() as { keycloakId: string }
    expect((await password(personId, { method: 'password', password: 'Another-Placeholder-2' })).statusCode).toBe(200)
    expect((await password(personId, { method: 'invite' })).statusCode).toBe(200)
    const me = await personNamed('boss')
    const rows = await (await testDb()).select().from(accountCredentialSets)
    expect(rows.map((x) => `${x.keycloakSub === keycloakId ? 'p' : x.keycloakSub === noRecord ? 'n' : '?'}:${x.kind}:${x.setBy === me.id}`).sort()).toEqual(['n:created:true', 'p:created:true', 'p:password:true'])
  })

  it('R7: an administrator or HR right holder turned off elsewhere is not turned on from here', async () => {
    await boot()
    const { personId, keycloakId } = (await add({ ...PERSON, username: 'other.admin', email: null })).json() as { personId: string; keycloakId: string }
    await (await testDb()).update(people).set({ isAdmin: true }).where(eq(people.id, personId))
    kc.state.users.get(keycloakId)!.enabled = false
    const r = await enable(personId, true)
    expect(r.statusCode).toBe(403)
    expect(r.json()).toMatchObject({ reason: 'off_elsewhere' })
    expect(kc.state.users.get(keycloakId)!.enabled).toBe(false)
  })

  it('R8: a rate-limit refusal is audited once per window, the rest only logged', async () => {
    await boot()
    for (let i = 0; i < 25; i++) await add({ ...PERSON, username: `bulk${i}x`, email: null, password: 'short' })
    const results = (await auditRows('account.create')).map((x) => x.result)
    expect(results.filter((x) => x === 'rate_limited')).toHaveLength(1)
    expect(results.filter((x) => x === 'password_policy')).toHaveLength(20)
  })

  it('R9: a username a Yoda record already has is refused without a record too', async () => {
    await boot()
    await add(PERSON)
    const r = await add({ ...PERSON, email: null, personRecord: false })
    expect(r.json()).toMatchObject({ reason: 'username_in_yoda' })
  })
})

describe('security re-review 2 of 1.104.0', () => {
  const password = (personId: string, payload: object, who: Who = boss) =>
    app.inject({ method: 'POST', url: `/admin/accounts/${personId}/password`, headers: h(who), payload })

  it('N1: nobody types a password for an HR admin, not even another HR admin; the email stays', async () => {
    await boot()
    kc.state.realm.smtpServer = { host: 'smtp.example.org' }
    const db = await testDb()
    await db.insert(departmentSettings).values({ id: 1, staffModule: true }).onConflictDoUpdate({ target: departmentSettings.id, set: { staffModule: true } })
    const [me] = await db.select().from(people).where(eq(people.username, 'boss'))
    await db.insert(hrGrants).values({ personId: me!.id, grant: 'hr_admin', grantedBy: me!.id })
    const { personId } = (await add(PERSON)).json() as { personId: string }
    await db.insert(hrGrants).values({ personId, grant: 'hr_admin', grantedBy: me!.id })
    const r = await password(personId, { method: 'password', password: 'Another-Placeholder-2' })
    expect(r.statusCode).toBe(403)
    expect(r.json()).toMatchObject({ reason: 'hr_rights' })
    expect((await password(personId, { method: 'invite' })).statusCode).toBe(200)
  })

  it('N4: the cooling row is written before Yoda\'s records, so it stays when they fail and the removal fails too', async () => {
    await boot()
    const db = await testDb()
    const [me] = await db.select().from(people).where(eq(people.username, 'boss'))
    // Yoda's record fails (a trigger refuses this one person row), and Keycloak refuses to remove the new account.
    await db.execute(sql`create or replace function test_refuse_person() returns trigger language plpgsql as $$ begin if new.username = '014281' then raise exception 'refused for the test'; end if; return new; end $$`)
    await db.execute(sql`create trigger test_refuse_person before insert on people for each row execute function test_refuse_person()`)
    try {
      kc.failOn((method) => method === 'DELETE')
      const res = await add(PERSON)
      expect(res.statusCode).toBe(500)
      const u = userNamed('014281')
      expect(u).toBeDefined()
      expect(await db.select().from(people).where(eq(people.username, '014281'))).toEqual([])
      const rows = await db.select().from(accountCredentialSets).where(eq(accountCredentialSets.keycloakSub, u!.id))
      expect(rows).toMatchObject([{ username: '014281', kind: 'created', setBy: me!.id }])
    } finally {
      await db.execute(sql`drop trigger if exists test_refuse_person on people`)
      await db.execute(sql`drop function if exists test_refuse_person()`)
    }
  })
})
