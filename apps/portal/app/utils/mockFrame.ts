import { shown, type WorkspaceModel, type WorkspacePin, type WorkspaceScreenRound } from '@yoda/shared'

/**
 * The mock UI's frame (requirements workspace §8.2, D8). The sandbox lets Yoda's own script run (states, height,
 * click-through) and nothing else: no `allow-same-origin` (the page gets an opaque origin, so it cannot read the
 * portal's cookies, storage or API), no forms, popups, modals, downloads or top navigation.
 */
export const MOCK_FRAME_SANDBOX = 'allow-scripts'

/** Features the page may never use (camera, microphone, location, payment, USB, clipboard, full screen…). */
export const MOCK_FRAME_ALLOW = [
  'camera', 'microphone', 'geolocation', 'payment', 'usb', 'serial', 'bluetooth', 'hid', 'midi', 'clipboard-read', 'clipboard-write',
  'display-capture', 'fullscreen', 'publickey-credentials-get', 'screen-wake-lock', 'xr-spatial-tracking', 'autoplay', 'encrypted-media',
]
  .map((f) => `${f} 'none'`)
  .join('; ')

/** A click on the pin layer as a point on the page (fractions of its width and height, 0–1). */
export function pinPoint(x: number, y: number, w: number, h: number): { x: number; y: number } {
  const f = (v: number, max: number) => (max > 0 ? Math.round(Math.min(1, Math.max(0, v / max)) * 1000) / 1000 : 0)
  return { x: f(x, w), y: f(y, h) }
}

/** The screens of the model with their newest round (null: not sketched yet), in the model's order. */
export function screenRows(m: WorkspaceModel, rounds: WorkspaceScreenRound[]): { id: string; title: string; stories: string[]; ready: WorkspaceScreenRound | null; pending: WorkspaceScreenRound | null }[] {
  return m.screens.map((s) => {
    const mine = rounds.filter((r) => r.screenKey === s.id)
    return {
      id: s.id,
      title: shown(s.title),
      stories: s.stories,
      ready: mine.filter((r) => r.status === 'ready').sort((a, b) => b.round - a.round)[0] ?? null,
      pending: mine.filter((r) => r.status !== 'ready').sort((a, b) => b.round - a.round)[0] ?? null,
    }
  })
}

/** The pins of one round of a screen (pins on another round of the same screen still show: the screen is the same). */
export function pinsOfScreen(pins: WorkspacePin[], screenKey: string): WorkspacePin[] {
  return pins.filter((p) => p.screenKey === screenKey)
}

/** The next screen of the click-through ("ลองกดตาม flow"): the one a `data-goto` names, when the model has it. */
export function clickThrough(m: WorkspaceModel, key: string): string | null {
  return m.screens.some((s) => s.id === key) ? key : null
}
