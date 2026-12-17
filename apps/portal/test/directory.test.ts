import type { DirectoryView } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import DirectoryLdap from '../app/components/settings/DirectoryLdap.vue'
import { directoryBody, directoryCodeKey, directoryDirty, directoryFailure, directoryForm, directoryIssue, employeeIdSourceChange, isCleartext, switchVendor } from '../app/utils/directory'
import en from '../i18n/locales/en.json'
import th from '../i18n/locales/th.json'
import { render } from './support/render'

// System settings → Sign-in → Directory (AD/LDAP): the form helpers and the card's states. Placeholder values only.

const CA = { available: true, certs: [], restart: 'none' as const, changedAt: null, requestedAt: null, command: 'docker compose restart keycloak' }
const EMPTY: DirectoryView = { available: true, reachable: true, error: null, provider: null, otherProviders: [], lastSync: null, staffGroup: '/yoda-staff', staffGroupLocked: false, defaultGroups: ['/yoda-staff'], ca: CA, employeeIdLinks: 0, claimLinksHeldSince: null }
const SET: DirectoryView = {
  ...EMPTY,
  provider: {
    id: 'p1', enabled: true, bindPasswordSet: true, staffGroupPath: '/Yoda Staff', keycloakSyncAt: '2026-12-15T02:00:00Z',
    vendor: 'ad', connectionUrl: 'ldaps://dc01.example.org:636', startTls: false, bindDn: 'CN=yoda-bind,OU=Services,DC=example,DC=org',
    usersDn: 'OU=Staff,DC=example,DC=org', usernameAttribute: 'sAMAccountName', searchScope: 'subtree', userFilter: '', importOnSignIn: true, changedSyncMinutes: 0,
    staffGroupDn: 'CN=Yoda Staff,OU=Groups,DC=example,DC=org', employeeIdAttribute: 'employeeID',
  },
  staffGroup: '/Yoda Staff',
  lastSync: { at: '2026-12-15T02:00:00Z', kind: 'full', ok: true, added: 412, updated: 3, removed: 0, failed: 0, code: null },
  ca: { ...CA, certs: [{ subject: 'CN=Example Root CA', issuer: 'CN=Example Root CA', validFrom: '2026-01-01T00:00:00Z', validTo: '2036-01-01T00:00:00Z', fingerprint256: 'AA:BB', ca: true }], restart: 'needed', changedAt: '2026-12-15T02:00:00Z' },
}

