// @vitest-environment happy-dom
import type { DirectoryView } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import DirectoryLdap from '../app/components/settings/DirectoryLdap.vue'
import { bindDnSuggestions, directoryFailure, directoryFieldKey } from '../app/utils/directory'
import { apiCalls, setApiResponder } from './support/imports'

// System settings → Sign-in → Directory (AD/LDAP), Save and the bind DN as the card sends them (1.90.2). Before 1.90.2
// Save was bound as `@click="save"`, so the click event arrived as the confirmation flag: core refused the body
// (confirmEmployeeIdChange: invalid_type, a 400 the card showed as "Keycloak could not do it") and the employee-ID
// confirmation was skipped. Placeholder values only.

const CA = { available: true, certs: [], restart: 'none' as const, changedAt: null, requestedAt: null, command: 'docker compose restart keycloak' }
const EMPTY: DirectoryView = { available: true, reachable: true, error: null, provider: null, otherProviders: [], lastSync: null, staffGroup: '/yoda-staff', staffGroupLocked: false, defaultGroups: ['/yoda-staff'], ca: CA, employeeIdLinks: 0, claimLinksHeldSince: null }
const SET: DirectoryView = {
  ...EMPTY,
  provider: {
    id: 'p1', enabled: true, bindPasswordSet: true, staffGroupPath: null, keycloakSyncAt: null,
    vendor: 'ad', connectionUrl: 'ldaps://dc01.example.org:636', startTls: false, bindDn: 'CN=สมชาย ใจดี,OU=New User,DC=example,DC=org',
    usersDn: 'OU=Staff,DC=example,DC=org', usernameAttribute: 'sAMAccountName', searchScope: 'subtree', userFilter: '', importOnSignIn: true, changedSyncMinutes: 0,
    staffGroupDn: '', employeeIdAttribute: '',
  },
}

const mountIt = (initial: DirectoryView) =>
  mount(DirectoryLdap as never, {
    props: { initial },
    global: { plugins: [createVuetify({ components, directives })], stubs: { ConfirmDialog: true, SettingsCopyField: true } },
    attachTo: document.body,
  })

async function fill(w: ReturnType<typeof mountIt>, values: Record<string, string>) {
  for (const [id, v] of Object.entries(values)) await w.get(`[data-testid="${id}"] input`).setValue(v)
}
const puts = () => apiCalls.filter((c) => (c.opts as { method?: string } | undefined)?.method === 'PUT')
const lastBody = () => (puts().at(-1)!.opts as { body: Record<string, unknown> }).body

afterEach(() => {
  apiCalls.length = 0
  setApiResponder(null)
  document.body.innerHTML = ''
})

describe('Save sends a boolean confirmation, and asks for it only when the employee-ID source changes', () => {
  it('a first save without the employee ID: saved at once, the flag false', async () => {
    setApiResponder((url) => (url === '/admin/keycloak/directory' ? { view: SET, warnings: [] } : undefined))
    const w = mountIt(EMPTY)
    await fill(w, { 'directory-url': 'ldaps://dc01.example.org:636', 'directory-bind-dn': '014281@example.org', 'directory-bind-password': 'placeholder', 'directory-users-dn': 'OU=Staff,DC=example,DC=org' })
    await w.get('[data-testid="directory-save"]').trigger('click')
    await flushPromises()
    expect(puts()).toHaveLength(1)
    expect(lastBody().confirmEmployeeIdChange).toBe(false)
    expect(lastBody().bindDn).toBe('014281@example.org')
  })

  it('a first save with the employee ID: the confirmation first, then the flag true', async () => {
    setApiResponder((url) => (url === '/admin/keycloak/directory' ? { view: SET, warnings: [] } : undefined))
    const w = mountIt(EMPTY)
    await fill(w, { 'directory-url': 'ldaps://dc01.example.org:636', 'directory-bind-dn': 'EXAMPLE\\014281', 'directory-bind-password': 'placeholder', 'directory-users-dn': 'OU=Staff,DC=example,DC=org' })
    await w.get('[data-testid="directory-employee-toggle"] input').setValue(true)
    await w.get('[data-testid="directory-save"]').trigger('click')
    await flushPromises()
    expect(puts()).toHaveLength(0)
    const dialog = w.findComponent({ name: 'ConfirmDialog' })
    expect(dialog.props('modelValue')).toBe(true)
    dialog.vm.$emit('confirm')
    await flushPromises()
    expect(puts()).toHaveLength(1)
    expect(lastBody()).toMatchObject({ confirmEmployeeIdChange: true, employeeIdAttribute: 'employeeID', bindDn: 'EXAMPLE\\014281' })
  })

  it('a resave with the box empty and no employee-ID change: no confirmation, the flag false, no password', async () => {
    setApiResponder((url) => (url === '/admin/keycloak/directory' ? { view: SET, warnings: [] } : undefined))
    const w = mountIt(SET)
    await fill(w, { 'directory-filter': '(objectClass=user)' })
    await w.get('[data-testid="directory-save"]').trigger('click')
    await flushPromises()
    expect(puts()).toHaveLength(1)
    expect(lastBody().confirmEmployeeIdChange).toBe(false)
    expect(lastBody()).not.toHaveProperty('bindPassword')
  })

  it('core refusing a value names the field, not Keycloak', async () => {
    setApiResponder((url) => {
      if (url === '/admin/keycloak/directory') throw Object.assign(new Error('400'), { data: { error: 'validation', issues: [{ path: ['usersDn'], code: 'custom' }] } })
      return undefined
    })
    const w = mountIt(SET)
    await fill(w, { 'directory-filter': '(objectClass=user)' })
    await w.get('[data-testid="directory-save"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="directory-notice"]').text()).toBe('settings.directory.code.invalid_field(minutes=1,field=settings.directory.usersDn,detail=)')
  })
})

