import type { AgentArtifact } from '@yoda/shared'
import type { MockupScreen } from './mockups'

/**
 * The UI mockup viewer (1.100.1): a screenshot at full resolution in a large stage, zoomed and panned. Pure maths here
 * (sizes in CSS pixels, `zoom` 1 = one image pixel per CSS pixel), the component only measures and draws.
 */

export const ZOOM_MIN = 0.1
export const ZOOM_MAX = 4
/** One step of the zoom buttons and keys (+ / −). */
export const ZOOM_STEP = 1.25
/** Room kept around the picture inside the stage. */
export const STAGE_PAD = 16

export type Size = { w: number; h: number }
export type Offset = { x: number; y: number }

export const clampZoom = (z: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number.isFinite(z) ? z : 1))

/**
 * Fit to width: the picture fills the stage's width, never enlarged past `max` (its own pixels; a phone screenshot,
 * taken at 2×, stops at the phone's real size: `max` 0.5).
 */
export function fitWidthZoom(image: Size, stage: Size, max = 1): number {
  if (!image.w || !stage.w) return clampZoom(max)
  return clampZoom(Math.min(max, (stage.w - 2 * STAGE_PAD) / image.w))
}

/** How many image pixels one CSS pixel of the captured page is: the runner captures phones at 2×. */
export const PHONE_SCALE = 2

/**
 * Where the picture sits: centred on an axis where it is smaller than the stage; else kept so no gap opens beyond
 * the padding (it cannot be dragged away).
 */
export function clampOffset(o: Offset, image: Size, zoom: number, stage: Size): Offset {
  const axis = (v: number, img: number, box: number, centre: boolean) => {
    const size = img * zoom
    if (size + 2 * STAGE_PAD <= box) return centre ? (box - size) / 2 : STAGE_PAD
    return Math.min(STAGE_PAD, Math.max(box - size - STAGE_PAD, v))
  }
  // Across: centred. Down: a short picture sits at the top (a screen reads from its top).
  return { x: axis(o.x, image.w, stage.w, true), y: axis(o.y, image.h, stage.h, false) }
}

/** Zoom to `next` keeping the point `at` (stage pixels) on the same spot of the picture. */
export function zoomAt(o: Offset, zoom: number, next: number, at: { x: number; y: number }): Offset {
  const k = clampZoom(next) / zoom
  return { x: at.x - (at.x - o.x) * k, y: at.y - (at.y - o.y) * k }
}

export type Device = 'desktop' | 'phone'

export const deviceOf = (a: Pick<AgentArtifact, 'fileName'>): Device => (a.fileName.endsWith('-phone.png') ? 'phone' : 'desktop')

/** A screen's picture for a device: that one when the screen has it, else its first. */
export function imageFor(screen: MockupScreen, device: Device): AgentArtifact | undefined {
  return screen.images.find((a) => deviceOf(a) === device) ?? screen.images[0]
}

/** The screen showing a picture (by attachment id), or -1. */
export const screenIndexOf = (screens: MockupScreen[], id: string | null) => (id ? screens.findIndex((s) => s.images.some((a) => a.id === id)) : -1)

/**
 * The picture of the screen `step` away (wrapping round), on the same device when that screen has it: next / previous
 * walk the screens, not every picture.
 */
export function stepScreen(screens: MockupScreen[], id: string, step: 1 | -1): AgentArtifact | undefined {
  const i = screenIndexOf(screens, id)
  if (i < 0 || !screens.length) return undefined
  const current = screens[i]!.images.find((a) => a.id === id)!
  const next = screens[(i + step + screens.length) % screens.length]!
  return imageFor(next, deviceOf(current))
}

/** A runner screen key (`<key>-desktop.png`), the prototype's screen; null for other pictures. */
export function prototypeKeyOf(a: Pick<AgentArtifact, 'fileName'>): string | null {
  return /^([a-z0-9][a-z0-9-]{0,39})-(desktop|phone)\.png$/.exec(a.fileName)?.[1] ?? null
}
