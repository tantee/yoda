import type { QueueItem, WaitReason } from '@yoda/shared'

type T = (key: string, params?: Record<string, unknown>) => string

/** One wait reason in words (runner queue, 1.40): `runnerQueue.reason.<code>` with its runner, repo, tool or version. */
export function waitReasonText(r: WaitReason, t: T): string {
  const params = {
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
