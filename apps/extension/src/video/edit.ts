import type { Rect } from '../editor/pixels'
import type { VideoRegion } from './regions'

/**
 * Trim and crop on a clip (or a replay buffer part): keep the part between two times, and only a rectangle of the
 * frame. Both are burned in by the same re-encode as the mosaic (regions.ts), which draws each source frame,
 * pixelates the regions on the whole frame, then keeps the crop, with times counted from the trim start. Until
 * applied, an edit blocks sending like an unapplied mosaic: the tester may have cropped to hide something.
 * Clips have no audio track (the tab is recorded with audio: false), so there is nothing to keep in sync.
 */
export type Trim = { fromMs: number; toMs: number }
export type VideoEdit = { trim?: Trim | null; crop?: Rect | null }

/** The shortest part a trim keeps. */
export const MIN_TRIM_MS = 500
/** The smallest crop side, in video pixels. */
export const MIN_CROP = 32

export const hasEdit = (e: VideoEdit | null | undefined): boolean => !!(e?.trim || e?.crop)

/** A trim within the clip, at least MIN_TRIM_MS long, in whole 100 ms; null when it keeps the whole clip. */
export function clampTrim(t: Trim, durationMs: number): Trim | null {
  const d = Math.max(0, Math.round(durationMs))
  if (d <= MIN_TRIM_MS) return null
  let fromMs = Math.min(Math.max(0, Math.round(t.fromMs / 100) * 100), d - MIN_TRIM_MS)
  let toMs = Math.min(d, Math.max(Math.round(t.toMs / 100) * 100, fromMs + MIN_TRIM_MS))
  if (toMs >= d - 50) toMs = d
  if (fromMs < 50) fromMs = 0
  return fromMs === 0 && toMs === d ? null : { fromMs, toMs }
}

/** The kept times: the trim, or the whole clip. */
export const trimOf = (e: VideoEdit | null | undefined, durationMs: number): Trim => e?.trim ?? { fromMs: 0, toMs: durationMs }

const even = (n: number) => Math.floor(n / 2) * 2

/**
 * A crop inside the frame, in even pixels (VP8 and VP9 need even sizes), at least MIN_CROP a side; null when it
 * keeps the whole frame. A rect dragged past the edge is cut at the edge.
 */
export function normalizeCrop(r: Rect, size: { w: number; h: number }): Rect | null {
  if (!size.w || !size.h) return null
  const x0 = Math.max(0, Math.min(r.x, r.x + r.w))
  const y0 = Math.max(0, Math.min(r.y, r.y + r.h))
  const x1 = Math.min(size.w, Math.max(r.x, r.x + r.w))
  const y1 = Math.min(size.h, Math.max(r.y, r.y + r.h))
  let x = even(x0)
  let y = even(y0)
  let w = Math.max(MIN_CROP, even(x1 - x))
  let h = Math.max(MIN_CROP, even(y1 - y))
  w = Math.min(w, even(size.w))
  h = Math.min(h, even(size.h))
  x = Math.min(x, even(size.w - w))
  y = Math.min(y, even(size.h - h))
  return x === 0 && y === 0 && w >= even(size.w) && h >= even(size.h) ? null : { x, y, w, h }
}

/** A crop moved (arrow keys) or resized (Shift + arrow keys) by dx, dy, kept inside the frame. */
export function nudgeCrop(c: Rect, size: { w: number; h: number }, dx: number, dy: number, resize: boolean): Rect {
  const r = resize ? { ...c, w: Math.max(MIN_CROP, c.w + dx), h: Math.max(MIN_CROP, c.h + dy) } : { ...c, x: Math.min(Math.max(0, c.x + dx), size.w - c.w), y: Math.min(Math.max(0, c.y + dy), size.h - c.h) }
  return normalizeCrop(r, size) ?? { x: 0, y: 0, w: even(size.w), h: even(size.h) }
}

/** The output's frame size and length. */
export function resultOf(size: { w: number; h: number }, durationMs: number, e: VideoEdit | null | undefined): { w: number; h: number; durationMs: number } {
  const t = trimOf(e, durationMs)
  return { w: e?.crop?.w ?? size.w, h: e?.crop?.h ?? size.h, durationMs: t.toMs - t.fromMs }
}

/**
 * About how big the output is: the source's bytes for the kept time, scaled down with the kept area (a smaller
 * frame needs fewer bits, though not in proportion: never below a quarter).
 */
export function estimateBytes(srcBytes: number, size: { w: number; h: number }, durationMs: number, e: VideoEdit | null | undefined): number {
  if (!durationMs || !size.w || !size.h) return srcBytes
  const r = resultOf(size, durationMs, e)
  const area = (r.w * r.h) / (size.w * size.h)
  return Math.round(srcBytes * (r.durationMs / durationMs) * Math.max(0.25, area))
}

/**
 * Regions drawn on the source, moved onto the edited output: times from the trim start, cut to the kept part;
 * rects relative to the crop, cut to it. A region left with nothing is dropped.
 */
export function editRegions(regions: VideoRegion[], e: VideoEdit | null | undefined, durationMs: number): VideoRegion[] {
  const t = trimOf(e, durationMs)
  const c = e?.crop
  const out: VideoRegion[] = []
  for (const r of regions) {
    const fromMs = Math.max(r.fromMs, t.fromMs) - t.fromMs
    const toMs = Math.min(r.toMs, t.toMs) - t.fromMs
    if (toMs <= fromMs) continue
    let rect = { ...r.rect }
    if (c) {
      const x0 = Math.max(rect.x, c.x)
      const y0 = Math.max(rect.y, c.y)
      const x1 = Math.min(rect.x + rect.w, c.x + c.w)
      const y1 = Math.min(rect.y + rect.h, c.y + c.h)
      if (x1 <= x0 || y1 <= y0) continue
      rect = { x: x0 - c.x, y: y0 - c.y, w: x1 - x0, h: y1 - y0 }
    }
    out.push({ ...r, rect, fromMs, toMs })
  }
  return out
}

/** Whether a source frame at `tUs` (microseconds) is kept by the trim. */
export const keepsFrame = (tUs: number, t: Trim | null | undefined): boolean => !t || (tUs >= t.fromMs * 1000 && tUs < t.toMs * 1000)

/** Bytes for people: KB, MB or GB. */
export const formatBytes = (n: number): string =>
  n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`
