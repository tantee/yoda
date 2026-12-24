import { MOCK_HTML_MAX_BYTES, MOCK_TAGS } from '@yoda/shared'

/**
 * The hand editor of the mock screens (1.96.0): the page is edited here, in an inert copy (`DOMParser`: nothing in it
 * runs or loads), and shown in the sandboxed frame, which builds it again from the same allow-lists as always. Every
 * edit is structural (move, size, text, a palette block): no edit writes markup, a script, a handler, an address or a
 * style rule of the person's own, and core sanitizes the saved page again as it does every page.
 *
 * Elements are named by their path of child indexes from the body (`"0.2.1"`); the frame reports where each shown
 * element is under the same path (`MockFrameMessage` `layout`), as both build the page from the same parse.
 */

export type MockPage = { head: string; body: string }
export type LayoutEl = { p: string; t: string; x: number; y: number; w: number; h: number }
export type Where = 'before' | 'after' | 'inside'
export type Drop = { path: string; where: Where }

/** Elements the frame builds (its `title` is not shown). The rest is dropped by the frame, so here too. */
const BUILT = new Set(MOCK_TAGS.filter((t) => t !== 'title'))
const SVG_NS = 'http://www.w3.org/2000/svg'
/** Elements that may hold others when a block is dropped inside. */
const HOLDERS = new Set(['div', 'section', 'main', 'aside', 'header', 'footer', 'nav', 'article', 'form', 'fieldset', 'li', 'td', 'th', 'figure', 'details', 'blockquote', 'label'])
const VOID = new Set(['br', 'hr', 'img', 'input', 'col', 'wbr'])
/** Sizes a person may set by hand (page pixels). */
export const SIZE_MIN = 8
export const SIZE_MAX = 4000

/** The page inside a frame document core wrapped (`mockFrameDocument`): the JSON data it carries. */
export function pageOfDoc(doc: string): MockPage | null {
  const m = /<script type="application\/json" id="yoda-page">([\s\S]*?)<\/script>/.exec(doc)
  if (!m) return null
  try {
    const v = JSON.parse(m[1]!) as { head?: unknown; body?: unknown }
    return typeof v.head === 'string' && typeof v.body === 'string' ? { head: v.head, body: v.body } : null
  } catch {
    return null
  }
}

/** The whole page as core keeps it (what a save sends). */
export const pageHtml = (p: MockPage) => `<!doctype html><html><head>${p.head}</head><body>${p.body}</body></html>`

/** An inert copy of the page to edit, without what the frame would not build (so paths match the frame's). */
export function parsePage(p: MockPage, parser: DOMParser = new DOMParser()): Document {
  const doc = parser.parseFromString(pageHtml(p), 'text/html')
  const prune = (el: Element, svg: boolean) => {
    for (const c of Array.from(el.children)) {
      const tag = c.localName.toLowerCase()
      const inSvg = svg || tag === 'svg'
      if (!BUILT.has(tag) || (inSvg && tag === 'style') || tag === 'script') c.remove()
      else prune(c, inSvg)
    }
  }
  prune(doc.body, false)
  for (const c of Array.from(doc.head.children)) if (c.localName !== 'style') c.remove()
  return doc
}

export const serialize = (doc: Document): MockPage => ({ head: doc.head.innerHTML, body: doc.body.innerHTML })

export function elAt(doc: Document, path: string | null): Element | null {
  if (!path) return null
  let el: Element = doc.body
  for (const i of path.split('.')) {
    const c = el.children[Number(i)]
    if (!c) return null
    el = c
  }
  return el
}

export function pathOf(el: Element): string | null {
  const parts: number[] = []
  let cur: Element | null = el
  const body = el.ownerDocument.body
  while (cur && cur !== body) {
    const parent: Element | null = cur.parentElement
    if (!parent) return null
    parts.unshift(Array.prototype.indexOf.call(parent.children, cur))
    cur = parent
  }
  return cur === body && parts.length ? parts.join('.') : null
}

const isSvgPart = (el: Element) => el.namespaceURI === SVG_NS && el.localName !== 'svg'
export const canHold = (el: Element | null): boolean => !!el && HOLDERS.has(el.localName)
/** Line breaks and style blocks are never picked (no box to show), nor the parts of an icon. */
const selectable = (el: Element) => !['style', 'br', 'wbr'].includes(el.localName) && !isSvgPart(el)