describe('directory form helpers', () => {
  it('a new form starts with AD defaults and needs every connection value and the password', () => {
    const f = directoryForm(null)
    // Import at first sign-in only, on for a new connection (1.91.1); the period is only offered when it is off.
    expect(f).toMatchObject({ vendor: 'ad', usernameAttribute: 'sAMAccountName', searchScope: 'subtree', importOnSignIn: true, changedSyncMinutes: 60 })
    expect(directoryIssue(f, null)).toBe('settings.directory.issue.url')
    Object.assign(f, { connectionUrl: 'ldaps://dc01.example.org:636', bindDn: 'CN=b,DC=x', usersDn: 'OU=S,DC=x' })
    expect(directoryIssue(f, null)).toBe('settings.directory.issue.password')
    f.bindPassword = 'placeholder'
    expect(directoryIssue(f, null)).toBeNull()
    expect(directoryDirty(f, null)).toBe(true)
  })

  it('the bind DN: a full DN (a Thai CN too), an AD UPN or DOMAIN\\name; a bare sign-in name is none (1.90.2)', () => {
    const f = Object.assign(directoryForm(null), { connectionUrl: 'ldaps://dc01.example.org:636', usersDn: 'OU=S,DC=x', bindPassword: 'placeholder' })
    for (const dn of ['CN=yoda-bind,OU=Service Accounts,DC=example,DC=org', 'CN=สมชาย ใจดี,OU=New User,DC=example,DC=org', 'yoda-bind@example.org', ' yoda-bind@ad.example.org ', 'EXAMPLE\\014281']) {
      f.bindDn = dn
      expect(directoryIssue(f, null), dn).toBeNull()
    }
    for (const dn of ['yoda-bind', '014281', 'yoda-bind@example', 'EXAMPLE\\']) {
      f.bindDn = dn
      expect(directoryIssue(f, null), dn).toBe('settings.directory.issue.bindDn')
    }
  })

  it('the wrong-bind message says what to check: the password, a full DN or a UPN, not a bare username (1.90.2)', () => {
    // The @ of a UPN is vue-i18n's literal {'@'}, never a bare @ (a linked message): it renders as yoda-bind@example.org.
    const UPN = "yoda-bind{'@'}example.org"
    const failed = th.settings.directory.code.bind_failed
    expect(failed).toContain('52e')
    expect(failed).toContain('CN=yoda-bind,OU=Service Accounts,DC=example,DC=org')
    expect(failed).toContain(UPN)
    expect(failed).toContain('ชื่อผู้ใช้เปล่า')
    expect(en.settings.directory.code.bind_failed).toContain(UPN)
    expect(th.settings.directory.bindDnHelp).toContain(UPN)
    for (const m of [failed, en.settings.directory.code.bind_failed, th.settings.directory.bindDnHelp, en.settings.directory.bindDnHelp, th.settings.directory.issue.bindDn]) {
      expect(m.replaceAll("{'@'}", '')).not.toContain('@')
    }
    // Test connection's success says the password was not checked.
    expect(th.settings.directory.testOk.connection).toContain('ทดสอบเข้าระบบ')
  })

  it('switching to other LDAP brings uid along unless the admin typed another attribute', () => {
    const f = directoryForm(null)
    switchVendor(f, 'other')
    expect(f.usernameAttribute).toBe('uid')
    f.usernameAttribute = 'mail'
    switchVendor(f, 'ad')
    expect(f.usernameAttribute).toBe('mail')
  })

  it('reads the saved provider back; an untouched form is clean and keeps the password out of the body', () => {
    const f = directoryForm(SET)
    expect(directoryDirty(f, SET)).toBe(false)
    expect(directoryIssue(f, SET)).toBeNull()
    expect(directoryBody(f)).not.toHaveProperty('bindPassword')
    f.bindPassword = 'new-placeholder'
    expect(directoryBody(f).bindPassword).toBe('new-placeholder')
    f.startTls = true
    expect(directoryBody(f).startTls).toBe(false)
  })

  it('every code has a message in Thai and English; unknown codes get the generic one', () => {
    const codes = [
      'host_unknown', 'connect_failed', 'tls_untrusted', 'bind_failed', 'users_dn_not_found', 'staff_group_not_found', 'blocked_address', 'bind_password_required', 'ca_not_ca', 'rate_limited',
      'staff_group_exists', 'staff_group_mismatch', 'staff_group_invalid', 'cleartext_bind', 'claim_links_held', 'employee_id_confirm', 'restart_not_needed', 'restart_cooldown', 'restart_busy',
    ]
    for (const c of codes) {
      const key = directoryCodeKey(c).split('.').pop()!
      expect(key).toBe(c)
      expect((th.settings.directory.code as Record<string, string>)[c], c).toBeTruthy()
      expect((en.settings.directory.code as Record<string, string>)[c], c).toBeTruthy()
    }
    expect(directoryCodeKey('weird')).toBe('settings.directory.code.failed')
    expect(directoryFailure({ data: { error: 'reauth_required' } })).toEqual({ reauth: true, code: 'reauth' })
    expect(directoryFailure({ data: { error: 'directory_failed', reason: 'bind_failed' } })).toEqual({ reauth: false, code: 'bind_failed' })
    expect(directoryFailure({ data: { error: 'invalid_state', reason: 'employee_id_confirm', count: 3 } })).toEqual({ reauth: false, code: 'employee_id_confirm', count: 3 })
    expect(directoryFailure({ data: { error: 'invalid_state', reason: 'restart_cooldown', retryAfter: 420 } })).toEqual({ reauth: false, code: 'restart_cooldown', retryAfter: 420 })
  })

  it('a change of the employee-ID source (attribute, or server while it is on) is confirmed; the body says so (M2)', () => {
    const f = directoryForm(SET)
    expect(employeeIdSourceChange(f, SET)).toBe(false)
    expect(directoryBody(f).confirmEmployeeIdChange).toBe(false)
    f.connectionUrl = 'ldaps://DC01.example.org:636/'
    expect(employeeIdSourceChange(f, SET)).toBe(false)
    f.connectionUrl = 'ldaps://dc02.example.org:636'
    expect(employeeIdSourceChange(f, SET)).toBe(true)
    const g = directoryForm(SET)
    g.employeeIdAttribute = 'employeeNumber'
    expect(employeeIdSourceChange(g, SET)).toBe(true)
    g.employeeIdAttribute = ''
    expect(employeeIdSourceChange(g, SET)).toBe(true)
    expect(directoryBody(g, true).confirmEmployeeIdChange).toBe(true)
    // A new connection without the employee ID changes nothing there.
    expect(employeeIdSourceChange(directoryForm(EMPTY), EMPTY)).toBe(false)
  })

  it('ldap:// without StartTLS is cleartext (L5)', () => {
    expect(isCleartext({ connectionUrl: 'ldap://dc01.example.org', startTls: false })).toBe(true)
    expect(isCleartext({ connectionUrl: 'LDAP://dc01.example.org', startTls: true })).toBe(false)
    expect(isCleartext({ connectionUrl: 'ldaps://dc01.example.org', startTls: false })).toBe(false)
  })
})

