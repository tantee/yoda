import { chromiumappRedirect, isExtensionId } from '@yoda/shared'

export type ConnectQuery = { ext: string; redirectUri: string; codeChallenge: string; state: string; browser: string }

const one = (v: unknown): string | null => (typeof v === 'string' ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : null)

/**
 * The approve page's query, from the extension's `launchWebAuthFlow` URL. The redirect must be the extension's
 * own `https://<id>.chromiumapp.org/`, so an approval never sends a code anywhere else.
 */
export function parseConnectQuery(
  q: Record<string, unknown>,
): { ok: true; value: ConnectQuery } | { ok: false; reason: 'missing' | 'bad_id' | 'bad_redirect' } {
  const ext = one(q.ext)
  const redirectUri = one(q.redirect_uri)
  const codeChallenge = one(q.code_challenge)
  const state = one(q.state)
  const browser = one(q.browser) ?? ''
  if (!ext || !redirectUri || !codeChallenge || !state) return { ok: false, reason: 'missing' }
  if (!isExtensionId(ext)) return { ok: false, reason: 'bad_id' }
  if (redirectUri !== chromiumappRedirect(ext)) return { ok: false, reason: 'bad_redirect' }
  if (!/^[A-Za-z0-9_-]{43}$/.test(codeChallenge) || state.length > 200) return { ok: false, reason: 'missing' }
  return { ok: true, value: { ext, redirectUri, codeChallenge, state, browser: browser.trim().slice(0, 120) || 'Chrome' } }
}

/** The refusals the page hands back to the extension (`error=`), which shows its own message for each. */
export type ConnectRefusal = 'access_denied' | 'extension_not_allowed' | 'not_staff' | 'redirect_mismatch' | 'extension_disabled'

/**
 * Back to the extension with `error`: `access_denied` when the person pressed Cancel (the extension says "connection
 * cancelled"), otherwise the server's refusal, so the extension can say what went wrong and what to do.
 */
export function cancelUrl(redirectUri: string, state: string, error: ConnectRefusal = 'access_denied'): string {
  const u = new URL(redirectUri)
  u.searchParams.set('error', error)
  u.searchParams.set('state', state)
  return u.toString()
}

/** sessionStorage key of the connect query while keycloak-js signs the person in (stashConnectQuery). */
export const CONNECT_QUERY_KEY = 'yoda.extensionConnect'

const CONNECT_PATH_RE = /^\/extension\/connect\/?$/

type StashStorage = Pick<Storage, 'getItem' | 'setItem'>

/**
 * Moves the connect query out of the address bar before keycloak-js boots. keycloak-js sends the whole current URL
 * as Keycloak's `redirect_uri`, and Keycloak refuses (400 "Invalid parameter: redirect_uri") one whose query carries
 * OAuth response names such as `state`, which the extension's query always has. Inside `launchWebAuthFlow` that 400
 * ends the flow at once ("Authorization page could not be loaded"). The query waits in this tab's sessionStorage
 * until the page is back from Keycloak (connectQuery). Returns whether it moved anything.
 */
export function stashConnectQuery(loc: { pathname: string; search: string; hash: string }, storage: StashStorage, replace: (url: string) => void): boolean {
  if (!CONNECT_PATH_RE.test(loc.pathname) || !loc.search || loc.search === '?') return false
  try {
    storage.setItem(CONNECT_QUERY_KEY, loc.search)
  } catch {
    // No storage (blocked site data): keep the URL; Keycloak may refuse it, and the extension says the page did not load.
    return false
  }
  replace(`${loc.pathname}${loc.hash}`)
  return true
}

/** The approve page's query: the route's own when it has one, else the one stashed before sign-in. */
export function connectQuery(routeQuery: Record<string, unknown>, storage: Pick<Storage, 'getItem'> | null): Record<string, unknown> {
  if (Object.keys(routeQuery).length) return routeQuery
  let stashed: string | null = null
  try {
    stashed = storage?.getItem(CONNECT_QUERY_KEY) ?? null
  } catch {
    stashed = null
  }
  return stashed ? Object.fromEntries(new URLSearchParams(stashed)) : routeQuery
}
