import { createHash } from 'node:crypto'
import { embeddedFontCss } from '@yoda/artifact-templates'
import { composeShell, MOCK_GLOBAL_ATTRS, MOCK_HTML_MAX_BYTES, MOCK_RUNTIME, MOCK_SVG_ATTRS, MOCK_TAG_ATTRS, MOCK_TAGS, mockCsp, mockFrameDocument, type MockShell } from '@yoda/shared'
import { parse } from 'parse5'
import { MockRefused, sanitizeIsolated } from './mock-isolated.js'

/**
 * The mock UI's pages (requirements workspace phase 2, 1.93.0, docs/design/requirements-workspace.md §8.2). A page is
 * untrusted HTML (the AI or a runner's agent wrote it), so:
 * - it is **sanitized when it is saved** (`sanitizeMockHtml`) by an allow-list over a real HTML parse: no script, no
 *   frame, object, embed, link, base, meta or form action, no event handler, no link anywhere (a click-through is
 *   `data-goto="S-2"`), images only as `data:` pictures, CSS without `@import`, `@font-face`, outside `url()` or escapes;
 * - it is **shown only inside Yoda's own wrapper** (`mockDocument`), sanitized again: a CSP `<meta>` first in the head
 *   (`default-src 'none'`, scripts only Yoda's own by its hash, images and fonts only `data:`, no connections, forms
 *   or frames), the embedded fonts, and Yoda's small script for the states and the click-through;
 * - the frame never parses the page as markup: it gets it as JSON data, and Yoda's script builds it element by element
 *   from the same allow-lists (`MOCK_TAGS`…), so nothing that slipped past the sanitizer can refresh, link or load
 *   (security review of PR #181, B1; checked in Chromium by test/mock-frame-browser.test.ts);
 * - the portal puts it in an `<iframe sandbox="allow-scripts">` (opaque origin: no cookie, storage or API of the portal)
 *   through `srcdoc`; it is never served from a URL of the portal.
 * The page's own scripts are never kept: states are `data-state` marks Yoda's script shows and hides, so nothing the AI
 * wrote ever runs, and a page cannot reach the network (no WebRTC, no beacon, no prefetch from a script).
 */

type Attr = { name: string; value: string }
type Node = { nodeName: string; tagName?: string; attrs?: Attr[]; childNodes?: Node[]; value?: string; namespaceURI?: string; content?: Node }

/** Elements kept (their attributes checked; the lists are shared with the frame's builder). Anything else is dropped with what it holds (DROP) or unwrapped. */
const KEEP = new Set(['html', 'head', 'body', ...MOCK_TAGS])
/** Dropped with everything inside (their content is not page text). */
const DROP = new Set(['script', 'noscript', 'template', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'link', 'base', 'meta', 'portal', 'fencedframe', 'audio', 'video', 'source', 'track', 'canvas', 'math', 'foreignobject', 'image', 'use', 'animate', 'set', 'animatemotion', 'animatetransform', 'feimage', 'xmp', 'plaintext', 'noembed', 'noframes', 'param', 'dialog', 'slot', 'svg:script'])
const VOID = new Set(['br', 'hr', 'img', 'input', 'col', 'wbr'])

