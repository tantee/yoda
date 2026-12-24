import { bestDrawing, type PresentationPictureMeta } from '@yoda/shared'
import { cleanDiagramSvg, mermaidCodeSafe, readableMermaid } from './diagramSafety'
import { mermaidConfig, withMermaid } from './mermaidApi'
import { oneDiagramAtATime } from './mermaidQueue'

/**
 * The pictures of a presentation (docs/design/presentation-export.md), drawn in the person's browser: a diagram from
 * its Mermaid text, or a mock screen's PNG from the isolated frame (`documentScreen`). Each comes with the rows where it
 * may be cut, so core can lay a tall picture out side by side without cutting a box or a line of text.
 */
export type DrawnPng = { png: Blob; meta: PresentationPictureMeta }

const FONT = 16
/** An SVG drawn as an image cannot use the page's fonts, so it is laid out and drawn in a system font; the slides use it too. */
const CONFIG = {
  ...mermaidConfig({ fontFamily: 'Tahoma, "Noto Sans Thai", sans-serif', fontSize: FONT }),
  flowchart: { htmlLabels: false, curve: 'basis', nodeSpacing: 36, rankSpacing: 36, padding: 10, wrappingWidth: 2000 },
  sequence: { mirrorActors: false, actorFontSize: FONT, messageFontSize: FONT, noteFontSize: FONT, messageMargin: 28, wrap: true, width: 170 },
}
/** Mermaid wraps a message before it reads the entity codes in it, and would cut `#125;` in two. */
const configFor = (code: string) => (/#\w+;/.test(code) ? { ...CONFIG, sequence: { ...CONFIG.sequence, wrap: false } } : CONFIG)
const PIXELS_MAX = 24_000_000
const SIDE_MAX = 8000

/** The middles of the rows no interval covers. */
export function freeRows(intervals: readonly { top: number; bottom: number }[], height: number, room = 10): number[] {
  const out: number[] = []
  let end = 0
  for (const i of [...intervals].sort((a, b) => a.top - b.top)) {
    if (i.top - end >= room) out.push(Math.round((end + i.top) / 2))
    end = Math.max(end, i.bottom)
  }
  return out.filter((y) => y > 0 && y < height)
}

/** The middles of runs of rows that repeat the row above: nothing is written or drawn there. */
export function quietRows(pixels: Uint32Array, width: number, height: number, room = 12): number[] {
  const out: number[] = []
  let from = 1
  const close = (y: number) => y - from >= room && out.push(Math.round((from + y) / 2))
  for (let y = 1; y < height; y++) {
    const at = y * width
    let same = true
    for (let x = 0; same && x < width; x++) same = pixels[at + x] === pixels[at + x - width]
    if (same) continue
    close(y)
    from = y + 1
  }
  close(height)
  return out
}

const BOXES = '.node, .edgeLabel, .cluster-label, rect.actor, .messageText, .messageLine0, .messageLine1, .labelText, .loopText, .noteText, .note'

type Laid = { svg: string; w: number; h: number; cuts: number[]; rough: number[]; font: number; head: number }

/** The rows that go through more than one of the lines: a cut there would part a decision's branches, or a line going back. */
export const roughRows = (cuts: readonly number[], lines: readonly { top: number; bottom: number }[]): number[] =>
  cuts.filter((c) => lines.filter((l) => l.top < c && l.bottom > c).length > 1)

/** The SVG's size and free rows, read while it is on the page (hidden, cleaned first as every diagram is). */
function measure(svg: string): Laid {
  const holder = document.createElement('div')
  holder.style.cssText = 'position:fixed;left:-20000px;top:0;visibility:hidden'
  holder.setAttribute('aria-hidden', 'true')
  holder.appendChild(document.importNode(new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement, true))
  document.body.appendChild(holder)
  try {
    const el = holder.querySelector('svg')!
    const box = el.viewBox.baseVal
    const w = Math.ceil(box.width)
    const h = Math.ceil(box.height)
    if (!w || !h) throw new Error('empty diagram')
    el.setAttribute('width', String(w))
    el.setAttribute('height', String(h))
    el.style.maxWidth = 'none'
    // Mermaid gives a short state name a box wider than the name, and leaves the name at its left side.
    for (const state of el.querySelectorAll('.statediagram-state')) {
      const text = state.querySelector('.label text')
      const name = text?.getBoundingClientRect()
      const around = state.querySelector('.label-container')?.getBoundingClientRect()
      if (name && around) text!.setAttribute('transform', `translate(${(around.left + around.right - name.left - name.right) / 2}, 0)`)
    }
    const top = el.getBoundingClientRect().top
    const rows = [...el.querySelectorAll(BOXES)].map((x) => x.getBoundingClientRect()).filter((r) => r.height > 0 || r.width > 0).map((r) => ({ top: r.top - top - 3, bottom: r.bottom - top + 3 }))
    const actors = [...el.querySelectorAll('rect.actor')].map((x) => x.getBoundingClientRect().bottom - top)
    const lines = [...el.querySelectorAll('.edgePaths path')].map((x) => x.getBoundingClientRect()).map((r) => ({ top: r.top - top, bottom: r.bottom - top }))
    const cuts = freeRows(rows, h)
    return { svg: new XMLSerializer().serializeToString(el), w, h, cuts, rough: roughRows(cuts, lines), font: FONT, head: actors.length ? Math.ceil(Math.max(...actors) + 6) : 0 }
  } finally {
    holder.remove()
  }
}

async function paint(d: Laid): Promise<DrawnPng> {
  const scale = Math.min(2, SIDE_MAX / Math.max(d.w, d.h), Math.sqrt(PIXELS_MAX / (d.w * d.h)))
  const img = new Image()
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(d.svg)}`
  await img.decode()
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(d.w * scale)
  canvas.height = Math.round(d.h * scale)
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  const png = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/png'))
  if (!png) throw new Error('snapshot_failed')
  const rows = (list: number[]) => list.map((c) => Math.round(c * scale)).filter((c) => c >= 1).slice(0, 400)
  return { png, meta: { cuts: rows(d.cuts), rough: rows(d.rough), font: FONT * scale, head: Math.round(d.head * scale) } }
}

/** A flow or state diagram's code in both directions; anything else as it is. Top to bottom, lines go through a group's name. */
export function bothDirections(code: string): [string, ...string[]] {
  if (/^\s*subgraph\b/m.test(code)) return [code]
  if (/^flowchart (?:LR|TD)\b/.test(code)) return [code, code.replace(/^flowchart (LR|TD)\b/, (_, d) => `flowchart ${d === 'LR' ? 'TD' : 'LR'}`)]
  if (/^stateDiagram-v2\n/.test(code)) return [code, code.replace('\n', '\n  direction LR\n')]
  return [code]
}
/** How wide a flow's labels may be, pixels. Narrow ones make its boxes, and most of all its decisions, smaller. */
const LABEL_WIDTHS = [220, 130]

/**
 * A flow's labels in lines of at most `width`, broken between words. Mermaid's own wrap knows no Thai words (they have
 * no spaces between them) and cuts one in two. An entity code such as `#45;` is one letter and stays whole.
 */
export function wrapLabels(code: string, width: number, measureText: (s: string) => number): string {
  const words = new Intl.Segmenter('th', { granularity: 'word' })
  const wrap = (label: string) => {
    const lines = ['']
    for (const piece of label.split(/(#\w+;|<br\s*\/?>)/)) {
      if (/^<br/.test(piece)) {
        lines.push('')
        continue
      }
      for (const word of /^#\w+;$/.test(piece) ? [piece] : [...words.segment(piece)].map((s) => s.segment).reduce<string[]>((all, s) => (/^[([“]$/.test(all.at(-1) ?? '') ? [...all.slice(0, -1), all.at(-1)! + s] : [...all, s]), [])) {
        const line = lines.at(-1)!
        // Closing marks and spaces stay with the word before them, an opening one with the word after.
        if (line && /[\p{L}\p{N}([“]/u.test(word) && measureText((line + word).replace(/#\w+;/g, 'x')) > width) lines.push(word)
        else lines[lines.length - 1] = line + word
      }
    }
    return lines.map((l) => l.trim()).filter(Boolean).join('<br/>')
  }
  return code.split('\n').map((l) => (/^\s*(?:subgraph|classDef|class|style)\b/.test(l) ? l : l.replace(/"([^"]*)"/g, (_, label: string) => `"${wrap(label)}"`))).join('\n')
}

function textMeasure(): (s: string) => number {
  const ctx = document.createElement('canvas').getContext('2d')!
  ctx.font = `${FONT}px Tahoma, "Noto Sans Thai", sans-serif`
  return (s) => ctx.measureText(s).width
}

/** A diagram as a picture: drawn in both directions and with narrow labels too, and the way that suits a slide best is kept. */
export async function diagramPicture(raw: string, signal: AbortSignal): Promise<DrawnPng> {
  const code = readableMermaid(raw)
  if (!mermaidCodeSafe(code)) throw new Error('unsafe diagram')
  const texts = /^flowchart\b/.test(code) ? LABEL_WIDTHS.map((w) => wrapLabels(code, w, textMeasure())) : [code]
  const laid = await oneDiagramAtATime(() =>
    withMermaid(configFor(code), async (api) => {
      const out: Laid[] = []
      for (const way of texts.flatMap(bothDirections)) {
        signal.throwIfAborted()
        out.push(measure(cleanDiagramSvg((await api.render(`present-${Math.random().toString(36).slice(2)}`, way)).svg)))
      }
      return out
    }),
  )
  return paint(bestDrawing(laid as [Laid, ...Laid[]]))
}

/** A mock screen's PNG (a data URL from the isolated frame), with the rows where nothing is drawn. */
export async function screenPicture(dataUrl: string): Promise<DrawnPng> {
  const img = new Image()
  img.src = dataUrl
  await img.decode()
  const canvas = document.createElement('canvas')
  canvas.width = img.naturalWidth
  canvas.height = img.naturalHeight
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  ctx.drawImage(img, 0, 0)
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const cuts = quietRows(new Uint32Array(data.buffer), canvas.width, canvas.height)
  const png = Uint8Array.from(atob(dataUrl.slice(dataUrl.indexOf(',') + 1)), (c) => c.charCodeAt(0))
  return { png: new Blob([png], { type: 'image/png' }), meta: { cuts: cuts.filter((c) => c >= 1).slice(0, 400), rough: [], font: 14, head: 0 } }
}
