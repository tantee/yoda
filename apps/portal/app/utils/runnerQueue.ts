import type { QueueItem, WaitReason } from '@yoda/shared'

type T = (key: string, params?: Record<string, unknown>) => string

/** One wait reason in words (runner queue, 1.40): `runnerQueue.reason.<code>` with its runner, repo, tool or version. */
export function waitReasonText(r: WaitReason, t: T, now: Date = new Date()): string {
  const params = {
    /** D8 `waiting_for_home_runner`: minutes left in the runner's window (at least 1). */
    minutes: r.until ? Math.max(1, Math.ceil((new Date(r.until).getTime() - now.getTime()) / 60_000)) : 0,
    runner: r.runner ?? '',
    repo: r.repo ?? '',
    tool: r.tool ?? '',
    version: r.version ?? '',
    capability: r.capability ? t(`runners.capability.${r.capability}`) : '',
  }
  return t(`runnerQueue.reason.${r.code}`, params)
}

/** Reasons about one runner keep its name in front ("mac: …"); the rest stand alone. */
export function waitReasonLine(r: WaitReason, t: T): string {
  const text = waitReasonText(r, t)
  return r.runner && r.code !== 'ready' ? `${r.runner}: ${text}` : text
}

/** The one-line summary of why an item waits: its first reason, plus "and n more" for further runners. */
export function waitSummary(item: Pick<QueueItem, 'reasons' | 'state'>, t: T): string {
  if (item.state === 'running') return t('runnerQueue.running')
  const [first, ...rest] = item.reasons
  if (!first) return ''
  return rest.length ? `${waitReasonLine(first, t)} ${t('runnerQueue.more', { n: rest.length })}` : waitReasonLine(first, t)
}

/** How long ago, compactly: minutes, hours, days. */
export function ageText(iso: string, now: Date, t: T): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - new Date(iso).getTime()) / 60_000))
  if (minutes < 60) return t('runnerQueue.age.minutes', { n: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return t('runnerQueue.age.hours', { n: hours, m: minutes % 60 })
  return t('runnerQueue.age.days', { n: Math.floor(hours / 24) })
}

/**
 * The "turn it on" link for a missing capability (1.41.1): the runner's edit dialog with that capability pointed at,
 * when the viewer may edit the runner (its owner or an admin). Null for other reasons and other runners.
 */
export function capabilityFix(r: WaitReason, editable: ReadonlySet<string>): { to: string; runner: string; capability: string } | null {
  if (r.code !== 'runner_no_capability' || !r.runnerId || !r.capability || !editable.has(r.runnerId)) return null
  return { to: `/runners?edit=${encodeURIComponent(r.runnerId)}&cap=${encodeURIComponent(r.capability)}`, runner: r.runner ?? '', capability: r.capability }
}
