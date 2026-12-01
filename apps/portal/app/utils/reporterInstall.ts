import { storeListingId } from '@yoda/shared'

/** Where "Install Yoda Reporter" goes: a store listing an admin set, or the zip steps (no listing for this browser). */
export type ReporterInstall = { kind: 'store'; store: 'chrome' | 'edge'; url: string; other: { store: 'chrome' | 'edge'; url: string } | null } | { kind: 'zip' }

/** Edge says `Edg/` (desktop), `EdgA/` or `EdgiOS/` in its user agent; Chrome never does. */
export const isEdge = (userAgent: string) => /\bEdg(e|A|iOS)?\//.test(userAgent)

/**
 * The install target for this browser. Edge takes its own store when listed, else the Chrome Web Store (Edge installs
 * from it once "Allow extensions from other stores" is on); Chrome takes the Chrome Web Store only. A URL that is
 * not a store listing counts as unset.
 */
export function reporterInstall(listings: { chromeStoreUrl?: string | null; edgeStoreUrl?: string | null } | null | undefined, userAgent: string): ReporterInstall {
  const chrome = listings?.chromeStoreUrl && storeListingId('chrome', listings.chromeStoreUrl) ? listings.chromeStoreUrl : null
  const edge = listings?.edgeStoreUrl && storeListingId('edge', listings.edgeStoreUrl) ? listings.edgeStoreUrl : null
  if (isEdge(userAgent) && edge) return { kind: 'store', store: 'edge', url: edge, other: chrome ? { store: 'chrome', url: chrome } : null }
  if (chrome) return { kind: 'store', store: 'chrome', url: chrome, other: edge && isEdge(userAgent) ? { store: 'edge', url: edge } : null }
  return { kind: 'zip' }
}

/** The ExtensionInstallForcelist entry of a store listing (its ID and the store's own update URL), or null. */
export function storeForcelistEntry(store: 'chrome' | 'edge', url: string | null | undefined): string | null {
  const id = url ? storeListingId(store, url) : null
  if (!id) return null
  return store === 'chrome' ? `${id};https://clients2.google.com/service/update2/crx` : `${id};https://edge.microsoft.com/extensionwebstorebase/v1/crx`
}