describe('import at first sign-in only (1.91.1)', () => {
  it('a first save sends it on; turned off, the period appears and is sent', async () => {
    setApiResponder((url) => (url === '/admin/keycloak/directory' ? { view: SET, warnings: [] } : undefined))
    const w = mountIt(EMPTY)
    await fill(w, { 'directory-url': 'ldaps://dc01.example.org:636', 'directory-bind-dn': '014281@example.org', 'directory-bind-password': 'placeholder', 'directory-users-dn': 'OU=Staff,DC=example,DC=org' })
    expect(w.find('[data-testid="directory-sync-period"]').exists()).toBe(false)
    await w.get('[data-testid="directory-save"]').trigger('click')
    await flushPromises()
    expect(lastBody()).toMatchObject({ importOnSignIn: true })
    await w.get('[data-testid="directory-import-on-signin"] input').setValue(false)
    expect(w.find('[data-testid="directory-sync-period"]').exists()).toBe(true)
    expect(w.find('[data-testid="directory-auto-sync-warn"]').exists()).toBe(true)
    await w.get('[data-testid="directory-save"]').trigger('click')
    await flushPromises()
    expect(lastBody()).toMatchObject({ importOnSignIn: false, changedSyncMinutes: 60 })
  })
})

describe('the bind DN as a bare sign-in name', () => {
  it('offers the UPN and DOMAIN\\name from the users DN; a click fills it; Test sign-in does not send the bare name', async () => {
    const w = mountIt(EMPTY)
    await fill(w, { 'directory-url': 'ldaps://dc01.example.org:636', 'directory-users-dn': 'OU=Staff,DC=rama,DC=example,DC=org', 'directory-bind-dn': '014281' })
    const hint = w.get('[data-testid="directory-bind-dn-bare"]')
    expect(hint.text()).toContain('upn=014281@rama.example.org')
    expect(hint.text()).toContain('downLevel=RAMA\\014281')
    await w.get('[data-testid="directory-test-bind"]').trigger('click')
    await flushPromises()
    expect(apiCalls.filter((c) => c.url === '/admin/keycloak/directory/test')).toHaveLength(0)
    expect(w.get('[data-testid="directory-notice"]').text()).toContain('settings.directory.bindDnBare')
    await w.get('[data-testid="directory-bind-dn-use-downlevel"]').trigger('click')
    expect((w.get('[data-testid="directory-bind-dn"] input').element as HTMLInputElement).value).toBe('RAMA\\014281')
    expect(w.find('[data-testid="directory-bind-dn-bare"]').exists()).toBe(false)
  })

  it('suggestions only for a bare name', () => {
    expect(bindDnSuggestions({ bindDn: '014281', usersDn: 'OU=New User,DC=hosp,DC=example,DC=th' })).toEqual({ upn: '014281@hosp.example.th', downLevel: 'HOSP\\014281' })
    for (const bindDn of ['', 'CN=x,DC=y', '014281@hosp.example.th', 'HOSP\\014281']) expect(bindDnSuggestions({ bindDn, usersDn: 'DC=hosp,DC=th' }), bindDn).toBeNull()
  })

  it('failures: a validation 400 by field, Keycloak refusing with its reason', () => {
    expect(directoryFailure({ data: { error: 'validation', issues: [{ path: ['confirmEmployeeIdChange'] }] } })).toEqual({ reauth: false, code: 'invalid_field', field: 'confirmEmployeeIdChange' })
    expect(directoryFailure({ data: { error: 'directory_failed', reason: 'keycloak_http_400', detail: 'Could not create component' } })).toEqual({ reauth: false, code: 'keycloak_refused', detail: 'Could not create component' })
    expect(directoryFieldKey('bindDn')).toBe('settings.directory.bindDn')
    expect(directoryFieldKey('connectionUrl')).toBe('settings.directory.url')
  })
})
