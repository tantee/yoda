import { DEFECT_LIMITS, type AttachmentRole, type DefectCaptureInfo } from '@yoda/shared'
import { stripQuery } from '../capture/metadata'
import { capturePending, isImageKind, outgoingCaptures, type CaptureKind, type Draft, type DraftCapture } from '../drafts/db'

/**
 * The screenshots and videos a report sends or saves (1.38: several, in the tester's order), named by their place
 * (01-screenshot.png, 02-video.webm, 03-buffer-1.webm …), each with its caption, page and time. Images are the
 * prepared ones (annotations, blur, mosaic and redact burned in, maybe re-encoded): the original capture never goes.
 */
export type ImageType = 'image/png' | 'image/webp' | 'image/jpeg'
export type PreparedImage = { blob: Blob; type: ImageType; /** The PNG's size when it was re-encoded to fit. */ compressedFrom?: number }
export type OutgoingFile = {
  role: AttachmentRole
  name: string
  type: string
  blob: Blob
  capture?: DefectCaptureInfo
  /** The draft capture it came from (and its buffer part, 0-based): the send checks these bytes again. */
  captureId?: string
  segment?: number
}

const EXT: Record<string, string> = { 'image/png': 'png', 'image/webp': 'webp', 'image/jpeg': 'jpg', 'video/webm': 'webm' }
const STEM: Record<CaptureKind, string> = { screenshot: 'screenshot', screenshot_full: 'screenshot-full', video: 'video', buffer: 'buffer' }

/** A capture's file name: its place, its kind, the buffer part, the type's extension. */
export function captureFileName(index: number, kind: CaptureKind, type: string, segment?: number): string {
  return `${String(index + 1).padStart(2, '0')}-${STEM[kind]}${segment ? `-${segment}` : ''}.${EXT[type] ?? 'bin'}`
}

export const cleanCaption = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, DEFECT_LIMITS.maxCaptionChars)

/**
 * The media files of a draft, in order: ticked captures only, no video from a production page. Throws
 * `mosaic_not_applied` when a clip or buffer part that goes still has mosaic regions, a trim or a crop not burned in
 * (decision 1), and `image_not_prepared` when an image that goes has no prepared copy.
 */
export function outgoingMedia(draft: Pick<Draft, 'captures' | 'production'>, images: Record<string, PreparedImage>, opts: { includeQuery: boolean }): OutgoingFile[] {
  const out: OutgoingFile[] = []
  const list = outgoingCaptures(draft)
  if (list.some((c) => capturePending(c))) throw new Error('mosaic_not_applied')
  list.forEach((c, index) => {
    const info = (segment?: number): DefectCaptureInfo => ({
      index,
      caption: cleanCaption(c.caption),
      ...(c.page.url ? { page: { url: opts.includeQuery ? c.page.url : stripQuery(c.page.url), title: c.page.title.slice(0, 300) } } : {}),
      capturedAt: new Date(c.at).toISOString(),
      ...(segment ? { segment } : {}),
    })
    if (isImageKind(c.kind)) {
      const img = images[c.id]
      if (!img) throw new Error('image_not_prepared')
      out.push({ role: c.kind, name: captureFileName(index, c.kind, img.type), type: img.type, blob: img.blob, capture: info(), captureId: c.id })
    } else if (c.kind === 'video' && c.blob) {
      out.push({ role: 'video', name: captureFileName(index, 'video', 'video/webm'), type: 'video/webm', blob: c.blob, capture: info(), captureId: c.id })
    } else if (c.kind === 'buffer') {
      ;(c.segments ?? []).forEach((b, k) =>
        out.push({ role: 'buffer', name: captureFileName(index, 'buffer', 'video/webm', k + 1), type: 'video/webm', blob: b, capture: info(k + 1), captureId: c.id, segment: k }),
      )
    }
  })
  return out
}

/** The images of the captures that go (what must be prepared before sending or saving). */
export const imagesToPrepare = (draft: Pick<Draft, 'captures' | 'production'>): DraftCapture[] => outgoingCaptures(draft).filter((c) => isImageKind(c.kind))
