import { z } from 'zod'

/**
 * Accounts in the built-in Keycloak, managed from Admin → People (1.105.0; docs/operations.md, section 4c): add a
 * person, turn an account off or on, give a temporary password or an email to set one. Core does it through the
 * `yoda` realm's service account (never the master realm), so it works from anywhere the portal opens, unlike the
 * Keycloak admin console (private addresses only, YODA_KEYCLOAK_ADMIN_ALLOW).
 *
 * A password typed here goes once to core and straight on to Keycloak as temporary (the person sets their own at the
 * first sign-in); Yoda never stores or logs it.
 */

/**
 * Yoda's rule for a new username, inside Keycloak's own (3 to 255 characters, no spaces or symbols beyond `. _ - @`;
 * Keycloak keeps usernames in lower case): lower-case letters, digits and `. _ -`, starting with a letter or a digit,
 * 3 to 64 characters. An employee-ID style name such as `014281` is fine. No `@` (1.105.0 security review L3): a
 * username that reads as somebody else's email would be a look-alike in Yoda's lists, mentions and search.
 */
export const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,63}$/

/**
 * Days an account whose sign-in an administrator set from Admin → People (added, or its password reset or emailed) is
 * not counted as a production approver (1.105.0 security re-review R4, infra D7): otherwise one administrator could
 * reset a second DEV/PM's password, or add a sock puppet, and be both of the two people a production change needs.
 */
export const ACCOUNT_SET_COOLING_DAYS = 7
export const AccountUsername = z
  .string()
  .trim()
  .transform((s) => s.toLowerCase())
  .pipe(z.string().regex(USERNAME_RE, 'username_invalid'))

/** An email, or nothing ('' counts as nothing). */
const OptionalEmail = z
  .string()
  .trim()
  .max(254)
  .transform((s) => s.toLowerCase())
  .pipe(z.union([z.literal(''), z.string().email('email_invalid')]))
  .nullable()
  .optional()
  .transform((s) => s || null)

/** Who the person is in Yoda: IT staff (in the staff group, as Keycloak's default group puts everyone), or a requester. */
export const AccountAccess = z.enum(['staff', 'requester'])
export type AccountAccess = z.infer<typeof AccountAccess>

/** How the person gets their first password: one the admin types (temporary), or Keycloak's email to set one. */
export const AccountMethod = z.enum(['password', 'invite'])
export type AccountMethod = z.infer<typeof AccountMethod>

/** Never logged or echoed: the admin types it once, core passes it on to Keycloak as temporary. */
const Password = z.string().min(1).max(256)

/** The HR staff record made with the account (an admin who is also an HR admin, staff module on). */
export const AccountStaffRecord = z.object({
  employeeId: z.string().trim().min(1).max(32),
  position: z.string().trim().max(200).default(''),
  unitId: z.string().uuid().nullable().default(null),
})
export type AccountStaffRecord = z.infer<typeof AccountStaffRecord>

/** POST /admin/accounts. */
export const AccountCreateBody = z
  .object({
    username: AccountUsername,
    firstName: z.string().trim().min(1).max(100),
    lastName: z.string().trim().max(100).default(''),
    email: OptionalEmail,
    access: AccountAccess.default('staff'),
    method: AccountMethod,
    password: Password.optional(),
    /** Make the Yoda person record now, so the person shows in Yoda (and can be assigned) before the first sign-in. */
    personRecord: z.boolean().default(true),
    staffRecord: AccountStaffRecord.nullable().default(null),
  })
  .superRefine((b, ctx) => {
    if (b.method === 'password' && !b.password) ctx.addIssue({ code: 'custom', path: ['password'], message: 'password_required' })
    if (b.method === 'invite' && !b.email) ctx.addIssue({ code: 'custom', path: ['email'], message: 'email_required' })
    if (b.staffRecord && !b.personRecord) ctx.addIssue({ code: 'custom', path: ['staffRecord'], message: 'person_record_required' })
  })
export type AccountCreateBody = z.input<typeof AccountCreateBody>

/** POST /admin/accounts/:personId/enabled. */
export const AccountEnabledBody = z.object({ enabled: z.boolean() })
export type AccountEnabledBody = z.infer<typeof AccountEnabledBody>

/** POST /admin/accounts/:personId/password: a temporary password, or Keycloak's email to set one. */
export const AccountPasswordBody = z
  .object({ method: AccountMethod, password: Password.optional() })
  .superRefine((b, ctx) => {
    if (b.method === 'password' && !b.password) ctx.addIssue({ code: 'custom', path: ['password'], message: 'password_required' })
  })
export type AccountPasswordBody = z.infer<typeof AccountPasswordBody>

// ---- the realm's password policy ----

export const PasswordRuleKind = z.enum([
  'length',
  'maxLength',
  'digits',
  'lowerCase',
  'upperCase',
  'specialChars',
  'notUsername',
  'notContainsUsername',
  'notEmail',
  'regexPattern',
  'passwordHistory',
  'passwordBlacklist',
])
export type PasswordRuleKind = z.infer<typeof PasswordRuleKind>
export const PasswordRule = z.object({ kind: PasswordRuleKind, value: z.union([z.number(), z.string()]).nullable() })
export type PasswordRule = z.infer<typeof PasswordRule>

