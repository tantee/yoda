import { z } from 'zod'

/**
 * Maintenance windows for server operations (docs/design/2026-12-19-infra-ssh-operations.md §8.3, phase 3): the days
 * and hours (Asia/Bangkok) a plan on production or shared hosts may run. A window is set per environment or, new, per
 * group: a host scope tag (`group:pacs`). A host's group windows replace its environment's windows, so "PACS hosts only
 * on Sunday 06:00–09:00" holds even when production has a wider window. A plan runs when every target's windows are
 * open at once; a batch that would end past that does not start (`window_closing`).
 *
 * Asia/Bangkok has no daylight saving time (UTC+7 all year), so the clock is plain arithmetic here.
 */

const ClockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM')
const ScopeTag = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9:._-]{0,63}$/, 'a scope tag')

export const OpsWindowInput = z
  .object({
    /** One of the two: an environment (`prod`, `shared`, `test`…) or a host scope tag. */
    environment: z.string().trim().regex(/^[a-z][a-z0-9-]{0,20}$/).nullable().default(null),
    tag: ScopeTag.nullable().default(null),
    days: z.array(z.number().int().min(1).max(7)).min(1).max(7),
    start: ClockTime,
    end: ClockTime,
    note: z.string().trim().max(200).default(''),
  })
  .refine((w) => (w.environment === null) !== (w.tag === null), { path: ['environment'], message: 'an environment or a tag, not both' })
  .refine((w) => w.end > w.start, { path: ['end'], message: 'the window ends after it starts (no window across midnight: use two)' })
export type OpsWindowInput = z.infer<typeof OpsWindowInput>

export const OpsWindow = z.object({
  id: z.string().uuid(),
  environment: z.string().nullable(),
  tag: z.string().nullable(),
  days: z.array(z.number().int()),
  start: z.string(),
  end: z.string(),
  note: z.string(),
})
export type OpsWindow = z.infer<typeof OpsWindow>

type W = Pick<OpsWindow, 'environment' | 'tag' | 'days' | 'start' | 'end'>

/** Environments whose plans always need a window (and are refused while none is set: `no_change_window`). */
export const OPS_WINDOW_REQUIRED = ['prod', 'shared'] as const

/** Does a host need a window: production, shared, or any host a window names (by environment or tag)? */
export function hostNeedsWindow(host: { environment: string; shared: boolean; tags: readonly string[] }, windows: readonly W[]): boolean {
  if (host.environment === 'prod' || host.environment === 'shared' || host.shared) return true
  return hostWindows(host, windows).length > 0
}

/** The windows that govern a host: its group (tag) windows if any, else its environment's (a shared host: `shared`'s). */
export function hostWindows(host: { environment: string; shared: boolean; tags: readonly string[] }, windows: readonly W[]): W[] {
  const byTag = windows.filter((w) => w.tag && host.tags.includes(w.tag))
  if (byTag.length) return byTag
  const envs = new Set([host.environment, ...(host.shared ? ['shared'] : [])])
  return windows.filter((w) => w.environment && envs.has(w.environment))
}

const BKK_OFFSET = 7 * 3_600_000
/** Weekday (ISO 1–7) and minutes since midnight of `at` in Asia/Bangkok. */
export function bangkokClock(at: Date): { day: number; minute: number } {
  const t = new Date(at.getTime() + BKK_OFFSET)
  const dow = t.getUTCDay()
  return { day: dow === 0 ? 7 : dow, minute: t.getUTCHours() * 60 + t.getUTCMinutes() }
}
const toMinute = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5))

const openIn = (ws: readonly W[], at: Date) => {
  const { day, minute } = bangkokClock(at)
  return ws.some((w) => w.days.includes(day) && minute >= toMinute(w.start) && minute < toMinute(w.end))
}

/**
 * Is every host's window open at `at`? Each entry is one host's windows; a host that needs a window but has none is
 * never open. Hosts that need none are left out by the caller.
 */
export function windowsOpen(perHost: readonly (readonly W[])[], at: Date): boolean {
  return perHost.every((ws) => openIn(ws, at))
}

const MINUTE = 60_000
const floorMinute = (d: Date) => new Date(Math.floor(d.getTime() / MINUTE) * MINUTE)

/** The next minute (from `from`, inclusive) when every host's window is open, within `horizonDays`; null if none. */
export function nextOpening(perHost: readonly (readonly W[])[], from: Date, horizonDays = 14): Date | null {
  if (perHost.some((ws) => !ws.length)) return null
  const start = floorMinute(from)
  for (let i = 0; i <= horizonDays * 1440; i++) {
    const at = new Date(start.getTime() + i * MINUTE)
    if (windowsOpen(perHost, at)) return i === 0 ? from : at
  }
  return null
}

/** When the windows that are open at `from` close (the first minute one of them is shut), at most a day ahead. */
export function windowCloses(perHost: readonly (readonly W[])[], from: Date): Date | null {
  if (!windowsOpen(perHost, from)) return null
  const start = floorMinute(from)
  for (let i = 1; i <= 1440 * 2; i++) {
    const at = new Date(start.getTime() + i * MINUTE)
    if (!windowsOpen(perHost, at)) return at
  }
  return null
}
