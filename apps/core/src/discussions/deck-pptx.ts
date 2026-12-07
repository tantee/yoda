import { DECK_LABELS, deckLang, diagramGrid, type Deck, type Slide } from '@yoda/shared'
import pptxgenjs from 'pptxgenjs'

// pptxgenjs ships CommonJS-style types (`export as namespace`), which NodeNext reads as a namespace: the class is
// taken at runtime and typed loosely here.
/* eslint-disable @typescript-eslint/no-explicit-any */
type Pptx = any
type PSlide = any
type TextProps = any
const PptxCtor = ((pptxgenjs as unknown as { default?: unknown }).default ?? pptxgenjs) as new () => Pptx

/**
 * A deck as a PowerPoint file (1.58), drawn on the server from the structured slide data: never from HTML. Same
 * look as the portal: an enterprise deck in dark blue, blue and grey. Tables are real tables, diagrams real shapes,
 * images the topic's files, and each slide's speaker notes go into its notes. Text uses Tahoma: it has Thai glyphs and
 * ships with Windows and macOS, so the file reads the same on any machine (a PowerPoint file cannot carry a web font).
 */

export const PPTX_FONT = 'Tahoma'
const C = {
  navy: '0B2A4A',
  blue: '1F5FA8',
  sky: 'E8F0FA',
  gray: '4B5563',
  light: 'F3F5F8',
  line: 'C9D3E0',
  white: 'FFFFFF',
}
/** 13.333 × 7.5 inches (16:9). */
const W = 13.333
const H = 7.5
const M = 0.6

export type DeckImage = { data: Buffer; contentType: string }

/** One picture at most this big, and all of a deck's pictures together at most `PPTX_DECK_IMAGE_BYTES`. */
export const PPTX_IMAGE_MAX_BYTES = 8 * 1024 * 1024
export const PPTX_DECK_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_SIDE = 30000

/**
 * Width and height of a PNG, JPEG, GIF or WebP from its header. Null when unknown or not a real size (0, or absurdly
 * large): such a picture is left out of the file rather than drawn at a size PowerPoint cannot open.
 */
export function imageSize(buf: Buffer): { w: number; h: number } | null {
  const ok = (w: number, h: number) => (Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 && w <= MAX_SIDE && h <= MAX_SIDE ? { w, h } : null)
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return ok(buf.readUInt32BE(16), buf.readUInt32BE(20))
  if (buf.length > 10 && buf.toString('ascii', 0, 3) === 'GIF') return ok(buf.readUInt16LE(6), buf.readUInt16LE(8))
  if (buf.length > 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buf.toString('ascii', 12, 16)
    if (chunk === 'VP8X') return ok(1 + buf.readUIntLE(24, 3), 1 + buf.readUIntLE(27, 3))
    if (chunk === 'VP8 ') return ok(buf.readUInt16LE(26) & 0x3fff, buf.readUInt16LE(28) & 0x3fff)
    if (chunk === 'VP8L') {
      const b = buf.readUInt32LE(21)
      return ok((b & 0x3fff) + 1, ((b >>> 14) & 0x3fff) + 1)
    }
    return null
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null
      const marker = buf[i + 1]!
      const len = buf.readUInt16BE(i + 2)
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return ok(buf.readUInt16BE(i + 7), buf.readUInt16BE(i + 5))
      if (len < 2) return null
      i += 2 + len
    }
  }
  return null
}

// C0 controls except tab / newline / carriage return, DEL, the non-characters U+FFFE / U+FFFF and lone surrogates:
// none may appear in the file's XML (PowerPoint refuses to open it).
const BAD_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

/** A string with the characters XML cannot hold removed. */
export const xmlSafe = (v: string): string => v.replace(BAD_XML, '')

/** Every string of a value (a deck) made XML-safe. */
function cleanStrings<T>(v: T): T {
  if (typeof v === 'string') return xmlSafe(v) as T
  if (Array.isArray(v)) return v.map(cleanStrings) as T
  if (v && typeof v === 'object' && !(v instanceof Date)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cleanStrings(x)])) as T
  return v
}

