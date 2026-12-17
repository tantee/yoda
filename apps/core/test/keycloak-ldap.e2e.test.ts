import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { DirectorySaveBody, DirectorySyncResult } from '@yoda/shared'
import { KeycloakAdmin } from '../src/keycloak/admin.js'
import { Directory, DN_CHECK_MAPPER, PROVIDER_NAME } from '../src/keycloak/directory.js'
import type { DirectoryState, EmployeeIdSource } from '../src/keycloak/directory-state.js'
import { Truststore } from '../src/keycloak/truststore.js'
import type { SettingActor, SettingsStore } from '../src/settings/store.js'

// The built-in Keycloak's directory against a real Keycloak (the pinned image, started by ops/keycloak/start.sh) and a
// throwaway OpenLDAP: run by .github/scripts/keycloak-ldap-e2e.sh, which starts both and sets the E2E_* values
// (generated passwords, local containers only). Skipped anywhere else.

const env = process.env
const on = env.KEYCLOAK_LDAP_E2E === '1'
const BIND_DN = 'cn=yoda-bind,ou=Services,dc=example,dc=org'
const actor: SettingActor = { personId: null, label: 'e2e', source: 'ui' }

// The staff group setting, as the store would keep it (no database here).
let staffGroup = '/yoda-staff'
const store = {
  fromEnv: () => false,
  apply: async (changes: { key: string; value: unknown }[]) => {
    for (const c of changes) if (c.key === 'oidc.staffGroup') staffGroup = String(c.value)
    return { changed: [], cleared: [] }
  },
} as unknown as SettingsStore

const admin = on ? new KeycloakAdmin(env.E2E_KC_URL!, env.E2E_KC_SECRET!, { timeoutMs: 30_000 }) : (null as unknown as KeycloakAdmin)
const truststore = new Truststore(env.E2E_TRUST_DIR ?? null)
// ldap.test lives on the containers' network only; core's outbound check sees it as a private address, as a hospital's
// directory would be. The connection itself is Keycloak's.
// What core keeps in its database (directory-state.ts), in memory here.
const held: { change: unknown[] } = { change: [] }
let lastSync: DirectorySyncResult | null = null
let source: EmployeeIdSource | null = null
const memoryState: DirectoryState = {
  lastSync: async () => lastSync,
  setLastSync: async (v) => {
    lastSync = v
  },
  employeeIdLinks: async () => 0,
  claimLinksHeld: async () => null,
  holdClaimLinks: async (c, _actor, _why, s) => {
    held.change.push(c)
    if (s !== undefined) source = s
  },
  employeeIdSource: async () => source,
  setEmployeeIdSource: async (v) => {
    source = v
  },
}
const dir = new Directory({
  admin,
  store,
  policy: { lookup: async (h) => (h === 'ldap.test' || h === 'ad.test' || h === 'nohost.test' ? [{ address: '10.99.0.10', family: 4 }] : Promise.reject(new Error('ENOTFOUND'))) },
  truststore,
  staffGroup: () => staffGroup,
  state: memoryState,
})

const FORM: DirectorySaveBody = {
  vendor: 'other',
  connectionUrl: 'ldap://ldap.test:389',
  startTls: false,
  bindDn: BIND_DN,
  usersDn: 'ou=People,dc=example,dc=org',
  usernameAttribute: 'uid',
  searchScope: 'one',
  userFilter: '',
  importOnSignIn: true,
  changedSyncMinutes: 0,
  staffGroupDn: '',
  employeeIdAttribute: '',
  removeDefaultGroup: false,
  confirmEmployeeIdChange: true,
}

async function token(username: string, password: string): Promise<Record<string, unknown> | null> {
  const res = await fetch(`${env.E2E_KC_URL}/realms/yoda/protocol/openid-connect/token`, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'password', client_id: 'e2e-direct', username, password, scope: 'openid' }),
  })
  if (!res.ok) return null
  const t = ((await res.json()) as { access_token: string }).access_token
  return JSON.parse(Buffer.from(t.split('.')[1]!, 'base64url').toString('utf8')) as Record<string, unknown>
}

