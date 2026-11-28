import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { manifestVersion, OFFICIAL_EXTENSION_ID } from '@yoda/shared'
import { findExtensionFile, latestExtension, updatesXml } from '../src/extension/files.js'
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
    writeFileSync(join(built, `yoda-reporter-${VERSION}.zip`), 'zip')
    for (const f of ['..%2Fsecret.txt', 'secret.txt', 'yoda-reporter-9.9.9.zip', 'yoda-reporter-1.2.0.exe', `..%2F..%2Fbuilt%2Fyoda-reporter-${VERSION}.zip`]) {
      const res = await app.inject({ url: `/extension/download/${f}` })
      expect(res.statusCode, f).toBe(404)
    }
    expect(await findExtensionFile([built], '../secret.txt')).toBeNull()
    // A symlink named like a release file is never followed.
    symlinkSync(join(root, 'secret.txt'), join(signed, 'yoda-reporter-9.9.8.zip'))
    expect((await app.inject({ url: '/extension/download/yoda-reporter-9.9.8.zip' })).statusCode).toBe(404)
  })

  it('both routes answer 404 while the extension is disabled', async () => {
    writeFileSync(join(built, `yoda-reporter-${VERSION}.zip`), 'zip')
    app.deps.settings = { get: (k: string) => (k === 'extension.enabled' ? false : undefined) } as never
    expect((await app.inject({ url: '/extension/latest' })).statusCode).toBe(404)
    expect((await app.inject({ url: `/extension/download/yoda-reporter-${VERSION}.zip` })).statusCode).toBe(404)
  })

  it('serves the zip and the crx with their types; the first directory holding a file wins', async () => {
    writeFileSync(join(built, `yoda-reporter-${VERSION}.zip`), 'built-zip')
    writeFileSync(join(signed, `yoda-reporter-${VERSION}.zip`), 'signed-zip')
    writeFileSync(join(signed, `yoda-reporter-${VERSION}.crx`), 'crx')
    const zip = await app.inject({ url: `/extension/download/yoda-reporter-${VERSION}.zip` })
    expect(zip.statusCode).toBe(200)
    expect(zip.body).toBe('signed-zip')
    expect(zip.headers['content-type']).toBe('application/zip')
    expect(zip.headers['x-content-type-options']).toBe('nosniff')
    expect(zip.headers['content-disposition']).toBe(`attachment; filename="yoda-reporter-${VERSION}.zip"`)
    expect(zip.headers['content-length']).toBe('10')
    const crx = await app.inject({ url: `/extension/download/yoda-reporter-${VERSION}.crx` })
    expect(crx.headers['content-type']).toBe('application/x-chrome-extension')
  })

  it('latest finds the zip for VERSION', async () => {
    writeFileSync(join(built, `yoda-reporter-${VERSION}.zip`), 'zip')
    const res = await app.inject({ url: '/extension/latest' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ version: VERSION, zipUrl: `http://localhost:3000/api/extension/download/yoda-reporter-${VERSION}.zip`, crxUrl: null })
    writeFileSync(join(signed, `yoda-reporter-${VERSION}.crx`), 'crx')
    expect((await latestExtension([signed, built], VERSION, 'https://yoda.example.org/'))?.crxUrl).toBe(`https://yoda.example.org/api/extension/download/yoda-reporter-${VERSION}.crx`)
  })

  it('latest is null when there is none', async () => {
    writeFileSync(join(built, 'yoda-reporter-0.0.1.zip'), 'old')
    const res = await app.inject({ url: '/extension/latest' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toBeNull()
  })

  it('updates.xml names the official id, the manifest version and the CRX URL under PORTAL_URL', async () => {
    writeFileSync(join(built, `yoda-reporter-${VERSION}.zip`), 'zip')
    writeFileSync(join(signed, `yoda-reporter-${VERSION}.crx`), 'crx')
    const res = await app.inject({ url: '/extension/updates.xml' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toMatch(/^application\/xml/)
    expect(res.headers['x-content-type-options']).toBe('nosniff')
    expect(res.body).toBe(
      [
        "<?xml version='1.0' encoding='UTF-8'?>",
        "<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>",
        `  <app appid='${OFFICIAL_EXTENSION_ID}'>`,
        `    <updatecheck codebase='http://localhost:3000/api/extension/download/yoda-reporter-${VERSION}.crx' version='${manifestVersion(VERSION).version}' />`,
        '  </app>',
        '</gupdate>',
        '',
      ].join('\n'),
    )
    // The Help page's managed section shows when, and only when, updates.xml answers.
    expect((await app.inject({ url: '/extension/latest' })).json().crxUrl).toBe(`http://localhost:3000/api/extension/download/yoda-reporter-${VERSION}.crx`)
  })

  it('404 without a CRX, without an official id, and when disabled', async () => {
    writeFileSync(join(built, `yoda-reporter-${VERSION}.zip`), 'zip')
    // A release made without EXTENSION_CRX_KEY: the zip only.
    expect((await app.inject({ url: '/extension/updates.xml' })).statusCode).toBe(404)
    // Another version's CRX is not this one's.
    writeFileSync(join(signed, 'yoda-reporter-0.0.1.crx'), 'old')
    expect((await app.inject({ url: '/extension/updates.xml' })).statusCode).toBe(404)
    writeFileSync(join(signed, `yoda-reporter-${VERSION}.crx`), 'crx')
    expect((await app.inject({ url: '/extension/updates.xml' })).statusCode).toBe(200)
    // No official ID (no keys/yoda-reporter.pub): no managed install, and the Help page hides it.
    app.deps.config.extensionOfficialId = null
    expect((await app.inject({ url: '/extension/updates.xml' })).statusCode).toBe(404)
    expect((await app.inject({ url: '/extension/latest' })).json().crxUrl).toBeNull()
    app.deps.config.extensionOfficialId = undefined
    app.deps.settings = { get: (k: string) => (k === 'extension.enabled' ? false : undefined) } as never
    expect((await app.inject({ url: '/extension/updates.xml' })).statusCode).toBe(404)
  })

  it('escapes a publicUrl with &', async () => {
    const xml = updatesXml({ id: 'a'.repeat(32), version: '1.2.0.1000', codebase: "https://yoda.example.org/x?a=1&b='2'<c>/yoda-reporter-1.2.0.crx" })
    expect(xml).toContain("codebase='https://yoda.example.org/x?a=1&amp;b=&apos;2&apos;&lt;c&gt;/yoda-reporter-1.2.0.crx'")
    expect(xml).not.toMatch(/&(?!amp;|apos;|lt;|gt;|quot;)/)
    writeFileSync(join(signed, `yoda-reporter-${VERSION}.crx`), 'crx')
    app.deps.config.portalUrl = 'https://yoda.example.org/a&b'
    const res = await app.inject({ url: '/extension/updates.xml' })
    expect(res.body).toContain(`codebase='https://yoda.example.org/a&amp;b/api/extension/download/yoda-reporter-${VERSION}.crx'`)
  })
})
