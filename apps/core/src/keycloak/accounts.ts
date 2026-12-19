import { parsePasswordPolicy, passwordRuleOfKeycloak, type AccountAccess, type AccountFailure, type AccountMethod, type AccountState, type PasswordRule, type PasswordRuleKind } from '@yoda/shared'
import { KeycloakError, PORTAL_CLIENT_ID, type KeycloakAdmin } from './admin.js'

/**
 * People's accounts in the built-in Keycloak, for Admin → People (1.104.0; docs/operations.md, section 4c): what the
 * realm allows (password policy, email, directory), adding a person, turning an account off or on, a temporary
 * password or the email to set one. Through core's `yoda-core` service account in the `yoda` realm only, never the
 * master realm (keycloak/admin.ts).
 *
 * A password passes through here once, to Keycloak, as temporary; it is never kept, logged or put in an error.
 */

const STORAGE_TYPE = 'org.keycloak.storage.UserStorageProvider'
/** The invite and password emails are good for 3 days. */
export const EMAIL_LIFESPAN_S = 3 * 24 * 3600
/** Yoda's own username bounds (USERNAME_RE), inside the realm's. */
const USERNAME_MIN = 3
const USERNAME_MAX = 64

/** A refusal the admin can act on (routes/accounts.ts answers 422 `account_failed` with it). */
export class AccountError extends Error {
  constructor(
    readonly code: AccountFailure,
    readonly extra: { rules?: PasswordRuleKind[]; detail?: string } = {},
  ) {
    super(`account: ${code}`)
    this.name = 'AccountError'
  }
}

type UserRep = {
  id: string
  username: string
  enabled?: boolean
  email?: string
  firstName?: string
  lastName?: string
  federationLink?: string
  [k: string]: unknown
}
type Component = { id: string; name: string; providerId: string; config?: Record<string, string[]> }
type ErrorBody = { errorMessage?: unknown; error?: unknown; error_description?: unknown; field?: unknown; params?: unknown } | null

const textOf = (b: ErrorBody): string => [b?.error, b?.errorMessage, b?.error_description].filter((x): x is string => typeof x === 'string').join(' ')
const first = (c: Component, key: string) => c.config?.[key]?.[0]

export type RealmAccounts = {
  smtp: boolean
  passwordPolicy: PasswordRule[]
  username: { min: number; max: number }
  /** User-storage providers (AD/LDAP) in the realm, and whether one writes new users to the directory. */
  directory: { name: string; enabled: boolean; writesNew: boolean }[]
}

export type NewAccount = {
  username: string
  firstName: string
  lastName: string
  email: string | null
  access: AccountAccess
  method: AccountMethod
  password?: string
  /** The employee ID, as Keycloak's `employee_id` attribute (only with an HR record, routes/accounts.ts). */
  employeeId?: string | null
}

/** How long an account's state read for the People page is used again (per core). */
export const STATE_TTL_MS = 30_000
const STATE_CACHE_MAX = 20_000
/** Keycloak id → its state (null: on and local) and when it was read. */
const stateCache = new Map<string, { state: AccountState | null; at: number }>()
/** For tests: forget every cached state. */
export function clearAccountStates(): void {
  stateCache.clear()
}

/** One change of an account at a time in this core (turn off or on, a password): no read-then-write race between two. */
const locks = new Map<string, Promise<unknown>>()
export async function withAccountLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const before = locks.get(id) ?? Promise.resolve()
  const run = before.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  locks.set(id, tail)
  try {
    return await run
  } finally {
    if (locks.get(id) === tail) locks.delete(id)
  }
}

export class Accounts {
  constructor(
    private readonly kc: KeycloakAdmin,
    /** The staff group in effect (config, after env). */
    private readonly staffGroup: () => string,
    /** The portal's public URL (where the email's link returns). */
    private readonly publicUrl: () => string,
  ) {}

