import { z } from 'zod'

/**
 * The built-in Keycloak's directory (System settings → Sign-in → Directory, docs/operations.md section 4c): one LDAP
 * user-federation provider in the `yoda` realm, set up from Yoda without the admin console. Keycloak keeps the
 * provider (its source of truth, the bind password included); Yoda reads it back every time. Edit mode is always
 * READ_ONLY: Yoda never writes to the directory.
 */

export const DIRECTORY_VENDORS = ['ad', 'other'] as const
export const DirectoryVendor = z.enum(DIRECTORY_VENDORS)
export type DirectoryVendor = z.infer<typeof DirectoryVendor>

/** One level below the users DN, or the whole subtree. */
export const DirectoryScope = z.enum(['one', 'subtree'])
export type DirectoryScope = z.infer<typeof DirectoryScope>

/** An LDAP distinguished name, loosely: at least one `attr=value`, no control characters. */
export const LdapDn = z
  .string()
  .trim()
  .min(3)
  .max(1024)
  .regex(/^[A-Za-z][A-Za-z0-9.-]*\s*=\s*\S/, 'must be a DN such as OU=Staff,DC=example,DC=org')
  .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), 'must be a DN such as OU=Staff,DC=example,DC=org')

/**
 * The account Keycloak binds as (1.90.2): a DN; or, for Active Directory, which accepts both in a simple bind and to
 * which Keycloak passes them as typed, the account's user principal name (`014281@example.org`) or its down-level
 * logon name (`EXAMPLE\\014281`). A bare sign-in name (`014281`) is none of these and AD refuses it (data 52e).
 */
export const BIND_UPN = /^[^\s@=,\\]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/
export const BIND_DOWNLEVEL = /^[A-Za-z0-9][A-Za-z0-9.-]{0,14}\\[^\s\\/@"[\]:;|=,+*?<>]{1,104}$/
export const isBindAccount = (v: string): boolean => BIND_UPN.test(v) || BIND_DOWNLEVEL.test(v)
export const BindDn = z
  .string()
  .trim()
  .max(1024)
  .refine(
    (v) => LdapDn.safeParse(v).success || isBindAccount(v),
    'must be a DN such as CN=yoda-bind,OU=Service Accounts,DC=example,DC=org, or for AD yoda-bind@example.org or EXAMPLE\\yoda-bind',
  )

/** For a bare sign-in name typed as the bind DN: the AD forms it could be, with the domain from the users DN's DC parts. */
export function bindAccountSuggestions(name: string, usersDn: string): { upn: string; downLevel: string } | null {
  const n = name.trim()
  if (!n || /[=@\\,\s]/.test(n)) return null
  const dcs = [...usersDn.matchAll(/(?:^|,)\s*DC\s*=\s*([^,]+)/gi)].map((m) => m[1]!.trim()).filter(Boolean)
  const domain = dcs.length ? dcs.join('.') : 'example.org'
  return { upn: `${n}@${domain.toLowerCase()}`, downLevel: `${(dcs[0] ?? 'EXAMPLE').toUpperCase()}\\${n}` }
}

/** An LDAP attribute name (sAMAccountName, uid, employeeID). */
export const LdapAttribute = z
  .string()
  .trim()
  .regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/, 'must be an LDAP attribute name such as sAMAccountName')