/** Keycloak's defaults when a policy names a rule without its number. */
const RULE_DEFAULTS: Partial<Record<PasswordRuleKind, number>> = { length: 8, maxLength: 64, digits: 1, lowerCase: 1, upperCase: 1, specialChars: 1, passwordHistory: 3 }

/**
 * The rules of a Keycloak password policy (`length(12) and maxLength(128) and notUsername and notEmail`) that a
 * person can act on; hashing and expiry rules are left out. Unknown rules are left to Keycloak.
 */
export function parsePasswordPolicy(policy: string | null | undefined): PasswordRule[] {
  if (!policy) return []
  const out: PasswordRule[] = []
  for (const part of policy.split(/\s+and\s+/)) {
    const m = /^\s*([A-Za-z]+)\s*(?:\((.*)\))?\s*$/s.exec(part)
    if (!m) continue
    const kind = PasswordRuleKind.safeParse(m[1])
    if (!kind.success) continue
    const raw = m[2]?.trim()
    const arg = raw && raw !== 'undefined' ? raw : null
    if (kind.data === 'regexPattern' || kind.data === 'passwordBlacklist') out.push({ kind: kind.data, value: arg })
    else if (kind.data in RULE_DEFAULTS) out.push({ kind: kind.data, value: arg && /^\d+$/.test(arg) ? Number(arg) : (RULE_DEFAULTS[kind.data] ?? null) })
    else out.push({ kind: kind.data, value: null })
  }
  return out
}

const count = (s: string, re: RegExp) => [...s].filter((c) => re.test(c)).length

/**
 * The rules `password` fails, as Keycloak would judge them (the ones a browser can check: not the history or the
 * blocklist, which Keycloak checks itself). Empty: Keycloak may still refuse it, and its reason is shown.
 */
export function failedPasswordRules(rules: readonly PasswordRule[], password: string, who: { username?: string | null; email?: string | null } = {}): PasswordRuleKind[] {
  const failed: PasswordRuleKind[] = []
  const n = (r: PasswordRule) => (typeof r.value === 'number' ? r.value : 0)
  const username = who.username?.toLowerCase() ?? ''
  const email = who.email?.toLowerCase() ?? ''
  for (const r of rules) {
    let bad = false
    switch (r.kind) {
      case 'length':
        bad = [...password].length < n(r)
        break
      case 'maxLength':
        bad = [...password].length > n(r)
        break
      case 'digits':
        bad = count(password, /\p{Nd}/u) < n(r)
        break
      case 'lowerCase':
        bad = count(password, /\p{Ll}/u) < n(r)
        break
      case 'upperCase':
        bad = count(password, /\p{Lu}/u) < n(r)
        break
      case 'specialChars':
        bad = count(password, /[^\p{L}\p{Nd}]/u) < n(r)
        break
      case 'notUsername':
        bad = !!username && password.toLowerCase() === username
        break
      case 'notContainsUsername':
        bad = !!username && password.toLowerCase().includes(username)
        break
      case 'notEmail':
        bad = !!email && password.toLowerCase() === email
        break
      case 'regexPattern':
        if (typeof r.value === 'string' && r.value) {
          try {
            bad = !new RegExp(`^(?:${r.value})$`, 'u').test(password)
          } catch {
            // A Java pattern JavaScript cannot read: Keycloak decides.
          }
        }
        break
      default:
        break
    }
    if (bad && !failed.includes(r.kind)) failed.push(r.kind)
  }
  return failed
}

/** Keycloak's refusal of a password (its message key) as the rule it broke. */
const KEYCLOAK_PASSWORD_ERRORS: Record<string, PasswordRuleKind> = {
  invalidPasswordMinLengthMessage: 'length',
  invalidPasswordMaxLengthMessage: 'maxLength',
  invalidPasswordMinDigitsMessage: 'digits',
  invalidPasswordMinLowerCaseCharsMessage: 'lowerCase',
  invalidPasswordMinUpperCaseCharsMessage: 'upperCase',
  invalidPasswordMinSpecialCharsMessage: 'specialChars',
  invalidPasswordNotUsernameMessage: 'notUsername',
  invalidPasswordNotContainsUsernameMessage: 'notContainsUsername',
  invalidPasswordNotEmailMessage: 'notEmail',
  invalidPasswordRegexPatternMessage: 'regexPattern',
  invalidPasswordHistoryMessage: 'passwordHistory',
  invalidPasswordBlacklistedMessage: 'passwordBlacklist',
}
export function passwordRuleOfKeycloak(text: string | null | undefined): PasswordRuleKind | null {
  if (!text) return null
  for (const [key, kind] of Object.entries(KEYCLOAK_PASSWORD_ERRORS)) if (text.includes(key)) return kind
  // Keycloak's English description, when only that came back.
  if (/minimum length/i.test(text)) return 'length'
  if (/maximum length/i.test(text)) return 'maxLength'
  if (/equal to the username/i.test(text)) return 'notUsername'
  if (/contain the username/i.test(text)) return 'notContainsUsername'
  if (/equal to the email/i.test(text)) return 'notEmail'
  if (/recently used/i.test(text)) return 'passwordHistory'
  if (/blacklist|blocklist/i.test(text)) return 'passwordBlacklist'
  if (/digits/i.test(text)) return 'digits'
  if (/lower case/i.test(text)) return 'lowerCase'
  if (/upper case/i.test(text)) return 'upperCase'
  if (/special/i.test(text)) return 'specialChars'
  if (/regex|pattern/i.test(text)) return 'regexPattern'
  return null
}

