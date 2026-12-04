import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { bufferPlaylist, buildLine, commitUrl, galleryOf, nextBufferPart, orderAttachments, parseLog, safeHttpUrl } from '../app/utils/defectView'

describe('parseLog', () => {
  it('drops invalid entries and counts them, and caps at 500', () => {
    const good = { t: 1, level: 'error', message: 'boom' }
    const text = JSON.stringify([good, { t: 'x' }, { ...good, message: 'x'.repeat(2049) }, ...Array.from({ length: 600 }, (_, i) => ({ ...good, t: i }))])
    const r = parseLog(text, 'console')
    expect(r.entries).toHaveLength(500)
    expect(r.dropped).toBe(2 + 101)
  })
  it('a message with <script> stays a plain string', () => {
    const r = parseLog(JSON.stringify([{ t: 1, level: 'log', message: '<script>alert(1)</script>' }]), 'console')
    expect(r.entries[0]!.message).toBe('<script>alert(1)</script>')
    const card = readFileSync(new URL('../app/components/workItem/DefectCard.vue', import.meta.url), 'utf8')
    expect(card).not.toContain('v-html')
    expect(card).not.toContain('innerHTML')
  })
  it('network entries lose unknown keys (no headers or bodies)', () => {
    const r = parseLog(JSON.stringify([{ t: 1, method: 'GET', url: 'https://api.example.org/x', status: 500, durationMs: 12, failed: true, kind: 'fetch', headers: { a: 1 } }]), 'network')
    expect(r.entries[0]).not.toHaveProperty('headers')
  })
  it('bad JSON gives nothing', () => {
    expect(parseLog('not json', 'console')).toEqual({ entries: [], dropped: 0 })
    expect(parseLog('{"a":1}', 'network')).toEqual({ entries: [], dropped: 0 })
  })
})

describe('orderAttachments', () => {
  it('screenshots, then video and buffer, then logs', () => {
    const list = ['network', 'console', 'video', null, 'screenshot_full', 'buffer', 'screenshot'].map((role, i) => ({ role: role as never, fileName: `f${i}` }))
    expect(orderAttachments(list).map((a) => a.role)).toEqual(['screenshot', 'screenshot_full', 'video', 'buffer', 'console', 'network', null])
  })
})

describe('several captures (1.38)', () => {
  const c = (id: string, role: string, index: number | null, segment?: number) => ({ id, role: role as never, fileName: `${id}.x`, purgedAt: null, capture: index === null ? null : { index, caption: '', ...(segment ? { segment } : {}) } })
  it('orders captures by their place, a buffer\'s parts in turn, before logs', () => {
    const list = [c('log', 'console', null), c('v', 'video', 2), c('b2', 'buffer', 1, 2), c('s', 'screenshot', 0), c('b1', 'buffer', 1, 1), c('old', 'screenshot', null)]
    expect(orderAttachments(list).map((a) => a.id)).toEqual(['s', 'b1', 'b2', 'v', 'old', 'log'])
    const g = galleryOf(list)
    expect(g.media.map((a) => a.id)).toEqual(['s', 'b1', 'b2', 'v', 'old'])
    expect(g.logs.map((a) => a.id)).toEqual(['log'])
  })
  it('plays a buffer\'s next part, never another buffer\'s', () => {
    const list = [c('a1', 'buffer', 0, 1), c('a2', 'buffer', 0, 2), c('b1', 'buffer', 3, 1)]
    expect(nextBufferPart(list, list[0]!)?.id).toBe('a2')
    expect(nextBufferPart(list, list[1]!)).toBeUndefined()
  })
  it('the card shows a gallery with captions', () => {
    const card = readFileSync(new URL('../app/components/workItem/DefectCard.vue', import.meta.url), 'utf8')
    expect(card).toContain('data-testid="defect-gallery"')
    expect(card).toContain('a.capture?.caption')
  })
})

describe('bufferPlaylist', () => {
  it('the buffer parts in order (buffer-1, buffer-2, … buffer-10), skipping removed ones and other files', () => {
    const a = (id: string, role: string, fileName: string, purgedAt: string | null = null) => ({ id, role: role as never, fileName, purgedAt })
    const list = [a('v', 'video', 'video.webm'), a('b10', 'buffer', 'buffer-10.webm'), a('b2', 'buffer', 'buffer-2.webm'), a('b1', 'buffer', 'buffer-1.webm'), a('b3', 'buffer', 'buffer-3.webm', '2026-11-01T00:00:00Z')]
    expect(bufferPlaylist(list).map((x) => x.id)).toEqual(['b1', 'b2', 'b10'])
    expect(bufferPlaylist([a('v', 'video', 'video.webm')])).toEqual([])
  })
  it('the card plays the parts back to back', () => {
    const card = readFileSync(new URL('../app/components/workItem/DefectCard.vue', import.meta.url), 'utf8')
    expect(card).toContain('bufferPlaylist')
    expect(card).toMatch(/@ended=/)
  })
})

