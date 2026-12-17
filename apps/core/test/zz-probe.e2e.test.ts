import { describe, expect, it } from 'vitest'
import type { DirectorySaveBody } from '@yoda/shared'
import { KeycloakAdmin } from '../src/keycloak/admin.js'
import { Directory } from '../src/keycloak/directory.js'
import type { DirectoryState } from '../src/keycloak/directory-state.js'
import { Truststore } from '../src/keycloak/truststore.js'
import type { SettingsStore } from '../src/settings/store.js'

const env = process.env
const on = env.KEYCLOAK_LDAP_E2E === '1'
const admin = on ? new KeycloakAdmin(env.E2E_KC_URL!, env.E2E_KC_SECRET!, { timeoutMs: 30_000 }) : (null as unknown as KeycloakAdmin)
const store = { fromEnv: () => false, apply: async () => ({ changed: [], cleared: [] }) } as unknown as SettingsStore
const st: DirectoryState = { lastSync: async () => null, setLastSync: async () => {}, employeeIdLinks: async () => 0, claimLinksHeld: async () => null, holdClaimLinks: async () => {}, employeeIdSource: async () => null, setEmployeeIdSource: async () => {} }
const dir = new Directory({ admin, store, policy: { lookup: async () => [{ address: '10.99.0.10', family: 4 }] }, truststore: new Truststore(null), staffGroup: () => '/yoda-staff', state: st })
const THAI = 'CN=สมชาย ใจดี,OU=New User,DC=example,DC=org'
const FORM: DirectorySaveBody = { vendor: 'ad', connectionUrl: 'ldap://ldap.test:389', startTls: false, bindDn: THAI, usersDn: 'ou=People,dc=example,dc=org', usernameAttribute: 'uid', searchScope: 'subtree', userFilter: '', changedSyncMinutes: 60, staffGroupDn: '', employeeIdAttribute: '', removeDefaultGroup: false, confirmEmployeeIdChange: true }

describe.skipIf(!on)('probe', { timeout: 600_000 }, () => {
  it('probes', async () => {
    await admin.reconcile({ publicUrl: 'https://portal.example.org', staffGroup: '/yoda-staff' })
    const pw = env.E2E_BIND_PW!
    const out: Record<string, unknown> = {}
    out.conn = await dir.test({ ...FORM, action: 'connection', bindPassword: pw })
    out.bind = await dir.test({ ...FORM, action: 'bind', bindPassword: pw })
    for (const [name, extra] of [['plain', {}], ['staff', { staffGroupDn: 'cn=yoda-staff-ad,ou=Groups,dc=example,dc=org' }], ['emp', { employeeIdAttribute: 'employeeNumber' }]] as const) {
      try { out['save_' + name] = await dir.save({ ...FORM, ...extra, bindPassword: pw }, { personId: null, label: 'p', source: 'ui' }) } catch (e) { out['save_' + name] = String(e) + ' ' + JSON.stringify(e) }
    }
    try { out.save_nopw = await dir.save({ ...FORM }, { personId: null, label: 'p', source: 'ui' }) } catch (e) { out.save_nopw = String(e) }
    out.bind_saved = await dir.test({ ...FORM, action: 'bind' })
    const p = (await dir.providers()).ours
    out.stored_bindDn = p?.config.bindDn
    console.log(JSON.stringify(out, null, 2))
    expect(1).toBe(1)
  })
})
