import { describe, expect, it } from 'vitest'
import type { InboxRequest } from '@yoda/shared'
import { filterRequests, inboxAge, requestLabel } from '../app/utils/inbox'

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
