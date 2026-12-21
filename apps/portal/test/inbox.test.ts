import { describe, expect, it } from 'vitest'
import { InboxFilters, type InboxRequest } from '@yoda/shared'
import { activeFilterCount, applyInboxFilters, boardMove, filterRequests, inboxAge, requestLabel } from '../app/utils/inbox'

const row = (o: Partial<InboxRequest>): InboxRequest => ({
  id: 'x', number: 1001, projectId: 'p', projectName: 'P', title: 'Export button', summary: 'Add a CSV export', requestType: null, priority: 'normal',
  templateKey: null, state: 'new', stateReason: null, stateNote: null, deferUntil: null, source: 'chat', requesters: [{ id: 'a', name: 'Somchai', role: 'original' }],
  filedBy: null, intake: null, attachments: [], workItem: null, convertedBy: null, messages: [], createdAt: '2026-12-16T00:00:00Z', updatedAt: '2026-12-16T00:00:00Z',
  stateChangedAt: '2026-12-16T00:00:00Z', ...o,
} as InboxRequest)

describe('inbox helpers', () => {
  it('labels a request with its number', () => {
    expect(requestLabel(1042)).toBe('R-1042')
  })

  it('searches the number, the title, the summary and the requesters', () => {
    const rows = [row({ id: 'a' }), row({ id: 'b', number: 1100, title: 'Login fails', summary: '', requesters: [] })]
    expect(filterRequests(rows, '').map(r => r.id)).toEqual(['a', 'b'])
    expect(filterRequests(rows, 'R-11').map(r => r.id)).toEqual(['b'])
    expect(filterRequests(rows, '1001').map(r => r.id)).toEqual(['a'])
    expect(filterRequests(rows, 'csv').map(r => r.id)).toEqual(['a'])
    expect(filterRequests(rows, 'somchai').map(r => r.id)).toEqual(['a'])
    expect(filterRequests(rows, 'login').map(r => r.id)).toEqual(['b'])
  })

  it('shows how long a request waited', () => {
    const t = (k: string, p?: Record<string, unknown>) => `${k}:${p?.n}`
    const now = Date.parse('2026-12-16T12:00:00Z')
    expect(inboxAge('2026-12-16T11:55:00Z', t, now)).toBe('inbox.age.min:5')
    expect(inboxAge('2026-12-16T09:00:00Z', t, now)).toBe('inbox.age.h:3')
    expect(inboxAge('2026-12-14T12:00:00Z', t, now)).toBe('inbox.age.d:2')
  })
})

describe('phase C: filters and the board (§11)', () => {
  const base = { labelIds: [], links: [], impact: null, urgency: null, triager: null, aiSuggestion: null }
  const rows = [
    row({ ...base, id: 'a', number: 1, projectId: 'p1', requestType: 'bug', labelIds: ['l1'], impact: 3, triager: { id: 'me', name: 'Me' }, createdAt: '2026-12-01T00:00:00Z' }),
    row({ ...base, id: 'b', number: 2, projectId: 'p2', requestType: 'feature', source: 'line', priority: 'high', urgency: 2, links: [{ kind: 'possible_duplicate' }] as never }),
    row({ ...base, id: 'c', number: 3, projectId: 'p1', aiSuggestion: { confirmed: false } as never, createdAt: '2026-12-20T00:00:00Z' }),
  ]
  const f = (o: Partial<InboxFilters>): InboxFilters => ({ ...InboxFilters.parse({}), ...o })
  const ids = (o: Partial<InboxFilters>) => applyInboxFilters(rows, f(o), 'me', Date.parse('2026-12-21T00:00:00Z')).map(r => r.id)

  it('narrows by each filter, and all of them together', () => {
    expect(ids({})).toEqual(['a', 'b', 'c'])
    expect(ids({ projectIds: ['p1'] })).toEqual(['a', 'c'])
    expect(ids({ requestTypes: ['bug'] })).toEqual(['a'])
    expect(ids({ labelIds: ['l1'] })).toEqual(['a'])
    expect(ids({ sources: ['line'] })).toEqual(['b'])
    expect(ids({ priorities: ['high'] })).toEqual(['b'])
    expect(ids({ impact: [3] })).toEqual(['a'])
    expect(ids({ urgency: [2] })).toEqual(['b'])
    expect(ids({ triager: 'me' })).toEqual(['a'])
    expect(ids({ triager: 'none' })).toEqual(['b', 'c'])
    expect(ids({ duplicate: true })).toEqual(['b'])
    expect(ids({ unconfirmed: true })).toEqual(['c'])
    expect(ids({ olderThanDays: 4 })).toEqual(['a', 'b'])
    expect(ids({ projectIds: ['p1'], olderThanDays: 7 })).toEqual(['a'])
    expect(ids({ q: 'R-2' })).toEqual(['b'])
  })

  it('counts the filters beyond the search', () => {
    expect(activeFilterCount(f({ q: 'x' }))).toBe(0)
    expect(activeFilterCount(f({ labelIds: ['l1'], duplicate: true, triager: 'none', olderThanDays: 3 }))).toBe(4)
  })

  it('says what dropping a tile on a column does', () => {
    expect(boardMove('new', 'triaging')).toBe('triage')
    expect(boardMove('ready', 'triaging')).toBe('triage')
    expect(boardMove('triaging', 'ready')).toBe('ready')
    expect(boardMove('new', 'needs_info')).toBe('ask')
    expect(boardMove('needs_info', 'needs_info')).toBeNull()
    expect(boardMove('triaging', 'later')).toBe('defer')
    expect(boardMove('deferred', 'triaging')).toBe('reopen')
    expect(boardMove('parked', 'ready')).toBeNull()
    expect(boardMove('triaging', 'new')).toBeNull()
  })
})