describe('buildLine and links', () => {
  it('joins the parts and shortens the commit', () => {
    expect(buildLine({ repo: 'his/opd-web', branch: 'main', commit: 'a1b2c3d4e5f6a7b8c9d0', env: 'review', source: 'meta' })).toBe('his/opd-web · main · a1b2c3d4e5f6 · review')
    expect(buildLine({ commit: 'a1b2c3d', source: 'manual' })).toBe('a1b2c3d')
    expect(buildLine(null)).toBe('')
  })
  it('links a commit only for a linked repo and a hex sha', () => {
    const repos = [{ pathWithNamespace: 'his/opd-web', webUrl: 'https://gitlab.example.org/his/opd-web' }]
    expect(commitUrl({ repo: 'his/opd-web', commit: 'a1b2c3d', source: 'meta' }, repos)).toBe('https://gitlab.example.org/his/opd-web/-/commit/a1b2c3d')
    expect(commitUrl({ repo: 'other/x', commit: 'a1b2c3d', source: 'meta' }, repos)).toBeNull()
    expect(commitUrl({ repo: 'his/opd-web', commit: 'javascript:alert(1)', source: 'meta' }, repos)).toBeNull()
  })
  it('opens only http(s) page URLs', () => {
    expect(safeHttpUrl('https://app.example.org/opd?visit=1')).toBe('https://app.example.org/opd?visit=1')
    expect(safeHttpUrl('javascript:alert(1)')).toBeNull()
  })
})

describe('the Yoda Tester page', () => {
  const load = (f: string) => JSON.parse(readFileSync(new URL(`../i18n/locales/${f}`, import.meta.url), 'utf8'))
  it('is in the staff rail and says nothing is masked', async () => {
    const { navItemsFor } = await import('../app/utils/nav')
    expect(navItemsFor({ id: 'x', username: 'u', displayName: 'U', email: null, isStaff: true, isAdmin: false }).map((i) => i.to)).toContain('/tester')
    for (const f of ['th.json', 'en.json']) {
      const l = load(f)
      expect(typeof l.tester.noMasking).toBe('string')
      expect(typeof l.defect.removed).toBe('string')
    }
    const page = readFileSync(new URL('../app/pages/tester.vue', import.meta.url), 'utf8')
    expect(page).toContain('/extension/latest')
    expect(page).toContain('build:zip')
    // "Install Yoda Tester": the store when an admin set its page, else the zip steps.
    expect(page).toContain("reporterInstall(config.value?.extension, userAgent.value)")
    expect(page).toContain('data-testid="tester-install-store"')
    expect(page).toMatch(/<template v-else>[\s\S]*data-testid="tester-install"/)
    for (const f of ['th.json', 'en.json']) expect(typeof load(f).tester.installButton, f).toBe('string')
    // Its own rail item, named for the extension, with the extension's icon; /help (the old page) redirects.
    const reporter = navItemsFor({ id: 'x', username: 'u', displayName: 'U', email: null, isStaff: true, isAdmin: false }).find((i) => i.to === '/tester')!
    expect(reporter).toMatchObject({ key: 'nav.tester', image: '/tester-icon.png' })
    // The extension's name lives in one key per language (tester.name); every other message links to it, and it
    // equals the extension's own name (its UI's app.name and the store name in _locales), so a rename is one edit each.
    const ext = (f: string) => JSON.parse(readFileSync(new URL(`../../extension/${f}`, import.meta.url), 'utf8'))
    for (const lang of ['th', 'en']) {
      const l = load(`${lang}.json`)
      expect(l.nav.tester).toBe("@:{'tester.name'}")
      expect(l.tester.title).toBe("@:{'tester.name'}")
      expect(JSON.stringify(l).split(l.tester.name).length - 1, lang).toBe(1)
      expect(ext(`src/i18n/${lang}.json`).app.name, lang).toBe(l.tester.name)
      expect(ext(`public/_locales/${lang}/messages.json`).extName.message, lang).toBe(l.tester.name)
    }
    expect(readFileSync(new URL('../app/pages/help.vue', import.meta.url), 'utf8')).toContain("definePageMeta({ redirect: '/tester' })")
  })
})
