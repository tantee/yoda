import { EXTENSION_API_VERSION, EXTENSION_CONTENT_FILE, ExtensionTokenResponse, isContentHash, isReleaseVersion, manifestVersion, type ExtensionSession } from '@yoda/shared'
import { getAccess, getRefresh, setAccess, setRefresh } from './secrets'
import { getProfile, updateProfile } from './store'

/** Refreshes in flight, per profile: concurrent callers share one (single flight). */
const inflight = new Map<string, Promise<boolean>>()

/** The refresh answered that the grant is over: reconnect, never retry. */
const ENDED = new Set(['invalid_grant', 'reauth_required', 'revoked'])
export const REFRESH_TIMEOUT_MS = 15_000

async function endGrant(profileId: string): Promise<void> {
  const p = await getProfile(profileId)
  if (!p) return
  await setRefresh(p, null)
  await setAccess(profileId, null)
  // Drafts are untouched: the tester reconnects and sends them.
  await updateProfile(profileId, { needsReconnect: true })
}

/** A refresh token being moved between storage areas ("sign out when the browser closes"): refreshes wait for it. */
const moving = new Map<string, Promise<unknown>>()

/**
 * Runs `fn` (a move of the refresh token) once no refresh of the profile runs, and holds new refreshes until it is
 * done: a refresh racing the move would write the rotated token into the old area.
 */
export async function withTokenMove<T>(profileId: string, fn: () => Promise<T>): Promise<T> {
  await inflight.get(profileId)?.catch(() => false)
  const run = fn()
  moving.set(profileId, run.catch(() => undefined))
  try {
    return await run
  } finally {
    moving.delete(profileId)
  }
}

