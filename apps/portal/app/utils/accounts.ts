import { USERNAME_RE, type AccountsView, type PasswordRule } from '@yoda/shared'

/**
 * Admin → People: accounts in the built-in Keycloak (1.103.0). Helpers the page and its dialogs share: the API's
 * refusal as a message key, the realm's password rules in words, the username check, re-authentication and whether
 * the Keycloak admin console answers from this address.
 */

/** Core's re-authentication window (8.6: `auth_time` within 10 minutes); asked a little early. */
const REAUTH_MS = 9 * 60_000

/** The signed-in token is recent enough for a change (else the re-authentication dialog first). */
export function recentSignIn(authTime: number | null | undefined, now = Date.now()): boolean {
  return typeof authTime === 'number' && now - authTime * 1000 < REAUTH_MS
}

export type AccountFailureInfo = { key: string; reauth: boolean; rules: string[]; detail: string; retryAfter: number | null }

/** An API error of the accounts routes as the message to show (people.account.error.*). */
export function accountFailure(e: unknown): AccountFailureInfo {
  const err = e as { status?: number; statusCode?: number; data?: { error?: string; reason?: string; rules?: string[]; detail?: string; retryAfter?: number; issues?: { path?: (string | number)[]; message?: string }[] } }
  const status = err?.status ?? err?.statusCode
  const d = err?.data ?? {}
  const base = { reauth: false, rules: [] as string[], detail: '', retryAfter: null as number | null }
  if (d.error === 'reauth_required') return { ...base, key: 'people.account.error.reauth', reauth: true }
  if (d.error === 'rate_limited' || status === 429) return { ...base, key: 'people.account.error.rateLimited', retryAfter: d.retryAfter ?? 60 }
  if (d.error === 'account_failed' && d.reason) return { ...base, key: known(d.reason), rules: d.rules ?? [], detail: d.detail ?? '' }
  if (d.error === 'invalid_state' && d.reason) return { ...base, key: known(d.reason) }
  if (d.error === 'forbidden' && (d.reason === 'self' || d.reason === 'admin_account' || d.reason === 'hr_rights' || d.reason === 'off_elsewhere')) return { ...base, key: `people.account.error.${d.reason}` }
  if (d.error === 'validation') {
    const msg = d.issues?.find((i) => i.message && /^[a-z_]+$/.test(i.message))?.message
    return { ...base, key: msg ? known(msg, 'validation') : 'people.account.error.validation' }
  }
  if (status === 404) return { ...base, key: 'people.account.error.notFound' }
  return { ...base, key: 'people.account.error.keycloak_failed' }
}

/** Message keys the page knows for a refusal; anything else is the generic one. */
export const ACCOUNT_ERROR_KEYS = [
  'username_taken',
  'email_taken',
  'username_invalid',
  'email_invalid',
  'password_policy',
  'smtp_off',
  'no_email',
  'directory_account',
  'invite_failed',
  'email_failed',
  'account_off',
  'employee_id_taken',
  'unit_unknown',
  'staff_record_not_allowed',
  'username_in_yoda',
  'pregrant_pending',
  'admin_account',
  'hr_rights',
  'directory_off',
  'off_elsewhere',
  'keycloak_unreachable',
  'keycloak_failed',
  'keycloak_partial',
  'builtin_keycloak_off',
  'directory_writes',
  'password_required',
  'email_required',
  'person_record_required',
  'reauth',
  'rateLimited',
  'self',
  'validation',
  'notFound',
  'username_required',
  'username_length',
] as const

const known = (code: string, fallback = 'keycloak_failed') =>
  `people.account.error.${(ACCOUNT_ERROR_KEYS as readonly string[]).includes(code) ? code : fallback}`

/** A rule in words: its message key and the number it takes. */
/**
 * A random temporary password that meets the rules (16 characters or the policy's length, with upper and lower case,
 * digits and a symbol; letters that are easy to tell apart when read out).
 */
export function generatePassword(rules: readonly PasswordRule[], random: (n: number) => Uint32Array = (n) => crypto.getRandomValues(new Uint32Array(n))): string {
  const num = (k: PasswordRule['kind']) => rules.find((r) => r.kind === k && typeof r.value === 'number')?.value as number | undefined
  const len = Math.min(Math.max(16, num('length') ?? 0, (num('digits') ?? 0) + (num('upperCase') ?? 0) + (num('lowerCase') ?? 0) + (num('specialChars') ?? 0)), num('maxLength') ?? 128)
  const sets = { upper: 'ABCDEFGHJKLMNPQRSTUVWXYZ', lower: 'abcdefghijkmnopqrstuvwxyz', digit: '23456789', special: '-_.!@#%+=' }
  const need: string[] = []
  const pushN = (set: string, n: number) => { for (let i = 0; i < n; i++) need.push(set) }
  pushN(sets.upper, Math.max(2, num('upperCase') ?? 0))
  pushN(sets.lower, Math.max(2, num('lowerCase') ?? 0))
  pushN(sets.digit, Math.max(2, num('digits') ?? 0))
  pushN(sets.special, Math.max(1, num('specialChars') ?? 0))
  const all = sets.upper + sets.lower + sets.digit + sets.special
  while (need.length < len) need.push(all)
  const r = random(need.length * 2)
  const chars = need.map((set, i) => set[r[i]! % set.length]!)
  // Shuffle (Fisher-Yates), so the required kinds are not always first.
  for (let i = chars.length - 1; i > 0; i--) {
    const j = r[need.length + i]! % (i + 1)
    ;[chars[i], chars[j]] = [chars[j]!, chars[i]!]
  }
  return chars.join('')
}

export function accountRuleText(r: PasswordRule): { key: string; n: number | string } {
  return { key: `people.account.rule.${r.kind}`, n: r.value ?? '' }
}

/** The username's problem (a message key), or null when it fits Yoda's rule and the realm's length. */
export function usernameProblem(name: string, bounds: AccountsView['username'] | null | undefined): string | null {
  const v = name.trim().toLowerCase()
  if (!v) return 'people.account.error.username_required'
  if (!USERNAME_RE.test(v)) return 'people.account.error.username_invalid'
  if (bounds && (v.length < bounds.min || v.length > bounds.max)) return 'people.account.error.username_length'
  return null
}

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * Whether the Keycloak admin console answers from this browser: the proxy refuses it (403) outside
 * YODA_KEYCLOAK_ADMIN_ALLOW (docs/operations.md, section 4c). Only a console on the page's own origin can be asked
 * (another origin's answer is opaque): `unknown` then, and the page keeps the link with its usual hint.
 */
export async function consoleReach(url: string | null | undefined, origin: string, fetcher: typeof fetch = fetch): Promise<'reachable' | 'blocked' | 'unknown'> {
  if (!url) return 'unknown'
  let target: URL
  try {
    target = new URL(url, origin)
  } catch {
    return 'unknown'
  }
  if (target.origin !== origin) return 'unknown'
  // `/auth/admin/`: Keycloak redirects to the console; the proxy answers 403 from an address it does not allow.
  const probe = new URL(target.pathname.replace(/\/admin\/.*$/, '/admin/'), origin)
  try {
    const res = await fetcher(probe.toString(), { method: 'GET', redirect: 'manual', credentials: 'omit', cache: 'no-store' })
    if (res.status === 403) return 'blocked'
    if (res.type === 'opaqueredirect' || res.ok || (res.status >= 300 && res.status < 400)) return 'reachable'
    return 'unknown'
  } catch {
    return 'unknown'
  }
}
