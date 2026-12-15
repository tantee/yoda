import type { DirectoryView } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import DirectoryLdap from '../app/components/settings/DirectoryLdap.vue'
import { directoryBody, directoryCodeKey, directoryDirty, directoryFailure, directoryForm, directoryIssue, switchVendor } from '../app/utils/directory'
import en from '../i18n/locales/en.json'
import th from '../i18n/locales/th.json'
import { render } from './support/render'

// System settings → Sign-in → Directory (AD/LDAP): the form helpers and the card's states. Placeholder values only.

const CA = { available: true, certs: [], restart: 'none' as const, changedAt: null, requestedAt: null, command: 'docker compose restart keycloak' }
const EMPTY: DirectoryView = { available: true, reachable: true, error: null, provider: null, otherProviders: [], lastSync: null, staffGroup: '/yoda-staff', staffGroupLocked: false, defaultGroups: ['/yoda-staff'], ca: CA }
const SET: DirectoryView = {
  ...EMPTY,
  provider: {
    id: 'p1', enabled: true, bindPasswordSet: true, staffGroupPath: '/Yoda Staff', keycloakSyncAt: '2026-12-15T02:00:00Z',
    vendor: 'ad', connectionUrl: 'ldaps://dc01.example.org:636', startTls: false, bindDn: 'CN=yoda-bind,OU=Services,DC=example,DC=org',
    usersDn: 'OU=Staff,DC=example,DC=org', usernameAttribute: 'sAMAccountName', searchScope: 'subtree', userFilter: '', changedSyncMinutes: 60,
    staffGroupDn: 'CN=Yoda Staff,OU=Groups,DC=example,DC=org', employeeIdAttribute: 'employeeID',
  },
  staffGroup: '/Yoda Staff',
  lastSync: { at: '2026-12-15T02:00:00Z', kind: 'full', ok: true, added: 412, updated: 3, removed: 0, failed: 0, code: null },
  ca: { ...CA, certs: [{ subject: 'CN=Example Root CA', issuer: 'CN=Example Root CA', validFrom: '2026-01-01T00:00:00Z', validTo: '2036-01-01T00:00:00Z', fingerprint256: 'AA:BB', ca: true }], restart: 'needed', changedAt: '2026-12-15T02:00:00Z' },
}

describe('directory form helpers', () => {
  it('a new form starts with AD defaults and needs every connection value and the password', () => {
    const f = directoryForm(null)
    expect(f).toMatchObject({ vendor: 'ad', usernameAttribute: 'sAMAccountName', searchScope: 'subtree', changedSyncMinutes: 60 })
    expect(directoryIssue(f, null)).toBe('settings.directory.issue.url')
    Object.assign(f, { connectionUrl: 'ldaps://dc01.example.org:636', bindDn: 'CN=b,DC=x', usersDn: 'OU=S,DC=x' })
    expect(directoryIssue(f, null)).toBe('settings.directory.issue.password')
    f.bindPassword = 'placeholder'
    expect(directoryIssue(f, null)).toBeNull()
    expect(directoryDirty(f, null)).toBe(true)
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
    const codes = ['host_unknown', 'connect_failed', 'tls_untrusted', 'bind_failed', 'users_dn_not_found', 'staff_group_not_found', 'blocked_address', 'bind_password_required', 'ca_not_ca', 'rate_limited']
    for (const c of codes) {
      const key = directoryCodeKey(c).split('.').pop()!
      expect(key).toBe(c)
      expect((th.settings.directory.code as Record<string, string>)[c], c).toBeTruthy()
      expect((en.settings.directory.code as Record<string, string>)[c], c).toBeTruthy()
    }
    expect(directoryCodeKey('weird')).toBe('settings.directory.code.failed')
    expect(directoryFailure({ data: { error: 'reauth_required' } })).toEqual({ reauth: true, code: 'reauth' })
    expect(directoryFailure({ data: { error: 'directory_failed', reason: 'bind_failed' } })).toEqual({ reauth: false, code: 'bind_failed' })
  })
})

describe('DirectoryLdap card', () => {
  it('with an organisation\'s own Keycloak: only the note', async () => {
    const html = await render(DirectoryLdap, { initial: { ...EMPTY, available: false } })
    expect(html).toContain('settings.directory.ownKeycloak')
    expect(html).not.toContain('directory-url')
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

  it('Keycloak not answering: says so, no form', async () => {
    const html = await render(DirectoryLdap, { initial: { ...EMPTY, reachable: false, error: 'unreachable' } })
    expect(html).toContain('data-testid="directory-unreachable"')
    expect(html).not.toContain('directory-url')
  })
})