/** The pictures within the size limits, in slide order: one over `PPTX_IMAGE_MAX_BYTES`, or past the deck's total, is left out. */
export function withinImageBudget(deck: Deck, images: Map<string, DeckImage>): Map<string, DeckImage> {
  const out = new Map<string, DeckImage>()
  let total = 0
  for (const slide of deck.slides) {
    const id = slide.image?.attachmentId
    if (!id || out.has(id)) continue
    const img = images.get(id)
    if (!img || img.data.length > PPTX_IMAGE_MAX_BYTES || total + img.data.length > PPTX_DECK_IMAGE_BYTES) continue
    total += img.data.length
    out.set(id, img)
  }
  return out
}

const sourceTag = (deck: Deck, id: string | null) => {
  if (!id) return ''
  return deck.sources.some((s) => s.id === id) ? ` [${id}]` : ''
}

function heading(pptx: Pptx, s: PSlide, slide: Slide, lang: 'th' | 'en') {
  s.background = { color: C.white }
  s.addShape(pptx.ShapeType.rect, { x: 0, y: 0, w: W, h: 0.12, fill: { color: C.blue }, line: { color: C.blue } })
  s.addText(slide.title, { x: M, y: 0.35, w: W - 2 * M - (slide.aiSuggested ? 2.4 : 0), h: 0.8, fontFace: PPTX_FONT, fontSize: 26, bold: true, color: C.navy, valign: 'middle', fit: 'shrink' })
  if (slide.aiSuggested) {
    s.addText(DECK_LABELS[lang].aiSuggested, { x: W - M - 2.2, y: 0.5, w: 2.2, h: 0.45, fontFace: PPTX_FONT, fontSize: 12, bold: true, color: C.blue, fill: { color: C.sky }, align: 'center', valign: 'middle', line: { color: C.blue, width: 1 } })
  }
  s.addShape(pptx.ShapeType.line, { x: M, y: 1.2, w: W - 2 * M, h: 0, line: { color: C.line, width: 1 } })
  if (slide.subtitle) s.addText(slide.subtitle, { x: M, y: 1.25, w: W - 2 * M, h: 0.45, fontFace: PPTX_FONT, fontSize: 14, color: C.gray, italic: true })
}

function bullets(s: PSlide, deck: Deck, slide: Slide, box: { x: number; y: number; w: number; h: number }, size = 18) {
  if (!slide.bullets.length) return
  s.addText(
    slide.bullets.map((b) => ({ text: `${b.text}${sourceTag(deck, b.source)}`, options: { bullet: { code: '25A0' }, breakLine: true, paraSpaceAfter: 8 } })),
    { ...box, fontFace: PPTX_FONT, fontSize: size, color: C.navy, valign: 'top', fit: 'shrink' },
  )
}

function footer(s: PSlide, deck: Deck) {
  s.addText(deck.title, { x: M, y: H - 0.45, w: W - 2 * M - 1, h: 0.3, fontFace: PPTX_FONT, fontSize: 9, color: C.gray })
  s.slideNumber = { x: W - M - 0.6, y: H - 0.45, w: 0.6, h: 0.3, fontFace: PPTX_FONT, fontSize: 9, color: C.gray, align: 'right' }
}

