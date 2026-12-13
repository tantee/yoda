import { GiveBackView, giveBackEnglish, giveBackThai } from '@yoda/shared'

type T = (key: string, args?: Record<string, unknown>) => string

/**
 * 1.81.0: a runner's give-back on the timeline (an event's `payload.giveBack`; one entry per cause in a row): the
 * cause in the viewer's language and how many times ("GitLab ตอบ 500 ตอน git fetch · 4 ครั้ง"). Null for none.
 */
export function giveBackLine(raw: unknown, t: T, locale: string): string | null {
  const g = GiveBackView.partial().safeParse(raw)
  if (!g.success || !g.data.category || typeof g.data.message !== 'string') return null
  const c = { category: g.data.category, message: g.data.message }
  const text = locale === 'th' ? giveBackThai(c, g.data.host) : giveBackEnglish(c, g.data.host)
  return (g.data.count ?? 1) > 1 ? `${text} · ${t('runners.run.giveBackTimes', { n: g.data.count })}` : text
}