/** The users Keycloak holds (imported ones included); the LDAP provider adds none of its own to the count. */
const userCount = async () => (await admin.request<number>('GET', '/users/count')).data!

async function waitFor(check: () => Promise<boolean>, what: string, seconds = 240): Promise<void> {
  const until = Date.now() + seconds * 1000
  while (Date.now() < until) {
    if (await check().catch(() => false)) return
    await new Promise((r) => setTimeout(r, 2000))
  }
  throw new Error(`timed out: ${what}`)
}

describe.skipIf(!on)('the directory against a real Keycloak and OpenLDAP', { timeout: 600_000 }, () => {
  it('runs end to end', async () => {
    // The realm as core keeps it (the employee_id profile attribute, the portal client), and a direct-grant client
    // for this test's sign-ins with the groups and employee_id claims.
    await admin.reconcile({ publicUrl: 'https://portal.example.org', staffGroup: '/yoda-staff' })
    await admin.request('POST', '/clients', {
      clientId: 'e2e-direct',
      publicClient: true,
      directAccessGrantsEnabled: true,
      standardFlowEnabled: false,
      protocolMappers: [
        { name: 'groups', protocol: 'openid-connect', protocolMapper: 'oidc-group-membership-mapper', config: { 'claim.name': 'groups', 'full.path': 'true', 'access.token.claim': 'true' } },
        { name: 'employee_id', protocol: 'openid-connect', protocolMapper: 'oidc-usermodel-attribute-mapper', config: { 'user.attribute': 'employee_id', 'claim.name': 'employee_id', 'access.token.claim': 'true', 'jsonType.label': 'String' } },
      ],
    })

    // Tests and their errors, as Keycloak reports them.
    const t = (o: Partial<DirectorySaveBody> & { action: 'connection' | 'bind'; bindPassword?: string }) => dir.test({ ...FORM, ...o })
    expect(await t({ action: 'connection' })).toMatchObject({ ok: true })
    expect(await t({ action: 'bind', bindPassword: env.E2E_BIND_PW! })).toMatchObject({ ok: true })
    expect(await t({ action: 'bind', bindPassword: 'wrong-placeholder' })).toMatchObject({ ok: false, code: 'bind_failed' })
    // Keycloak's testConnection does not bind with the password: a wrong one still passes it (1.90.2).
    expect(await t({ action: 'connection', bindPassword: 'wrong-placeholder' })).toMatchObject({ ok: true })
    // A UPN (AD's form) goes to the directory as typed; OpenLDAP refuses its form (error 34), shown as a wrong bind.
    expect(await t({ action: 'bind', bindPassword: env.E2E_BIND_PW!, bindDn: 'yoda-bind@example.org' })).toMatchObject({ ok: false, code: 'bind_failed' })
    expect(await t({ action: 'connection', connectionUrl: 'ldap://nohost.test:389' })).toMatchObject({ ok: false, code: 'host_unknown' })
    expect(await t({ action: 'connection', connectionUrl: 'ldap://ldap.test:1389' })).toMatchObject({ ok: false, code: 'connect_failed' })
    expect(await t({ action: 'connection', connectionUrl: 'ldaps://ldap.test:636' })).toMatchObject({ ok: false, code: 'tls_untrusted' })
    expect(await t({ action: 'bind', bindPassword: env.E2E_BIND_PW!, startTls: true })).toMatchObject({ ok: false, code: 'tls_untrusted' })
    expect(await t({ action: 'connection', connectionUrl: 'ldap://keycloak:389' })).toMatchObject({ ok: false, code: 'blocked_address' })
    expect(await t({ action: 'connection', connectionUrl: 'ldap://KEYCLOAK.:9000' })).toMatchObject({ ok: false, code: 'blocked_address' })

    // Save with a users DN that is not there: saved, with the warning; the check leaves nothing behind.
    const bad = await dir.save({ ...FORM, bindPassword: env.E2E_BIND_PW!, usersDn: 'ou=Nobody,dc=example,dc=org' }, actor)
    expect(bad.warnings).toEqual(['cleartext_bind', 'users_dn_not_found'])
    let view = await dir.view()
    expect(view.provider).toMatchObject({ usersDn: 'ou=Nobody,dc=example,dc=org', bindPasswordSet: true, enabled: true })
    const comps = (await admin.request<{ name: string; providerId: string; config: Record<string, string[]> }[]>('GET', '/components?type=org.keycloak.storage.UserStorageProvider')).data!
    expect(comps.map((c) => c.name)).toEqual([PROVIDER_NAME])
    expect(comps[0]!.config.editMode).toEqual(['READ_ONLY'])
    expect(comps[0]!.config.connectionTrace).toEqual(['false'])
    expect(comps[0]!.config.bindCredential).toEqual(['**********'])
    // Test sign-in with the box empty: Keycloak's saved password, through the provider's id (1.90.2); a typed wrong
    // one is tried as typed; another bind DN needs the password again.
    expect(await t({ action: 'bind' })).toMatchObject({ ok: true })
    expect(await t({ action: 'bind', bindPassword: 'wrong-placeholder' })).toMatchObject({ ok: false, code: 'bind_failed' })
    expect(await t({ action: 'bind', bindDn: 'cn=someone,ou=Services,dc=example,dc=org' })).toMatchObject({ ok: false, code: 'bind_password_required' })

    // Fixed, with employee ID and staff by group, the old default group removed. Turning the employee ID on needs
    // the admin's confirmation, and holds automatic links for an HR admin.
    await expect(dir.save({ ...FORM, employeeIdAttribute: 'employeeNumber', confirmEmployeeIdChange: false }, actor)).rejects.toThrow(/employee_id_confirm/)
    const good = await dir.save({ ...FORM, staffGroupDn: 'cn=yoda-staff-ad,ou=Groups,dc=example,dc=org', employeeIdAttribute: 'employeeNumber', removeDefaultGroup: true }, actor)
    expect(good.warnings).toEqual(['cleartext_bind', 'claim_links_held'])
    expect(held.change).toEqual([{ from: '', to: 'employeeNumber', host: 'ldap://ldap.test:389', links: 0 }])
    expect(staffGroup).toBe('/yoda-staff-ad')
    const imported = (await admin.request<{ id: string }>('GET', '/group-by-path/yoda-staff-ad')).data!
    expect((await admin.request<{ attributes?: Record<string, string[]> }>('GET', `/groups/${imported.id}`)).data!.attributes).toMatchObject({
      'yoda.directory.group': ['cn=yoda-staff-ad,ou=Groups,dc=example,dc=org'],
    })
    view = await dir.view()
    expect(view.provider).toMatchObject({ staffGroupPath: '/yoda-staff-ad', employeeIdAttribute: 'employeeNumber', importOnSignIn: true, changedSyncMinutes: 0 })
    expect(view.defaultGroups).toEqual([])
    const mappers = (await admin.request<{ name: string }[]>('GET', `/components?parent=${view.provider!.id}`)).data!
    expect(mappers.map((m) => m.name)).not.toContain(DN_CHECK_MAPPER)

    // Import at first sign-in only (1.91.1, the default): no periodic sync in Keycloak, and nothing above (two
    // saves, the users DN check, the staff group's read-back, the employee ID mapper) imported anyone; nor does
    // turning it off and on, or reading it back.
    const provider = (await dir.providers()).ours!
    expect(provider.config).toMatchObject({ fullSyncPeriod: ['-1'], changedSyncPeriod: ['-1'] })
    expect(await userCount()).toBe(0)
    await dir.off('disable', actor)
    await dir.off('enable', actor)
    await dir.view()
    expect(await userCount()).toBe(0)
    // People sign in with the username attribute's value (uid here; sAMAccountName such as 014281 for AD), never with
    // a DN: neither the bind DN (the service account) nor their own DN signs in.
    expect(await token(BIND_DN, env.E2E_BIND_PW!)).toBeNull()
    expect(await token('uid=alice,ou=People,dc=example,dc=org', env.E2E_USER_PW!)).toBeNull()
    expect(await userCount()).toBe(0)
    // Alice's first sign-in imports her, and only her: staff by the AD group and her employee ID without any sync.
    const first = await token('alice', env.E2E_USER_PW!)
    expect(first).toMatchObject({ preferred_username: 'alice', employee_id: 'E1001' })
    expect(first!.groups).toContain('/yoda-staff-ad')
    expect(await userCount()).toBe(1)

    // Sync all users (the admin's button imports everyone the users DN matches): bob, alice is there already.
    expect(await dir.sync('full')).toMatchObject({ ok: true, added: 1, failed: 0 })
    const ldif = 'dn: uid=carol,ou=People,dc=example,dc=org\nobjectClass: inetOrgPerson\nuid: carol\ncn: Carol Example\nsn: Example\nemployeeNumber: E1003\n'
    execFileSync('docker', ['exec', '-i', env.E2E_LDAP_CONTAINER!, 'ldapadd', '-x', '-H', 'ldap://localhost', '-D', 'cn=admin,dc=example,dc=org', '-w', env.E2E_ROOT_PW!], { input: ldif, stdio: ['pipe', 'ignore', 'inherit'] })
    // Changed-users sync looks at modifyTimestamp after the last sync (one-second resolution).
    await new Promise((r) => setTimeout(r, 1500))
    expect(await dir.sync('changed')).toMatchObject({ ok: true, kind: 'changed', added: 1 })
    expect((await dir.view()).lastSync).toMatchObject({ kind: 'changed', added: 1 })

    // A directory user signs in with the directory's password: staff by the AD group, the employee ID claim.
    const alice = await token('alice', env.E2E_USER_PW!)
    expect(alice).toMatchObject({ preferred_username: 'alice', employee_id: 'E1001' })
    expect(alice!.groups).toContain('/yoda-staff-ad')
    const bob = await token('bob', env.E2E_USER_PW!)
    expect(bob).toMatchObject({ employee_id: 'E1002' })
    expect(bob!.groups ?? []).not.toContain('/yoda-staff-ad')
    expect(await token('alice', 'wrong-placeholder')).toBeNull()

    // The internal CA: uploaded, Keycloak asked to restart (start.sh watches the request), then ldaps:// works.
    const certs = truststore.replace(readFileSync(env.E2E_CA_PEM!, 'utf8'))
    expect(certs[0]).toMatchObject({ subject: 'CN=Yoda e2e Directory CA', ca: true })
    expect(truststore.view().restart).toBe('needed')
    const restarts = () => Number(execFileSync('docker', ['inspect', '-f', '{{.RestartCount}}', env.E2E_KC_CONTAINER!]).toString().trim())
    const before = restarts()
    // The request must be newer than the container's start (whole seconds).
    await new Promise((r) => setTimeout(r, 1100))
    truststore.requestRestart()
    expect(truststore.view().restart).toBe('requested')
    await waitFor(async () => restarts() > before, 'the keycloak container restarted')
    await waitFor(async () => (await fetch(`${env.E2E_KC_URL}/realms/yoda`)).ok, 'Keycloak answers again')
    expect(await t({ action: 'connection', connectionUrl: 'ldaps://ldap.test:636' })).toMatchObject({ ok: true })
    expect(truststore.view().restart).toBe('none')
    expect(await t({ action: 'bind', bindPassword: env.E2E_BIND_PW!, startTls: true })).toMatchObject({ ok: true })
    // Moving to ldaps:// needs the password again (8.6), then works.
    await expect(dir.save({ ...FORM, connectionUrl: 'ldaps://ldap.test:636', staffGroupDn: 'cn=yoda-staff-ad,ou=Groups,dc=example,dc=org', employeeIdAttribute: 'employeeNumber' }, actor)).rejects.toThrow(/bind_password_required/)
    const tls = await dir.save({ ...FORM, connectionUrl: 'ldaps://ldap.test:636', bindPassword: env.E2E_BIND_PW!, staffGroupDn: 'cn=yoda-staff-ad,ou=Groups,dc=example,dc=org', employeeIdAttribute: 'employeeNumber' }, actor)
    // A new server with the employee ID on is a change of its source too: held again.
    expect(tls.warnings).toEqual(['claim_links_held'])
    expect(held.change).toHaveLength(2)
    expect(await token('alice', env.E2E_USER_PW!)).toMatchObject({ employee_id: 'E1001' })

    // Off: disabled, nobody from the directory signs in; on again; removed with its users.
    await dir.off('disable', actor)
    expect(await token('alice', env.E2E_USER_PW!)).toBeNull()
    await dir.off('enable', actor)
    expect(await token('alice', env.E2E_USER_PW!)).not.toBeNull()
    const off = await dir.off('remove_users', actor)
    expect(off.warnings).toEqual(['staff_group_reset'])
    expect(staffGroup).toBe('/yoda-staff')
    expect((await dir.view()).provider).toBeNull()
    expect(await userCount()).toBe(0)
    expect((await admin.request<unknown[]>('GET', '/users?username=alice&exact=true')).data).toEqual([])

    // Why import at first sign-in only is the default: with it off, Keycloak's periodic changed-users sync (every
    // minute here) imports everyone the users DN matches on its first run, though nobody signed in.
    await dir.save({ ...FORM, bindPassword: env.E2E_BIND_PW!, importOnSignIn: false, changedSyncMinutes: 1 }, actor)
    expect((await dir.providers()).ours!.config).toMatchObject({ fullSyncPeriod: ['-1'], changedSyncPeriod: ['60'] })
    expect(await userCount()).toBe(0)
    await waitFor(async () => (await userCount()) >= 3, 'the periodic changed-users sync imported alice, bob and carol', 180)
    // Turned back on: both periods off again.
    await dir.save({ ...FORM }, actor)
    expect((await dir.providers()).ours!.config).toMatchObject({ fullSyncPeriod: ['-1'], changedSyncPeriod: ['-1'] })
    expect((await dir.view()).provider).toMatchObject({ importOnSignIn: true })
    await dir.off('remove_users', actor)

    // AD's bind names (1.90.2), through ad.test (bind-proxy.mjs, which binds them as AD does): a UPN and DOMAIN\name,
    // for a service account and for a person whose CN is a Thai name with a space (sign-in name 014281); and that
    // Thai CN as a DN. Each passes Test sign-in and fails it with a wrong password; then saved, synced, signed in with.
    const AD = { ...FORM, connectionUrl: 'ldap://ad.test:389' }
    const pw = env.E2E_BIND_PW!
    const THAI_DN = 'cn=สมชาย ใจดี,ou=New User,dc=example,dc=org'
    for (const bindDn of ['yoda-bind@example.org', 'EXAMPLE\\yoda-bind', '014281@example.org', 'EXAMPLE\\014281', THAI_DN]) {
      expect(await dir.test({ ...AD, bindDn, action: 'connection' }), bindDn).toMatchObject({ ok: true })
      expect(await dir.test({ ...AD, bindDn, action: 'bind', bindPassword: pw }), bindDn).toMatchObject({ ok: true })
      expect(await dir.test({ ...AD, bindDn, action: 'bind', bindPassword: 'wrong-placeholder' }), bindDn).toMatchObject({ ok: false, code: 'bind_failed' })
    }
    await dir.save({ ...AD, bindDn: '014281@example.org', bindPassword: pw }, actor)
    expect(await dir.test({ ...AD, bindDn: '014281@example.org', action: 'bind' })).toMatchObject({ ok: true })
    expect(await dir.sync('full')).toMatchObject({ ok: true, failed: 0 })
    expect(await token('alice', env.E2E_USER_PW!)).toMatchObject({ preferred_username: 'alice' })
    await dir.save({ ...AD, bindDn: 'EXAMPLE\\014281', bindPassword: pw }, actor)
    expect(await dir.sync('changed')).toMatchObject({ ok: true })
    await dir.save({ ...AD, bindDn: THAI_DN, bindPassword: pw }, actor)
    // A resave that keeps the saved password, as the card's Save does with the box empty.
    await dir.save({ ...AD, bindDn: THAI_DN, importOnSignIn: false, changedSyncMinutes: 30 }, actor)
    expect((await dir.view()).provider).toMatchObject({ bindDn: THAI_DN, importOnSignIn: false, changedSyncMinutes: 30, bindPasswordSet: true })
    expect(await dir.sync('full')).toMatchObject({ ok: true, failed: 0 })
    expect(await token('bob', env.E2E_USER_PW!)).toMatchObject({ preferred_username: 'bob' })
    await dir.off('remove_users', actor)
  })
})