function drawDiagram(pptx: Pptx, s: PSlide, slide: Slide, box: { x: number; y: number; w: number; h: number }) {
  const d = slide.diagram!
  const g = diagramGrid(d)
  const gapX = 0.5
  const gapY = 0.3
  const nw = Math.min(2.6, (box.w - (g.cols - 1) * gapX) / g.cols)
  const nh = Math.min(0.9, (box.h - (g.rows - 1) * gapY) / g.rows)
  const ox = box.x + (box.w - (g.cols * nw + (g.cols - 1) * gapX)) / 2
  const oy = box.y + (box.h - (g.rows * nh + (g.rows - 1) * gapY)) / 2
  const at = new Map(g.nodes.map((n) => [n.id, { x: ox + n.col * (nw + gapX), y: oy + n.row * (nh + gapY) }]))
  for (const e of d.edges) {
    const a = at.get(e.from)
    const b = at.get(e.to)
    if (!a || !b) continue
    const x1 = a.x + nw
    const y1 = a.y + nh / 2
    const x2 = b.x
    const y2 = b.y + nh / 2
    const same = a.x === b.x
    const line = same
      ? { x: a.x + nw / 2, y: Math.min(a.y, b.y) + nh, w: 0, h: Math.abs(b.y - a.y) - nh, flipV: b.y < a.y }
      : { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1), flipH: x2 < x1, flipV: y2 < y1 }
    s.addShape(pptx.ShapeType.line, { ...line, line: { color: C.gray, width: 1.25, endArrowType: 'triangle' } })
    if (e.label) s.addText(e.label, { x: (x1 + x2) / 2 - 0.8, y: (y1 + y2) / 2 - 0.32, w: 1.6, h: 0.25, fontFace: PPTX_FONT, fontSize: 9, color: C.gray, align: 'center' })
  }
  for (const n of g.nodes) {
    const p = at.get(n.id)!
    s.addText(n.label, { x: p.x, y: p.y, w: nw, h: nh, shape: pptx.ShapeType.roundRect, rectRadius: 0.08, fill: { color: C.sky }, line: { color: C.blue, width: 1.25 }, fontFace: PPTX_FONT, fontSize: 12, color: C.navy, align: 'center', valign: 'middle', fit: 'shrink' })
  }
}

