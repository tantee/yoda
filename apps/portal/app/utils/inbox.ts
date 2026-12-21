import type { InboxFilters, InboxRequest } from '@yoda/shared'
import { errorKey } from './errors'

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

/**
 * Request triage phase C (§11): the inbox's filters (a saved view stores them), applied to the loaded requests. The
 * state filter and the project are the server's; the rest is here, so switching a filter is instant.
 */
export function applyInboxFilters(rows: InboxRequest[], f: Omit<InboxFilters, 'state' | 'layout'>, meId: string | null, now = Date.now()): InboxRequest[] {
  const out = filterRequests(rows, f.q)
  return out.filter(r =>
    (!f.projectIds.length || f.projectIds.includes(r.projectId ?? ''))
    && (!f.requestTypes.length || f.requestTypes.includes(r.requestType ?? ''))
    && (!f.labelIds.length || f.labelIds.some(l => r.labelIds.includes(l)))
    && (!f.sources.length || f.sources.includes(r.source))
    && (!f.priorities.length || f.priorities.includes(r.priority))
    && (!f.impact.length || (r.impact !== null && f.impact.includes(r.impact)))
    && (!f.urgency.length || (r.urgency !== null && f.urgency.includes(r.urgency)))
    && (f.triager === 'any' || (f.triager === 'none' ? !r.triager : r.triager?.id === (f.triager === 'me' ? meId : f.triager)))
    && (!f.duplicate || r.links.some(l => l.kind === 'possible_duplicate'))
    && (!f.unconfirmed || (!!r.aiSuggestion && !r.aiSuggestion.confirmed))
    && (f.olderThanDays === null || now - new Date(r.createdAt).getTime() > f.olderThanDays * 86_400_000))
}

/** How many of the filters beyond the search narrow the list (the filter button's badge). */
export function activeFilterCount(f: Omit<InboxFilters, 'state' | 'layout' | 'q'>): number {
  return [f.projectIds.length, f.requestTypes.length, f.labelIds.length, f.sources.length, f.priorities.length, f.impact.length, f.urgency.length, f.triager !== 'any', f.duplicate, f.unconfirmed, f.olderThanDays !== null].filter(Boolean).length
}

/** §11 board columns: one per open state, deferred and parked together. */
export const BOARD_COLUMNS = [
  { key: 'new', states: ['new'] },
  { key: 'triaging', states: ['triaging'] },
  { key: 'needs_info', states: ['needs_info'] },
  { key: 'ready', states: ['ready'] },
  { key: 'later', states: ['deferred', 'parked'] },
] as const
export type BoardColumn = (typeof BOARD_COLUMNS)[number]['key']

/**
 * What dropping a request on a column does (§11): pick it up or send it back to triage, mark it ready (confirming the
 * AI's suggestion first), ask the requester, defer, or bring a deferred one back. Null: not a move it can make.
 */
export function boardMove(from: InboxRequest['state'], to: BoardColumn): 'triage' | 'ready' | 'ask' | 'defer' | 'reopen' | null {
  if (to === 'later') return ['new', 'triaging', 'needs_info', 'ready'].includes(from) ? 'defer' : null
  if (from === 'deferred' || from === 'parked') return to === 'triaging' ? 'reopen' : null
  if (to === 'new') return null
  if (to === 'triaging') return from === 'new' || from === 'ready' ? 'triage' : null
  if (to === 'ready') return ['new', 'triaging', 'needs_info'].includes(from) ? 'ready' : null
  if (to === 'needs_info') return ['new', 'triaging', 'ready'].includes(from) ? 'ask' : null
  return null
}

/** The text of one failed request of a bulk action or "convert many" (its error code, as the API would answer it). */
export function bulkErrorKey(code: string): string {
  return errorKey({ data: { reason: code, error: code }, statusCode: code === 'forbidden' ? 403 : code === 'not_found' ? 404 : undefined })
}
