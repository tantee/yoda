import type { AgentArtifact } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { mockupScreens } from '../app/utils/mockups'
import { clampOffset, fitWidthZoom, prototypeKeyOf, STAGE_PAD, stepScreen, zoomAt, ZOOM_MAX, ZOOM_MIN } from '../app/utils/mockupViewer'

// The UI mockup viewer (1.100.1): zoom and pan maths, and next / previous through the screens.

const file = (n: number, fileName: string): AgentArtifact =>
  ({ id: `00000000-0000-4000-8000-00000000000${n}`, title: fileName, fileName, format: 'png', contentType: 'image/png', sizeBytes: 1, draft: true, previewId: null, createdAt: '' }) as AgentArtifact

describe('zoom and pan', () => {
  const desktop = { w: 1440, h: 3000 }
  it('fits the width without enlarging past 100 %', () => {
    expect(fitWidthZoom(desktop, { w: 1000 + 2 * STAGE_PAD, h: 800 })).toBeCloseTo(1000 / 1440)
    expect(fitWidthZoom({ w: 780, h: 1700 }, { w: 1600, h: 800 })).toBe(1)
    expect(fitWidthZoom({ w: 0, h: 0 }, { w: 1600, h: 800 })).toBe(1)
    // A 2× phone screenshot stops at the phone's real size.
    expect(fitWidthZoom({ w: 780, h: 1700 }, { w: 1600, h: 800 }, 0.5)).toBe(0.5)
    expect(fitWidthZoom({ w: 780, h: 1700 }, { w: 300 + 2 * STAGE_PAD, h: 800 }, 0.5)).toBeCloseTo(300 / 780)
    expect(fitWidthZoom({ w: 100_000, h: 10 }, { w: 400, h: 800 })).toBe(ZOOM_MIN)
  })

  it('centres a narrow picture across, a short one at the top; a big one cannot be dragged off', () => {
    const stage = { w: 1000, h: 800 }
    expect(clampOffset({ x: 500, y: 500 }, { w: 400, h: 300 }, 1, stage)).toEqual({ x: 300, y: STAGE_PAD })
    // Larger than the stage: kept between the edges (plus the padding).
    expect(clampOffset({ x: 200, y: 200 }, desktop, 1, stage)).toEqual({ x: STAGE_PAD, y: STAGE_PAD })
    expect(clampOffset({ x: -5000, y: -9000 }, desktop, 1, stage)).toEqual({ x: 1000 - 1440 - STAGE_PAD, y: 800 - 3000 - STAGE_PAD })
    expect(clampOffset({ x: -100, y: -100 }, desktop, 1, stage)).toEqual({ x: -100, y: -100 })
  })

  it('zooms around a point: that point of the picture stays under it', () => {
    const o = { x: 10, y: 20 }
    const at = { x: 400, y: 300 }
    const next = zoomAt(o, 0.5, 1, at)
    // Picture point under `at` before: (at - o) / 0.5; after: (at - next) / 1.
    expect((at.x - o.x) / 0.5).toBeCloseTo(at.x - next.x)
    expect((at.y - o.y) / 0.5).toBeCloseTo(at.y - next.y)
    // Past the limit, the zoom stops there.
    const far = zoomAt(o, 1, 100, at)
    expect((at.x - far.x) / ZOOM_MAX).toBeCloseTo(at.x - o.x)
  })
})

describe('walking the screens', () => {
  const screens = mockupScreens([
    file(1, 'list-desktop.png'),
    file(2, 'list-phone.png'),
    file(3, 'form-desktop.png'),
    file(4, 'done-phone.png'),
    file(5, 'done-desktop.png'),
  ])
  const ids = (a?: AgentArtifact) => a?.fileName
  it('next / previous keep the device when the screen has it, and wrap round', () => {
    expect(ids(stepScreen(screens, file(1, '').id, 1))).toBe('form-desktop.png')
    expect(ids(stepScreen(screens, file(2, '').id, 1))).toBe('form-desktop.png')
    expect(ids(stepScreen(screens, file(3, '').id, 1))).toBe('done-desktop.png')
    expect(ids(stepScreen(screens, file(4, '').id, 1))).toBe('list-phone.png')
    expect(ids(stepScreen(screens, file(1, '').id, -1))).toBe('done-desktop.png')
    expect(stepScreen(screens, 'nope', 1)).toBeUndefined()
  })

  it('a runner screenshot names its prototype screen; other pictures do not', () => {
    expect(prototypeKeyOf({ fileName: 'allergy-form-desktop.png' })).toBe('allergy-form')
    expect(prototypeKeyOf({ fileName: 'list-phone.png' })).toBe('list')
    expect(prototypeKeyOf({ fileName: 'diagram.svg' })).toBeNull()
    expect(prototypeKeyOf({ fileName: 'Bad Name-desktop.png' })).toBeNull()
  })
})