// ---- the view ----

/** Why an administrator may not turn an account off or set its password from Admin → People (see AccountsView.guarded). */
export const AccountGuard = z.enum(['admin', 'hr_rights'])
export type AccountGuard = z.infer<typeof AccountGuard>

/** One account's state in Keycloak (for the people Yoda lists). */
export const AccountState = z.object({
  enabled: z.boolean(),
  directory: z.boolean(),
  /**
   * Turned off in Yoda, but Keycloak still has the account on (re-review R2): turning it off reached Yoda (tokens,
   * grants, feeds, chat and handoffs refused) but not Keycloak, or Keycloak's console turned it on again. Yoda refuses
   * the person; turning it off again finishes it in Keycloak.
   */
  partial: z.boolean().optional(),
})
export type AccountState = z.infer<typeof AccountState>

/** GET /admin/accounts: what Admin → People may do with accounts here. */
export const AccountsView = z.object({
  /** `builtin`: Yoda's own Keycloak (the form); `external`: the organisation's Keycloak (a note, the console link). */
  mode: z.enum(['builtin', 'external']),
  /** Keycloak answered; else `error` is its code. */
  reachable: z.boolean(),
  error: z.string().nullable(),
  /** Adding people is possible here (built-in, reachable, and no directory that would take new users itself). */
  canCreate: z.boolean(),
  /**
   * Why not, when built-in and reachable: a directory provider that writes new users to AD/LDAP, or one that is set up
   * but turned off (Keycloak cannot then see the directory's usernames, so a local account could take one).
   */
  blocked: z.enum(['directory_writes', 'directory_off']).nullable(),
  /** AD/LDAP connected to the realm: its people need no adding (imported at their first sign-in). */
  directory: z.object({ connected: z.boolean(), names: z.array(z.string()) }),
  /** Keycloak can send email (its SMTP is set): the invite and the password email. */
  smtp: z.boolean(),
  passwordPolicy: z.array(PasswordRule),
  /** The realm's username length (its user profile), inside Yoda's 3 to 64. */
  username: z.object({ min: z.number().int(), max: z.number().int() }),
  staffGroup: z.string(),
  /** Keycloak user id → its state, for the accounts that are off or come from the directory (others: on, local). */
  accounts: z.record(AccountState),
  /**
   * Yoda person id → why this administrator may not turn the account off or type a password for it (1.105.0 security
   * review B1): `admin`, another Yoda administrator. The email to set a password (to the person's own address) stays
   * possible. A person with HR rights is refused by the action itself (403 `hr_rights`) and not listed here (re-review
   * R5: the list would tell every administrator who holds HR rights).
   */
  guarded: z.record(AccountGuard).default({}),
})
export type AccountsView = z.infer<typeof AccountsView>

/** POST /admin/accounts: the new account. */
export const AccountCreated = z.object({
  keycloakId: z.string(),
  username: z.string(),
  personId: z.string().uuid().nullable(),
  staffId: z.string().uuid().nullable(),
  /** `invite`: Keycloak sent the email; `password`: the temporary password is set. */
  method: AccountMethod,
  access: AccountAccess,
})
export type AccountCreated = z.infer<typeof AccountCreated>

/**
 * The reasons a change of an account is refused (422 `account_failed`), each with a Thai explanation in the portal
 * (people.account.error.*). `password_policy` comes with the broken rules.
 */
export const AccountFailure = z.enum([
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
  /** A Yoda person with this username already exists (a former account's row): resolve it first. */
  'username_in_yoda',
  /**
   * The username is pre-granted admin (/recovery or BOOTSTRAP_ADMINS): never added from here, with or without a Yoda
   * record (re-review R3), since whoever knew the first password would take the pre-grant at the first sign-in. The
   * person is added in the Keycloak admin console, or the pre-grant is removed at /recovery first.
   */
  'pregrant_pending',
  'keycloak_unreachable',
  'keycloak_failed',
  /**
   * Turning off reached Yoda (the person is refused everywhere in Yoda, their grants, feeds and handoffs ended) but
   * Keycloak did not answer (re-review R2): turn it off again to finish it in Keycloak.
   */
  'keycloak_partial',
])
export type AccountFailure = z.infer<typeof AccountFailure>
