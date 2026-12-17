import { bindAccountSuggestions, isBindAccount, type DirectoryForm, type DirectorySaveBody, type DirectoryVendor, type DirectoryView } from '@yoda/shared'

/**
 * System settings → Sign-in → Directory (AD/LDAP), the built-in Keycloak's LDAP provider (components/settings/
 * DirectoryLdap.vue; docs/operations.md section 4c): the form's values, the bodies it sends, and the messages for
 * the codes core answers with.
 */

export type DirectoryFormState = DirectoryForm & { bindPassword: string; removeDefaultGroup: boolean }

/** The username attribute each kind of directory names its sign-in name with. */
export const USERNAME_DEFAULT: Record<DirectoryVendor, string> = { ad: 'sAMAccountName', other: 'uid' }
/** The employee ID attribute offered first (AD's own). */
export const EMPLOYEE_ID_DEFAULT = 'employeeID'
/**
 * Choices for Keycloak's periodic changed-users sync, in minutes, when import at first sign-in only is off (1.91.1:
 * "off" is that switch now).
 */
export const SYNC_CHOICES = [15, 60, 240, 1440] as const
/** The period offered when the admin turns import at first sign-in only off. */
export const SYNC_DEFAULT = 60

export function directoryForm(view: DirectoryView | null): DirectoryFormState {
  const p = view?.provider
  return {
    vendor: p?.vendor ?? 'ad',
    connectionUrl: p?.connectionUrl ?? '',
    startTls: p?.startTls ?? false,
    bindDn: p?.bindDn ?? '',
    bindPassword: '',
    usersDn: p?.usersDn ?? '',
    usernameAttribute: p?.usernameAttribute ?? USERNAME_DEFAULT[p?.vendor ?? 'ad'],
    searchScope: p?.searchScope ?? 'subtree',
    userFilter: p?.userFilter ?? '',
    // A new connection imports people at their first sign-in only (1.91.1).
    importOnSignIn: p ? p.importOnSignIn : true,
    changedSyncMinutes: p?.changedSyncMinutes || SYNC_DEFAULT,
    staffGroupDn: p?.staffGroupDn ?? '',
    employeeIdAttribute: p?.employeeIdAttribute ?? '',
    removeDefaultGroup: false,
  }
}

/** Switching the kind of directory brings its username attribute along, unless the admin typed another. */
export function switchVendor(f: DirectoryFormState, vendor: DirectoryVendor): void {
  if (f.usernameAttribute === USERNAME_DEFAULT[f.vendor] || !f.usernameAttribute) f.usernameAttribute = USERNAME_DEFAULT[vendor]
  f.vendor = vendor
}

export const isLdaps = (url: string) => /^ldaps:\/\//i.test(url.trim())

/** ldap:// without StartTLS: the bind and every directory password cross the network in clear. */
export const isCleartext = (f: Pick<DirectoryFormState, 'connectionUrl' | 'startTls'>) => /^ldap:\/\//i.test(f.connectionUrl.trim()) && !f.startTls

const sameUrl = (a: string, b: string) => a.trim().replace(/\/$/, '').toLowerCase() === b.trim().replace(/\/$/, '').toLowerCase()

/**
 * Saving changes where `employee_id` comes from (the attribute, or the server while it is on): it links people to HR
 * records, so the admin confirms it first (core refuses it otherwise; security review of 1.88.0, M2).
 */
export function employeeIdSourceChange(f: DirectoryFormState, view: DirectoryView | null): boolean {
  const before = view?.provider?.employeeIdAttribute ?? ''
  const after = f.employeeIdAttribute.trim()
  if (before !== after) return true
  return !!after && !!view?.provider && !sameUrl(view.provider.connectionUrl, f.connectionUrl)
}

/** What the form sends to save (the password only when typed: empty keeps the one Keycloak has). */
export function directoryBody(f: DirectoryFormState, confirmEmployeeIdChange = false): DirectorySaveBody {
  const { bindPassword, ...rest } = f
  return {
    ...rest,
    connectionUrl: f.connectionUrl.trim(),
    startTls: isLdaps(f.connectionUrl) ? false : f.startTls,
    // Always a boolean (1.90.2): anything else is refused by core's schema.
    confirmEmployeeIdChange: confirmEmployeeIdChange === true,
    ...(bindPassword ? { bindPassword } : {}),
  }
}

/** The form differs from what Keycloak has (a typed password counts). */
export function directoryDirty(f: DirectoryFormState, view: DirectoryView | null): boolean {
  const base = directoryForm(view)
  if (!view?.provider) return !!(f.connectionUrl || f.bindDn || f.usersDn || f.bindPassword)
  return (Object.keys(base) as (keyof DirectoryFormState)[]).some(k => JSON.stringify(f[k]) !== JSON.stringify(base[k]))
}

