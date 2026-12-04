import { DEFECT_LIMITS, LOG_ROLES, type AttachmentRole } from '@yoda/shared'
import { captureFiles, type Draft, type DraftCapture } from '../drafts/db'
import { imagesToPrepare, type ImageType, type PreparedImage } from '../report/outgoing'
import type { EditorDoc } from './doc'

/**
 * Before a report is sent or saved (1.38): each screenshot that goes is flattened (annotations drawn; blur, mosaic and
 * redact burned in) and, when it is large, re-encoded so the report fits. A PNG over `compressImageAbove` becomes
 * WebP (JPEG where the browser cannot write WebP) when that is smaller; when the whole report is still over
 * `maxReportBytes`, the remaining PNGs follow, largest first, then every image again at a lower quality.
 */
export type Limits = { maxFiles: number; maxMediaFiles?: number; maxReportBytes: number; compressImageAbove?: number; perRole: Partial<Record<AttachmentRole, number>> }

/** Re-encodes an image blob as `type` at `quality`; returns what the browser wrote (it may fall back to PNG). */
export type Encode = (png: Blob, type: 'image/webp' | 'image/jpeg', quality: number) => Promise<Blob>

/** The browser's encoder: decode, draw on an OffscreenCanvas, encode (JPEG gets a white background). */
export const browserEncode: Encode = async (png, type, quality) => {
  const bitmap = await createImageBitmap(png)
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
    const ctx = canvas.getContext('2d')!
    if (type === 'image/jpeg') {
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, bitmap.width, bitmap.height)
    }
    ctx.drawImage(bitmap, 0, 0)
    return await canvas.convertToBlob({ type, quality })
  } finally {
    bitmap.close()
  }
}

/** A smaller WebP (or JPEG) of a PNG at `quality`, or null when neither is smaller. */
async function smaller(png: Blob, quality: number, encode: Encode): Promise<PreparedImage | null> {
  const original = png.size
  for (const type of ['image/webp', 'image/jpeg'] as const) {
    const out = await encode(png, type, quality)
    // The browser writes PNG for a type it cannot encode: try the next one.
    if (out.type !== type) continue
    if (out.size < original) return { blob: out, type, compressedFrom: original }
    return null
  }
  return null
}

/**
 * The prepared images by capture id: `flattened` are the PNGs as drawn; the rest of the report (`otherBytes`: videos
 * and logs that go) counts toward the total. Pure apart from `encode`, so the rule is tested without a canvas.
 */
export async function fitImages(flattened: Record<string, Blob>, otherBytes: number, limits: Pick<Limits, 'maxReportBytes' | 'compressImageAbove' | 'perRole'>, encode: Encode): Promise<Record<string, PreparedImage>> {
  const out: Record<string, PreparedImage> = {}
  const above = limits.compressImageAbove ?? DEFECT_LIMITS.compressImageAbove
  for (const [id, png] of Object.entries(flattened)) out[id] = { blob: png, type: 'image/png' }
  const total = () => otherBytes + Object.values(out).reduce((n, i) => n + i.blob.size, 0)
  const pngs = () => Object.entries(out).filter(([, i]) => i.type === 'image/png').sort((a, b) => b[1].blob.size - a[1].blob.size)
  // 1. Each large PNG.
  for (const [id, img] of pngs()) if (img.blob.size > above) out[id] = (await smaller(img.blob, 0.9, encode)) ?? img
  // 2. Still over the total: the other PNGs, largest first, until it fits.
  for (const [id, img] of pngs()) {
    if (total() <= limits.maxReportBytes) break
    out[id] = (await smaller(img.blob, 0.9, encode)) ?? img
  }
  // 3. Still over: every image again from its PNG, at a lower quality.
  if (total() > limits.maxReportBytes)
    for (const [id, png] of Object.entries(flattened)) {
      const again = await smaller(png, 0.7, encode)
      if (again && again.blob.size < out[id]!.blob.size) out[id] = again
    }
  return out
}

/** The bytes of everything that goes besides the images: clips, buffer parts and the logs that are ticked. */
export function otherBytes(draft: Pick<Draft, 'captures' | 'production' | 'console' | 'network'>, list: DraftCapture[], attach: { console: boolean; network: boolean }): number {
  let n = 0
  for (const c of list) if (c.kind === 'video' || c.kind === 'buffer') n += captureFiles(c).reduce((k, b) => k + b.size, 0)
  for (const role of LOG_ROLES) if (attach[role] && draft[role].length) n += new Blob([JSON.stringify(draft[role])]).size
  return n
}

/** Flattens and fits every image that goes. `docOf` gives each image's current annotation document. */
export async function prepareImages(
  draft: Draft,
  docOf: (c: DraftCapture) => EditorDoc | null,
  flatten: (bitmap: ImageBitmap, doc: EditorDoc) => Promise<Blob>,
  o: { attach: { console: boolean; network: boolean }; limits: Pick<Limits, 'maxReportBytes' | 'compressImageAbove' | 'perRole'>; encode?: Encode },
): Promise<Record<string, PreparedImage>> {
  const flattened: Record<string, Blob> = {}
  for (const c of imagesToPrepare(draft)) {
    if (!c.blob) continue
    const bitmap = await createImageBitmap(c.blob)
    try {
      const doc = docOf(c) ?? { width: bitmap.width, height: bitmap.height, ops: [] }
      flattened[c.id] = await flatten(bitmap, doc)
    } finally {
      bitmap.close()
    }
  }
  const videos = draft.captures.filter((c) => c.include && !draft.production && (c.kind === 'video' || c.kind === 'buffer'))
  return fitImages(flattened, otherBytes(draft, videos, o.attach), o.limits, o.encode ?? browserEncode)
}

export type { ImageType }