async function doRefresh(profileId: string): Promise<boolean> {
  await moving.get(profileId)
  const p = await getProfile(profileId)
  if (!p) return false
  const refreshToken = await getRefresh(p)
  if (!refreshToken) return false
  // A network failure throws and keeps the tokens: the next call tries again.
  const res = await fetch(`${p.url}/api/extension/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ grantType: 'refresh_token', refreshToken }),
    // A stalled link must not hold every caller of this profile until Chrome stops the worker.
    signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
  })
  if (res.ok) {
    // Once the server has rotated the token, a body that fails to parse loses it: the next refresh is then a
    // reuse and the tester reconnects (accepted: it needs a broken server).
    const t = ExtensionTokenResponse.parse(await res.json())
    // Removed while the refresh ran: never bring it back or store its tokens.
    const still = await getProfile(profileId)
    if (!still) return false
    // `still`, not `p`: the profile may have switched storage areas meanwhile.
    await setRefresh(still, t.refreshToken)
    await setAccess(profileId, { token: t.accessToken, expiresAt: Date.now() + t.expiresIn * 1000 })
    await updateProfile(profileId, { needsReconnect: false, grantId: t.grantId, person: t.person })
    return true
  }
  const body = (await res.json().catch(() => ({}))) as { reason?: string }
  if (res.status === 401 && body.reason && ENDED.has(body.reason)) await endGrant(profileId)
  return false
}

/**
 * One refresh per profile at a time, shared by concurrent callers (a 401 burst refreshes once). A rotated token
 * used twice ends the grant on the server, so two refreshes must never race in one browser.
 */
export function refreshOnce(profileId: string): Promise<boolean> {
  // Only the service worker refreshes: a page with its own copy of this map could race it, and a rotated token
  // used twice ends the grant. Pages get tokens with the token.get message.
  if (typeof window !== 'undefined') throw new Error('refresh runs in the service worker only')
  const running = inflight.get(profileId)
  if (running) return running
  const p = doRefresh(profileId).finally(() => inflight.delete(profileId))
  inflight.set(profileId, p)
  return p
}

/** The current access token, refreshed first when it has expired (or within 30 s of it). */
export async function accessToken(profileId: string, opts: { force?: boolean } = {}): Promise<string | null> {
  const a = await getAccess(profileId)
  if (a && !opts.force && a.expiresAt - 30_000 > Date.now()) return a.token
  if (!(await refreshOnce(profileId))) return null
  return (await getAccess(profileId))?.token ?? null
}

/** A call to the profile's Yoda with its bearer; on 401 it refreshes once (single flight) and retries once. */
export async function yodaFetch(profileId: string, path: string, init: RequestInit = {}): Promise<Response> {
  const p = await getProfile(profileId)
  if (!p) throw new Error('unknown profile')
  const send = (token: string | null) => {
    const headers = new Headers(init.headers)
    if (token) headers.set('authorization', `Bearer ${token}`)
    return fetch(`${p.url}${path}`, { ...init, headers })
  }
  const before = (await getAccess(profileId))?.token ?? (await accessToken(profileId))
  // No token and none to be had: answer 401 here rather than send an unauthenticated request.
  if (!before) return new Response(null, { status: 401 })
  const res = await send(before)
  if (res.status !== 401) return res
  // Another caller may have refreshed meanwhile: use its token, else refresh ourselves.
  const now = (await getAccess(profileId))?.token ?? null
  const token = now && now !== before ? now : (await refreshOnce(profileId)) ? ((await getAccess(profileId))?.token ?? null) : null
  return token ? send(token) : res
}

const rank = (v: string) => {
  const { version } = manifestVersion(v)
  return version.split('.').map(Number)
}
const newer = (a: string, b: string) => {
  const x = rank(a)
  const y = rank(b)
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i]! > y[i]!
  return false
}

/** The store that installed and updates this copy, from its manifest's `update_url` (a store adds it), or null. */
export type InstallSource = 'chrome' | 'edge' | null
export function installSource(updateUrl: string | undefined): InstallSource {
  let host: string
  try {
    host = new URL(updateUrl ?? '').hostname
  } catch {
    return null
  }
  if (host === 'clients2.google.com' || host.endsWith('.google.com')) return 'chrome'
  if (host === 'edge.microsoft.com' || host.endsWith('.microsoft.com')) return 'edge'
  return null
}

/** This copy: its Yoda version (`version_name`), its package content hash (content.json) and its store, if any. */
export type InstalledPackage = { version: string; contentHash: string | null; store: InstallSource }

export async function installedPackage(): Promise<InstalledPackage> {
  const m = chrome.runtime.getManifest()
  let contentHash: string | null = null
  try {
    const res = await fetch(chrome.runtime.getURL(EXTENSION_CONTENT_FILE))
    const body = (await res.json()) as { contentHash?: unknown }
    if (isContentHash(body.contentHash)) contentHash = body.contentHash
  } catch {
    // An older or a dev package without content.json: the version alone decides.
  }
  return { version: m.version_name ?? '0.0.0', contentHash, store: installSource(m.update_url) }
}

/**
 * Compares this extension with what the Yoda instance serves and the API version it speaks. An update is offered
 * only for a newer release whose package content differs from this one's: a Yoda version that leaves the extension
 * as it was is not an update (a store install keeps the version it had). When either side has no content hash (an
 * older core or package), the version alone decides.
 */
export function checkVersion(
  session: Pick<ExtensionSession, 'apiVersion' | 'latestExtension'>,
  own: string | Pick<InstalledPackage, 'version' | 'contentHash'>,
): 'ok' | 'update_available' | 'api_too_new' {
  const { version, contentHash } = typeof own === 'string' ? { version: own, contentHash: null } : own
  // `version` is the manifest's version_name (1.2.0), never its four-part version (1.2.0.1000).
  if (!isReleaseVersion(version)) throw new Error(`not a release version: ${version}`)
  if (session.apiVersion > EXTENSION_API_VERSION) return 'api_too_new'
  const latest = session.latestExtension
  if (!latest || !isReleaseVersion(latest.version) || !newer(latest.version, version)) return 'ok'
  if (contentHash && isContentHash(latest.contentHash) && latest.contentHash === contentHash) return 'ok'
  return 'update_available'
}