/** A leaf: text only, so its text can be changed as a whole. */
export function textOf(el: Element): string | null {
  if (VOID.has(el.localName) || el.namespaceURI === SVG_NS || ['select', 'table', 'thead', 'tbody', 'tr', 'ul', 'ol', 'style'].includes(el.localName)) return null
  return el.children.length ? null : (el.textContent ?? '')
}

export type OutlineItem = { path: string; tag: string; label: string; depth: number }

/** Every element a person may pick, in page order, for the keyboard (and screen readers): at most `max`. */
export function outline(doc: Document, max = 1500): OutlineItem[] {
  const out: OutlineItem[] = []
  const walk = (el: Element, path: string, depth: number) => {
    if (out.length >= max || !selectable(el)) return
    out.push({ path, tag: el.localName, label: labelOf(el), depth })
    if (el.localName === 'svg') return
    Array.from(el.children).forEach((c, i) => walk(c, `${path}.${i}`, depth + 1))
  }
  Array.from(doc.body.children).forEach((c, i) => walk(c, String(i), 0))
  return out
}

/** A short name of an element: its text, placeholder or alt (no markup). */
export function labelOf(el: Element): string {
  const s = (el.getAttribute('placeholder') ?? el.getAttribute('aria-label') ?? el.getAttribute('alt') ?? el.textContent ?? '').replace(/\s+/g, ' ').trim()
  return s.length > 48 ? `${s.slice(0, 47)}…` : s
}

// ---------------------------------------------------------------------------------------------------------------
// Edits (each returns the path to select after it, or null when it was not possible)

const inside = (a: Element, b: Element) => a === b || a.contains(b)

/** Moves `from` before or after `to`, or into it at the end (`inside`, a holder only). */
export function moveTo(doc: Document, from: string, drop: Drop): string | null {
  const el = elAt(doc, from)
  const target = elAt(doc, drop.path)
  if (!el || !target || inside(el, target)) return null
  if (drop.where === 'inside') {
    if (!canHold(target)) return null
    target.appendChild(el)
  } else if (drop.where === 'before') target.before(el)
  else target.after(el)
  return pathOf(el)
}

/** The keyboard's moves: before the previous element, after the next, out after its parent, or into the previous one. */
export function step(doc: Document, path: string, dir: 'up' | 'down' | 'out' | 'in'): string | null {
  const el = elAt(doc, path)
  if (!el) return null
  if (dir === 'up') {
    const prev = el.previousElementSibling
    if (!prev) return null
    prev.before(el)
  } else if (dir === 'down') {
    const next = el.nextElementSibling
    if (!next) return null
    next.after(el)
  } else if (dir === 'out') {
    const parent = el.parentElement
    if (!parent || parent === doc.body) return null
    parent.after(el)
  } else {
    const prev = el.previousElementSibling
    if (!canHold(prev)) return null
    prev!.appendChild(el)
  }
  return pathOf(el)
}

/** Takes an element out; selects the next one, else the one before, else its parent. */
export function removeEl(doc: Document, path: string): string | null {
  const el = elAt(doc, path)
  if (!el) return null
  const next = el.nextElementSibling ?? el.previousElementSibling ?? (el.parentElement !== doc.body ? el.parentElement : null)
  el.remove()
  return next ? pathOf(next) : null
}

const bytes = (s: string) => new TextEncoder().encode(s).length
/** The page's size as saved; core keeps at most `MOCK_HTML_MAX_BYTES`. */
export const pageBytes = (doc: Document) => bytes(pageHtml(serialize(doc)))
/** Whether the page is small enough to keep: an edit that passes it is undone (security review of #190, L3). */
export const fits = (doc: Document) => pageBytes(doc) <= MOCK_HTML_MAX_BYTES

/** Whether a copy of the element still fits the page (checked before copying: duplicating a block of copies doubles it). */
export function duplicateFits(doc: Document, path: string): boolean {
  const el = elAt(doc, path)
  return !!el && pageBytes(doc) + bytes(el.outerHTML) <= MOCK_HTML_MAX_BYTES
}