describe('DirectoryLdap card', () => {
  it('with an organisation\'s own Keycloak: only the note', async () => {
    const html = await render(DirectoryLdap, { initial: { ...EMPTY, available: false } })
    expect(html).toContain('settings.directory.ownKeycloak')
    expect(html).not.toContain('directory-url')
  })

  it('import at first sign-in only (1.91.1): on for a new connection, no period shown; off shows the period and its warning', async () => {
    const fresh = await render(DirectoryLdap, { initial: EMPTY })
    expect(fresh).toContain('data-testid="directory-import-on-signin"')
    expect(fresh).toContain('settings.directory.importOnSignIn')
    expect(fresh).not.toContain('directory-sync-period')
    expect(directoryBody(directoryForm(EMPTY)).importOnSignIn).toBe(true)
    const auto = { ...SET, provider: { ...SET.provider!, importOnSignIn: false, changedSyncMinutes: 240 } }
    const html = await render(DirectoryLdap, { initial: auto })
    expect(html).toContain('data-testid="directory-sync-period"')
    expect(html).toContain('data-testid="directory-auto-sync-warn"')
    expect(directoryForm(auto)).toMatchObject({ importOnSignIn: false, changedSyncMinutes: 240 })
    // Read back from Keycloak: a full sync set in the console reads as automatic, with a period to choose.
    expect(directoryForm({ ...SET, provider: { ...SET.provider!, importOnSignIn: false, changedSyncMinutes: 0 } })).toMatchObject({ importOnSignIn: false, changedSyncMinutes: 60 })
    // The Sync buttons say they import everyone the users DN and filter match.
    expect(await render(DirectoryLdap, { initial: SET })).toContain('data-testid="directory-sync-note"')
  })

  it('the hints say who signs in with what: the username attribute\'s value, never the bind DN (1.91.1)', () => {
    for (const l of [en, th]) {
      const d = l.settings.directory
      expect(d.usernameAttributeHelp).toContain('sAMAccountName')
      expect(d.usernameAttributeHelp).toContain('014281')
      expect(d.usernameAttributeHelp).toContain('bind DN')
      expect(d.bindDnHelp.length).toBeGreaterThan(0)
      expect(d.importOnSignIn.length).toBeGreaterThan(0)
      expect(d.syncNote).toContain('users DN')
    }
  })

  it('nothing set up yet: the form, tests and Save; no sync or turning off', async () => {
    const html = await render(DirectoryLdap, { initial: EMPTY })
    expect(html).toContain('data-testid="directory-url"')
    expect(html).toContain('data-testid="directory-test-connection"')
    expect(html).toContain('data-testid="directory-test-bind"')
    expect(html).toContain('data-testid="directory-save"')
    expect(html).toContain('data-state="none"')
    expect(html).not.toContain('directory-sync-full')
    expect(html).not.toContain('directory-remove"')
  })

  it('connected: the password as set, sync with the last counts, the CA with its fingerprint and the restart', async () => {
    const html = await render(DirectoryLdap, { initial: SET })
    expect(html).toContain('data-state="on"')
    expect(html).toContain('settings.directory.passwordSet')
    expect(html).toContain('data-testid="directory-sync-full"')
    expect(html).toContain('data-testid="directory-last-sync"')
    expect(html).toContain('CN=Example Root CA')
    expect(html).toContain('SHA-256 AA:BB')
    expect(html).toContain('data-testid="directory-restart-needed"')
    expect(html).toContain('docker compose restart keycloak')
    expect(html).toContain('data-testid="directory-disable"')
    expect(html).toContain('data-testid="directory-staff"')
    expect(html).toContain('data-testid="directory-employee"')
  })

  it('cleartext ldap:// warns; employee-ID links held say since when; the attribute must be safe', async () => {
    const html = await render(DirectoryLdap, {
      initial: { ...SET, provider: { ...SET.provider!, connectionUrl: 'ldap://dc01.example.org:389' }, claimLinksHeldSince: '2026-12-15T03:00:00Z' },
    })
    expect(html).toContain('data-testid="directory-cleartext"')
    expect(html).toContain('data-testid="directory-claims-held"')
    expect(html).toContain('settings.directory.employeeIdSafe')
    expect(await render(DirectoryLdap, { initial: SET })).not.toContain('directory-cleartext')
  })

  it('Keycloak not answering: says so, no form', async () => {
    const html = await render(DirectoryLdap, { initial: { ...EMPTY, reachable: false, error: 'unreachable' } })
    expect(html).toContain('data-testid="directory-unreachable"')
    expect(html).not.toContain('directory-url')
  })
})