  /** What the realm allows: email, its password policy and username length, and its directories. */
  async realm(): Promise<RealmAccounts> {
    const [realm, profile, providers] = await Promise.all([
      this.kc.request<{ passwordPolicy?: string; smtpServer?: Record<string, string> }>('GET', ''),
      this.kc.request<{ attributes?: { name: string; validations?: { length?: { min?: unknown; max?: unknown } } }[] }>('GET', '/users/profile'),
      this.kc.request<Component[]>('GET', `/components?type=${encodeURIComponent(STORAGE_TYPE)}`),
    ])
    const len = profile.data?.attributes?.find((a) => a.name === 'username')?.validations?.length
    const num = (v: unknown, d: number) => (typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : d)
    return {
      smtp: !!realm.data?.smtpServer?.host,
      passwordPolicy: parsePasswordPolicy(realm.data?.passwordPolicy),
      username: { min: Math.max(USERNAME_MIN, num(len?.min, USERNAME_MIN)), max: Math.min(USERNAME_MAX, num(len?.max, USERNAME_MAX)) },
      directory: (providers.data ?? []).map((c) => ({
        name: c.name,
        enabled: first(c, 'enabled') !== 'false',
        // A WRITABLE directory with "sync registrations" puts every new user into AD/LDAP: not Yoda's to do.
        writesNew: first(c, 'editMode') === 'WRITABLE' && first(c, 'syncRegistrations') === 'true',
      })),
    }
  }