export function duplicate(doc: Document, path: string): string | null {
  const el = elAt(doc, path)
  if (!el || !duplicateFits(doc, path)) return null
  const copy = el.cloneNode(true) as Element
  el.after(copy)
  return pathOf(copy)
}

/** Sets the text of a leaf (as text: never markup). */
export function setText(doc: Document, path: string, text: string): boolean {
  const el = elAt(doc, path)
  if (!el || textOf(el) === null) return false
  el.textContent = text.slice(0, 2000)
  return true
}

/** The attributes the editor sets, each checked: a field's hint, a picture's words, a click-through, the states. */
export const EDIT_ATTRS = ['placeholder', 'alt', 'data-goto', 'data-state'] as const
export type EditAttr = (typeof EDIT_ATTRS)[number]

export function setAttr(doc: Document, path: string, name: EditAttr, value: string | null): boolean {
  const el = elAt(doc, path)
  if (!el || !EDIT_ATTRS.includes(name)) return false
  let v = value?.trim() ?? ''
  if (name === 'data-goto') v = /^S-\d{1,3}$/.test(v.toUpperCase()) ? v.toUpperCase() : ''
  if (name === 'data-state') v = v.toLowerCase().replace(/[^a-z0-9_ -]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120)
  if (name === 'placeholder' && !['input', 'textarea'].includes(el.localName)) return false
  if (name === 'alt' && el.localName !== 'img' && el.getAttribute('role') !== 'img') return false
  if (name === 'alt' && el.localName !== 'img') {
    // A picture placeholder is a box with role="img": its words are its label.
    if (v) el.setAttribute('aria-label', v.slice(0, 200))
    else el.removeAttribute('aria-label')
    return true
  }
  if (v) el.setAttribute(name, v.slice(0, 200))
  else el.removeAttribute(name)
  return true
}

const px = (v: string) => {
  const m = /^(\d+(?:\.\d+)?)px$/.exec(v.trim())
  return m ? Math.round(Number(m[1])) : null
}
/** Width and height set by hand (pixels), or null (the page's own). */
export function sizeOf(el: Element): { width: number | null; height: number | null } {
  const s = (el as HTMLElement).style
  return { width: s ? px(s.width) : null, height: s ? px(s.height) : null }
}

/** Sets an element's width or height in pixels (null: back to the page's own); a width never passes the screen's. */
export function setSize(doc: Document, path: string, size: { width?: number | null; height?: number | null }): boolean {
  const el = elAt(doc, path) as HTMLElement | null
  if (!el || !el.style || el.namespaceURI === SVG_NS) return false
  const clamp = (n: number) => Math.max(SIZE_MIN, Math.min(SIZE_MAX, Math.round(n)))
  if (size.width !== undefined) {
    if (size.width === null || !Number.isFinite(size.width)) {
      el.style.removeProperty('width')
      el.style.removeProperty('max-width')
    } else {
      el.style.setProperty('width', `${clamp(size.width)}px`)
      el.style.setProperty('max-width', '100%')
    }
  }
  if (size.height !== undefined) {
    if (size.height === null || !Number.isFinite(size.height)) el.style.removeProperty('height')
    else el.style.setProperty('height', `${clamp(size.height)}px`)
  }
  if (!el.getAttribute('style')?.trim()) el.removeAttribute('style')
  return true
}

// ---------------------------------------------------------------------------------------------------------------
// The palette

export const PALETTE = ['heading', 'text', 'input', 'select', 'checkbox', 'button', 'table', 'list', 'image', 'card', 'divider'] as const
export type PaletteKind = (typeof PALETTE)[number]
/** The words a new block shows, in the team's language (the component passes its translations). */
export type PaletteWords = { heading: string; text: string; label: string; placeholder: string; option: string; checkbox: string; button: string; column: string; cell: string; item: string; image: string; card: string }

