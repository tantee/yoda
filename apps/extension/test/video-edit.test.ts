import { describe, expect, it } from 'vitest'
import { clampTrim, editRegions, estimateBytes, formatBytes, hasEdit, keepsFrame, normalizeCrop, nudgeCrop, resultOf } from '../src/video/edit'

const size = { w: 1280, h: 720 }

describe('trim', () => {
  it('keeps a part inside the clip, at least half a second, in 100 ms steps', () => {
    expect(clampTrim({ fromMs: 1234, toMs: 5678 }, 10_000)).toEqual({ fromMs: 1200, toMs: 5700 })
    expect(clampTrim({ fromMs: -500, toMs: 20_000 }, 10_000)).toBeNull()
    expect(clampTrim({ fromMs: 4000, toMs: 4100 }, 10_000)).toEqual({ fromMs: 4000, toMs: 4500 })
    expect(clampTrim({ fromMs: 9900, toMs: 10_000 }, 10_000)).toEqual({ fromMs: 9500, toMs: 10_000 })
    // Close to the end is the end (a clip's duration is not a multiple of 100 ms).
    expect(clampTrim({ fromMs: 2000, toMs: 9990 }, 10_013)).toEqual({ fromMs: 2000, toMs: 10_013 })
    expect(clampTrim({ fromMs: 0, toMs: 300 }, 400)).toBeNull()
  })

  it('keeps the frames from the start (inclusive) to the end (exclusive)', () => {
    const t = { fromMs: 1000, toMs: 2000 }
    expect([999_999, 1_000_000, 1_999_999, 2_000_000].map((us) => keepsFrame(us, t))).toEqual([false, true, true, false])
    expect(keepsFrame(5, null)).toBe(true)
  })
})

describe('crop', () => {
  it('is inside the frame, in even pixels, at least 32 a side; the whole frame is no crop', () => {
    expect(normalizeCrop({ x: 101, y: 51, w: 301, h: 201 }, size)).toEqual({ x: 100, y: 50, w: 302, h: 202 })
    // Dragged up-left, and past the edge.
    expect(normalizeCrop({ x: 1300, y: 800, w: -400, h: -200 }, size)).toEqual({ x: 900, y: 600, w: 380, h: 120 })
    expect(normalizeCrop({ x: 10, y: 10, w: 4, h: 4 }, size)).toEqual({ x: 10, y: 10, w: 32, h: 32 })
    expect(normalizeCrop({ x: 1270, y: 715, w: 4, h: 4 }, size)).toEqual({ x: 1248, y: 688, w: 32, h: 32 })
    expect(normalizeCrop({ x: -5, y: -5, w: 2000, h: 2000 }, size)).toBeNull()
    expect(normalizeCrop({ x: 0, y: 0, w: 10, h: 10 }, { w: 0, h: 0 })).toBeNull()
  })

  it('moves with the arrow keys and resizes with Shift, staying inside the frame', () => {
    const c = { x: 100, y: 100, w: 200, h: 100 }
    expect(nudgeCrop(c, size, 20, 0, false)).toEqual({ x: 120, y: 100, w: 200, h: 100 })
    expect(nudgeCrop(c, size, -500, -500, false)).toEqual({ x: 0, y: 0, w: 200, h: 100 })
    expect(nudgeCrop(c, size, 2000, 0, false)).toEqual({ x: 1080, y: 100, w: 200, h: 100 })
    expect(nudgeCrop(c, size, 20, -20, true)).toEqual({ x: 100, y: 100, w: 220, h: 80 })
    expect(nudgeCrop(c, size, -1000, 0, true)).toEqual({ x: 100, y: 100, w: 32, h: 100 })
  })
})

describe('the result', () => {
  it('says the output length, frame size and about how big it is', () => {
    const e = { trim: { fromMs: 2000, toMs: 7000 }, crop: { x: 0, y: 0, w: 640, h: 360 } }
    expect(resultOf(size, 10_000, e)).toEqual({ w: 640, h: 360, durationMs: 5000 })
    expect(resultOf(size, 10_000, null)).toEqual({ w: 1280, h: 720, durationMs: 10_000 })
    // Half the time, a quarter of the area: an eighth.
    expect(estimateBytes(8_000_000, size, 10_000, e)).toBe(1_000_000)
    // A tiny crop never estimates below a quarter of the time share.
    expect(estimateBytes(8_000_000, size, 10_000, { crop: { x: 0, y: 0, w: 64, h: 64 } })).toBe(2_000_000)
    expect(hasEdit(e)).toBe(true)
    expect(hasEdit({ trim: null, crop: null })).toBe(false)
    expect([formatBytes(900), formatBytes(1_500_000), formatBytes(3 * 1024 ** 3)]).toEqual(['1 KB', '1.4 MB', '3.0 GB'])
  })

  it('moves unapplied mosaic regions onto the edited output, dropping what falls outside', () => {
    const regions = [
      { id: 'a', rect: { x: 100, y: 100, w: 200, h: 100 }, fromMs: 1000, toMs: 3000, block: 12 },
      { id: 'b', rect: { x: 900, y: 500, w: 100, h: 100 }, fromMs: 3000, toMs: 4000, block: 12 },
      { id: 'c', rect: { x: 0, y: 0, w: 50, h: 50 }, fromMs: 8000, toMs: 9000, block: 12 },
    ]
    const e = { trim: { fromMs: 2000, toMs: 7000 }, crop: { x: 200, y: 50, w: 640, h: 360 } }
    expect(editRegions(regions, e, 10_000)).toEqual([{ id: 'a', rect: { x: 0, y: 50, w: 100, h: 100 }, fromMs: 0, toMs: 1000, block: 12 }])
    expect(editRegions(regions, null, 10_000)).toEqual(regions)
  })
})

describe('an unapplied trim or crop blocks the video like an unapplied mosaic', async () => {
  const { capturePending } = await import('../src/drafts/db')
  const base = { id: 'c', at: 0, page: { url: '', title: '' }, caption: '', include: true }
  it('for the clip and each buffer part', () => {
    expect(capturePending({ ...base, kind: 'video', regions: [], edit: null })).toBe(false)
    expect(capturePending({ ...base, kind: 'video', regions: [], edit: { trim: { fromMs: 0, toMs: 1000 } } })).toBe(true)
    expect(capturePending({ ...base, kind: 'video', edit: { crop: { x: 0, y: 0, w: 64, h: 64 } } })).toBe(true)
    const b = new Blob([])
    expect(capturePending({ ...base, kind: 'buffer', segments: [b, b], segmentRegions: [[], []], segmentEdits: [null, null] })).toBe(false)
    const d = { ...base, kind: 'buffer' as const, segments: [b, b], segmentRegions: [[], []], segmentEdits: [null, { trim: { fromMs: 0, toMs: 900 } }] }
    expect(capturePending(d)).toBe(true)
    expect(capturePending(d, 0)).toBe(false)
    expect(capturePending(d, 1)).toBe(true)
    // A screenshot never is.
    expect(capturePending({ ...base, kind: 'screenshot' })).toBe(false)
  })
})