/** `ldaps://host[:port]` or `ldap://host[:port]` (one server; no path, user or query). */
export const LdapUrl = z
  .string()
  .trim()
  .max(300)
  .regex(/^ldaps?:\/\/(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(:\d{1,5})?\/?$/i, 'must be ldaps://host:636 or ldap://host:389')

/** An optional LDAP filter, in parentheses: (memberOf=CN=Yoda,OU=Groups,DC=example,DC=org). */
export const LdapFilter = z
  .string()
  .trim()
  .max(1024)
  .refine((v) => v === '' || (v.startsWith('(') && v.endsWith(')') && !/[\u0000-\u001f\u007f]/.test(v)), 'must be empty or an LDAP filter in parentheses')

/** The connection part of the form: what Test connection and Test sign-in use. */
export const DirectoryConnection = z.object({
  vendor: DirectoryVendor,
  connectionUrl: LdapUrl,
  /** StartTLS on an ldap:// URL (refused with ldaps://, which is TLS already). */
  startTls: z.boolean().default(false),
  bindDn: BindDn,
})
export type DirectoryConnection = z.infer<typeof DirectoryConnection>

export const DirectoryForm = DirectoryConnection.extend({
  usersDn: LdapDn,
  usernameAttribute: LdapAttribute,
  searchScope: DirectoryScope.default('subtree'),
  userFilter: LdapFilter.default(''),
  /**
   * Import people at their first sign-in only (1.91.1): Keycloak's periodic syncs are both off (fullSyncPeriod and
   * changedSyncPeriod -1), so nobody is imported until they sign in or an admin presses Sync. On by default: a
   * periodic changed-users sync imports everyone the users DN and filter match (its first run, and anyone whose
   * entry changes), people who never signed in included.
   */
  importOnSignIn: z.boolean().default(true),
  /** Keycloak's periodic changed-users sync, in minutes, when `importOnSignIn` is off; 0 = off. */
  changedSyncMinutes: z.number().int().min(0).max(10_080).default(0),
  /** Staff by AD group: the group's DN, or '' for none (the staff group then stays as it is). */
  staffGroupDn: z.union([LdapDn, z.literal('')]).default(''),
  /** The LDAP attribute that holds the employee ID (the `employee_id` user attribute), or '' for none. */
  employeeIdAttribute: z.union([LdapAttribute, z.literal('')]).default(''),
})
export type DirectoryForm = z.infer<typeof DirectoryForm>

const startTlsOnlyOnLdap = (v: { connectionUrl: string; startTls: boolean }) => !(v.startTls && /^ldaps:/i.test(v.connectionUrl))
const STARTTLS_MESSAGE = { message: 'StartTLS is for ldap:// URLs; ldaps:// is TLS already', path: ['startTls'] }

/** The password as typed: never trimmed (a space can be part of it). */
const BindPassword = z.string().min(1).max(1024)

/** POST /admin/keycloak/directory/test: `connection` reaches the server, `bind` signs in as the bind DN. */
export const DirectoryTestBody = DirectoryConnection.extend({
  action: z.enum(['connection', 'bind']),
  /** A new password from the form; without it the saved one (in Keycloak) is used. */
  bindPassword: BindPassword.optional(),
}).refine(startTlsOnlyOnLdap, STARTTLS_MESSAGE)
export type DirectoryTestBody = z.infer<typeof DirectoryTestBody>

/** PUT /admin/keycloak/directory: creates or updates the provider and its mappers (a recent sign-in). */
export const DirectorySaveBody = DirectoryForm.extend({
  /** Required for a new provider; absent = keep the one Keycloak has. */
  bindPassword: BindPassword.optional(),
  /** Take the staff group out of the realm's default groups, so only the AD group's members are staff. */
  removeDefaultGroup: z.boolean().default(false),
  /**
   * The admin saw and confirmed a change to where `employee_id` comes from (the attribute, or the server while the
   * attribute is on): it links people to HR staff records, so core refuses the change without it (security review of
   * 1.88.0, M2) and holds automatic links for an HR admin afterwards.
   */
  confirmEmployeeIdChange: z.boolean().default(false),
}).refine(startTlsOnlyOnLdap, STARTTLS_MESSAGE)
export type DirectorySaveBody = z.infer<typeof DirectorySaveBody>

export const DirectorySyncBody = z.object({ kind: z.enum(['full', 'changed']) })
export type DirectorySyncBody = z.infer<typeof DirectorySyncBody>

/**
 * Turning it off: `disable` keeps the provider and its users (they cannot sign in until it is on again);
 * `keep_users` removes the provider and keeps its users as local accounts without a password; `remove_users`
 * removes the provider and every user it imported.
 */
export const DirectoryOffBody = z.object({ mode: z.enum(['disable', 'enable', 'keep_users', 'remove_users']) })
export type DirectoryOffBody = z.infer<typeof DirectoryOffBody>

/** POST /admin/keycloak/directory/ca: the organisation's root or intermediate CA (PEM, no key). */
export const DirectoryCaBody = z.object({ pem: z.string().min(1).max(65_536) })
export type DirectoryCaBody = z.infer<typeof DirectoryCaBody>

/** A test's failure, as a code the portal explains (Thai first). */
export const DIRECTORY_ERROR_CODES = [
  'host_unknown',
  'connect_failed',
  'tls_untrusted',
  'bind_failed',
  'users_dn_not_found',
  'staff_group_not_found',
  'blocked_address',
  'keycloak_unreachable',
  'bind_password_required',
  'staff_group_locked',
  'staff_group_exists',
  'staff_group_mismatch',
  'staff_group_invalid',
  'employee_id_confirm',
  'failed',
] as const
export type DirectoryErrorCode = (typeof DIRECTORY_ERROR_CODES)[number]

export const DirectoryTestResult = z.object({
  ok: z.boolean(),
  action: z.enum(['connection', 'bind']),
  code: z.string().nullable(),
})
export type DirectoryTestResult = z.infer<typeof DirectoryTestResult>

/** A sync's counts as Keycloak returns them. */
export const DirectorySyncResult = z.object({
  at: z.string(),
  kind: z.enum(['full', 'changed']),
  ok: z.boolean(),
  added: z.number().int(),
  updated: z.number().int(),
  removed: z.number().int(),
  failed: z.number().int(),
  code: z.string().nullable(),
})
export type DirectorySyncResult = z.infer<typeof DirectorySyncResult>

export const DirectoryCert = z.object({
  subject: z.string(),
  issuer: z.string(),
  validFrom: z.string(),
  validTo: z.string(),
  fingerprint256: z.string(),
  /** It is a CA certificate (basic constraints CA:TRUE). */
  ca: z.boolean(),
})
export type DirectoryCert = z.infer<typeof DirectoryCert>

/**
 * The internal CA Keycloak trusts for ldaps:// and StartTLS (the keycloak-truststore volume). Keycloak reads it at
 * start only: `restart` says whether it still has to (`needed`), was asked to (`requested`, about a minute), or not.
 */
export const DirectoryCaView = z.object({
  /** The truststore volume is mounted in core (the shipped compose file). */
  available: z.boolean(),
  certs: z.array(DirectoryCert),
  restart: z.enum(['none', 'needed', 'requested']),
  changedAt: z.string().nullable(),
  requestedAt: z.string().nullable(),
  /** The command to run on the host instead (in the install folder). */
  command: z.string(),
})
export type DirectoryCaView = z.infer<typeof DirectoryCaView>

export const DirectoryProvider = DirectoryForm.extend({
  id: z.string(),
  enabled: z.boolean(),
  /** Keycloak has a bind password (it never returns it). */
  bindPasswordSet: z.boolean(),
  /** The Keycloak group the AD group is imported as (the staff group when set from here). */
  staffGroupPath: z.string().nullable(),
  /** Keycloak's own record of its last sync (any kind, periodic too). */
  keycloakSyncAt: z.string().nullable(),
})
export type DirectoryProvider = z.infer<typeof DirectoryProvider>

/** GET /admin/keycloak/directory. */
export const DirectoryView = z.object({
  /** The built-in Keycloak runs here (else the organisation's own Keycloak holds the directory). */
  available: z.boolean(),
  /** Keycloak answered; else `error` is its code and nothing else is known. */
  reachable: z.boolean(),
  error: z.string().nullable(),
  provider: DirectoryProvider.nullable(),
  /** Another LDAP provider made in the admin console (Yoda then shows it and changes nothing). */
  otherProviders: z.array(z.string()),
  lastSync: DirectorySyncResult.nullable(),
  /** The staff group in effect, whether env locks it, and the realm's default groups. */
  staffGroup: z.string(),
  staffGroupLocked: z.boolean(),
  defaultGroups: z.array(z.string()),
  ca: DirectoryCaView,
  /**
   * HR staff records linked to their person from the directory's `employee_id` (automatic claim links, and claims
   * waiting for an HR admin): what a change of the attribute or server puts in question (M2).
   */
  employeeIdLinks: z.number().int().default(0),
  /** Automatic employee-ID links are held for an HR admin since this time (after such a change), or null. */
  claimLinksHeldSince: z.string().nullable().default(null),
})
export type DirectoryView = z.infer<typeof DirectoryView>

/**
 * Automatic links by the directory's `employee_id` held for an HR admin (security review of 1.88.0, M2): set when an
 * admin changes where the claim comes from; every claim then waits for an HR admin until one resumes them.
 */
export const ClaimLinksHeld = z.object({
  since: z.string(),
  /** The LDAP attribute before and after ('' = none), and the directory host after. */
  from: z.string(),
  to: z.string(),
  host: z.string(),
  byName: z.string().nullable(),
})
export type ClaimLinksHeld = z.infer<typeof ClaimLinksHeld>

/** GET /hr/claim-links (HR readers). */
export const ClaimLinksState = z.object({ held: ClaimLinksHeld.nullable() })
export type ClaimLinksState = z.infer<typeof ClaimLinksState>

/** PUT /admin/keycloak/directory's answer: the view, and what to tell the admin. */
export const DirectorySaveResult = z.object({
  view: DirectoryView,
  /**
   * Saved, but: `users_dn_not_found`, `staff_group_not_found`, `staff_group_locked`, `staff_group_reset`,
   * `cleartext_bind` (ldap:// without StartTLS), `claim_links_held`.
   */
  warnings: z.array(z.string()),
})
export type DirectorySaveResult = z.infer<typeof DirectorySaveResult>