/** Yoda's clean look (white cards, blue #1F5FBF, dark blue #0B2545, gray text), as the AI's sketches use it. */
const LOOK = {
  heading: 'margin:16px 0 8px;font-size:22px;font-weight:600;color:#0B2545',
  text: 'margin:8px 0;color:#1A2433',
  field: 'display:block;margin:8px 0',
  fieldLabel: 'display:block;font-size:13px;color:#4A5568;margin-bottom:4px',
  input: 'width:100%;max-width:360px;padding:8px 10px;border:1px solid #C5CED9;border-radius:6px;font:inherit;background:#fff',
  check: 'display:flex;align-items:center;gap:8px;margin:8px 0',
  button: 'padding:8px 16px;border:0;border-radius:6px;background:#1F5FBF;color:#fff;font:inherit;font-weight:500',
  table: 'width:100%;border-collapse:collapse;margin:8px 0;font-size:14px',
  th: 'text-align:left;padding:8px 10px;background:#F1F4F8;color:#0B2545;border-bottom:1px solid #D5DCE5',
  td: 'padding:8px 10px;border-bottom:1px solid #E5E9EF',
  list: 'margin:8px 0;padding-left:20px',
  image: 'display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;width:240px;max-width:100%;height:140px;margin:8px 0;background:#EEF2F7;border:1px dashed #A0AEC0;border-radius:8px;color:#64748B;font-size:13px',
  card: 'margin:8px 0;padding:16px;background:#fff;border:1px solid #E2E8F0;border-radius:8px',
  cardTitle: 'margin:0 0 8px;font-size:17px;font-weight:600;color:#0B2545',
  cardText: 'margin:0;color:#4A5568',
  divider: 'margin:16px 0;border:0;border-top:1px solid #E2E8F0',
}

/** The same parts on a page in Yoda's look: classes, so the block takes the product's look (its own would be taken out). */
const KIT: Record<keyof typeof LOOK, string> = {
  heading: 'y-h2',
  text: '',
  field: 'y-field',
  fieldLabel: 'y-label',
  input: 'y-input',
  check: 'y-check',
  button: 'y-btn is-primary',
  table: 'y-table',
  th: '',
  td: '',
  list: '',
  image: 'y-image',
  card: 'y-card',
  cardTitle: 'y-h3',
  cardText: 'y-muted',
  divider: 'y-divider',
}

/** A new block of the palette, made element by element (no markup is parsed). `kit`: the page is in Yoda's look. */
export function makeBlock(doc: Document, kind: PaletteKind, w: PaletteWords, kit = false): Element {
  const h = (tag: string, part: keyof typeof LOOK | null, text?: string, attrs: Record<string, string> = {}) => {
    const el = doc.createElement(tag)
    if (part && !kit) el.setAttribute('style', LOOK[part])
    else if (part && KIT[part]) el.setAttribute('class', KIT[part])
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
    if (text !== undefined) el.textContent = text
    return el
  }
  switch (kind) {
    case 'heading':
      return h('h2', 'heading', w.heading)
    case 'text':
      return h('p', 'text', w.text)
    case 'input': {
      const label = h('label', 'field')
      label.append(h('span', 'fieldLabel', w.label), h('input', 'input', undefined, { type: 'text', placeholder: w.placeholder }))
      return label
    }
    case 'select': {
      const label = h('label', 'field')
      const select = h('select', 'input')
      select.append(h('option', null, `${w.option} 1`), h('option', null, `${w.option} 2`))
      label.append(h('span', 'fieldLabel', w.label), select)
      return label
    }
    case 'checkbox': {
      const label = h('label', 'check')
      label.append(h('input', null, undefined, { type: 'checkbox' }), h('span', null, w.checkbox))
      return label
    }
    case 'button':
      return h('button', 'button', w.button, { type: 'button' })
    case 'table': {
      const table = h('table', 'table')
      const thead = h('thead', null)
      const head = h('tr', null)
      for (let c = 1; c <= 3; c++) head.append(h('th', 'th', `${w.column} ${c}`))
      thead.append(head)
      const tbody = h('tbody', null)
      for (let r = 0; r < 2; r++) {
        const tr = h('tr', null)
        for (let c = 0; c < 3; c++) tr.append(h('td', 'td', w.cell))
        tbody.append(tr)
      }
      table.append(thead, tbody)
      return table
    }
    case 'list': {
      const ul = h('ul', 'list')
      for (let i = 1; i <= 3; i++) ul.append(h('li', null, `${w.item} ${i}`))
      return ul
    }
    case 'image': {
      const box = h('div', 'image', undefined, { role: 'img', 'aria-label': w.image })
      const svg = doc.createElementNS(SVG_NS, 'svg')
      for (const [k, v] of Object.entries({ width: '32', height: '32', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'aria-hidden': 'true' })) svg.setAttribute(k, v)
      const rect = doc.createElementNS(SVG_NS, 'rect')
      for (const [k, v] of Object.entries({ x: '3', y: '4', width: '18', height: '16', rx: '2' })) rect.setAttribute(k, v)
      const hill = doc.createElementNS(SVG_NS, 'path')
      hill.setAttribute('d', 'M3 16l5-5 4 4 3-3 6 6')
      const sun = doc.createElementNS(SVG_NS, 'circle')
      for (const [k, v] of Object.entries({ cx: '16', cy: '9', r: '1.5' })) sun.setAttribute(k, v)
      svg.append(rect, hill, sun)
      box.append(svg, h('span', null, w.image))
      return box
    }
    case 'card': {
      const card = h('div', 'card')
      card.append(h('h3', 'cardTitle', w.card), h('p', 'cardText', w.text))
      return card
    }
    case 'divider':
      return h('hr', 'divider')
  }
}

