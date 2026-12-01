import type { CodeHostConnection } from '@yoda/shared'

/** A slug from a connection's name: lowercase letters, digits and dashes, at most 40 (core checks the same). */
export function codeHostSlug(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '')
}

/** A webhook secret: 32 random URL-safe characters (192 bits), made in the browser and never sent anywhere but core. */
export function generateSecret(bytes = 24): string {
  const buf = new Uint8Array(bytes)
  crypto.getRandomValues(buf)
  return btoa(String.fromCharCode(...buf)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export type HostState = 'disabled' | 'secret_unreadable' | 'not_set_up' | 'failing' | 'connected' | 'untested'

/** One status per connection for its chip, most urgent first. */
export function hostState(c: Pick<CodeHostConnection, 'enabled' | 'secretUnreadable' | 'baseUrl' | 'tokenSet' | 'lastTestOk'>): HostState {
  if (!c.enabled) return 'disabled'
  if (c.secretUnreadable) return 'secret_unreadable'
  if (!c.baseUrl || !c.tokenSet) return 'not_set_up'
  if (c.lastTestOk === false) return 'failing'
  if (c.lastTestOk === true) return 'connected'
  return 'untested'
}

export const HOST_STATE_COLOR: Record<HostState, string> = {
  disabled: 'default',
  secret_unreadable: 'error',
  not_set_up: 'warning',
  failing: 'error',
  connected: 'success',
  untested: 'default',
}

/**
 * What the "link a repository" field holds: a web URL (its host picks the connection in core) or a path with
 * namespace (`group/sub/app`, linked through the chosen connection). A `.git` suffix and surrounding slashes go.
 */
export function linkInput(raw: string): { url: string } | { path: string } | null {
  const v = raw.trim()
  if (!v) return null
  if (/^https?:\/\//i.test(v)) return { url: v }
  const path = v.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
  return path.includes('/') ? { path } : null
}
