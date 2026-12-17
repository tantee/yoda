import { createHash } from 'node:crypto'
import { embeddedFontCss } from '@yoda/artifact-templates'
import { MOCK_HTML_MAX_BYTES } from '@yoda/shared'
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
 * - the portal puts it in an `<iframe sandbox="allow-scripts">` (opaque origin: no cookie, storage or API of the portal)
 *   through `srcdoc`; it is never served from a URL of the portal.
 * The page's own scripts are never kept: states are `data-state` marks Yoda's script shows and hides, so nothing the AI
 * wrote ever runs, and a page cannot reach the network (no WebRTC, no beacon, no prefetch from a script).
 */

type Attr = { name: string; value: string }
type Node = { nodeName: string; tagName?: string; attrs?: Attr[]; childNodes?: Node[]; value?: string; namespaceURI?: string; content?: Node }

/** Elements kept (their attributes checked). Anything else is dropped with what it holds (DROP) or unwrapped. */
const KEEP = new Set(
  [
    'html', 'head', 'body', 'style', 'title',
    'div', 'span', 'p', 'a', 'button', 'input', 'label', 'select', 'option', 'optgroup', 'textarea', 'form', 'fieldset', 'legend',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption',
    'colgroup', 'col', 'img', 'header', 'footer', 'nav', 'main', 'section', 'article', 'aside', 'figure', 'figcaption', 'strong', 'em', 'b',
    'i', 'u', 's', 'small', 'mark', 'code', 'pre', 'kbd', 'br', 'hr', 'sup', 'sub', 'blockquote', 'details', 'summary', 'progress', 'meter',
    'time', 'abbr', 'cite', 'q', 'wbr',
    // SVG drawing (icons): no use, image, foreignObject, a, script or animation.
    'svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan', 'defs', 'lineargradient', 'radialgradient', 'stop', 'clippath',
  ],
)
/** Dropped with everything inside (their content is not page text). */
const DROP = new Set(['script', 'noscript', 'template', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'link', 'base', 'meta', 'portal', 'fencedframe', 'audio', 'video', 'source', 'track', 'canvas', 'math', 'foreignobject', 'image', 'use', 'animate', 'set', 'animatemotion', 'animatetransform', 'feimage', 'xmp', 'plaintext', 'noembed', 'noframes', 'param', 'dialog', 'slot', 'svg:script'])
const VOID = new Set(['br', 'hr', 'img', 'input', 'col', 'wbr'])