/** Adds a palette block where it was dropped, or after the element selected, or at the end of the page's main part. */
export function insertBlock(doc: Document, kind: PaletteKind, w: PaletteWords, at: Drop | null, kit = false): string | null {
  const el = makeBlock(doc, kind, w, kit)
  const target = at ? elAt(doc, at.path) : null
  if (target && at) {
    if (at.where === 'inside' && canHold(target)) target.appendChild(el)
    else if (at.where === 'before') target.before(el)
    else target.after(el)
  } else {
    ;(doc.body.querySelector('main') ?? doc.body).appendChild(el)
  }
  return pathOf(el)
}

// ---------------------------------------------------------------------------------------------------------------
// The frame's layout: what is under the pointer, and where a drag would drop

const contains = (e: LayoutEl, x: number, y: number) => x >= e.x && x <= e.x + e.w && y >= e.y && y <= e.y + e.h
const under = (p: string, of: string) => p === of || p.startsWith(`${of}.`)

/** The smallest shown element under a point (the deepest one on a tie), skipping `skip` and what is inside it. */
export function hitAt(layout: readonly LayoutEl[], x: number, y: number, skip: string | null = null): LayoutEl | null {
  let best: LayoutEl | null = null
  for (const e of layout) {
    if (!contains(e, x, y) || (skip && under(e.p, skip))) continue
    const a = e.w * e.h
    const b = best ? best.w * best.h : Infinity
    if (a < b || (a === b && e.p.length > best!.p.length)) best = e
  }
  return best
}

/** Its siblings sit side by side (a row): a drop goes left or right of it, not above or below. */
function inRow(layout: readonly LayoutEl[], t: LayoutEl): boolean {
  const parent = t.p.includes('.') ? t.p.slice(0, t.p.lastIndexOf('.')) : ''
  const depth = t.p.split('.').length
  return layout.some((e) => e !== t && e.p.split('.').length === depth && (parent ? e.p.startsWith(`${parent}.`) : !e.p.includes('.')) && e.y < t.y + t.h * 0.5 && e.y + e.h > t.y + t.h * 0.5 && (e.x >= t.x + t.w - 1 || e.x + e.w <= t.x + 1))
}

/**
 * Where a drag at (x, y) would drop: before or after the element under the pointer (by its half, across in a row),
 * or inside it when it is a holder and the pointer is in its middle. Never on the dragged element or inside it.
 */
export function dropAt(layout: readonly LayoutEl[], x: number, y: number, dragged: string | null, holds: (path: string) => boolean): (Drop & { row: boolean; box: LayoutEl }) | null {
  const t = hitAt(layout, x, y, dragged)
  if (!t) return null
  const row = inRow(layout, t)
  const rel = row ? (x - t.x) / Math.max(1, t.w) : (y - t.y) / Math.max(1, t.h)
  if (holds(t.p) && rel > 0.25 && rel < 0.75) return { path: t.p, where: 'inside', row, box: t }
  return { path: t.p, where: rel < 0.5 ? 'before' : 'after', row, box: t }
}
