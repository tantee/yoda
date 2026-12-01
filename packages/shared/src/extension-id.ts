/**
 * The Yoda Reporter extension ID (plan decision 10). Chrome derives an ID from the extension's public key: SHA-256
 * of the SPKI DER, the first 16 bytes, each nibble written as a letter a–p. The official ID is the one of the
 * committed `keys/yoda-reporter.pub` (the owner's key pair, 2026-11-28; the private half never enters the repository).
 * A local build with another key needs its ID in `extension.allowedIds`.
 */
export const OFFICIAL_EXTENSION_ID: string | null = 'hcnhkfonaflhcknbhcphbfgpdfmgmibm'

const ID_RE = /^[a-p]{32}$/

export function isExtensionId(s: string): boolean {
  return ID_RE.test(s)
}

/** The only redirect URI `launchWebAuthFlow` gives an extension. */
export function chromiumappRedirect(id: string): string {
  return `https://${id}.chromiumapp.org/`
}

export async function extensionIdFromPublicKey(spkiDer: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new Uint8Array(spkiDer)))
  let id = ''
  for (const byte of digest.slice(0, 16)) id += String.fromCharCode(97 + (byte >> 4), 97 + (byte & 0x0f))
  return id
}

/** The stores Yoda Reporter can be listed in. */
export type ExtensionStore = 'chrome' | 'edge'

/**
 * The item ID in a store listing URL, or null when the URL is not one: a Chrome Web Store detail page
 * (`https://chromewebstore.google.com/detail/<name>/<id>`, or the older `https://chrome.google.com/webstore/detail/…`)
 * or an Edge Add-ons detail page (`https://microsoftedge.microsoft.com/addons/detail/<name>/<id>`). A store assigns
 * its own ID (the store package has no `key`), so a listed extension's ID is not OFFICIAL_EXTENSION_ID.
 */
export function storeListingId(store: ExtensionStore, url: string): string | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null
  const parts = u.pathname.split('/').filter(Boolean)
  const id = parts[parts.length - 1] ?? ''
  if (!isExtensionId(id)) return null
  const ok =
    store === 'chrome'
      ? (u.hostname === 'chromewebstore.google.com' && parts[0] === 'detail') || (u.hostname === 'chrome.google.com' && parts[0] === 'webstore' && parts[1] === 'detail')
      : u.hostname === 'microsoftedge.microsoft.com' && parts[0] === 'addons' && parts[1] === 'detail'
  return ok ? id : null
}