/** Why Save cannot go yet (an i18n key), or null. */
export function directoryIssue(f: DirectoryFormState, view: DirectoryView | null): string | null {
  if (!/^ldaps?:\/\/[^\s/]+\/?$/i.test(f.connectionUrl.trim())) return 'settings.directory.issue.url'
  // A DN, or an AD account's UPN or DOMAIN\name (1.90.2); a bare sign-in name is none (bindDnSuggestions offers them).
  if (!f.bindDn.includes('=') && !isBindAccount(f.bindDn.trim())) return 'settings.directory.issue.bindDn'
  if (!f.usersDn.includes('=')) return 'settings.directory.issue.usersDn'
  if (!/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(f.usernameAttribute.trim())) return 'settings.directory.issue.usernameAttribute'
  if (!view?.provider?.bindPasswordSet && !f.bindPassword) return 'settings.directory.issue.password'
  if (f.staffGroupDn && !f.staffGroupDn.includes('=')) return 'settings.directory.issue.groupDn'
  return null
}

const CODES = new Set([
  'host_unknown', 'connect_failed', 'tls_untrusted', 'bind_failed', 'users_dn_not_found', 'staff_group_not_found', 'blocked_address',
  'keycloak_unreachable', 'bind_password_required', 'staff_group_locked', 'staff_group_reset', 'sync_running', 'not_configured',
  'ca_not_pem', 'ca_private_key', 'ca_not_ca', 'ca_expired', 'ca_too_many', 'truststore_unavailable', 'rate_limited',
  'staff_group_exists', 'staff_group_mismatch', 'staff_group_invalid', 'cleartext_bind', 'claim_links_held', 'employee_id_confirm',
  'restart_not_needed', 'restart_cooldown', 'restart_busy', 'invalid_field', 'keycloak_refused',
])

/** A bare sign-in name typed as the bind DN (`014281`): the UPN and DOMAIN\name forms AD accepts, else null. */
export function bindDnSuggestions(f: Pick<DirectoryFormState, 'bindDn' | 'usersDn'>): { upn: string; downLevel: string } | null {
  const v = f.bindDn.trim()
  if (!v || v.includes('=') || isBindAccount(v)) return null
  return bindAccountSuggestions(v, f.usersDn)
}

/** The form's label for a field core's validation named (1.90.2); the field's own name for anything else. */
const FIELD_LABELS: Record<string, string> = {
  vendor: 'vendor', connectionUrl: 'url', startTls: 'startTls', bindDn: 'bindDn', bindPassword: 'bindPassword', usersDn: 'usersDn',
  usernameAttribute: 'usernameAttribute', searchScope: 'scope', userFilter: 'filter', changedSyncMinutes: 'changedSync', importOnSignIn: 'importOnSignIn',
  staffGroupDn: 'groupDn', employeeIdAttribute: 'employeeIdAttribute',
}
export const directoryFieldKey = (field: string): string => (FIELD_LABELS[field] ? `settings.directory.${FIELD_LABELS[field]}` : field)

/** The message key for a directory code (`settings.directory.code.<code>`), the generic one for anything else. */
export const directoryCodeKey = (code: string | null | undefined): string =>
  code && CODES.has(code) ? `settings.directory.code.${code}` : 'settings.directory.code.failed'

/** A failed call as { reauth } or the code to explain. */
export function directoryFailure(e: unknown): { reauth: boolean; code: string; count?: number; retryAfter?: number; field?: string; detail?: string } {
  const data = (e as { data?: { error?: string; reason?: string; count?: number; retryAfter?: number; detail?: string; issues?: { path?: (string | number)[] }[] } })?.data
  if (data?.error === 'reauth_required') return { reauth: true, code: 'reauth' }
  // Core's schema refused a value (400): name the field, never blame Keycloak (1.90.2).
  if (data?.error === 'validation') return { reauth: false, code: 'invalid_field', field: (data.issues?.[0]?.path ?? []).join('.') || '?' }
  if (data?.error === 'directory_failed' || data?.error === 'invalid_state') {
    // Keycloak refused the change: its own reason, when it gave one (1.90.2).
    if (data.reason?.startsWith('keycloak_http_')) return { reauth: false, code: 'keycloak_refused', detail: data.detail || data.reason.slice('keycloak_'.length) }
    return { reauth: false, code: data.reason ?? 'failed', ...(data.count !== undefined ? { count: data.count } : {}), ...(data.retryAfter ? { retryAfter: data.retryAfter } : {}) }
  }
  if (data?.error === 'rate_limited') return { reauth: false, code: 'rate_limited' }
  return { reauth: false, code: 'failed' }
}
