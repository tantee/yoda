import { MOCK_HTML_MAX_BYTES } from '@yoda/shared'
import { strToU8, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { buildPrototypeIsolated, PROTO_QUEUE_MAX, PrototypeRefused, prototypeWorkerLoad } from '../src/workspace/prototype-isolated.js'
import { buildPrototype, inlinePrototypePage, PAGE_BUILT_MAX, PROTO_ENTRIES_MAX, prototypeClickThroughs, readPrototypeZip } from '../src/workspace/prototype-zip.js'

// Security review of PR #199 (B1, M1): a runner's prototype zip is hostile. Real (not declared) sizes are counted,
// the page scans are linear, and the whole read runs in one bounded worker, never on core's event loop.

const enc = (s: string) => strToU8(s)
const files = (o: Record<string, string | Uint8Array>) => new Map(Object.entries(o).map(([k, v]) => [k, typeof v === 'string' ? enc(v) : v]))

/** Every entry's declared (uncompressed) size set to 1, in the local headers and the central directory. */
function declareTiny(zip: Uint8Array): Uint8Array {
  const out = zip.slice()
  const v = new DataView(out.buffer)
  for (let i = 0; i + 4 <= out.length; i++) {
    const sig = v.getUint32(i, true)
    if (sig === 0x04034b50) v.setUint32(i + 22, 1, true)
    else if (sig === 0x02014b50) v.setUint32(i + 24, 1, true)
  }
  return out
}

/** Event-loop ticks while `p` runs: a blocked loop gets none. */
async function ticksDuring<T>(p: Promise<T>): Promise<{ ticks: number; result: PromiseSettledResult<T> }> {
  let ticks = 0
  const t = setInterval(() => ticks++, 10)
  const result = (await Promise.allSettled([p]))[0]!
  clearInterval(t)
  return { ticks, result }
}

const SCREENS = enc(JSON.stringify({ screens: [{ key: 'list', title: 'List', path: 'index.html' }] }))

describe('reading the zip: real sizes, not declared ones', () => {
  it('an entry that declares 1 byte but inflates past 5 MB is refused as soon as it passes', () => {
    const zip = declareTiny(zipSync({ 'prototype/screens.json': SCREENS, 'prototype/index.html': new Uint8Array(64 * 1024 * 1024) }, { level: 9 }))
    expect(zip.length).toBeLessThan(200_000)
    const t0 = Date.now()
    expect(() => readPrototypeZip(zip)).toThrow(/zip_too_large/)
    // Stopped at the limit, not after inflating the whole 64 MB.
    expect(Date.now() - t0).toBeLessThan(1500)
  })

  it('many entries under 5 MB each are refused past 40 MB in all', () => {
    const entries: Record<string, Uint8Array> = {}
    for (let i = 0; i < 12; i++) entries[`prototype/p${i}.html`] = new Uint8Array(4 * 1024 * 1024)
    expect(() => readPrototypeZip(declareTiny(zipSync(entries, { level: 9 })))).toThrow(/zip_too_large/)
  })

  it(`more than ${PROTO_ENTRIES_MAX} entries are refused; kinds a page never uses are not inflated`, () => {
    const many: Record<string, Uint8Array> = {}
    for (let i = 0; i <= PROTO_ENTRIES_MAX; i++) many[`prototype/f${i}.txt`] = enc('x')
    expect(() => readPrototypeZip(zipSync(many))).toThrow(/zip_too_many/)
    const read = readPrototypeZip(zipSync({ 'prototype/index.html': enc('<p>x</p>'), 'prototype/big.bin': new Uint8Array(30 * 1024 * 1024) }, { level: 9 }))
    expect([...read.keys()]).toEqual(['index.html'])
  })

  it('a damaged zip is refused (or yields nothing), never thrown as anything else', () => {
    const zip = zipSync({ 'prototype/index.html': enc('<p>hello hello hello</p>'.repeat(200)) }, { level: 9 })
    for (const bad of [zip.slice(0, zip.length >> 1), (() => { const b = zip.slice(); b.fill(0xff, 50, zip.length - 60); return b })(), new Uint8Array([1, 2, 3])]) {
      try {
        expect(readPrototypeZip(bad).has('index.html')).toBe(false)
      } catch (err) {
        expect((err as Error).constructor.name).toBe('ProtoRefused')
      }
    }
  })
})

describe('making a page self-contained: linear on any page', () => {
  const quick = (page: string, extra: Record<string, string | Uint8Array> = {}) => {
    const t0 = Date.now()
    let out = ''
    try {
      out = inlinePrototypePage(files({ 'index.html': page, ...extra }), 'index.html')
    } catch (err) {
      out = (err as Error).message
    }
    return { ms: Date.now() - t0, out }
  }
  const room = MOCK_HTML_MAX_BYTES - 1000

  it('url( × N in a <style>, <link × N, <img × N, <style × N, style=" × N: each well under a second', () => {
    const pages = [
      `<style>${'url('.repeat(Math.floor(room / 4))}</style>`,
      '<link '.repeat(Math.floor(room / 6)),
      '<img src="'.repeat(Math.floor(room / 10)),
      '<style>'.repeat(Math.floor(room / 7)),
      ' style="'.repeat(Math.floor(room / 8)),
      `<p style="${'url('.repeat(Math.floor(room / 5))}">`,
      '<a href="'.repeat(Math.floor(room / 9)),
    ]
    for (const p of pages) {
      const { ms } = quick(p)
      expect(ms, p.slice(0, 20)).toBeLessThan(1000)
      const t0 = Date.now()
      prototypeClickThroughs(p, 'index.html', [{ path: 'index.html' }])
      expect(Date.now() - t0, `clicks ${p.slice(0, 20)}`).toBeLessThan(1000)
    }
  })

  it('one stylesheet linked a thousand times is inlined once within the budget, never past the page limit', () => {
    const css = `.a{color:red}${' '.repeat(399_000)}`
    const { out, ms } = quick('<link rel="stylesheet" href="a.css">'.repeat(1400), { 'a.css': css })
    expect(ms).toBeLessThan(2000)
    expect(out.length).toBeLessThanOrEqual(PAGE_BUILT_MAX)
    // The budget (a stored page's size, less the page) holds the one copy; the other links are dropped.
    expect(out.split('<style>').length - 1).toBe(Math.floor((MOCK_HTML_MAX_BYTES - 1400 * 36) / css.length))
  })

  it('re-review L3: an unclosed tag or url( repeated is one pass; a picture is measured before it is encoded', () => {
    const screens = [{ path: 'index.html' }]
    for (const p of ['<a '.repeat(400_000), `<a href="${'x'.repeat(1000)}`.repeat(1000)]) {
      const t0 = Date.now()
      expect(prototypeClickThroughs(p, 'index.html', screens)).toBe(p)
      expect(Date.now() - t0, p.slice(0, 12)).toBeLessThan(1000)
    }
    for (const p of [`<style>${'url("'.repeat(Math.floor(room / 5))}</style>`, `<style>${"url('".repeat(Math.floor(room / 5))}</style>`, `<style>${'url( a'.repeat(Math.floor(room / 6))}</style>`]) {
      const { ms } = quick(p)
      expect(ms, p.slice(0, 14)).toBeLessThan(1000)
    }
    // 26 000 references to a 590 KB picture: past the budget at once, never base64'd (was about 15 GB of encoding).
    const img = quick('<img src=a.png>'.repeat(26_000), { 'a.png': new Uint8Array(590_000) })
    expect(img.ms).toBeLessThan(1000)
    expect(img.out).not.toContain('data:image/png')
  })

  it('characters whose lower case is longer (İ) do not shift what is inlined', () => {
    const page = `<p>${'İ'.repeat(50)}</p><LINK rel="stylesheet" href="s.css"><img src="a.png">`
    const { out } = quick(page, { 's.css': '.t{color:red}', 'a.png': new Uint8Array([1, 2, 3]) })
    expect(out).toBe(`<p>${'İ'.repeat(50)}</p><style>.t{color:red}</style><img src="data:image/png;base64,AQID">`)
  })

  it('a page larger than a stored mock page is refused before any work', () => {
    expect(quick(`<p>${'x'.repeat(MOCK_HTML_MAX_BYTES)}</p>`).out).toBe('mock_too_large')
  })

  it('still inlines what a normal page links, in any case and quoting', () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const { out } = quick(`<LINK REL=stylesheet HREF='a.css'><img class="x" SRC="i.png"><p style="background:url('i.png')">`, { 'a.css': '.b{background:url( i.png )}', 'i.png': png })
    expect(out.match(/data:image\/png;base64,/g)).toHaveLength(3)
    expect(out).toContain('<style>.b{background:url(data:image/png')
  })

  it('click-throughs keep the rest of the tag', () => {
    expect(prototypeClickThroughs(`<A id=x HREF='index.html' class="c">go</A>`, 'index.html', [{ path: 'index.html' }])).toBe(`<A id=x data-goto="S-1" class="c">go</A>`)
  })
})

