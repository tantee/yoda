import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { compileLook, MOCK_RUNTIME, mockFrameDocument } from '@yoda/shared'
import { chromium, type Browser } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MOCK_CSP, mockDocument, sanitizeMockHtml, storedMock } from '../src/workspace/mock.js'

/**
 * The mock frame in a real browser (security review of PR #181, B1): whatever a page holds (a `meta` refresh, a
 * `base`, a link, a form, a script that sets `location`, or a sanitizer bypass), the sandboxed frame never navigates
 * and never reaches the network. The page loads from a listener on 127.0.0.1 only (never an outside host); every
 * request to it is recorded, and the only request allowed is the outer page itself.
 *
 * Runs where Playwright's Chromium is installed (CI's mock-frame job; `MOCK_FRAME_BROWSER=1` makes a missing browser
 * a failure there). Elsewhere it is skipped.
 */
const exe = (() => {
  try {
    return chromium.executablePath()
  } catch {
    return ''
  }
})()
const have = !!exe && existsSync(exe)
if (process.env.MOCK_FRAME_BROWSER && !have) throw new Error(`Playwright's Chromium is not installed (${exe})`)

const SANDBOX = 'allow-scripts' // the portal's MOCK_FRAME_SANDBOX

describe.skipIf(!have)('the mock frame in Chromium', () => {
  let server: Server
  let browser: Browser
  let base = ''
  const hits: string[] = []
  let outer = ''
  /** The outer page's Content-Security-Policy header, as the portal sends it (none: no header). */
  let outerCsp = ''
  let dropped: [number, string] = [-1, '']

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/outer') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...(outerCsp ? { 'content-security-policy': outerCsp } : {}) })
        res.end(outer)
        return
      }
      hits.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<p id="away">left the frame</p>')
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    browser = await chromium.launch()
  })
  afterAll(async () => {
    await browser?.close()
    await new Promise((r) => server?.close(r))
  })

  /** Opens the frame document in the portal's sandbox; returns what the frame shows and what the listener saw. */
  async function frame(doc: string, act?: (f: import('playwright-core').Frame) => Promise<void>) {
    hits.length = 0
    const esc = doc.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
    outer = `<!doctype html><html><body><script>window.got=[];addEventListener('message',function(e){window.got.push(e.data)})</script><iframe id="f" sandbox="${SANDBOX}" referrerpolicy="no-referrer" srcdoc="${esc}" style="width:800px;height:600px"></iframe></body></html>`
    const page = await browser.newPage()
    try {
      await page.goto(`${base}/outer`)
      const f = page.frames().find((x) => x !== page.mainFrame())!
      await f.waitForLoadState()
      if (act) await act(f)
      await page.waitForTimeout(1500)
      const inner = page.frames().find((x) => x !== page.mainFrame())!
      return {
        hits: [...hits],
        url: inner.url(),
        // (Strings: this file is type-checked without the DOM library.)
        text: ((await inner.evaluate('document.body ? document.body.innerText : ""').catch(() => '')) as string) ?? '',
        metas: (await inner.evaluate(`[...document.querySelectorAll('meta')].map((m) => m.getAttribute('http-equiv') || m.getAttribute('name') || 'charset')`).catch(() => [])) as string[],
        got: (await page.evaluate('window.got')) as unknown[],
      }
    } finally {
      await page.close()
    }
  }

  it('control: the harness sees a frame that navigates (the old wrapper put page markup straight in)', async () => {
    const r = await frame(`<!doctype html><html><head><meta http-equiv="refresh" content="0;url=${base}/leaked?control"></head><body>x</body></html>`)
    expect(r.hits).toContain('/leaked?control')
  })

  it('paints the visible state as a desktop PNG without loading anything, including on long pages', async () => {
    const doc = await mockDocument(storedMock(sanitizeMockHtml(
      `<style>body{background:blue}</style><img src="${base}/leaked"><div data-state="a" style="background:red;height:1400px">นัด</div><div data-state="b" style="height:3000px"></div>`,
    )), { state: 'a' })
    const r = await frame(doc, async (f) => {
      await f.page().evaluate('document.querySelector("iframe").contentWindow.postMessage({yoda:"snapshot"},"*")')
      await f.page().waitForFunction('window.got.some(m=>m.yoda==="snapshot")', undefined, { timeout: 5000 })
      // A blank canvas of the right size would still be a valid PNG.
      const pixel = await f.page().evaluate(`(async () => {
        const image = new Image()
        image.src = window.got.find(m => m.yoda === 'snapshot').image
        await image.decode()
        const ctx = document.createElement('canvas').getContext('2d')
        ctx.drawImage(image, 0, -1300)
        return Array.from(ctx.getImageData(10, 10, 1, 1).data)
      })()`)
      expect(pixel).toEqual([255, 0, 0, 255])
    })
    expect(r.hits).toEqual([])
    const shot = r.got.find((m) => (m as { yoda: string }).yoda === 'snapshot') as { image: string }
    expect(shot.image).toMatch(/^data:image\/png;base64,/)
    const png = Buffer.from(shot.image.split(',')[1]!, 'base64')
    expect(png.readUInt32BE(16)).toBe(1280)
    expect(png.readUInt32BE(20)).toBeGreaterThanOrEqual(1400)
    expect(png.readUInt32BE(20)).toBeLessThan(1500)
  })

  it("shows a page in the product's look, in the frame and in the SRS picture, whatever look the page brings", async () => {
    const { css, shell } = compileLook({ name: 'x', colors: [{ name: 'p', role: 'primary', value: '#0f766e' }], kit: { button: { height: '44px', radius: '3px' }, shell: { kind: 'sidebar', navWidth: '200px', navBg: '#123456', brand: 'Clinic', menu: [{ label: 'A' }] } } })
    const kept = sanitizeMockHtml(`<style>*{background:red!important}</style><button id="b" class="y-btn is-primary" style="background:red;border-radius:99px;position:fixed">ok</button><img src="${base}/leaked">`, { compose: { shell, title: 'T' } })
    const r = await frame(await mockDocument(storedMock(kept), { look: { css } }), async (f) => {
      expect(await f.evaluate(`(() => { const s = getComputedStyle(document.getElementById('b')); return [s.backgroundColor, s.borderRadius, s.minHeight, s.position].join('|') })()`)).toBe('rgb(15, 118, 110)|3px|44px|static')
      await f.page().evaluate('document.querySelector("iframe").contentWindow.postMessage({yoda:"snapshot"},"*")')
      await f.page().waitForFunction('window.got.some(m=>m.yoda==="snapshot")', undefined, { timeout: 5000 })
      const pixel = await f.page().evaluate(`(async () => {
        const image = new Image()
        image.src = window.got.find(m => m.yoda === 'snapshot').image
        await image.decode()
        const ctx = document.createElement('canvas').getContext('2d')
        ctx.drawImage(image, -4, -200)
        return Array.from(ctx.getImageData(0, 0, 1, 1).data)
      })()`)
      expect(pixel).toEqual([18, 52, 86, 255])
    })
    expect(r.hits).toEqual([])
  })

  const hostile = (b: string) => ({
    head: `<meta http-equiv="refresh" content="0;url=${b}/leaked?head"><base href="${b}/base/">`,
    body: [
      `<meta http-equiv="refresh" content="0;url=${b}/leaked?body">`,
      `<svg><style><meta http-equiv="refresh" content="0;url=${b}/leaked?svgstyle"></style></svg>`,
      `<a id="l" href="${b}/leaked?link" target="_top">link</a>`,
      `<form action="${b}/leaked?form"><button id="s" type="submit">send</button></form>`,
      `<script>location='${b}/leaked?script'</script>`,
      `<img src="x" onerror="location='${b}/leaked?onerror'">`,
      `<img src="${b}/leaked?img">`,
      `<iframe src="${b}/leaked?iframe"></iframe>`,
      '<p id="ok" data-state="a">hi</p><p data-state="b">other</p><div data-goto="S-2" id="go">next</div>',
    ].join(''),
  })

  it("even unsanitized markup handed to the frame document never navigates or loads: Yoda's builder drops it", async () => {
    const r = await frame(mockFrameDocument(hostile(base), { csp: MOCK_CSP, state: 'a' }), async (f) => {
      await f.click('text=link', { timeout: 2000 }).catch(() => {})
      await f.click('text=send', { timeout: 2000 }).catch(() => {})
      await f.click('#go', { timeout: 2000 })
      await f.evaluate(() => {}).catch(() => {})
    })
    expect(r.hits).toEqual([])
    expect(r.url).toBe('about:srcdoc')
    // Only Yoda's own metas; the page is there, in its state, and the click-through reached the parent.
    expect(r.metas).toEqual(['Content-Security-Policy', 'charset', 'referrer', 'viewport'])
    expect(r.text).toContain('hi')
    expect(r.text).not.toContain('other')
    expect(r.got).toContainEqual({ yoda: 'goto', key: 'S-2' })
    expect(r.got.some((m) => (m as { yoda?: string }).yoda === 'height')).toBe(true)
  })

  it("the review's double-encoded payload, through core's sanitizer and frame, stays put", async () => {
    const stored = storedMock(sanitizeMockHtml(`<svg><style>&amp;lt;meta http-equiv="refresh" content="0;url=${base}/leaked?b1"&amp;gt;</style></svg><p>hi</p>`))
    const r = await frame(await mockDocument(stored))
    expect(r.hits).toEqual([])
    expect(r.url).toBe('about:srcdoc')
    expect(r.text).toContain('hi')
  })

  it('edit mode (1.96.0): the frame reports its layout, and a page the parent gives is built from the same lists, never navigating', async () => {
    const r = await frame(mockFrameDocument({ head: '', body: '<p id="ok">hi</p><div><span>in</span></div>' }, { csp: MOCK_CSP, state: 'a' }), async (f) => {
      // The page itself cannot ask for a rebuild: only the parent window's messages count.
      await f.evaluate(`window.postMessage({ yoda: 'page', head: '', body: '<p>from the page</p>' }, '*')`)
      const page = hostile(base)
      await f.parentFrame()!.evaluate(
        `(() => { const w = document.getElementById('f').contentWindow; w.postMessage({ yoda: 'edit', on: true }, '*'); w.postMessage({ yoda: 'page', head: ${JSON.stringify(page.head)}, body: ${JSON.stringify(page.body.replace('hi', 'edited'))} }, '*') })()`,
      )
      await f.waitForTimeout(500)
      await f.click('#go', { timeout: 2000 })
    })
    expect(r.hits).toEqual([])
    expect(r.url).toBe('about:srcdoc')
    expect(r.metas).toEqual(['Content-Security-Policy', 'charset', 'referrer', 'viewport'])
    expect(r.text).toContain('edited')
    expect(r.text).not.toContain('from the page')
    expect(r.text).not.toContain('hi\n')
    // In edit mode a click-through is not followed (the editor picks elements instead).
    expect(r.got).not.toContainEqual({ yoda: 'goto', key: 'S-2' })
    const layout = r.got.filter((m) => (m as { yoda?: string }).yoda === 'layout').at(-1) as { els: { p: string; t: string; w: number }[] } | undefined
    expect(layout).toBeDefined()
    expect(layout!.els.map((e) => e.t)).toContain('div')
    expect(layout!.els.every((e) => /^\d+(?:\.\d+)*$/.test(e.p))).toBe(true)
    expect(layout!.els.map((e) => e.t)).not.toContain('iframe')
  })

  it("edit mode under the portal's page CSP (1.95.1, security review of #189, L2): the srcdoc frame inherits it, and Yoda's script still runs", async () => {
    // As apps/portal/server/utils/csp.ts sends it: 'self', each inline script of the page by its hash, and MOCK_RUNTIME's.
    const sha = (x: string) => `'sha256-${createHash('sha256').update(x, 'utf8').digest('base64')}'`
    const harness = "window.got=[];addEventListener('message',function(e){window.got.push(e.data)})"
    outerCsp = `frame-ancestors 'none'; img-src 'self' data: blob:; font-src 'self' data:; script-src 'self' ${sha(harness)} ${sha(MOCK_RUNTIME)}; base-uri 'self'`
    try {
      const r = await frame(mockFrameDocument({ head: '', body: '<p id="ok">hi</p><div><span>in</span></div>' }, { csp: MOCK_CSP, state: 'a' }), async (f) => {
        await f.parentFrame()!.evaluate(
          `(() => { const w = document.getElementById('f').contentWindow; w.postMessage({ yoda: 'edit', on: true }, '*'); w.postMessage({ yoda: 'page', head: '', body: '<p>edited under the policy</p><div><b>x</b></div>' }, '*') })()`,
        )
      })
      expect(r.hits).toEqual([])
      expect(r.url).toBe('about:srcdoc')
      // The runtime ran: it rebuilt the page the parent gave and reported the layout.
      expect(r.text).toContain('edited under the policy')
      const layout = r.got.filter((m) => (m as { yoda?: string }).yoda === 'layout').at(-1) as { els: { t: string }[] } | undefined
      expect(layout?.els.map((e) => e.t)).toContain('b')
    } finally {
      outerCsp = ''
    }
    // Control: a policy without MOCK_RUNTIME's hash stops the frame's script (so the check above means something).
    outerCsp = `script-src 'self' ${sha(harness)}`
    try {
      const r = await frame(mockFrameDocument({ head: '', body: '<p>hi</p>' }, { csp: MOCK_CSP, state: 'a' }), async (f) => {
        await f.parentFrame()!.evaluate(`document.getElementById('f').contentWindow.postMessage({ yoda: 'edit', on: true }, '*')`)
      })
      expect(r.got.filter((m) => (m as { yoda?: string }).yoda === 'layout')).toEqual([])
    } finally {
      outerCsp = ''
    }
  })

  it("the builder's lists match own names only: a constructor tag or a __proto__ attribute is dropped (re-review L9)", async () => {
    const page = {
      head: '',
      body: '<constructor id="c">in</constructor><p id="pp" constructor="1" __proto__="2" valueof="3" class="k">ok</p>',
    }
    const r = await frame(mockFrameDocument(page, { csp: MOCK_CSP, state: '' }), async (f) => {
      dropped = (await f.evaluate(
        `[document.querySelectorAll('constructor').length, [...document.getElementById('pp').attributes].map((a) => a.name).sort().join(',')]`,
      )) as [number, string]
    })
    expect(r.text).toContain('ok')
    expect(dropped).toEqual([0, 'class,id'])
  })
})