const GLOBAL_ATTRS = new Set(MOCK_GLOBAL_ATTRS)
const ATTRS: Record<string, Set<string>> = Object.fromEntries(Object.entries(MOCK_TAG_ATTRS).map(([k, v]) => [k, new Set(v)]))
const SVG_ATTRS = new Set(MOCK_SVG_ATTRS)
const INPUT_TYPES = new Set(['text', 'search', 'email', 'tel', 'number', 'date', 'time', 'datetime-local', 'month', 'week', 'checkbox', 'radio', 'password', 'range', 'color', 'button', 'reset', 'submit', 'hidden'])
const DATA_IMAGE = /^data:image\/(?:png|jpeg|jpg|gif|webp|svg\+xml)(?:;base64)?,[A-Za-z0-9+/=%._~!$&'()*,;:@-]*$/i

/**
 * CSS made harmless: no backslash (CSS decodes escapes before it reads a token, so `\75 rl(` is `url(`), no
 * `@import`, `@font-face` (Yoda embeds its fonts), `@namespace`, `image-set()`, `expression()`, `-moz-binding` or
 * `behavior`, and every `url()` that is not a `data:` picture becomes `none`. The frame's CSP refuses the rest anyway.
 */
export function cleanCss(css: string): string {
  return css
    .replace(/\\/g, '')
    // No `<` at all (valid CSS never needs one): style text can then never hold a tag, in any parse (review of PR #181, B1).
    .replace(/</g, '')
    .replace(/@import[^;{}]*;?/gi, '')
    .replace(/@namespace[^;{}]*;?/gi, '')
    .replace(/@font-face\s*\{[^}]*\}/gi, '')
    .replace(/(?:-webkit-)?image-set\s*\(/gi, 'none(')
    .replace(/expression\s*\(/gi, 'none(')
    .replace(/-moz-binding|behavior\s*:/gi, 'x-removed:')
    .replace(/url\s*\(\s*(['"]?)([^'")]*)\1\s*\)/gi, (whole, _q: string, u: string) => (DATA_IMAGE.test(u.trim()) ? whole : 'none'))
    // A quoted address left anywhere else (image-set's strings, `src:` lists): gone, so no outside URL stays in a page.
    .replace(/(['"])\s*(?:(?:https?|ftps?|wss?|file|blob|filesystem|javascript|vbscript):|\/\/)[^'"]*\1/gi, '""')
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const escAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;')

/**
 * A page in Yoda's look (docs/design/mockup-realism.md): the same allow-lists, and nothing in it may say how it looks:
 * no style element, inline styles for layout only, icons in the colour of their text. `compose`: the page is only the
 * content the AI wrote, so the shell's own parts are taken out of it and the product's shell is put around it.
 */
export type KitPage = { compose?: { shell: MockShell; title: string; active?: string } }
type Kit = 'page' | 'content' | null

/** Inline properties a kit page keeps: where things are and how much room they take, never how they look. */
const LAYOUT_PROP = /^(?:display|flex(?:-[a-z]+)?|grid(?:-[a-z-]+)?|(?:row-|column-)?gap|(?:align|justify|place)-[a-z]+|order|(?:min-|max-)?(?:width|height)|(?:margin|padding)(?:-[a-z]+)?|text-align|vertical-align|white-space|overflow(?:-[xy])?)$/
/** Plain words, numbers and `calc()`-like functions; no strings, variables or negative sizes (nothing covers the shell). */
const LAYOUT_VALUE = /^(?!.*(?:var|env|attr)\s*\()(?!(?:.*[\s,(])?-\s*[\d.])[a-z0-9 .%()+*/,-]{1,120}$/i
export function layoutCss(css: string): string {
  const out: string[] = []
  for (const d of cleanCss(css).split(';')) {
    const at = d.indexOf(':')
    const prop = d.slice(0, at).trim().toLowerCase()
    const value = d.slice(at + 1).trim().replace(/\s+/g, ' ')
    if (at > 0 && LAYOUT_PROP.test(prop) && LAYOUT_VALUE.test(value)) out.push(`${prop}: ${value}`)
  }
  return out.length ? `${out.join('; ')};` : ''
}
const SHELL_CLASS = /^y-(?:app|nav|brand|menu|menu-item|main|bar|content)$/
const PAINT = new Set(['fill', 'stroke', 'stop-color'])

export type Sanitized = { head: string; body: string; removed: string[] }

/** One element's kept attributes (null: the element itself goes). */
function keptAttrs(tag: string, attrs: Attr[], svg: boolean, removed: Set<string>, kit: Kit): Attr[] {
  const out: Attr[] = []
  for (const a of attrs) {
    const name = a.name.toLowerCase()
    let value = a.value
    const allowed = GLOBAL_ATTRS.has(name) || /^aria-[a-z]{1,30}$/.test(name) || (svg ? SVG_ATTRS.has(name) : (ATTRS[tag]?.has(name) ?? false))
    if (!allowed) {
      if (!name.startsWith('data-')) removed.add(name.startsWith('on') ? 'event handlers' : `${name} attributes`)
      continue
    }
    if (name === 'style') {
      value = kit ? layoutCss(value) : cleanCss(value)
      if (kit && value.replace(/[\s;]/g, '').length < a.value.replace(/[\s;]/g, '').length) removed.add('colours and styles')
      if (kit && !value) continue
    }
    if (kit && svg && PAINT.has(name) && value.trim().toLowerCase() !== 'none') value = 'currentColor'
    if (kit === 'content' && name === 'class') {
      value = value.split(/\s+/).filter((c) => c && !SHELL_CLASS.test(c)).join(' ')
      if (!value) continue
    }
    if (name === 'data-goto') {
      value = value.trim().toUpperCase()
      if (!/^S-\d{1,3}$/.test(value)) continue
    }
    if (name === 'data-state') value = value.toLowerCase().replace(/[^a-z0-9_ -]/g, '').slice(0, 120)
    if (tag === 'img' && name === 'src' && !DATA_IMAGE.test(value.trim())) {
      removed.add('outside images')
      continue
    }
    if (tag === 'input' && name === 'type' && !INPUT_TYPES.has(value.toLowerCase())) value = 'text'
    if (tag === 'button' && name === 'type') value = 'button'
    if (svg && /url\s*\(|javascript:/i.test(value) && name !== 'clip-path') continue
    if (svg && name === 'clip-path' && !/^url\(#[A-Za-z0-9_-]+\)$/.test(value.trim())) continue
    out.push({ name, value })
  }
  // An icon that names no paint would be black, whatever the text around it.
  if (kit && tag === 'svg' && !out.some((a) => a.name === 'fill')) out.push({ name: 'fill', value: 'currentColor' })
  return out
}

/**
 * Sanitizes a mock page (an allow-list over parse5's parse): its head's styles and title, and its body. What was
 * taken out is listed (scripts, links, outside images…) so the AI or the person can be told.
 */
/** Tags a page may hold, and how deep its elements may nest, before it is parsed at all (review of PR #181, M3). */
export const MOCK_TAGS_MAX = 30_000
export const MOCK_DEPTH_MAX = 200
/** Elements a parser never nests in themselves in HTML (void, or closed by the next one, or ignored out of place). */
const NO_DEPTH = new Set(['p', 'tr', 'td', 'th', 'option', 'optgroup', 'thead', 'tbody', 'tfoot', 'colgroup', 'caption', 'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr', 'keygen', 'html', 'head', 'body', 'frame', 'image'])
/** In HTML, these hold only text until their own end tag (parse5's defaults: scripting on). */
const RAW_TEXT = new Set(['style', 'script', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'textarea', 'title'])
/** Start tags that leave `<svg>` / `<math>` content (the HTML standard's "breakout" list; `font` with any attribute). */
const BREAKOUT = new Set(['b', 'big', 'blockquote', 'body', 'br', 'center', 'code', 'dd', 'div', 'dl', 'dt', 'em', 'embed', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'hr', 'i', 'img', 'li', 'listing', 'menu', 'meta', 'nobr', 'ol', 'p', 'pre', 'ruby', 's', 'small', 'span', 'strong', 'strike', 'sub', 'sup', 'table', 'tt', 'u', 'ul', 'var', 'font'])
/** Phrasing elements an `li` / `dd` / `dt` closes across (everything else, unknown elements included, stops it). */
const NOT_SPECIAL = new Set(['a', 'abbr', 'b', 'bdi', 'bdo', 'big', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'font', 'i', 'ins', 'kbd', 'label', 'mark', 'nobr', 'q', 's', 'samp', 'small', 'span', 'strike', 'strong', 'sub', 'sup', 'time', 'tt', 'u', 'var', 'address', 'div', 'p'])

/**
 * A single linear scan before parse5 sees the page (re-reviews of PR #181, M3, M4, L11): parse5's tree building is
 * quadratic in the nesting depth, so a page with more than `MOCK_TAGS_MAX` tags or nested deeper than `MOCK_DEPTH_MAX`
 * is refused (`mock_too_complex`). It tokenizes as parse5 does where it matters for depth: comments, quoted attribute
 * values, raw text (only in HTML: inside `<svg>` / `<math>` a `style`, `script` or `title` holds markup), the elements
 * that leave svg/math, and an end tag closing up to its own open element. Where it cannot be sure, it counts more,
 * but its depth is an estimate: an end tag the parser ignores across a scope boundary (`<object>`, `<template>`, a
 * table cell) still closes here (re-review 3 of PR #181, N1). Every `<` that could start a tag counts, inside raw text
 * too. Each character is looked at a bounded number of times (no backtracking pattern, no lower-casing per tag). It is
 * a cheap first gate; the bound is the worker's time limit, as the sanitizer runs only in a worker thread
 * (`sanitizeIsolated`).
 */
export function mockTooComplex(raw: string): boolean {
  const lower = raw.toLowerCase()
  const n = raw.length
  const stack: { name: string; foreign: boolean }[] = []
  let tags = 0
  let nextCommentEnd = -1
  let nextBangEnd = -1
  const ws = (c: number) => c === 32 || c === 9 || c === 10 || c === 12 || c === 13
  const letter = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
  const foundOrNever = (at: number) => (at < 0 ? Infinity : at)
  // 'html', 'foreign', or 'unsure' (MathML text and annotation points: counted as both).
  const context = (): 'html' | 'foreign' | 'unsure' => {
    const top = stack[stack.length - 1]
    if (!top || !top.foreign) return 'html'
    if (top.name === 'foreignobject' || top.name === 'desc' || top.name === 'title') return 'html'
    if (top.name === 'mi' || top.name === 'mo' || top.name === 'mn' || top.name === 'ms' || top.name === 'mtext' || top.name === 'annotation-xml') return 'unsure'
    return 'foreign'
  }
  const push = (name: string, foreign: boolean): boolean => {
    stack.push({ name, foreign })
    return stack.length > MOCK_DEPTH_MAX
  }
  let i = raw.indexOf('<')
  while (i >= 0 && i < n) {
    let j = i + 1
    const end = raw.charCodeAt(j) === 47 // '/'
    if (end) j++
    if (!letter(raw.charCodeAt(j))) {
      if (!end && raw.startsWith('!--', j)) {
        // A comment: `<!-->`, `<!--->`, else up to `-->` or `--!>`; unterminated, the rest is comment.
        const p = j + 3
        let close: number
        if (raw.charCodeAt(p) === 62) close = p + 1
        else if (raw.startsWith('->', p)) close = p + 2
        else {
          // The next `-->` and `--!>` are found once and kept until passed (no search over the rest per comment).
          if (nextCommentEnd < p) nextCommentEnd = foundOrNever(raw.indexOf('-->', p))
          if (nextBangEnd < p) nextBangEnd = foundOrNever(raw.indexOf('--!>', p))
          const e = Math.min(nextCommentEnd === Infinity ? Infinity : nextCommentEnd + 3, nextBangEnd === Infinity ? Infinity : nextBangEnd + 4)
          if (e === Infinity) return false
          close = e
        }
        i = raw.indexOf('<', close)
        continue
      }
      if (end || raw.charCodeAt(j) === 33 || raw.charCodeAt(j) === 63) {
        // `</…`, `<!…`, `<?…`: a bogus comment up to the next `>`.
        const gt = raw.indexOf('>', j)
        if (gt < 0) return false
        i = raw.indexOf('<', gt + 1)
        continue
      }
      i = raw.indexOf('<', j)
      continue
    }
    // The tag's name, then its attributes (quoted values may hold `>` and `<`), up to the `>` that ends it.
    let k = j
    while (k < n && !ws(raw.charCodeAt(k)) && raw.charCodeAt(k) !== 47 && raw.charCodeAt(k) !== 62) k++
    const name = lower.slice(j, k)
    let p = k
    let selfClosing = false
    let hasAttrs = false
    let gt = -1
    while (p < n) {
      const c = raw.charCodeAt(p)
      if (ws(c)) {
        p++
        continue
      }
      if (c === 62) {
        gt = p
        break
      }
      if (c === 47) {
        if (raw.charCodeAt(p + 1) === 62) {
          selfClosing = true
          gt = p + 1
          break
        }
        p++
        continue
      }
      hasAttrs = true
      p++
      while (p < n) {
        const d = raw.charCodeAt(p)
        if (ws(d) || d === 47 || d === 62 || d === 61) break
        p++
      }
      while (p < n && ws(raw.charCodeAt(p))) p++
      if (raw.charCodeAt(p) === 61) {
        p++
        while (p < n && ws(raw.charCodeAt(p))) p++
        const q = raw.charCodeAt(p)
        if (q === 34 || q === 39) {
          const close = raw.indexOf(q === 34 ? '"' : "'", p + 1)
          if (close < 0) return false // the rest is inside the tag: it never ends, nothing more is built
          p = close + 1
        } else {
          while (p < n && !ws(raw.charCodeAt(p)) && raw.charCodeAt(p) !== 62) p++
        }
      }
    }
    if (gt < 0) return false
    if (++tags > MOCK_TAGS_MAX) return true
    i = raw.indexOf('<', gt + 1)
    if (end) {
      let at = -1
      for (let x = stack.length - 1; x >= 0; x--) {
        if (stack[x]!.name === name) {
          at = x
          break
        }
      }
      if (at >= 0) stack.length = at
      continue
    }
    let ctx = context()
    if (ctx === 'foreign' && BREAKOUT.has(name) && (name !== 'font' || hasAttrs)) {
      while (context() === 'foreign') stack.pop()
      ctx = context()
    }
    if (ctx === 'foreign') {
      if (!selfClosing && push(name, true)) return true
      continue
    }
    if (name === 'svg' || name === 'math') {
      if (!selfClosing && push(name, true)) return true
      continue
    }
    if (ctx === 'html' && name === 'plaintext') return false // the rest is text
    if (ctx === 'html' && RAW_TEXT.has(name)) {
      // Text up to its own end tag (`</name` then a space, `/` or `>`); unterminated, the rest is text. Every `<` and
      // a letter in it still counts toward the tags.
      let from = gt + 1
      let close = -1
      for (;;) {
        const at = lower.indexOf(`</${name}`, from)
        if (at < 0) break
        const after = raw.charCodeAt(at + 2 + name.length)
        if (Number.isNaN(after) || ws(after) || after === 47 || after === 62) {
          close = at
          break
        }
        from = at + 2
      }
      const stop = close < 0 ? n : close
      for (let x = raw.indexOf('<', gt + 1); x >= 0 && x < stop; x = raw.indexOf('<', x + 1)) {
        if (letter(raw.charCodeAt(x + 1)) && ++tags > MOCK_TAGS_MAX) return true
      }
      if (close < 0) return false
      i = close
      continue
    }
    if (name === 'li' || name === 'dd' || name === 'dt') {
      // A new item closes the open one of its kind across phrasing elements only (as parse5 does).
      for (let x = stack.length - 1; x >= 0; x--) {
        const e = stack[x]!
        if (e.foreign) break
        if (name === 'li' ? e.name === 'li' : e.name === 'dd' || e.name === 'dt') {
          stack.length = x
          break
        }
        if (!NOT_SPECIAL.has(e.name)) break
      }
      if (push(name, false)) return true
      continue
    }
    if (ctx === 'html' && NO_DEPTH.has(name)) continue
    if (push(name, false)) return true
  }
  return false
}

function onePass(raw: string, kit: Kit): Sanitized {
  const removed = new Set<string>()
  const input = raw.slice(0, MOCK_HTML_MAX_BYTES * 3)
  if (mockTooComplex(input)) throw new Error('mock_too_complex')
  const doc = parse(input) as unknown as Node
  const html = doc.childNodes?.find((n) => n.nodeName === 'html')
  const head = html?.childNodes?.find((n) => n.nodeName === 'head')
  const body = html?.childNodes?.find((n) => n.nodeName === 'body')
  const emit = (n: Node, svg: boolean, depth: number): string => {
    if (depth > 60) return ''
    if (n.nodeName === '#text') return esc(n.value ?? '')
    if (n.nodeName === '#comment' || n.nodeName === '#documentType') return ''
    const tag = (n.tagName ?? n.nodeName).toLowerCase()
    const inSvg = svg || tag === 'svg'
    if (DROP.has(tag)) {
      removed.add(tag === 'script' ? 'scripts' : tag === 'link' ? 'links to files' : `<${tag}>`)
      return ''
    }
    const kids = () => (n.childNodes ?? []).map((c) => emit(c, inSvg, depth + 1)).join('')
    if (!KEEP.has(tag) || (kit === 'content' && tag === 'main')) return kids()
    if (tag === 'style' && inSvg) {
      // Inside <svg> a style's text is markup, not raw text: a `<` there becomes a tag on the next parse (B1). Dropped.
      removed.add('<style> inside <svg>')
      return ''
    }
    if (tag === 'style' && kit) {
      removed.add('colours and styles')
      return ''
    }
    if (tag === 'style') {
      const css = (n.childNodes ?? []).map((c) => c.value ?? '').join('')
      return `<style>${cleanCss(css)}</style>`
    }
    if (tag === 'html' || tag === 'head' || tag === 'body') return kids()
    const attrs = keptAttrs(tag, n.attrs ?? [], inSvg, removed, kit)
    if (tag === 'a') {
      if ((n.attrs ?? []).some((a) => a.name.toLowerCase() === 'href')) removed.add('links')
    }
    const name = inSvg ? (n.tagName ?? tag) : tag
    const open = `<${name}${attrs.map((a) => ` ${a.name}="${escAttr(a.value)}"`).join('')}>`
    if (VOID.has(tag) && !inSvg) return open
    if (tag === 'textarea' || tag === 'title') return `${open}${esc((n.childNodes ?? []).map((c) => c.value ?? '').join(''))}</${name}>`
    return `${open}${kids()}</${name}>`
  }
  const headOut = (head?.childNodes ?? []).filter((n) => n.nodeName === 'style' || n.nodeName === 'title').map((n) => emit(n, false, 1)).join('\n')
  const bodyOut = (body?.childNodes ?? []).map((n) => emit(n, false, 1)).join('')
  // Styles a page put in its body (allowed by browsers) stay where they are; a form never submits (no action, CSP).
  return { head: headOut, body: bodyOut, removed: [...removed] }
}

const joined = (s: Sanitized) => `<!doctype html><html><head>${s.head}</head><body>${s.body}</body></html>`

/** Attributes no kept element may ever carry, whatever the lists say (checked on the final output). */
const NEVER_ATTR = /^(?:on|href$|src$|srcdoc$|action$|formaction$|http-equiv$|xlink:|xmlns:|content$|target$|ping$|download$)/

/** Every element of a parse of `html` is on the kept lists, with no navigating attribute and no `<` in style text. */
export function mockMarkupSafe(html: string): boolean {
  const walk = (n: Node, svg: boolean): boolean => {
    if (n.nodeName === '#text' || n.nodeName === '#comment' || n.nodeName === '#documentType') return true
    const tag = (n.tagName ?? n.nodeName).toLowerCase()
    const inSvg = svg || tag === 'svg'
    if (n.nodeName !== '#document' && !KEEP.has(tag)) return false
    if (tag === 'style' && (inSvg || (n.childNodes ?? []).some((c) => (c.value ?? '').includes('<')))) return false
    for (const a of n.attrs ?? []) {
      const name = a.name.toLowerCase()
      if (NEVER_ATTR.test(name) && !(tag === 'img' && name === 'src' && DATA_IMAGE.test(a.value.trim()))) return false
    }
    return (n.childNodes ?? []).every((c) => walk(c, inSvg))
  }
  return walk(parse(html) as unknown as Node, false)
}

/**
 * Sanitizes a mock page (an allow-list over parse5's parse): its head's styles and title, and its body. What was
 * taken out is listed (scripts, links, outside images…) so the AI or the person can be told. The pass runs again on
 * its own output until nothing changes (a fixed point: what the browser parses is what was checked), and the final
 * output is parsed once more and checked element by element; a page that does not settle, or fails that check, is
 * emptied (security review of PR #181, B1).
 */
export function sanitizeMockHtml(raw: string, page: KitPage | null = null): Sanitized {
  if (!page?.compose) return settle(raw, page ? 'page' : null)
  const content = settle(raw, 'content')
  const whole = settle(joined({ head: content.head, body: composeShell(page.compose.shell, { ...page.compose, content: content.body }), removed: [] }), 'page')
  return { ...whole, removed: [...new Set([...content.removed, ...whole.removed])] }
}

function settle(raw: string, kit: Kit): Sanitized {
  let s = onePass(raw, kit)
  const removed = new Set(s.removed)
  for (let i = 0; i < 4; i++) {
    const next = onePass(joined(s), kit)
    next.removed.forEach((r) => removed.add(r))
    if (next.head === s.head && next.body === s.body) {
      if (mockMarkupSafe(joined(next))) return { ...next, removed: [...removed] }
      break
    }
    s = next
  }
  removed.add('unsafe markup')
  return { head: '', body: '', removed: [...removed] }
}

/** The kept page as one string (what a round stores). Throws `mock_too_large` when it is over the limit. */
export { MOCK_RUNTIME }

export function storedMock(s: Sanitized): string {
  const out = joined(s)
  if (Buffer.byteLength(out) > MOCK_HTML_MAX_BYTES) throw new Error('mock_too_large')
  return out
}

export const MOCK_RUNTIME_HASH = `sha256-${createHash('sha256').update(MOCK_RUNTIME, 'utf8').digest('base64')}`

/** The frame's policy: nothing loads, connects, submits or frames; scripts only Yoda's own (by hash). */
export const MOCK_CSP = mockCsp(MOCK_RUNTIME_HASH)

/**
 * A stored page as the frame's document: sanitized again (an older round, a database edit), then wrapped by
 * `mockFrameDocument` (Yoda's CSP first in the head, the fonts, the base styles, the page, Yoda's script last).
 * `state` is the state shown first; `look` is the round's kept look (its style sheet goes after the base styles, and the page
 * is held to a kit page's rules again). The sanitize runs in the worker thread (`sanitizeIsolated`), once per page.
 */
export async function mockDocument(stored: string, opts: { lang?: string; state?: string | null; wait?: boolean; look?: { css: string } | null } = {}): Promise<string> {
  const { wait, look, ...frame } = opts
  return mockFrameDocument(await sanitizedForView(stored, !!wait, !!look), { ...frame, ...(look ? { lookCss: look.css } : {}), csp: MOCK_CSP, fontCss: embeddedFontCss() })
}

/**
 * The view-time sanitize, kept per stored page (its hash), so views never sanitize a page again (reviews of PR #181,
 * L8, M4): a page saved by this process is put here when it is saved (`rememberSanitized`); any other is sanitized
 * once, in the worker thread, and kept. Views of the same page at the same moment share one sanitize. At most
 * `VIEW_CACHE_MAX` pages are kept.
 *
 * A page the sanitizer refuses (too large, too complex) is kept as an empty page: it always would be. A failure that
 * may pass (the time limit on a loaded host, a worker that could not start) is not kept (re-review 3 of PR #181, N2):
 * the view is refused as busy, and for `VIEW_RETRY_MS` further views of that page are too, without a worker; then it
 * is tried again. A page that fails that way `VIEW_FAILURES_MAX` times is kept as an empty page after all.
 */
const VIEW_CACHE_MAX = 256
export const VIEW_RETRY_MS = 30_000
export const VIEW_FAILURES_MAX = 3
const viewCache = new Map<string, Sanitized>()
const viewPending = new Map<string, Promise<Sanitized>>()
const viewFailed = new Map<string, { n: number; until: number }>()
const EMPTY: Sanitized = { head: '', body: '', removed: ['unsafe markup'] }
const pageKey = (stored: string, kit: boolean) => `${kit ? 'kit:' : ''}${createHash('sha256').update(stored, 'utf8').digest('base64')}`
function keep(key: string, s: Sanitized): void {
  viewCache.delete(key)
  viewCache.set(key, s)
  if (viewCache.size > VIEW_CACHE_MAX) viewCache.delete(viewCache.keys().next().value!)
}

/** Puts a page just sanitized and stored (`stored` is `storedMock(s)`) in the view cache. */
export function rememberSanitized(stored: string, s: Sanitized, kit = false): void {
  keep(pageKey(stored, kit), s)
}

/** `wait`: the background lane, for a caller that bounds its own queue (the prototype page, re-review of PR #199, L4). */
async function sanitizedForView(stored: string, wait: boolean, kit: boolean): Promise<Sanitized> {
  const key = pageKey(stored, kit)
  const hit = viewCache.get(key)
  if (hit) {
    keep(key, hit)
    return hit
  }
  const failed = viewFailed.get(key)
  if (failed && failed.until > Date.now()) throw new Error('mock_busy')
  let pending = viewPending.get(key)
  if (!pending) {
    pending = sanitizeIsolated(stored, { ...(wait ? { wait: true } : {}), ...(kit ? { kit: {} } : {}) })
      .then(
        (s) => s,
        (err: unknown): Sanitized => {
          // The page's own fault: it always would be refused, so the empty page is kept.
          if (err instanceof MockRefused) return EMPTY
          // Too busy is not the page's fault: nothing is kept, the view is refused (and asked again later).
          if (err instanceof Error && err.message === 'mock_busy') throw err
          // A failure that may pass: tried again later, unless it keeps failing.
          const n = (failed?.n ?? 0) + 1
          if (n >= VIEW_FAILURES_MAX) return EMPTY
          viewFailed.delete(key)
          viewFailed.set(key, { n, until: Date.now() + VIEW_RETRY_MS })
          if (viewFailed.size > VIEW_CACHE_MAX) viewFailed.delete(viewFailed.keys().next().value!)
          throw new Error('mock_busy')
        },
      )
      .then((s) => {
        viewFailed.delete(key)
        keep(key, s)
        return s
      })
      .finally(() => viewPending.delete(key))
    viewPending.set(key, pending)
  }
  return pending
}

// ---------------------------------------------------------------------------------------------------------------
// Sample data (§8.2): made up, never a real person's

/** A Thai national id's check digit holds (13 digits). */
export function thaiIdValid(digits: string): boolean {
  if (!/^\d{13}$/.test(digits)) return false
  let sum = 0
  for (let i = 0; i < 12; i++) sum += Number(digits[i]) * (13 - i)
  return (11 - (sum % 11)) % 10 === Number(digits[12])
}

export type MockPeople = { emails: string[]; phones: string[] }
export type DataProblem = { kind: 'national_id' | 'hospital_number' | 'email' | 'phone'; value: string }

const normPhone = (s: string) => s.replace(/\D/g, '').replace(/^66/, '0')

/**
 * Values in a page shaped like real identifiers: a national id whose check digit holds, a hospital number with six
 * or more digits, and the emails and phone numbers of the project's people.
 */
export function mockDataProblems(html: string, people: MockPeople): DataProblem[] {
  const out: DataProblem[] = []
  for (const m of html.matchAll(/(?<![\d-])\d(?:[ -]?\d){12}(?![\d-])/g)) if (thaiIdValid(m[0].replace(/\D/g, ''))) out.push({ kind: 'national_id', value: m[0] })
  for (const m of html.matchAll(/\bHN\s*[:#.]?\s*\d[\d/-]{5,}/gi)) if ((m[0].match(/\d/g) ?? []).length >= 6) out.push({ kind: 'hospital_number', value: m[0] })
  const emails = new Set(people.emails.map((e) => e.trim().toLowerCase()).filter(Boolean))
  for (const m of html.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)) if (emails.has(m[0].toLowerCase())) out.push({ kind: 'email', value: m[0] })
  const phones = new Set(people.phones.map(normPhone).filter((p) => p.length >= 9))
  for (const m of html.matchAll(/\+?\d[\d -]{7,14}\d/g)) if (phones.has(normPhone(m[0]))) out.push({ kind: 'phone', value: m[0] })
  return out
}

/** The values masked (digits after the first two become X; an email becomes one at example.com). */
export function maskMockData(html: string, problems: DataProblem[]): string {
  let out = html
  for (const p of problems) {
    const masked = p.kind === 'email' ? 'someone@example.com' : p.value.replace(/\d/g, (d, i: number) => (i < 2 ? d : 'X'))
    out = out.split(p.value).join(masked)
  }
  return out
}