const GLOBAL_ATTRS = new Set(['class', 'id', 'style', 'title', 'role', 'lang', 'dir', 'hidden', 'tabindex', 'data-state', 'data-goto'])
const ATTRS: Record<string, Set<string>> = {
  img: new Set(['src', 'alt', 'width', 'height']),
  input: new Set(['type', 'value', 'placeholder', 'checked', 'disabled', 'readonly', 'name', 'min', 'max', 'step', 'size', 'maxlength', 'required']),
  button: new Set(['type', 'disabled', 'name', 'value']),
  select: new Set(['multiple', 'disabled', 'name', 'size', 'required']),
  option: new Set(['value', 'selected', 'disabled', 'label']),
  optgroup: new Set(['label', 'disabled']),
  textarea: new Set(['rows', 'cols', 'placeholder', 'disabled', 'readonly', 'name', 'required']),
  label: new Set(['for']),
  th: new Set(['colspan', 'rowspan', 'scope']),
  td: new Set(['colspan', 'rowspan']),
  col: new Set(['span']),
  colgroup: new Set(['span']),
  ol: new Set(['start', 'reversed', 'type']),
  li: new Set(['value']),
  progress: new Set(['value', 'max']),
  meter: new Set(['value', 'max', 'min', 'low', 'high', 'optimum']),
  time: new Set(['datetime']),
  details: new Set(['open']),
}
const SVG_ATTRS = new Set(
  [
    'viewbox', 'width', 'height', 'fill', 'stroke', 'stroke-width', 'd', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'points',
    'transform', 'opacity', 'fill-opacity', 'stroke-opacity', 'fill-rule', 'clip-rule', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray',
    'font-size', 'font-weight', 'text-anchor', 'dominant-baseline', 'offset', 'stop-color', 'stop-opacity', 'gradientunits', 'xmlns',
    'preserveaspectratio', 'aria-hidden', 'focusable', 'clip-path',
  ],
)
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
    .replace(/<\//g, '<\\/')
    .replace(/@import[^;{}]*;?/gi, '')
    .replace(/@namespace[^;{}]*;?/gi, '')
    .replace(/@font-face\s*\{[^}]*\}/gi, '')
    .replace(/(?:-webkit-)?image-set\s*\(/gi, 'none(')
    .replace(/expression\s*\(/gi, 'none(')
    .replace(/-moz-binding|behavior\s*:/gi, 'x-removed:')
    .replace(/url\s*\(\s*(['"]?)([^'")]*)\1\s*\)/gi, (whole, _q: string, u: string) => (DATA_IMAGE.test(u.trim()) ? whole : 'none'))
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
export function sanitizeMockHtml(raw: string): Sanitized {
  const removed = new Set<string>()
  const doc = parse(raw.slice(0, MOCK_HTML_MAX_BYTES * 3)) as unknown as Node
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

/** The kept page as one string (what a round stores). Throws `mock_too_large` when it is over the limit. */
export function storedMock(s: Sanitized): string {
  const out = `<!doctype html><html><head>${s.head}</head><body>${s.body}</body></html>`
  if (Buffer.byteLength(out) > MOCK_HTML_MAX_BYTES) throw new Error('mock_too_large')
  return out
}

/**
 * Yoda's script in the frame (the only script that runs there): shows the parts of the state looked at
 * (`data-state`), tells the portal the page's height, turns a click on `data-goto` into a click-through message and
 * stops every link and form. Messages go to the parent only; the parent checks they come from this frame.
 */
export const MOCK_RUNTIME = `(function(){var P=window.parent;function post(m){try{P.postMessage(m,'*')}catch(e){}}
function size(){post({yoda:'height',h:Math.ceil(Math.max(document.documentElement.scrollHeight,document.body?document.body.scrollHeight:0))})}
function show(st){var all=document.querySelectorAll('[data-state]');for(var i=0;i<all.length;i++){var el=all[i];var l=(el.getAttribute('data-state')||'').split(/\\s+/);el.style.display=l.indexOf(st)>=0?'':'none'}document.documentElement.setAttribute('data-yoda-state',st);size()}
document.addEventListener('click',function(e){var t=e.target&&e.target.closest?e.target:null;if(!t)return;var g=t.closest('[data-goto]');if(g||t.closest('a,form,button[type=submit],input[type=submit]'))e.preventDefault();if(g)post({yoda:'goto',key:g.getAttribute('data-goto')})},true);
document.addEventListener('submit',function(e){e.preventDefault()},true);
window.addEventListener('message',function(e){if(e.source!==P)return;var d=e.data;if(d&&d.yoda==='state'&&typeof d.state==='string')show(d.state)});
show(document.documentElement.getAttribute('data-yoda-state')||'');window.addEventListener('load',size);if(window.ResizeObserver)new ResizeObserver(size).observe(document.documentElement)})();`

export const MOCK_RUNTIME_HASH = `sha256-${createHash('sha256').update(MOCK_RUNTIME, 'utf8').digest('base64')}`

/** The frame's policy: nothing loads, connects, submits or frames; scripts only Yoda's own (by hash). */
export const MOCK_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  `script-src '${MOCK_RUNTIME_HASH}'`,
  'img-src data:',
  'font-src data:',
  "connect-src 'none'",
  "media-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "child-src 'none'",
  "worker-src 'none'",
  "manifest-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ')

/** Base styles of every mock page (Yoda's clean default look; a page's own styles come after and win). */
const BASE_CSS = `html,body{margin:0;padding:0}body{font-family:'IBM Plex Sans Thai','IBM Plex Sans',system-ui,sans-serif;color:#1A2433;background:#fff;line-height:1.5;font-size:15px}*{box-sizing:border-box}[data-goto]{cursor:pointer}`

/**
 * A stored page as the frame's document: sanitized again (an older round, a database edit), then Yoda's CSP first in
 * the head, the fonts, the base styles, the page, and Yoda's script last. `state` is the state shown first.
 */
export function mockDocument(stored: string, opts: { lang?: string; state?: string | null } = {}): string {
  const s = sanitizeMockHtml(stored)
  const state = (opts.state ?? '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24)
  return [
    `<!doctype html><html lang="${opts.lang === 'en' ? 'en' : 'th'}" data-yoda-state="${state}"><head>`,
    `<meta http-equiv="Content-Security-Policy" content="${escAttr(MOCK_CSP)}">`,
    '<meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width, initial-scale=1">',
    `<style>${embeddedFontCss()}\n${BASE_CSS}</style>`,
    s.head,
    `</head><body>${s.body}<script>${MOCK_RUNTIME}</script></body></html>`,
  ].join('')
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
