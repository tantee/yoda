import type { InboxRequest } from '@yoda/shared'

/** R-1042: the request number people quote (docs/design/request-triage.md D17). */
export const requestLabel = (n: number) => `R-${n}`

/** The inbox search: the number (with or without `R-`), the title, the summary and the requesters' names. */
export function filterRequests(rows: InboxRequest[], q: string | null | undefined): InboxRequest[] {
  const s = (q ?? '').trim().toLowerCase()
  if (!s) return rows
  const num = s.replace(/^r-?/, '')
  return rows.filter(r =>
    (/^\d+$/.test(num) && String(r.number).startsWith(num))
    || r.title.toLowerCase().includes(s)
    || r.summary.toLowerCase().includes(s)
    || r.requesters.some(p => p.name.toLowerCase().includes(s)))
}

/** How long a request has waited, short: `5 min`, `3 h`, `2 d`. */
export function inboxAge(iso: string, t: (k: string, p?: Record<string, unknown>) => string, now = Date.now()): string {
  const min = Math.max(0, Math.floor((now - new Date(iso).getTime()) / 60_000))
  if (min < 60) return t('inbox.age.min', { n: min })
  const h = Math.floor(min / 60)
  if (h < 24) return t('inbox.age.h', { n: h })
  return t('inbox.age.d', { n: Math.floor(h / 24) })
}
