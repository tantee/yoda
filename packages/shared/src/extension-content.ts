// The Yoda Tester package content hash: what the package contains, whatever Yoda version it was built for and
// whichever way it is installed. One algorithm for the build (which writes it into the package as content.json),
// core (which hashes the zip it serves, ExtensionLatest.contentHash), the popup's update check and the release
// workflow's store upload (apps/extension/scripts/store-state.ts: upload only when it changed).
//
// SHA-256 over every file's path and SHA-256, sorted by path, leaving out content.json itself and, from
// manifest.json, the fields that differ for the same code: `version` and `version_name` (the Yoda version), `key`
// and `update_url` (the self-hosted package has `key`, the store package has neither, and a store install gets the
// store's `update_url`). The manifest is compared as JSON with sorted keys. WebCrypto: core, the portal, the
// extension and Node scripts all have it.

/** The file in the package that holds its own content hash (written by scripts/build.ts, read by the popup). */
export const EXTENSION_CONTENT_FILE = 'content.json'
/** manifest.json fields that never count as content. */
export const MANIFEST_NON_CONTENT_KEYS = ['version', 'version_name', 'key', 'update_url'] as const

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('')
const sha256 = async (b: Uint8Array) => hex(await globalThis.crypto.subtle.digest('SHA-256', b as Uint8Array<ArrayBuffer>))

/** JSON with sorted keys: the hash never depends on key order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (v && typeof v === 'object')
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`
  return JSON.stringify(v)
}

/** `sha256:<hex>` of a package's files (paths relative to the package root, `/` separators). */
export async function extensionContentHash(files: Readonly<Record<string, Uint8Array>>): Promise<string> {
  const names = Object.keys(files)
    .filter((n) => !n.endsWith('/') && n !== EXTENSION_CONTENT_FILE)
    .sort()
  if (!names.includes('manifest.json')) throw new Error('the extension package has no manifest.json')
  const enc = new TextEncoder()
  let lines = ''
  for (const name of names) {
    let data = files[name]!
    if (name === 'manifest.json') {
      const m = JSON.parse(new TextDecoder().decode(data)) as Record<string, unknown>
      for (const k of MANIFEST_NON_CONTENT_KEYS) delete m[k]
      data = enc.encode(canonical(m))
    }
    lines += `${name}\0${await sha256(data)}\n`
  }
  return `sha256:${await sha256(enc.encode(lines))}`
}

export const isContentHash = (s: unknown): s is string => typeof s === 'string' && /^sha256:[0-9a-f]{64}$/.test(s)
