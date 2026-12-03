/**
 * Why a tab could not be recorded, from what Chrome said (the popup names the reason, never a bare "cannot
 * record"). tabCapture.getMediaStreamId needs the toolbar button clicked on the page itself, with tabCapture
 * already held at that moment: a grant made after the window opened, or a page that moved to another site
 * since, leaves the click without recording rights.
 */
export type CaptureError =
  /** No recording right for this page: the window was opened before tabCapture was allowed, or before the page moved. */
  | 'not_invoked'
  /** Another recording (the replay buffer, or another extension) holds the tab. */
  | 'already_captured'
  /** A Chrome page, the Web Store or another page no extension may record. */
  | 'restricted_page'
  /** The tab's address cannot be read: it moved to a site the extension is not allowed on. */
  | 'page_moved'
  /** The recorder was refused the stream (NotAllowedError, AbortError, …). */
  | 'stream_failed'
  | 'capture_failed'

/** The error a failed getMediaStreamId names. */
export function streamIdError(e: unknown): CaptureError {
  const m = e instanceof Error ? e.message : String(e ?? '')
  if (/active stream/i.test(m)) return 'already_captured'
  if (/not been invoked|activeTab/i.test(m)) return 'not_invoked'
  if (/chrome pages|cannot be captured|chrome:\/\/|webstore/i.test(m)) return 'restricted_page'
  if (/permission/i.test(m)) return 'not_invoked'
  return 'capture_failed'
}

/** The offscreen document's reply to a start: ok, or the reason with the DOMException name as the detail. */
export function offscreenError(r: { ok?: boolean; error?: string; name?: string } | null): { error: CaptureError; detail?: string } | null {
  if (r?.ok) return null
  if (!r?.error) return { error: 'capture_failed' }
  if (r.error === 'busy') return { error: 'already_captured' }
  if (/active stream/i.test(r.error ?? '')) return { error: 'already_captured' }
  const detail = r.name && r.name !== 'Error' ? r.name : undefined
  return { error: 'stream_failed', ...(detail ? { detail } : {}) }
}

/** The site of a page for messages: its host (no scheme, no path, no query). */
export function siteOf(url: string | undefined): string | null {
  try {
    const u = new URL(url ?? '')
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.host : null
  } catch {
    return null
  }
}

/**
 * The host permission a site can be granted with (the manifest's optional_host_permissions: any https site,
 * http only on this computer). Null when it cannot be granted.
 */
export function grantPattern(url: string): string | null {
  try {
    const u = new URL(url)
    if (u.protocol === 'https:') return `https://${u.hostname}/*`
    if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return `http://${u.hostname}/*`
    return null
  } catch {
    return null
  }
}
