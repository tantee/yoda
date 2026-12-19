import { describe, expect, it } from 'vitest'
import { Accounts, AccountError } from '../src/keycloak/accounts.js'
import { KeycloakAdmin } from '../src/keycloak/admin.js'

// Admin → People's account work (keycloak/accounts.ts, 1.104.0) against a real Keycloak: the pinned image started by
// ops/keycloak/start.sh in .github/scripts/keycloak-ldap-e2e.sh (local test containers only; generated secrets).
// Skipped anywhere else. Placeholder names and passwords only.

const env = process.env
const on = env.KEYCLOAK_LDAP_E2E === '1'
const admin = on ? new KeycloakAdmin(env.E2E_KC_URL!, env.E2E_KC_SECRET!, { timeoutMs: 30_000 }) : (null as unknown as KeycloakAdmin)
const accounts = on ? new Accounts(admin, () => '/yoda-staff', () => 'https://portal.example.org') : (null as unknown as Accounts)

/** A password grant through a direct-grant client made here; null when Keycloak refuses (with its error). */
async function signIn(username: string, password: string): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`${env.E2E_KC_URL}/realms/yoda/protocol/openid-connect/token`, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'password', client_id: 'e2e-accounts', username, password, scope: 'openid' }),
  })
  if (res.ok) return { ok: true }
  const b = (await res.json().catch(() => ({}))) as { error_description?: string }
  return { ok: false, error: b.error_description ?? String(res.status) }
}

describe.skipIf(!on)('accounts against a real Keycloak', { timeout: 300_000 }, () => {
  it('adds, refuses, turns off and on, and resets', async () => {
    await admin.reconcile({ publicUrl: 'https://portal.example.org', staffGroup: '/yoda-staff' })
    await admin.request('POST', '/clients', { clientId: 'e2e-accounts', publicClient: true, directAccessGrantsEnabled: true, standardFlowEnabled: false }, { allow: [409] })
    const realm = await accounts.realm()
    // The policy core applied once (keycloak/admin.ts): the rules the page shows.
    expect(realm.passwordPolicy.map((r) => r.kind)).toEqual(['length', 'maxLength', 'notUsername', 'notEmail'])
    expect(realm.smtp).toBe(false)
    expect(realm.username.min).toBeGreaterThanOrEqual(3)

    const name = `e2e${Date.now().toString(36)}`
    const pw = 'Temporary-Placeholder-1'
    // A password Keycloak refuses (shorter than the realm's 12): refused with the rule, and no account left behind.
    await expect(accounts.create({ username: name, firstName: 'ทดสอบ', lastName: 'ระบบ', email: null, access: 'staff', method: 'password', password: 'short' }, realm)).rejects.toMatchObject({ code: 'password_policy', extra: { rules: ['length'] } })
    expect((await admin.request<unknown[]>('GET', `/users?username=${name}&exact=true`)).data).toEqual([])
    // An invite without Keycloak's email: refused before anything is made.
    await expect(accounts.create({ username: name, firstName: 'ทดสอบ', lastName: '', email: `${name}@example.org`, access: 'staff', method: 'invite' }, realm)).rejects.toBeInstanceOf(AccountError)

    // A requester with a temporary password: out of the default staff group; the first sign-in asks for a new password.
    const id = await accounts.create({ username: name, firstName: 'ทดสอบ', lastName: 'ระบบ', email: `${name}@example.org`, access: 'requester', method: 'password', password: pw }, realm)
    const groups = (await admin.request<{ path: string }[]>('GET', `/users/${id}/groups`)).data!.map((g) => g.path)
    expect(groups).not.toContain('/yoda-staff')
    const user = await accounts.user(id)
    expect(user).toMatchObject({ username: name, firstName: 'ทดสอบ', lastName: 'ระบบ', email: `${name}@example.org`, enabled: true })
    // A typed password proves nothing about the address (security review L8); the temporary password's action is set.
    expect(user.emailVerified).toBe(false)
    expect(user.requiredActions).toContain('UPDATE_PASSWORD')
    const first = await signIn(name, pw)
    expect(first.ok).toBe(false)
    expect(first.error).toMatch(/not fully set up/i)
    // The same username again: taken; the same email for another username: taken.
    await expect(accounts.create({ username: name, firstName: 'x', lastName: '', email: null, access: 'staff', method: 'password', password: pw }, realm)).rejects.toMatchObject({ code: 'username_taken' })
    await expect(accounts.create({ username: `${name}b`, firstName: 'x', lastName: '', email: `${name}@example.org`, access: 'staff', method: 'password', password: pw }, realm)).rejects.toMatchObject({ code: 'email_taken' })

    // Off and on again: the names and email survive the round trip of the whole representation.
    await accounts.setEnabled(id, false)
    await accounts.logout(id)
    expect(await accounts.user(id)).toMatchObject({ enabled: false, firstName: 'ทดสอบ', email: `${name}@example.org` })
    expect((await signIn(name, pw)).ok).toBe(false)
    await accounts.setEnabled(id, true)
    expect((await accounts.user(id)).enabled).toBe(true)
    // The write leaves the required actions alone (L2): the temporary password still has to be changed.
    expect((await accounts.user(id)).requiredActions).toContain('UPDATE_PASSWORD')

    // A new temporary password (refused by the policy first), then the sessions end.
    await expect(accounts.setPassword(id, name)).rejects.toMatchObject({ code: 'password_policy' })
    await accounts.setPassword(id, 'Another-Placeholder-2')
    await accounts.logout(id)
    expect((await signIn(name, 'Another-Placeholder-2')).error).toMatch(/not fully set up/i)
    // The password email without SMTP: refused (Keycloak cannot send it).
    await expect(accounts.sendPasswordEmail(id)).rejects.toBeInstanceOf(AccountError)

    // A staff member is in the staff group.
    const staffId = await accounts.create({ username: `${name}s`, firstName: 'ทดสอบ', lastName: '', email: null, access: 'staff', method: 'password', password: pw }, realm)
    expect((await admin.request<{ path: string }[]>('GET', `/users/${staffId}/groups`)).data!.map((g) => g.path)).toContain('/yoda-staff')
    await accounts.remove(staffId)
    await accounts.remove(id)
  })
})