/** Tests that start several workers or inflate a large zip: close to vitest's 5 s on a busy CI runner. */
const SLOW = 30_000

describe('the prototype worker', () => {
  it('refuses a declared-size bomb without blocking the event loop', async () => {
    const zip = declareTiny(zipSync({ 'prototype/screens.json': SCREENS, 'prototype/index.html': new Uint8Array(256 * 1024 * 1024) }, { level: 9 }))
    const { ticks, result } = await ticksDuring(buildPrototypeIsolated(zip, { keys: null, max: 12, view: true }))
    expect(result.status).toBe('rejected')
    expect((result as PromiseRejectedResult).reason).toBeInstanceOf(PrototypeRefused)
    expect((result as PromiseRejectedResult).reason.message).toBe('zip_too_large')
    expect(ticks).toBeGreaterThan(0)
  }, SLOW)

  it('builds the listed pages in the worker; a slow page does not block the loop', async () => {
    const slow = `<style>${'url('.repeat(90_000)}</style><a href="index.html">x</a>`
    const zip = zipSync({ 'prototype/screens.json': SCREENS, 'prototype/index.html': enc(slow) })
    const { ticks, result } = await ticksDuring(buildPrototypeIsolated(zip, { keys: null, max: 12, view: true }))
    expect(result.status).toBe('fulfilled')
    const built = (result as PromiseFulfilledResult<Awaited<ReturnType<typeof buildPrototypeIsolated>>>).value
    expect(built.screens.map((s) => s.key)).toEqual(['list'])
    expect('html' in built.pages.list! && built.pages.list.html).toContain('data-goto="S-1"')
    expect(ticks).toBeGreaterThan(0)
  })

  it(`one zip at a time: views wait behind at most ${PROTO_QUEUE_MAX}, the next is refused as busy`, async () => {
    const zip = zipSync({ 'prototype/screens.json': SCREENS, 'prototype/index.html': enc('<p>x</p>') })
    const all = Array.from({ length: PROTO_QUEUE_MAX + 2 }, () => buildPrototypeIsolated(zip.slice(), { keys: null, max: 12, view: true }).then(() => 'ok', (e: Error) => e.message))
    expect(prototypeWorkerLoad()).toEqual({ running: 1, waiting: PROTO_QUEUE_MAX })
    const got = await Promise.all(all)
    expect(got.filter((x) => x === 'mock_busy')).toHaveLength(1)
    expect(got.filter((x) => x === 'ok')).toHaveLength(PROTO_QUEUE_MAX + 1)
    // An import (`wait`) is never refused.
    const waits = Array.from({ length: PROTO_QUEUE_MAX + 2 }, () => buildPrototypeIsolated(zip.slice(), { keys: ['list'], max: 60, view: false }, { wait: true }).then(() => 'ok', (e: Error) => e.message))
    expect(await Promise.all(waits)).toEqual(Array(PROTO_QUEUE_MAX + 2).fill('ok'))
  }, SLOW)

  it('re-review M1: a loader reads the zip only in the worker\'s turn, one at a time; a view refused as busy reads nothing', async () => {
    const zip = zipSync({ 'prototype/screens.json': SCREENS, 'prototype/index.html': enc('<p>x</p>') })
    let reading = 0
    let most = 0
    const runningAtRead: number[] = []
    const loader = async () => {
      runningAtRead.push(prototypeWorkerLoad().running)
      reading++
      most = Math.max(most, reading)
      await new Promise((r) => setTimeout(r, 20))
      reading--
      return zip.slice()
    }
    const all = Array.from({ length: PROTO_QUEUE_MAX + 3 }, () => buildPrototypeIsolated(loader, { keys: null, max: 12, view: true }).then(() => 'ok', (e: Error) => e.message))
    const got = await Promise.all(all)
    expect(got.filter((x) => x === 'mock_busy')).toHaveLength(2)
    expect(runningAtRead).toEqual(Array(PROTO_QUEUE_MAX + 1).fill(1))
    expect(most).toBe(1)
    // Larger than allowed (the loader says null): the zip's own fault.
    await expect(buildPrototypeIsolated(async () => null, { keys: null, max: 12, view: true })).rejects.toMatchObject({ message: 'zip_too_large' })
    await expect(buildPrototypeIsolated(async () => null, { keys: null, max: 12, view: true })).rejects.toBeInstanceOf(PrototypeRefused)
    expect(prototypeWorkerLoad()).toEqual({ running: 0, waiting: 0 })
  }, SLOW)

  it('re-review 2 N2: a stalled storage read is aborted and the worker\'s place given back', async () => {
    let aborted = false
    const stalled = (signal: AbortSignal) =>
      new Promise<Uint8Array | null>(() => {
        signal.addEventListener('abort', () => (aborted = true))
      })
    const t0 = Date.now()
    await expect(buildPrototypeIsolated(stalled, { keys: null, max: 12, view: true }, { readTimeoutMs: 50 })).rejects.toMatchObject({ message: 'storage_timeout' })
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(aborted).toBe(true)
    expect(prototypeWorkerLoad()).toEqual({ running: 0, waiting: 0 })
    // The next build gets the place at once.
    const zip = zipSync({ 'prototype/screens.json': SCREENS, 'prototype/index.html': enc('<p>x</p>') })
    expect((await buildPrototypeIsolated(async () => zip, { keys: null, max: 12, view: true })).screens).toHaveLength(1)
  })

  it('a page past its limits is refused alone; the other screens still come', () => {
    const zip = zipSync({
      'prototype/screens.json': enc(JSON.stringify({ screens: [{ key: 'a', title: 'A', path: 'a.html' }, { key: 'b', title: 'B', path: 'b.html' }, { key: 'Bad Key', title: 'C', path: 'a.html' }, { key: 'gone', title: 'G', path: 'gone.html' }] })),
      'prototype/a.html': enc('<p>a</p>'),
      'prototype/b.html': enc(`<p>${'x'.repeat(MOCK_HTML_MAX_BYTES)}</p>`),
    })
    const built = buildPrototype(zip, { keys: null, max: 12, view: true })
    // A view lists only screens with a page and a view key.
    expect(built.screens.map((s) => s.key)).toEqual(['a', 'b'])
    expect(built.pages.a).toMatchObject({ html: '<p>a</p>' })
    expect(built.pages.b).toEqual({ refused: 'mock_too_large' })
  })
})