  /**
   * The accounts of these Keycloak ids that are off or come from the directory (others: on and local). One read per
   * id, eight at a time: listing the realm's users would make an LDAP provider search (and import) the directory.
   */
  async states(ids: readonly string[], now = Date.now()): Promise<Record<string, AccountState>> {
    const out: Record<string, AccountState> = {}
    // Read again only what this core has not read in the last STATE_TTL_MS (security review L7: every page view read
    // every person's account, and a directory account makes Keycloak ask AD/LDAP). A change made here clears its entry.
    const queue = [...new Set(ids)].filter((id) => {
      const hit = stateCache.get(id)
      if (!hit || now - hit.at >= STATE_TTL_MS) return true
      if (hit.state) out[id] = hit.state
      return false
    })
    const worker = async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
        const r = await this.kc.request<UserRep>('GET', `/users/${encodeURIComponent(id)}`, undefined, { allow: [404] })
        const u = r.status === 404 ? null : r.data
        const state = u && (u.enabled === false || u.federationLink) ? { enabled: u.enabled !== false, directory: !!u.federationLink } : null
        stateCache.set(id, { state, at: now })
        if (state) out[id] = state
      }
    }
    await Promise.all(Array.from({ length: Math.min(8, queue.length) }, worker))
    if (stateCache.size > STATE_CACHE_MAX) stateCache.clear()
    return out
  }

  async user(id: string): Promise<UserRep> {
    const r = await this.kc.request<UserRep>('GET', `/users/${encodeURIComponent(id)}`, undefined, { allow: [404] })
    if (r.status === 404 || !r.data?.id) throw new KeycloakError('not_found', 'user')
    return r.data
  }

  /**
   * A new local account: the person's names and email, the staff group (or out of it, for a requester: Keycloak's
   * default group puts everyone in), and a temporary password or the email to set one. Anything after the user is
   * made that fails removes it again, so a retry starts clean. Returns the Keycloak id (the token's `sub`).
   */
  async create(a: NewAccount, realm: RealmAccounts): Promise<string> {
    if (a.method === 'invite' && !realm.smtp) throw new AccountError('smtp_off')
    if (a.method === 'invite' && !a.email) throw new AccountError('no_email')
    const group = await this.kc.ensureGroup(this.staffGroup())
    const rep = {
      username: a.username,
      enabled: true,
      firstName: a.firstName,
      ...(a.lastName ? { lastName: a.lastName } : {}),
      // Verified only when the invite goes there (using its link proves the address). A typed password proves nothing
      // about the address, and a verified one could later link someone else's identity by email (security review L8).
      ...(a.email ? { email: a.email, emailVerified: a.method === 'invite' } : {}),
      ...(a.employeeId ? { attributes: { employee_id: [a.employeeId] } } : {}),
      requiredActions: [],
    }
    const res = await this.kc.request<ErrorBody>('POST', '/users', rep, { allow: [400, 409] })
    if (res.status === 409) throw new AccountError(/email/i.test(textOf(res.data)) ? 'email_taken' : 'username_taken')
    if (res.status === 400) throw refusalOf(res.data)
    let id = (res.location ?? '').split('/').pop() ?? ''
    if (!id) {
      const list = await this.kc.request<UserRep[]>('GET', `/users?username=${encodeURIComponent(a.username)}&exact=true`)
      id = list.data?.find((u) => u.username === a.username)?.id ?? ''
    }
    if (!id) throw new KeycloakError('invalid_response')
    try {
      if (a.access === 'staff') await this.kc.request('PUT', `/users/${id}/groups/${group.id}`)
      else await this.kc.request('DELETE', `/users/${id}/groups/${group.id}`, undefined, { allow: [404] })
      if (a.method === 'password') await this.setPassword(id, a.password ?? '')
      else await this.sendPasswordEmail(id).catch((err) => {
        // The invite of a new account: it is removed again (below), so the admin's message says so.
        throw err instanceof AccountError && err.code === 'email_failed' ? new AccountError('invite_failed', err.extra) : err
      })
    } catch (err) {
      await this.remove(id).catch(() => {})
      throw err
    }
    stateCache.delete(id)
    return id
  }

  /** Removes an account this module just made (a failed add); a missing one is fine. */
  async remove(id: string): Promise<void> {
    stateCache.delete(id)
    await this.kc.request('DELETE', `/users/${encodeURIComponent(id)}`, undefined, { allow: [404] })
  }

  /** A temporary password: the person sets their own at the next sign-in. Not for a directory account. */
  async setPassword(id: string, password: string): Promise<void> {
    const res = await this.kc.request<ErrorBody>('PUT', `/users/${encodeURIComponent(id)}/reset-password`, { type: 'password', value: password, temporary: true }, { allow: [400] })
    if (res.status === 400) {
      const text = textOf(res.data)
      const rule = passwordRuleOfKeycloak(text)
      // Keycloak's text names the rule, never the password (its description, e.g. "minimum length 12").
      const detail = typeof res.data?.error_description === 'string' ? res.data.error_description.slice(0, 300) : undefined
      throw new AccountError('password_policy', { ...(rule ? { rules: [rule] } : {}), ...(detail ? { detail } : {}) })
    }
  }

  /** Keycloak's email with a link to set a new password (UPDATE_PASSWORD), back to the portal afterwards. */
  async sendPasswordEmail(id: string): Promise<void> {
    const q = new URLSearchParams({ client_id: PORTAL_CLIENT_ID, redirect_uri: `${new URL(this.publicUrl()).origin}/`, lifespan: String(EMAIL_LIFESPAN_S) })
    const res = await this.kc.request<ErrorBody>('PUT', `/users/${encodeURIComponent(id)}/execute-actions-email?${q}`, ['UPDATE_PASSWORD'], { allow: [400, 500] })
    if (res.status === 400 || res.status === 500) {
      const text = textOf(res.data)
      const code = /disabled/i.test(text) ? 'account_off' : /email/i.test(text) && /missing|not set|no email/i.test(text) ? 'no_email' : 'email_failed'
      throw new AccountError(code, text ? { detail: text.slice(0, 300) } : {})
    }
  }

  /**
   * Turns the account off or on again. Callers hold `withAccountLock(id)`, so no other change of this account from
   * this core runs between the read and the write. Turning off does not end the sessions: the caller calls `logout`
   * after, so a failed logout is told apart from a failed PUT (re-review R2).
   */
  async setEnabled(id: string, enabled: boolean): Promise<UserRep> {
    const cur = await this.user(id)
    stateCache.delete(id)
    if (cur.enabled !== enabled) {
      // The whole representation back (a partial one may clear what the user profile holds), changed in `enabled`,
      // without `requiredActions`: Keycloak keeps them when the field is absent, so an UPDATE_PASSWORD set meanwhile
      // (another reset, or Keycloak's own flow) is never written back away (security review L2).
      const { requiredActions: _kept, ...rest } = cur
      await this.kc.request('PUT', `/users/${encodeURIComponent(id)}`, { ...rest, enabled })
    }
    return { ...cur, enabled }
  }

  /** Ends the account's Keycloak sessions (its refresh tokens stop working; an access token runs out in minutes). */
  async logout(id: string): Promise<void> {
    await this.kc.request('POST', `/users/${encodeURIComponent(id)}/logout`, undefined, { allow: [404] })
  }
}

/** Keycloak's 400 on a new user, as the field it refused. */
function refusalOf(b: ErrorBody): AccountError {
  const text = textOf(b)
  const field = typeof b?.field === 'string' ? b.field : ''
  if (field === 'email' || /email/i.test(text)) return new AccountError('email_invalid', { detail: text.slice(0, 300) })
  if (field === 'username' || /username/i.test(text)) return new AccountError('username_invalid', { detail: text.slice(0, 300) })
  return new AccountError('keycloak_failed', { detail: text.slice(0, 300) })
}
