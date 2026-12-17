import { createHash } from 'node:crypto'
import { embeddedFontCss } from '@yoda/artifact-templates'
import { MOCK_GLOBAL_ATTRS, MOCK_HTML_MAX_BYTES, MOCK_RUNTIME, MOCK_SVG_ATTRS, MOCK_TAG_ATTRS, MOCK_TAGS, mockCsp, mockFrameDocument } from '@yoda/shared'
import { parse } from 'parse5'

/**
 * The mock UI's pages (requirements workspace phase 2, 1.91.0, docs/design/requirements-workspace.md §8.2). A page is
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

export type Sanitized = { head: string; body: string; removed: string[] }

/** One element's kept attributes (null: the element itself goes). */
function keptAttrs(tag: string, attrs: Attr[], svg: boolean, removed: Set<string>): Attr[] {
  const out: Attr[] = []
  for (const a of attrs) {
    const name = a.name.toLowerCase()
    let value = a.value
    const allowed = GLOBAL_ATTRS.has(name) || /^aria-[a-z]{1,30}$/.test(name) || (svg ? SVG_ATTRS.has(name) : (ATTRS[tag]?.has(name) ?? false))
    if (!allowed) {
      if (!name.startsWith('data-')) removed.add(name.startsWith('on') ? 'event handlers' : `${name} attributes`)
      continue
    }
    if (name === 'style') value = cleanCss(value)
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
  return out
}

/**
 * Sanitizes a mock page (an allow-list over parse5's parse): its head's styles and title, and its body. What was
 * taken out is listed (scripts, links, outside images…) so the AI or the person can be told.
 */
/** Tags a page may hold, and how deep its elements may nest, before it is parsed at all (review of PR #181, M3). */
export const MOCK_TAGS_MAX = 30_000
export const MOCK_DEPTH_MAX = 200
/** Elements whose end tag is optional or that never hold others: they never count toward the depth. */
const NO_DEPTH = new Set(['p', 'li', 'dt', 'dd', 'tr', 'td', 'th', 'option', 'optgroup', 'thead', 'tbody', 'tfoot', 'colgroup', 'caption', 'rb', 'rt', 'rp', 'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr', 'html', 'head', 'body'])

/**
 * A cheap linear scan before parse5 sees the page: parse5's tree building is quadratic in the nesting depth (80 000
 * nested `<div>` take 18 s), so a page with more than `MOCK_TAGS_MAX` tags or nested deeper than `MOCK_DEPTH_MAX` is
 * refused (`mock_too_complex`). The scan keeps a stack of open elements as a parser would: an end tag closes up to its
 * own open element and is ignored when there is none, so stray end tags cannot hide the depth. Text inside raw-text
 * elements (style, script, textarea, title) is skipped.
 */
export function mockTooComplex(raw: string): boolean {
  const stack: string[] = []
  let tags = 0
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)[^>]*?(\/?)>/g
  for (let m = re.exec(raw); m; m = re.exec(raw)) {
    if (++tags > MOCK_TAGS_MAX) return true
    const name = m[2]!.toLowerCase()
    if (m[1]) {
      const i = stack.lastIndexOf(name)
      if (i >= 0) stack.length = i
      continue
    }
    if (name === 'style' || name === 'script' || name === 'textarea' || name === 'title' || name === 'xmp' || name === 'plaintext') {
      const end = raw.toLowerCase().indexOf(`</${name}`, re.lastIndex)
      if (end < 0) break
      re.lastIndex = end
      continue
    }
    if (m[3] || NO_DEPTH.has(name)) continue
    stack.push(name)
    if (stack.length > MOCK_DEPTH_MAX) return true
  }
  return false
}

function onePass(raw: string): Sanitized {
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
    if (!KEEP.has(tag)) return kids()
    if (tag === 'style' && inSvg) {
      // Inside <svg> a style's text is markup, not raw text: a `<` there becomes a tag on the next parse (B1). Dropped.
      removed.add('<style> inside <svg>')
      return ''
    }
    if (tag === 'style') {
      const css = (n.childNodes ?? []).map((c) => c.value ?? '').join('')
      return `<style>${cleanCss(css)}</style>`
    }
    if (tag === 'html' || tag === 'head' || tag === 'body') return kids()
    const attrs = keptAttrs(tag, n.attrs ?? [], inSvg, removed)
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
export function sanitizeMockHtml(raw: string): Sanitized {
  let s = onePass(raw)
  const removed = new Set(s.removed)
  for (let i = 0; i < 4; i++) {
    const next = onePass(joined(s))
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
 * `state` is the state shown first.
 */
export function mockDocument(stored: string, opts: { lang?: string; state?: string | null } = {}): string {
  return mockFrameDocument(sanitizedForView(stored), { ...opts, csp: MOCK_CSP, fontCss: embeddedFontCss() })
}

/**
 * The view-time sanitize, kept per stored page (its hash): a page is sanitized on save, so a view only re-checks it,
 * once per page per process, not on every view and state switch (review of PR #181, L8). At most 64 pages are kept.
 */
const VIEW_CACHE_MAX = 64
const viewCache = new Map<string, Sanitized>()
function sanitizedForView(stored: string): Sanitized {
  const key = createHash('sha256').update(stored, 'utf8').digest('base64')
  const hit = viewCache.get(key)
  if (hit) {
    viewCache.delete(key)
    viewCache.set(key, hit)
    return hit
  }
  let s: Sanitized
  try {
    s = sanitizeMockHtml(stored)
  } catch {
    s = { head: '', body: '', removed: ['unsafe markup'] }
  }
  viewCache.set(key, s)
  if (viewCache.size > VIEW_CACHE_MAX) viewCache.delete(viewCache.keys().next().value!)
  return s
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
