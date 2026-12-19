import { describe, expect, it } from 'vitest'
import { failedPasswordRules, parsePasswordPolicy } from '@yoda/shared'
import { accountFailure, consoleReach, generatePassword, recentSignIn, usernameProblem } from '../app/utils/accounts'

// Admin → People → เพิ่มบุคลากร (1.103.0): the page's helpers.

describe('accounts helpers', () => {
  it('asks for re-authentication a little before core would', () => {
    const now = 1_800_000_000_000
    expect(recentSignIn(now / 1000 - 60, now)).toBe(true)
    expect(recentSignIn(now / 1000 - 9.5 * 60, now)).toBe(false)
    expect(recentSignIn(undefined, now)).toBe(false)
  })

  it('checks a username as Yoda and the realm do', () => {
    expect(usernameProblem('014281', { min: 3, max: 64 })).toBeNull()
    expect(usernameProblem('Somsri.J', { min: 3, max: 64 })).toBeNull()
    expect(usernameProblem('alice@hospital.org', { min: 3, max: 64 })).toBe('people.account.error.username_invalid')
    expect(usernameProblem('', null)).toBe('people.account.error.username_required')
    expect(usernameProblem('a b', null)).toBe('people.account.error.username_invalid')
    expect(usernameProblem('.dot', null)).toBe('people.account.error.username_invalid')
    expect(usernameProblem('abcd', { min: 6, max: 20 })).toBe('people.account.error.username_length')
  })

  it('generates a password that meets the policy', () => {
    const rules = parsePasswordPolicy('length(20) and digits(3) and upperCase(2) and lowerCase(2) and specialChars(2) and notUsername')
    for (let i = 0; i < 20; i++) {
      const pw = generatePassword(rules)
      expect(pw).toHaveLength(20)
      expect(failedPasswordRules(rules, pw, { username: 'x' })).toEqual([])
    }
    expect(generatePassword([])).toHaveLength(16)
  })

  it('turns an API refusal into a message key', () => {
    expect(accountFailure({ status: 401, data: { error: 'reauth_required' } })).toMatchObject({ reauth: true })
    expect(accountFailure({ status: 422, data: { error: 'account_failed', reason: 'password_policy', rules: ['length'] } })).toMatchObject({ key: 'people.account.error.password_policy', rules: ['length'] })
    expect(accountFailure({ status: 422, data: { error: 'account_failed', reason: 'something_new' } }).key).toBe('people.account.error.keycloak_failed')
    expect(accountFailure({ status: 409, data: { error: 'invalid_state', reason: 'directory_writes' } }).key).toBe('people.account.error.directory_writes')
    expect(accountFailure({ status: 429, data: { error: 'rate_limited', retryAfter: 120 } })).toMatchObject({ key: 'people.account.error.rateLimited', retryAfter: 120 })
    expect(accountFailure({ status: 400, data: { error: 'validation', issues: [{ path: ['email'], message: 'email_required' }] } }).key).toBe('people.account.error.email_required')
    expect(accountFailure({ status: 403, data: { error: 'forbidden', reason: 'self' } }).key).toBe('people.account.error.self')
    // Security review of 1.103.0: guarded accounts, pre-grants, Yoda rows with the username, a directory turned off.
    expect(accountFailure({ status: 403, data: { error: 'forbidden', reason: 'admin_account' } }).key).toBe('people.account.error.admin_account')
    expect(accountFailure({ status: 403, data: { error: 'forbidden', reason: 'hr_rights' } }).key).toBe('people.account.error.hr_rights')
    // 1.103.0 re-review R7, R2.
    expect(accountFailure({ status: 403, data: { error: 'forbidden', reason: 'off_elsewhere' } }).key).toBe('people.account.error.off_elsewhere')
    expect(accountFailure({ status: 502, data: { error: 'account_failed', reason: 'keycloak_partial' } }).key).toBe('people.account.error.keycloak_partial')
    expect(accountFailure({ status: 422, data: { error: 'account_failed', reason: 'pregrant_pending' } }).key).toBe('people.account.error.pregrant_pending')
    expect(accountFailure({ status: 422, data: { error: 'account_failed', reason: 'username_in_yoda' } }).key).toBe('people.account.error.username_in_yoda')
    expect(accountFailure({ status: 409, data: { error: 'invalid_state', reason: 'directory_off' } }).key).toBe('people.account.error.directory_off')
  })

  it('tells whether the admin console answers from here (same origin only)', async () => {
    const origin = 'https://portal.example.org'
    const url = `${origin}/auth/admin/master/console/`
    const asked: string[] = []
    const answer = (status: number, type: ResponseType = 'basic') => (async (u: string) => {
      asked.push(u)
      return { status, type, ok: status >= 200 && status < 300 } as Response
    }) as unknown as typeof fetch
    expect(await consoleReach(url, origin, answer(403))).toBe('blocked')
    expect(asked[0]).toBe(`${origin}/auth/admin/`)
    expect(await consoleReach(url, origin, answer(0, 'opaqueredirect'))).toBe('reachable')
    expect(await consoleReach(url, origin, answer(500))).toBe('unknown')
    expect(await consoleReach('https://kc.example.org/admin/master/console/', origin, answer(403))).toBe('unknown')
    expect(await consoleReach(null, origin, answer(403))).toBe('unknown')
  })
})
