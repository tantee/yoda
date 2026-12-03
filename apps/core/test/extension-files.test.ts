import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { zipSync } from 'fflate'
import { extensionContentHash, manifestVersion, OFFICIAL_EXTENSION_ID } from '@yoda/shared'
import { findExtensionFile, latestExtension, updatesXml, zipContentHash } from '../src/extension/files.js'
import { VERSION } from '../src/version.js'
import { resetDb, testDb } from './helpers.js'
import { makeApp } from './support.js'

let root: string
let signed: string
let built: string
let app: FastifyInstance

beforeEach(async () => {
  await resetDb(await testDb())
  root = mkdtempSync(join(tmpdir(), 'yoda-ext-'))
  signed = join(root, 'signed')
  built = join(root, 'built')
  mkdirSync(signed)
  mkdirSync(built)
  writeFileSync(join(root, 'secret.txt'), 'nope')
  app = await makeApp()
  app.deps.config.extensionDirs = [signed, built]
})
afterEach(async () => {
  await app.close()
  rmSync(root, { recursive: true, force: true })
})

describe('extension files', () => {
  it('download refuses ../, other names and unknown files with 404', async () => {
    writeFileSync(join(built, `yoda-tester-${VERSION}.zip`), 'zip')
    for (const f of ['..%2Fsecret.txt', 'secret.txt', 'yoda-tester-9.9.9.zip', 'yoda-tester-1.2.0.exe', `..%2F..%2Fbuilt%2Fyoda-tester-${VERSION}.zip`]) {
      const res = await app.inject({ url: `/extension/download/${f}` })
      expect(res.statusCode, f).toBe(404)
    }
    expect(await findExtensionFile([built], '../secret.txt')).toBeNull()
    // A symlink named like a release file is never followed.
    symlinkSync(join(root, 'secret.txt'), join(signed, 'yoda-tester-9.9.8.zip'))
    expect((await app.inject({ url: '/extension/download/yoda-tester-9.9.8.zip' })).statusCode).toBe(404)
  })

  it('serves the files of a release before the rename (yoda-reporter-…), and old links find renamed files', async () => {
    // An older release's CRX in the deploy directory, and this release's zip under the new name.
    writeFileSync(join(signed, `yoda-reporter-${VERSION}.crx`), 'old-crx')
    writeFileSync(join(built, `yoda-tester-${VERSION}.zip`), 'new-zip')
    const latest = (await app.inject({ url: '/extension/latest' })).json() as { zipUrl: string; crxUrl: string | null }
    expect(latest.zipUrl).toMatch(new RegExp(`/yoda-tester-${VERSION.replace(/\./g, '\\.')}\\.zip$`))
    expect(latest.crxUrl).toMatch(/\/yoda-tester-[^/]+\.crx$/)
    expect((await app.inject({ url: `/extension/download/yoda-tester-${VERSION}.crx` })).body).toBe('old-crx')
    expect((await app.inject({ url: `/extension/download/yoda-reporter-${VERSION}.zip` })).body).toBe('new-zip')
    // Other prefixes stay refused.
    expect((await app.inject({ url: `/extension/download/yoda-other-${VERSION}.zip` })).statusCode).toBe(404)
  })

  it('both routes answer 404 while the extension is disabled', async () => {
    writeFileSync(join(built, `yoda-tester-${VERSION}.zip`), 'zip')
    app.deps.settings = { get: (k: string) => (k === 'extension.enabled' ? false : undefined) } as never
    expect((await app.inject({ url: '/extension/latest' })).statusCode).toBe(404)
    expect((await app.inject({ url: `/extension/download/yoda-tester-${VERSION}.zip` })).statusCode).toBe(404)
  })

  it('serves the zip and the crx with their types; the first directory holding a file wins', async () => {
    writeFileSync(join(built, `yoda-tester-${VERSION}.zip`), 'built-zip')
    writeFileSync(join(signed, `yoda-tester-${VERSION}.zip`), 'signed-zip')
    writeFileSync(join(signed, `yoda-tester-${VERSION}.crx`), 'crx')
    const zip = await app.inject({ url: `/extension/download/yoda-tester-${VERSION}.zip` })
    expect(zip.statusCode).toBe(200)
    expect(zip.body).toBe('signed-zip')
    expect(zip.headers['content-type']).toBe('application/zip')
    expect(zip.headers['x-content-type-options']).toBe('nosniff')
    expect(zip.headers['content-disposition']).toBe(`attachment; filename="yoda-tester-${VERSION}.zip"`)
    expect(zip.headers['content-length']).toBe('10')
    const crx = await app.inject({ url: `/extension/download/yoda-tester-${VERSION}.crx` })
    expect(crx.headers['content-type']).toBe('application/x-chrome-extension')
  })

  it('latest finds the zip for VERSION', async () => {
    writeFileSync(join(built, `yoda-tester-${VERSION}.zip`), 'zip')
    const res = await app.inject({ url: '/extension/latest' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ version: VERSION, zipUrl: `http://localhost:3000/api/extension/download/yoda-tester-${VERSION}.zip`, crxUrl: null, contentHash: null })
    writeFileSync(join(signed, `yoda-tester-${VERSION}.crx`), 'crx')
    expect((await latestExtension([signed, built], VERSION, 'https://yoda.example.org/'))?.crxUrl).toBe(`https://yoda.example.org/api/extension/download/yoda-tester-${VERSION}.crx`)
  })

  it('latest carries the package content hash of the zip it serves (the popup compares content, not versions)', async () => {
    const enc = (t: string) => new TextEncoder().encode(t)
    const manifest = (version: string, extra: Record<string, unknown> = {}) => enc(JSON.stringify({ manifest_version: 3, version: `${version}.1000`, version_name: version, ...extra }))
    const files = { 'manifest.json': manifest(VERSION, { key: 'MIIB' }), 'sw.js': enc('x'), 'content.json': enc('{}') }
    const zip = join(built, `yoda-tester-${VERSION}.zip`)
    writeFileSync(zip, zipSync(files))
    const hash = (await app.inject({ url: '/extension/latest' })).json().contentHash as string
    expect(hash).toMatch(/^sha256:[0-9a-f]{64}$/)
    // The same algorithm as the build and the store script: the store package of another version hashes the same.
    expect(hash).toBe(await extensionContentHash({ 'manifest.json': manifest('9.9.9'), 'sw.js': enc('x') }))
    expect(await zipContentHash(zip)).toBe(hash)
    // A rewritten zip is hashed again.
    writeFileSync(zip, zipSync({ ...files, 'sw.js': enc('y') }))
    expect(await zipContentHash(zip)).not.toBe(hash)
  })

  it('latest is null when there is none', async () => {
    writeFileSync(join(built, 'yoda-tester-0.0.1.zip'), 'old')
    const res = await app.inject({ url: '/extension/latest' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toBeNull()
  })

  it('updates.xml names the official id, the manifest version and the CRX URL under PORTAL_URL', async () => {
    writeFileSync(join(built, `yoda-tester-${VERSION}.zip`), 'zip')
    writeFileSync(join(signed, `yoda-tester-${VERSION}.crx`), 'crx')
    const res = await app.inject({ url: '/extension/updates.xml' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toMatch(/^application\/xml/)
    expect(res.headers['x-content-type-options']).toBe('nosniff')
    expect(res.body).toBe(
      [
        "<?xml version='1.0' encoding='UTF-8'?>",
        "<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>",
        `  <app appid='${OFFICIAL_EXTENSION_ID}'>`,
        `    <updatecheck codebase='http://localhost:3000/api/extension/download/yoda-tester-${VERSION}.crx' version='${manifestVersion(VERSION).version}' />`,
        '  </app>',
        '</gupdate>',
        '',
      ].join('\n'),
    )
    // The Yoda Tester page's managed section shows when, and only when, updates.xml answers.
    expect((await app.inject({ url: '/extension/latest' })).json().crxUrl).toBe(`http://localhost:3000/api/extension/download/yoda-tester-${VERSION}.crx`)
  })

  it('404 without a CRX, without an official id, and when disabled', async () => {
    writeFileSync(join(built, `yoda-tester-${VERSION}.zip`), 'zip')
    // A release made without EXTENSION_CRX_KEY: the zip only.
    expect((await app.inject({ url: '/extension/updates.xml' })).statusCode).toBe(404)
    // Another version's CRX is not this one's.
    writeFileSync(join(signed, 'yoda-tester-0.0.1.crx'), 'old')
    expect((await app.inject({ url: '/extension/updates.xml' })).statusCode).toBe(404)
    writeFileSync(join(signed, `yoda-tester-${VERSION}.crx`), 'crx')
    expect((await app.inject({ url: '/extension/updates.xml' })).statusCode).toBe(200)
    // No official ID (no keys/yoda-reporter.pub): no managed install, and the Yoda Tester page hides it.
    app.deps.config.extensionOfficialId = null
    expect((await app.inject({ url: '/extension/updates.xml' })).statusCode).toBe(404)
    expect((await app.inject({ url: '/extension/latest' })).json().crxUrl).toBeNull()
    app.deps.config.extensionOfficialId = undefined
    app.deps.settings = { get: (k: string) => (k === 'extension.enabled' ? false : undefined) } as never
    expect((await app.inject({ url: '/extension/updates.xml' })).statusCode).toBe(404)
  })

  it('escapes a publicUrl with &', async () => {
    const xml = updatesXml({ id: 'a'.repeat(32), version: '1.2.0.1000', codebase: "https://yoda.example.org/x?a=1&b='2'<c>/yoda-tester-1.2.0.crx" })
    expect(xml).toContain("codebase='https://yoda.example.org/x?a=1&amp;b=&apos;2&apos;&lt;c&gt;/yoda-tester-1.2.0.crx'")
    expect(xml).not.toMatch(/&(?!amp;|apos;|lt;|gt;|quot;)/)
    writeFileSync(join(signed, `yoda-tester-${VERSION}.crx`), 'crx')
    app.deps.config.portalUrl = 'https://yoda.example.org/a&b'
    const res = await app.inject({ url: '/extension/updates.xml' })
    expect(res.body).toContain(`codebase='https://yoda.example.org/a&amp;b/api/extension/download/yoda-tester-${VERSION}.crx'`)
  })
})
