import { describe, expect, it } from 'vitest'
import { isEdge, reporterInstall, storeForcelistEntry } from '../app/utils/reporterInstall'

const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const EDGE_UA = `${CHROME_UA} Edg/131.0.0.0`
const chromeStoreUrl = `https://chromewebstore.google.com/detail/yoda-reporter/${'b'.repeat(32)}`
const edgeStoreUrl = `https://microsoftedge.microsoft.com/addons/detail/yoda-reporter/${'c'.repeat(32)}`

describe('reporterInstall', () => {
  it('falls back to the zip steps without a listing', () => {
    expect(reporterInstall(null, CHROME_UA)).toEqual({ kind: 'zip' })
    expect(reporterInstall({ chromeStoreUrl: null, edgeStoreUrl: null }, EDGE_UA)).toEqual({ kind: 'zip' })
    // Chrome cannot install from Edge Add-ons.
    expect(reporterInstall({ edgeStoreUrl }, CHROME_UA)).toEqual({ kind: 'zip' })
    // Not a store listing: ignored.
    expect(reporterInstall({ chromeStoreUrl: 'https://example.org/x' }, CHROME_UA)).toEqual({ kind: 'zip' })
  })

  it('sends Chrome to the Chrome Web Store, Edge to its own store first', () => {
    expect(reporterInstall({ chromeStoreUrl, edgeStoreUrl }, CHROME_UA)).toEqual({ kind: 'store', store: 'chrome', url: chromeStoreUrl, other: null })
    expect(reporterInstall({ chromeStoreUrl, edgeStoreUrl }, EDGE_UA)).toEqual({ kind: 'store', store: 'edge', url: edgeStoreUrl, other: { store: 'chrome', url: chromeStoreUrl } })
    expect(reporterInstall({ chromeStoreUrl }, EDGE_UA)).toEqual({ kind: 'store', store: 'chrome', url: chromeStoreUrl, other: null })
    expect(reporterInstall({ edgeStoreUrl }, EDGE_UA)).toEqual({ kind: 'store', store: 'edge', url: edgeStoreUrl, other: null })
  })

  it('knows Edge by its user agent', () => {
    expect(isEdge(EDGE_UA)).toBe(true)
    expect(isEdge(CHROME_UA)).toBe(false)
  })
})

describe('storeForcelistEntry', () => {
  it('pairs the listing ID with the store update URL', () => {
    expect(storeForcelistEntry('chrome', chromeStoreUrl)).toBe(`${'b'.repeat(32)};https://clients2.google.com/service/update2/crx`)
    expect(storeForcelistEntry('edge', edgeStoreUrl)).toBe(`${'c'.repeat(32)};https://edge.microsoft.com/extensionwebstorebase/v1/crx`)
    expect(storeForcelistEntry('chrome', null)).toBeNull()
    expect(storeForcelistEntry('chrome', edgeStoreUrl)).toBeNull()
  })
})