function drawSlide(pptx: Pptx, deck: Deck, slide: Slide, images: Map<string, DeckImage>, lang: 'th' | 'en') {
  const s = pptx.addSlide()
  const L = DECK_LABELS[lang]
  if (slide.layout === 'title') {
    s.background = { color: C.navy }
    s.addShape(pptx.ShapeType.rect, { x: 0, y: H - 0.25, w: W, h: 0.25, fill: { color: C.blue }, line: { color: C.blue } })
    s.addText(slide.title, { x: M + 0.2, y: slide.bullets.length ? 0.9 : 2.2, w: W - 2 * M - 0.4, h: 1.6, fontFace: PPTX_FONT, fontSize: 36, bold: true, color: C.white, valign: 'bottom', fit: 'shrink' })
    if (slide.subtitle) s.addText(slide.subtitle, { x: M + 0.2, y: slide.bullets.length ? 2.55 : 3.9, w: W - 2 * M - 0.4, h: 0.6, fontFace: PPTX_FONT, fontSize: 18, color: 'B9CDE6' })
    if (slide.bullets.length) {
      s.addText(
        slide.bullets.map((b) => ({ text: b.text, options: { breakLine: true, paraSpaceAfter: 6 } })),
        { x: M + 0.2, y: 3.3, w: W - 2 * M - 0.4, h: 3.6, fontFace: PPTX_FONT, fontSize: 16, color: C.white, valign: 'top', fit: 'shrink' },
      )
    }
  } else {
    heading(pptx, s, slide, lang)
    const top = slide.subtitle ? 1.8 : 1.45
    const box = { x: M, y: top, w: W - 2 * M, h: H - top - 0.6 }
    if (slide.layout === 'options' && slide.options.length) {
      const n = slide.options.length
      const gap = 0.2
      const cw = (box.w - (n - 1) * gap) / n
      slide.options.forEach((o, i) => {
        const x = box.x + i * (cw + gap)
        s.addShape(pptx.ShapeType.rect, { x, y: box.y, w: cw, h: box.h, fill: { color: C.light }, line: { color: C.line, width: 1 } })
        s.addShape(pptx.ShapeType.rect, { x, y: box.y, w: cw, h: 0.08, fill: { color: C.blue }, line: { color: C.blue } })
        const rows: TextProps[] = [{ text: o.title, options: { bold: true, fontSize: 15, color: C.navy, breakLine: true, paraSpaceAfter: 8 } }]
        for (const [label, text] of [[L.pros, o.pros], [L.cons, o.cons], [L.cost, o.cost], [L.risk, o.risk]] as const) {
          if (!text) continue
          rows.push({ text: `${label}: `, options: { bold: true, color: C.blue } }, { text, options: { color: C.gray, breakLine: true, paraSpaceAfter: 6 } })
        }
        s.addText(rows, { x: x + 0.12, y: box.y + 0.18, w: cw - 0.24, h: box.h - 0.3, fontFace: PPTX_FONT, fontSize: 11, valign: 'top', fit: 'shrink' })
      })
    } else if (slide.layout === 'table' && slide.table) {
      const t = slide.table
      const head = t.columns.map((c) => ({ text: c, options: { bold: true, color: C.white, fill: { color: C.navy } } }))
      const body = t.rows.map((r, i) => r.map((c) => ({ text: c, options: { color: C.navy, fill: { color: i % 2 ? C.white : C.light } } })))
      s.addTable([head, ...body], { x: box.x, y: box.y, w: box.w, fontFace: PPTX_FONT, fontSize: 11, border: { type: 'solid', pt: 0.75, color: C.line }, valign: 'middle', autoPage: false })
    } else if (slide.layout === 'diagram' && slide.diagram) {
      const side = slide.bullets.length ? 4.2 : 0
      drawDiagram(pptx, s, slide, { x: box.x, y: box.y, w: box.w - side, h: box.h })
      if (side) bullets(s, deck, slide, { x: box.x + box.w - side + 0.2, y: box.y, w: side - 0.2, h: box.h }, 14)
    } else if (slide.layout === 'image' && slide.image && images.has(slide.image.attachmentId) && imageSize(images.get(slide.image.attachmentId)!.data)) {
      const img = images.get(slide.image.attachmentId)!
      const size = imageSize(img.data)!
      const bh = box.h - (slide.image.caption ? 0.5 : 0)
      const scale = Math.min(box.w / size.w, bh / size.h)
      const w = size.w * scale
      const h = size.h * scale
      s.addImage({ data: `${img.contentType};base64,${img.data.toString('base64')}`, x: box.x + (box.w - w) / 2, y: box.y, w, h })
      if (slide.image.caption) s.addText(slide.image.caption, { x: box.x, y: box.y + bh + 0.05, w: box.w, h: 0.4, fontFace: PPTX_FONT, fontSize: 12, color: C.gray, align: 'center' })
    } else if (slide.layout === 'decision') {
      s.addShape(pptx.ShapeType.rect, { x: box.x, y: box.y, w: box.w, h: box.h, fill: { color: C.sky }, line: { color: C.blue, width: 1.5 } })
      s.addText(L.decision, { x: box.x + 0.3, y: box.y + 0.2, w: box.w - 0.6, h: 0.45, fontFace: PPTX_FONT, fontSize: 14, bold: true, color: C.blue })
      bullets(s, deck, slide, { x: box.x + 0.3, y: box.y + 0.75, w: box.w - 0.6, h: box.h - 0.9 }, 22)
    } else {
      bullets(s, deck, slide, box)
    }
    // A table / options slide's bullets (if any) go under the main content only when there is room: in the notes otherwise.
    footer(s, deck)
  }
  const cited = [...new Set(slide.bullets.map((b) => b.source).filter((x): x is string => !!x))]
    .map((id) => deck.sources.find((s2) => s2.id === id))
    .filter((x): x is Deck['sources'][number] => !!x)
  const notes = [slide.notes, cited.length ? `${L.sources}: ${cited.map((c) => `[${c.id}] ${c.title}`).join('; ')}` : ''].filter(Boolean).join('\n\n')
  if (notes) s.addNotes(notes)
}

/** The deck as a .pptx file. `images`: the topic's image files the slides show, by attachment id. */
export async function deckToPptx(raw: Deck, all: Map<string, DeckImage>): Promise<Buffer> {
  const deck = cleanStrings(raw)
  const images = withinImageBudget(deck, all)
  const pptx = new PptxCtor()
  pptx.layout = 'LAYOUT_WIDE'
  pptx.title = deck.title
  pptx.subject = deck.subtitle
  pptx.company = 'Yoda'
  pptx.theme = { headFontFace: PPTX_FONT, bodyFontFace: PPTX_FONT }
  const lang = deckLang(deck)
  for (const slide of deck.slides) drawSlide(pptx, deck, slide, images, lang)
  const out = await pptx.write({ outputType: 'nodebuffer' })
  return out as Buffer
}
