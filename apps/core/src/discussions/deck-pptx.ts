import { DECK_LABELS, deckLang, diagramGrid, PICTURE_BOX, PICTURE_MARK_H, PRESENTATION_WORDS, type Deck, type PicturesSlide, type PresentationDeck, type PresentationItem, type PresentationSlide, type Slide } from '@yoda/shared'
import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate'
import pptxgenjs from 'pptxgenjs'
import { fitSize, textHeight, type FitRun } from './text-fit.js'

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

function footer(s: PSlide, deck: Pick<Deck, 'title'>) {
  s.addText(deck.title, { x: M, y: H - 0.45, w: W - 2 * M - 1, h: 0.3, fontFace: PPTX_FONT, fontSize: 9, color: C.gray })
  s.slideNumber = { x: W - M - 0.6, y: H - 0.45, w: 0.6, h: 0.3, fontFace: PPTX_FONT, fontSize: 9, color: C.gray, align: 'right' }
}

function drawDiagram(pptx: Pptx, s: PSlide, slide: Pick<Slide, 'diagram'>, box: { x: number; y: number; w: number; h: number }) {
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
          rows.push({ text: `${label}: `, options: { bold: true, color: C.blue, paraSpaceAfter: 6 } }, { text, options: { color: C.gray, breakLine: true, paraSpaceAfter: 6 } })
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

function newFile(deck: Pick<Deck, 'title' | 'subtitle'>): Pptx {
  const pptx = new PptxCtor()
  pptx.layout = 'LAYOUT_WIDE'
  pptx.title = deck.title
  pptx.subject = deck.subtitle
  pptx.company = 'Yoda'
  pptx.theme = { headFontFace: PPTX_FONT, bodyFontFace: PPTX_FONT }
  return pptx
}

/** The deck as a .pptx file. `images`: the topic's image files the slides show, by attachment id. */
export async function deckToPptx(raw: Deck, all: Map<string, DeckImage>): Promise<Buffer> {
  const deck = cleanStrings(raw)
  const images = withinImageBudget(deck, all)
  const pptx = newFile(deck)
  const lang = deckLang(deck)
  for (const slide of deck.slides) drawSlide(pptx, deck, slide, images, lang)
  return toOfficeRules((await pptx.write({ outputType: 'nodebuffer' })) as Buffer)
}

// ---------------------------------------------------------------------------------------------------------------
// The presentation of a workspace version or a task (docs/design/presentation-export.md)

type Box = { x: number; y: number; w: number; h: number }
/** Inside margins PowerPoint adds to a text box. */
const INSET = { w: 0.2, h: 0.1 }
const BULLET = 0.28
const inside = (b: Box, indent = 0) => ({ w: b.w - INSET.w - indent, h: b.h - INSET.h })

const runsOf = (i: PresentationItem): FitRun[] => [...(i.lead ? [{ text: i.text ? `${i.lead}  ` : i.lead, bold: true }] : []), ...(i.text ? [{ text: i.text }] : [])]

/** Few items stand further apart. */
const gapOf = (items: readonly unknown[]) => (items.length <= 5 ? 12 : 7)
/** The height a card needs for its items at the largest size, at least `min` and at most what there is. */
const cardHeight = (items: readonly PresentationItem[], w: number, size: number, extra: number, min: number, max: number) =>
  Math.min(max, Math.max(min, textHeight(items.map(runsOf), w - INSET.w - BULLET, size, gapOf(items)) + INSET.h + extra))

/** Items as bullets at the largest size that fits; the last ones give way to "and N more" when even the smallest does not. */
function itemList(s: PSlide, items: readonly PresentationItem[], more: number, box: Box, o: { sizes: readonly number[]; moreText: (n: number) => string; lang: string }) {
  let kept = [...items]
  let hidden = more
  const gap = gapOf(items)
  const paras = () => [...kept.map(runsOf), ...(hidden ? [[{ text: o.moreText(hidden) }]] : [])]
  let size = fitSize(paras(), inside(box, BULLET), o.sizes, gap)
  while (!size && kept.length > 1) {
    kept = kept.slice(0, -1)
    hidden++
    size = fitSize(paras(), inside(box, BULLET), o.sizes.slice(-1), gap)
  }
  const at = size ?? o.sizes.at(-1)!
  const text: TextProps[] = []
  for (const i of kept) {
    const runs = runsOf(i)
    runs.forEach((r, k) => text.push({ text: r.text, options: { bold: !!r.bold, color: r.bold ? C.navy : i.lead ? C.gray : C.navy, ...(k ? {} : { bullet: { code: '2022', indent: BULLET * 72 } }), ...(k === runs.length - 1 ? { breakLine: true } : {}), paraSpaceAfter: gap } }))
  }
  if (hidden) text.push({ text: o.moreText(hidden), options: { color: C.blue, fontSize: Math.min(at, 14), paraSpaceAfter: 0 } })
  s.addText(text, { ...box, fontFace: PPTX_FONT, fontSize: at, valign: 'top', lang: o.lang })
}

function presentationHeading(pptx: Pptx, s: PSlide, slide: Pick<PresentationSlide, 'title' | 'subtitle'>, lang: string) {
  s.background = { color: C.white }
  s.addShape(pptx.ShapeType.rect, { x: 0, y: 0, w: W, h: 0.12, fill: { color: C.blue }, line: { color: C.blue } })
  const box = { x: M, y: 0.3, w: W - 2 * M, h: 0.88 }
  s.addText(slide.title, { ...box, fontFace: PPTX_FONT, fontSize: fitSize([[{ text: slide.title, bold: true }]], inside(box), [26, 24, 22, 20, 18]) ?? 16, bold: true, color: C.navy, valign: 'middle', lang })
  s.addShape(pptx.ShapeType.line, { x: M, y: 1.2, w: W - 2 * M, h: 0, line: { color: C.line, width: 1 } })
  if (!slide.subtitle) return
  const sub = { x: M, y: 1.26, w: W - 2 * M, h: 0.5 }
  s.addText(slide.subtitle, { ...sub, fontFace: PPTX_FONT, fontSize: fitSize([[{ text: slide.subtitle }]], inside(sub), [14, 12, 11]) ?? 10, color: C.gray, valign: 'middle', lang })
}

function titleSlide(pptx: Pptx, s: PSlide, slide: PresentationSlide, lang: string) {
  s.background = { color: C.navy }
  s.addShape(pptx.ShapeType.rect, { x: 0, y: H - 0.25, w: W, h: 0.25, fill: { color: C.blue }, line: { color: C.blue } })
  const box = { x: M + 0.2, y: 1.1, w: W - 2 * M - 0.4, h: 2 }
  s.addText(slide.title, { ...box, fontFace: PPTX_FONT, fontSize: fitSize([[{ text: slide.title, bold: true }]], inside(box), [38, 34, 30, 26, 24]) ?? 22, bold: true, color: C.white, valign: 'bottom', lang })
  if (slide.subtitle) s.addText(slide.subtitle, { x: box.x, y: 3.2, w: box.w, h: 0.6, fontFace: PPTX_FONT, fontSize: 20, color: 'B9CDE6', valign: 'middle', lang })
  const y = slide.subtitle ? 4.05 : 3.4
  s.addShape(pptx.ShapeType.line, { x: box.x + 0.1, y, w: 1.6, h: 0, line: { color: 'B9CDE6', width: 2 } })
  s.addText(slide.items.map((i) => ({ text: i.text, options: { breakLine: true, paraSpaceAfter: 6 } })), { x: box.x, y: y + 0.2, w: box.w, h: 2.3, fontFace: PPTX_FONT, fontSize: 16, color: C.white, valign: 'top', lang })
}

function tableSlide(s: PSlide, slide: PresentationSlide, box: Box, moreText: (n: number) => string, lang: string) {
  const t = slide.table!
  const widths = t.widths.map((x) => x * box.w)
  const high = (cells: readonly string[], size: number, bold: boolean) => Math.max(...cells.map((c, i) => textHeight([[{ text: c, bold: bold || i === 0 }]], widths[i]! - INSET.w, size))) + 0.14
  const fits = (rows: string[][], size: number) => high(t.columns, size, true) + rows.reduce((n, r) => n + high(r, size, false), 0) <= box.h - 0.4
  let rows = t.rows
  let size = [18, 16, 15, 14, 13, 12, 11].find((x) => fits(rows, x))
  while (!size && rows.length > 1) {
    rows = rows.slice(0, -1)
    if (fits(rows, 11)) size = 11
  }
  const at = size ?? 11
  const head = t.columns.map((text) => ({ text, options: { bold: true, color: C.white, fill: { color: C.navy } } }))
  const body = rows.map((r, i) => r.map((text, k) => ({ text, options: { bold: k === 0, color: k === 0 ? C.navy : C.gray, fill: { color: i % 2 ? C.white : C.light } } })))
  const rowH = [high(t.columns, at, true), ...rows.map((r) => high(r, at, false))]
  s.addTable([head, ...body], { x: box.x, y: box.y, w: box.w, colW: widths, rowH, fontFace: PPTX_FONT, fontSize: at, border: { type: 'solid', pt: 0.75, color: C.line }, valign: 'middle', margin: [0.05, 0.1, 0.05, 0.1], autoPage: false, lang })
  const hidden = slide.more + t.rows.length - rows.length
  if (hidden) s.addText(moreText(hidden), { x: box.x, y: box.y + rowH.reduce((a, b) => a + b, 0) + 0.05, w: box.w, h: 0.32, fontFace: PPTX_FONT, fontSize: 12, color: C.blue, lang })
}

/** The mark of a cut: A, B, C … */
const LETTER = (i: number) => String.fromCharCode(65 + i)

function picturesSlide(s: PSlide, slide: PicturesSlide, images: ReadonlyMap<string, Buffer>, box: Box, words: (typeof PRESENTATION_WORDS)['th' | 'en'], lang: string) {
  const each = (box.w - (slide.pictures.length - 1) * PICTURE_BOX.gap) / slide.pictures.length
  slide.pictures.forEach((p, i) => {
    const img = images.get(p.key)
    const size = img && imageSize(img)
    if (!img || !size) return
    const left = box.x + i * (each + PICTURE_BOX.gap)
    const text = [...(p.title ? [{ text: p.title, bold: true }] : []), ...(p.caption ? [{ text: p.caption }] : [])]
    const marked = p.parts > 1
    const top = box.y + (text.length ? 0.75 : 0) + (marked ? PICTURE_MARK_H : 0)
    if (text.length) {
      const cap = { x: left, y: box.y, w: each, h: 0.7 }
      const at = fitSize(text.map((r) => [r]), inside(cap), [14, 13, 12, 11, 10]) ?? 9
      s.addText(text.map((r) => ({ text: r.text, options: { bold: !!r.bold, color: r.bold ? C.navy : C.gray, breakLine: true } })), { ...cap, fontFace: PPTX_FONT, fontSize: at, valign: 'top', lang })
    }
    const data = `image/png;base64,${img.toString('base64')}`
    const w = size.w * p.scale
    const whole = p.crops.length * w + (p.crops.length - 1) * PICTURE_BOX.gap
    const draw = (crop: { y: number; h: number }, x: number, y: number) =>
      // The path is only a name: parts of one picture share its bytes in the file.
      s.addImage({ data, path: `${p.key}.png`, x, y, w, h: size.h * p.scale, ...(crop.h < size.h ? { sizing: { type: 'crop', x: 0, y: crop.y * p.scale, w, h: crop.h * p.scale } } : {}), altText: p.title || slide.title })
    p.crops.forEach((crop, k) => {
      const x = left + (each - whole) / 2 + k * (w + PICTURE_BOX.gap)
      if (marked) {
        const at = p.first + k
        const strip = { w, h: PICTURE_MARK_H, margin: 0, fontFace: PPTX_FONT, fontSize: 11, valign: 'middle', align: 'center', lang }
        const above = [words.piece(at + 1, p.parts), ...(at ? [words.from(LETTER(at - 1))] : [])].join(' · ')
        s.addText(above, { ...strip, x, y: top - PICTURE_MARK_H, color: C.gray })
        const bottom = top + ((crop.y ? p.head : 0) + crop.h) * p.scale
        if (at < p.parts - 1) s.addText(words.goesOn(LETTER(at)), { ...strip, x, y: bottom, bold: true, color: C.blue })
      }
      if (!p.head || crop.y === 0) draw(crop, x, top)
      else if (crop.y === p.head) draw({ y: 0, h: p.head + crop.h }, x, top)
      else {
        draw({ y: 0, h: p.head }, x, top)
        draw(crop, x, top + p.head * p.scale)
      }
    })
  })
  if (slide.footnote) s.addText(slide.footnote, { x: box.x, y: H - 0.82, w: box.w, h: 0.34, fontFace: PPTX_FONT, fontSize: fitSize([[{ text: slide.footnote }]], { w: box.w - INSET.w, h: 0.24 }, [12, 11, 10, 9]) ?? 8, color: C.blue, lang })
}

/**
 * The file as the Office Open XML rules want it (checked with Microsoft's Open XML SDK). pptxgenjs writes a paragraph's
 * settings again before each of its runs, where the format allows them once, first: a second set takes the bullet away
 * and PowerPoint may ask to repair the file. It also lists the notes master after the slides instead of before them, and names types for
 * slide masters that are not in the file.
 */
function toOfficeRules(file: Buffer): Buffer {
  const out: Zippable = {}
  const parts = unzipSync(file)
  for (const [name, data] of Object.entries(parts)) {
    if (name.endsWith('/')) continue
    if (name === '[Content_Types].xml') {
      out[name] = strToU8(strFromU8(data).replace(/<Override PartName="\/([^"]+)"[^>]*\/>/g, (x, part: string) => (parts[part] ? x : '')))
    } else if (/^ppt\/slides\/slide\d+\.xml$/.test(name)) {
      out[name] = strToU8(strFromU8(data).replace(/<a:p>[\s\S]*?<\/a:p>/g, (p) => {
        let seen = false
        return p.replace(/<a:pPr\b[^>]*\/>|<a:pPr\b[\s\S]*?<\/a:pPr>/g, (x) => (seen ? '' : ((seen = true), x)))
      }))
    } else if (name === 'ppt/presentation.xml') {
      out[name] = strToU8(strFromU8(data).replace(/(<p:sldIdLst>[\s\S]*?<\/p:sldIdLst>)(<p:notesMasterIdLst>[\s\S]*?<\/p:notesMasterIdLst>)/, '$2$1'))
    } else {
      // Pictures are compressed already.
      out[name] = [data, { level: /\.(?:png|jpe?g|gif|webp)$/.test(name) ? 0 : 6 }]
    }
  }
  return Buffer.from(zipSync(out))
}

/** A presentation as a .pptx file. `pictures`: the PNGs its picture slides show, by key. */
export async function presentationToPptx(raw: PresentationDeck, pictures: ReadonlyMap<string, Buffer>): Promise<Buffer> {
  const deck = cleanStrings(raw)
  const words = PRESENTATION_WORDS[deck.lang]
  const lang = deck.lang === 'th' ? 'th-TH' : 'en-US'
  const pptx = newFile(deck)
  for (const slide of deck.slides) {
    const s = pptx.addSlide()
    if (slide.part === 'title') {
      titleSlide(pptx, s, slide as PresentationSlide, lang)
      continue
    }
    presentationHeading(pptx, s, slide, lang)
    const top = slide.subtitle ? 1.8 : 1.45
    const box = { x: M, y: top, w: W - 2 * M, h: H - top - 0.55 }
    const list = { moreText: words.more, lang }
    if (slide.layout === 'pictures') picturesSlide(s, slide, pictures, { ...box, h: PICTURE_BOX.h }, words, lang)
    else if (slide.layout === 'table' && slide.table) tableSlide(s, slide, box, words.more, lang)
    else if (slide.layout === 'diagram' && slide.diagram) drawDiagram(pptx, s, slide, box)
    else if (slide.layout === 'columns') {
      const gap = 0.3
      const w = (box.w - (slide.columns.length - 1) * gap) / slide.columns.length
      const h = Math.max(...slide.columns.map((c) => cardHeight(c.items, w - 0.2, 18, 0.8, 1.6, box.h - (slide.more ? 0.4 : 0))))
      slide.columns.forEach((c, i) => {
        const x = box.x + i * (w + gap)
        s.addShape(pptx.ShapeType.rect, { x, y: box.y, w, h, fill: { color: C.light }, line: { color: C.line, width: 1 } })
        s.addShape(pptx.ShapeType.rect, { x, y: box.y, w, h: 0.08, fill: { color: C.blue }, line: { color: C.blue } })
        s.addText(c.title, { x: x + 0.1, y: box.y + 0.15, w: w - 0.2, h: 0.45, fontFace: PPTX_FONT, fontSize: 16, bold: true, color: C.blue, valign: 'middle', lang })
        itemList(s, c.items, 0, { x: x + 0.1, y: box.y + 0.62, w: w - 0.2, h: h - 0.7 }, { ...list, sizes: [18, 17, 16, 15, 14, 13, 12, 11] })
      })
      if (slide.more) s.addText(words.more(slide.more), { x: box.x, y: box.y + h + 0.05, w: box.w, h: 0.32, fontFace: PPTX_FONT, fontSize: 12, color: C.blue, lang })
    } else if (slide.layout === 'decision') {
      const h = cardHeight(slide.items, box.w - 0.5, 24, 0.45 + (slide.more ? 0.4 : 0), 1.8, box.h)
      s.addShape(pptx.ShapeType.rect, { ...box, h, fill: { color: C.sky }, line: { color: C.blue, width: 1.5 } })
      itemList(s, slide.items, slide.more, { x: box.x + 0.25, y: box.y + 0.2, w: box.w - 0.5, h: h - 0.35 }, { ...list, sizes: [24, 22, 20, 18, 16, 15, 14, 13, 12] })
    } else itemList(s, slide.items, slide.more, box, { ...list, sizes: [24, 22, 20, 18, 17, 16, 15, 14, 13, 12] })
    footer(s, deck)
    if (slide.notes) s.addNotes(slide.notes)
  }
  return toOfficeRules((await pptx.write({ outputType: 'nodebuffer' })) as Buffer)
}
