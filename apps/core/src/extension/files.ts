import { createReadStream } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { unzipSync } from 'fflate'
import { extensionContentHash, isReleaseVersion, manifestVersion, OFFICIAL_EXTENSION_ID, type ExtensionLatest } from '@yoda/shared'

/**
 * The release files core may serve: `yoda-tester-<version>.zip` / `.crx`, nothing else (no paths). Releases before
 * the rename to Yoda Tester (1.15.0) named them `yoda-reporter-…`: either name is served, and each finds the other's
 * file, so old links and an older release's files still work.
 */
export const EXTENSION_FILE_RE = /^yoda-(tester|reporter)-\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?\.(zip|crx)$/

/** The same release file under the other name (`yoda-tester-` ↔ `yoda-reporter-`). */
const otherName = (name: string) => (name.startsWith('yoda-tester-') ? `yoda-reporter-${name.slice(12)}` : `yoda-tester-${name.slice(14)}`)

export const DEFAULT_EXTENSION_DIRS = ['/srv/yoda-extension', '/app/extension']

/** The first directory that holds `name` (a regular file), or null. `name` must match EXTENSION_FILE_RE. */
export async function findExtensionFile(dirs: readonly string[], name: string): Promise<{ path: string; size: number } | null> {
  if (!EXTENSION_FILE_RE.test(name)) return null
  for (const candidate of [name, otherName(name)]) {
    for (const dir of dirs) {
      const path = join(dir, candidate)
      try {
        // A regular file only: a symlink (pointing anywhere) is never served.
        const s = await lstat(path)
        if (s.isFile()) return { path, size: s.size }
      } catch {
        // not in this directory
      }
    }
  }
  return null
}

export const openExtensionFile = (path: string) => createReadStream(path)

const downloadBase = (publicUrl: string) => `${publicUrl.replace(/\/+$/, '')}/api/extension/download`

/**
 * The signed CRX of this Yoda version, for managed installs: its download URL, or null when there is none (a release
 * made without EXTENSION_CRX_KEY), when there is no official extension ID, or for a version Chrome cannot take.
 */
export async function managedCrxUrl(dirs: readonly string[], version: string, publicUrl: string, officialId: string | null = OFFICIAL_EXTENSION_ID): Promise<string | null> {
  if (!officialId || !isReleaseVersion(version)) return null
  const crx = `yoda-tester-${version}.crx`
  return (await findExtensionFile(dirs, crx)) ? `${downloadBase(publicUrl)}/${crx}` : null
}

/**
 * The release built for this Yoda version, when core can serve its zip. `crxUrl` is set only when updates.xml
 * answers too (the Yoda Tester page shows its managed install section for it).
 */
export async function latestExtension(dirs: readonly string[], version: string, publicUrl: string, officialId: string | null = OFFICIAL_EXTENSION_ID): Promise<ExtensionLatest> {
  const zip = `yoda-tester-${version}.zip`
  const file = await findExtensionFile(dirs, zip)
  if (!file) return null
  return {
    version,
    zipUrl: `${downloadBase(publicUrl)}/${zip}`,
    crxUrl: await managedCrxUrl(dirs, version, publicUrl, officialId),
    contentHash: await zipContentHash(file.path),
  }
}

const hashes = new Map<string, { size: number; mtimeMs: number; hash: string | null }>()

/**
 * The package content hash of a release zip (@yoda/shared extension-content.ts: the popup offers an update only when
 * it differs from the installed package's), or null when the zip cannot be read. Computed once per file version.
 */
export async function zipContentHash(path: string): Promise<string | null> {
  const s = await lstat(path)
  const known = hashes.get(path)
  if (known && known.size === s.size && known.mtimeMs === s.mtimeMs) return known.hash
  let hash: string | null
  try {
    hash = await extensionContentHash(unzipSync(await readFile(path)))
  } catch {
    hash = null
  }
  hashes.set(path, { size: s.size, mtimeMs: s.mtimeMs, hash })
  return hash
}

const xmlAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')

/** Chrome's update manifest (the `update_url` of a managed install): one app, its CRX and manifest version. */
export function updatesXml(opts: { id: string; version: string; codebase: string }): string {
  return [
    "<?xml version='1.0' encoding='UTF-8'?>",
    "<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>",
    `  <app appid='${xmlAttr(opts.id)}'>`,
    `    <updatecheck codebase='${xmlAttr(opts.codebase)}' version='${xmlAttr(opts.version)}' />`,
    '  </app>',
    '</gupdate>',
    '',
  ].join('\n')
}

/** updates.xml for this Yoda version, or null when there is no managed install to offer (see managedCrxUrl). */
export async function extensionUpdates(dirs: readonly string[], version: string, publicUrl: string, officialId: string | null = OFFICIAL_EXTENSION_ID): Promise<string | null> {
  const codebase = await managedCrxUrl(dirs, version, publicUrl, officialId)
  if (!codebase || !officialId) return null
  return updatesXml({ id: officialId, version: manifestVersion(version).version, codebase })
}
