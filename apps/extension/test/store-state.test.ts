import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { unzipSync, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { compareVersions, decide, next, packageHash, parseState, type State, type StoreState } from '../scripts/store-state'
import { type Deps, type Publishers, send, StoreError, type StoreResult } from '../scripts/store'

const enc = (s: string) => new TextEncoder().encode(s)
const manifest = (version: string, extra: Record<string, unknown> = {}) =>
  enc(JSON.stringify({ manifest_version: 3, name: 'x', version: `${version}.1000`, version_name: version, permissions: ['storage'], ...extra }, null, 2))
const storeZip = (version: string, sw = 'console.log(1)', extra: Record<string, unknown> = {}, epoch = new Date('1980-01-01T00:00:00Z')) =>
  zipSync({ 'manifest.json': [manifest(version, extra), { mtime: epoch }], 'sw.js': [enc(sw), { mtime: epoch }], 'icons/16.png': [enc('png'), { mtime: epoch }] })

describe('packageHash', () => {
  it('ignores the manifest version, key order and zip metadata', async () => {
    const a = await packageHash(storeZip('1.30.0'))
    expect(a).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(await packageHash(storeZip('1.31.0'))).toBe(a)
    expect(await packageHash(storeZip('1.31.0', 'console.log(1)', {}, new Date('2020-01-01T00:00:00Z')))).toBe(a)
    const reordered = zipSync({ 'sw.js': enc('console.log(1)'), 'icons/16.png': enc('png'), 'manifest.json': enc(JSON.stringify({ version_name: '9.9.9', permissions: ['storage'], version: '9.9.9.1000', name: 'x', manifest_version: 3 })) })
    expect(await packageHash(reordered)).toBe(a)
  })

  it('changes with any code, asset or other manifest field', async () => {
    const a = await packageHash(storeZip('1.30.0'))
    expect(await packageHash(storeZip('1.30.0', 'console.log(2)'))).not.toBe(a)
    expect(await packageHash(storeZip('1.30.0', 'console.log(1)', { permissions: ['storage', 'tabs'] }))).not.toBe(a)
    expect(await packageHash(zipSync({ 'manifest.json': manifest('1.30.0'), 'sw.js': enc('console.log(1)') }))).not.toBe(a)
    // A renamed file is a change even with the same bytes.
    expect(await packageHash(zipSync({ 'manifest.json': manifest('1.30.0'), 'sw.js': enc('console.log(1)'), 'icons/32.png': enc('png') }))).not.toBe(a)
  })

  it('leaves out key, update_url and content.json: the self-hosted, store and store-installed packages hash the same', async () => {
    const a = await packageHash(storeZip('1.30.0'))
    expect(await packageHash(storeZip('1.30.0', 'console.log(1)', { key: 'MIIB', update_url: 'https://clients2.google.com/service/update2/crx' }))).toBe(a)
    const withContent = zipSync({ ...Object.fromEntries(Object.entries(unzipSync(storeZip('1.30.0')))), 'content.json': enc('{"contentHash":"x"}') })
    expect(await packageHash(withContent)).toBe(a)
  })

  it('refuses a zip without a manifest', async () => {
    await expect(packageHash(zipSync({ 'sw.js': enc('x') }))).rejects.toThrow(/manifest/)
  })
})

describe('compareVersions', () => {
  it('compares numerically', () => {
    expect(compareVersions('1.10.0', '1.9.9')).toBe(1)
    expect(compareVersions('1.9.0', '1.10.0')).toBe(-1)
    expect(compareVersions('1.30.0', '1.30.0')).toBe(0)
  })
})

const H1 = 'sha256:one'
const H2 = 'sha256:two'
const sentAt = (version: string, hash: string): StoreState => ({ sent: { version, hash, at: '2026-12-01T00:00:00.000Z' }, pending: null, last: 'published' })

describe('decide', () => {
  it('uploads when nothing was sent yet', () => {
    expect(decide(undefined, { version: '1.31.0', hash: H1 })).toMatchObject({ upload: true })
    expect(decide({ sent: null, pending: null, last: 'skipped' }, { version: '1.31.0', hash: H1 })).toMatchObject({ upload: true })
  })

  it('skips the content already sent', () => {
    expect(decide(sentAt('1.30.0', H1), { version: '1.31.0', hash: H1 })).toEqual({ upload: false, outcome: 'unchanged', reason: 'Yoda Tester unchanged since 1.30.0' })
  })

  it('uploads changed content, also when a pending one was never sent', () => {
    expect(decide(sentAt('1.30.0', H1), { version: '1.31.0', hash: H2 })).toEqual({ upload: true, reason: 'changed since 1.30.0' })
    expect(decide({ ...sentAt('1.30.0', H1), pending: { version: '1.31.0', hash: H2 } }, { version: '1.32.0', hash: H2 })).toMatchObject({ upload: true })
  })

  it('never sends a version older than the one sent, unless forced', () => {
    expect(decide(sentAt('1.31.0', H1), { version: '1.30.0', hash: H2 })).toMatchObject({ upload: false, outcome: 'older' })
    expect(decide(sentAt('1.31.0', H1), { version: '1.31.0', hash: H1 }, true)).toEqual({ upload: true, reason: 'forced' })
  })
})

describe('next', () => {
  const pkg = { version: '1.31.0', hash: H2 }
  const at = '2026-12-03T00:00:00.000Z'
  it('records a published package as sent and clears pending', () => {
    expect(next({ ...sentAt('1.30.0', H1), pending: { version: '1.30.5', hash: 'x' } }, pkg, 'published', at)).toEqual({ sent: { ...pkg, at }, pending: null, last: 'published' })
  })
  it('keeps the sent one and records pending while in review or after a failure', () => {
    expect(next(sentAt('1.30.0', H1), pkg, 'in-review', at)).toEqual({ sent: sentAt('1.30.0', H1).sent, pending: pkg, last: 'in-review' })
    expect(next(undefined, pkg, 'failed', at)).toEqual({ sent: null, pending: pkg, last: 'failed' })
  })
  it('clears pending when the content is the one sent, keeps everything when skipped', () => {
    expect(next({ ...sentAt('1.30.0', H2), pending: { version: '1.30.5', hash: 'x' } }, pkg, 'unchanged', at).pending).toBeNull()
    expect(next(undefined, pkg, 'skipped', at)).toEqual({ sent: null, pending: null, last: 'skipped' })
  })
})

describe('parseState', () => {
  it('reads nothing as null and refuses a foreign file', () => {
    expect(parseState(null)).toBeNull()
    expect(parseState(' ')).toBeNull()
    expect(() => parseState('{"schema":2}')).toThrow(/schema 1/)
    expect(parseState('{"schema":1,"package":{"version":"1.30.0","hash":"h"},"stores":{}}')?.stores.edge).toEqual({ sent: null, pending: null, last: null })
  })
})

describe('send', () => {
  const dir = mkdtempSync(join(tmpdir(), 'store-state-'))
  const write = (name: string, zip: Uint8Array) => {
    const p = join(dir, name)
    writeFileSync(p, zip)
    return p
  }
  const zip30 = write('a.zip', storeZip('1.30.0'))
  const zip31same = write('b.zip', storeZip('1.31.0'))
  const zip32changed = write('c.zip', storeZip('1.32.0', 'console.log(2)'))
  const deps = (log: string[]): Deps => ({ fetch: (() => Promise.reject(new Error('no network'))) as unknown as typeof fetch, sleep: async () => {}, log: (l) => log.push(l), now: () => Date.parse('2026-12-03T00:00:00Z') })
  const publishers = (chrome: StoreResult | Error, edge: StoreResult | Error, calls: string[]): Publishers => ({
    chrome: async () => {
      calls.push('chrome')
      if (chrome instanceof Error) throw chrome
      return chrome
    },
    edge: async () => {
      calls.push('edge')
      if (edge instanceof Error) throw edge
      return edge
    },
  })
  const run = async (zip: string, version: string, prev: State | null, chrome: StoreResult | Error, edge: StoreResult | Error, force = false) => {
    const calls: string[] = []
    const log: string[] = []
    const r = await send(zip, version, prev ? JSON.stringify(prev) : null, { env: {}, force, deps: deps(log), publishers: publishers(chrome, edge, calls) })
    return { ...r, calls, log }
  }

  it('walks a release series: first upload, unchanged, in review, then the pending change goes up', async () => {
    // First release with the rule: nothing recorded, both stores get it; Edge is not set up.
    const r1 = await run(zip30, '1.30.0', null, 'published', 'skipped')
    expect(r1.calls).toEqual(['chrome', 'edge'])
    expect(r1.state.stores.chrome.sent?.version).toBe('1.30.0')
    expect(r1.state.stores.edge.sent).toBeNull()

    // Same code at 1.31.0: Chrome is not touched; Edge (never sent) is tried again.
    const r2 = await run(zip31same, '1.31.0', r1.state, 'published', 'skipped')
    expect(r2.calls).toEqual(['edge'])
    expect(r2.lines[0]).toBe('Yoda Tester unchanged since 1.30.0; Chrome Web Store not updated.')
    expect(r2.state.stores.chrome.sent?.version).toBe('1.30.0')
    expect(r2.state.package.version).toBe('1.31.0')

    // Changed at 1.32.0 while 1.30.0 is still in review: recorded as pending.
    const r3 = await run(zip32changed, '1.32.0', r2.state, 'in-review', 'skipped')
    expect(r3.calls).toEqual(['chrome', 'edge'])
    expect(r3.state.stores.chrome).toMatchObject({ sent: { version: '1.30.0' }, pending: { version: '1.32.0' }, last: 'in-review' })
    expect(r3.lines[0]).toMatch(/1\.32\.0 is pending/)

    // The same 1.32.0 package again (the Stores workflow after the review ended): it goes up now.
    const r4 = await run(zip32changed, '1.32.0', r3.state, 'published', 'skipped')
    expect(r4.calls).toEqual(['chrome', 'edge'])
    expect(r4.state.stores.chrome).toMatchObject({ sent: { version: '1.32.0' }, pending: null, last: 'published' })

    // And once more: unchanged, nothing sent.
    const r5 = await run(zip32changed, '1.32.0', r4.state, 'published', 'skipped')
    expect(r5.calls).toEqual(['edge'])
    expect(r5.failed).toBe(false)
  })

  it('force uploads unchanged content', async () => {
    const r1 = await run(zip30, '1.30.0', null, 'published', 'published')
    const r2 = await run(zip31same, '1.31.0', r1.state, 'published', 'published', true)
    expect(r2.calls).toEqual(['chrome', 'edge'])
    expect(r2.state.stores.edge.sent?.version).toBe('1.31.0')
  })

  it('a failing store is recorded as pending and does not stop the other', async () => {
    const r = await run(zip30, '1.30.0', null, new StoreError('HTTP 500'), 'published')
    expect(r.failed).toBe(true)
    expect(r.calls).toEqual(['chrome', 'edge'])
    expect(r.state.stores.chrome).toMatchObject({ sent: null, pending: { version: '1.30.0' }, last: 'failed' })
    expect(r.state.stores.edge.sent?.version).toBe('1.30.0')
    expect(r.log).toContain('::error::HTTP 500')
  })
})
