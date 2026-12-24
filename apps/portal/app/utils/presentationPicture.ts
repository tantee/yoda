import { planPicture, type PresentationPictureMeta } from '@yoda/shared'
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
  flowchart: { htmlLabels: false, curve: 'basis', nodeSpacing: 36, rankSpacing: 36, padding: 10, wrappingWidth: 220 },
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

type Laid = { svg: string; w: number; h: number; cuts: number[]; head: number }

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
    return { svg: new XMLSerializer().serializeToString(el), w, h, cuts: freeRows(rows, h), head: actors.length ? Math.ceil(Math.max(...actors) + 6) : 0 }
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
  return { png, meta: { cuts: d.cuts.map((c) => Math.round(c * scale)).filter((c) => c >= 1).slice(0, 400), font: FONT * scale, head: Math.round(d.head * scale) } }
}

/** A diagram as a picture. One that reads left to right is also tried top to bottom, and the more readable one is kept. */
export async function diagramPicture(raw: string, signal: AbortSignal): Promise<DrawnPng> {
  const code = readableMermaid(raw)
  if (!mermaidCodeSafe(code)) throw new Error('unsafe diagram')
  const ways = /^flowchart LR\b/.test(code) ? [code, code.replace(/^flowchart LR\b/, 'flowchart TD')] : [code]
  const laid = await oneDiagramAtATime(() =>
    withMermaid(configFor(code), async (api) => {
      const out: Laid[] = []
      for (const c of ways) {
        signal.throwIfAborted()
        out.push(measure(cleanDiagramSvg((await api.render(`present-${Math.random().toString(36).slice(2)}`, c)).svg)))
      }
      return out
    }),
  )
  const size = (d: Laid) => planPicture({ ...d, font: FONT }, 1).pt
  return paint(laid.reduce((a, b) => (size(b) > size(a) ? b : a)))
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
  return { png: new Blob([png], { type: 'image/png' }), meta: { cuts: cuts.filter((c) => c >= 1).slice(0, 400), font: 14, head: 0 } }
}
