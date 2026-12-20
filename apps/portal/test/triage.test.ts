import { describe, expect, it } from 'vitest'
import { labelsOf, matrixCells, placeAll, placement, scorePercent, suggestionOpen } from '../app/utils/triage'

const sug = (impact: number | null, urgency: number | null, confirmed = false) => ({
  type: null, labelIds: [], newLabel: null, impact, urgency, workflow: null, streamId: null, confidence: 'low' as const, reasons: {}, model: null, at: '2026-12-20T00:00:00Z',
  confirmed: confirmed ? { by: null, at: '2026-12-20T00:00:00Z', how: 'accepted' as const } : null, agreement: null,
})

/** Request triage phase B (§7, §11): where a request sits in the impact × urgency matrix. */
describe('triage matrix', () => {
  it('cells run impact high → low and urgency low → high, each with the priority the matrix gives', () => {
    const cells = matrixCells()
    expect(cells).toHaveLength(9)
    expect(cells[0]).toEqual({ impact: 3, urgency: 1, priority: 'normal' })
    expect(cells[2]).toEqual({ impact: 3, urgency: 3, priority: 'urgent' })
    expect(cells[6]).toEqual({ impact: 1, urgency: 1, priority: 'low' })
    expect(cells.find(c => c.impact === 2 && c.urgency === 3)!.priority).toBe('high')
  })

  it('a request\'s own levels place it; an unconfirmed suggestion places it dashed; a confirmed one does not', () => {
    expect(placement({ impact: 2, urgency: 3, aiSuggestion: sug(1, 1) })).toEqual({ impact: 2, urgency: 3, suggested: false })
    expect(placement({ impact: null, urgency: null, aiSuggestion: sug(3, 2) })).toEqual({ impact: 3, urgency: 2, suggested: true })
    expect(placement({ impact: 1, urgency: null, aiSuggestion: sug(3, 2) })).toEqual({ impact: 1, urgency: 2, suggested: true })
    expect(placement({ impact: null, urgency: null, aiSuggestion: sug(3, 2, true) })).toBeNull()
    expect(placement({ impact: null, urgency: null, aiSuggestion: null })).toBeNull()
  })

  it('placeAll fills the cells and the tray', () => {
    const rows = [
      { id: 'a', impact: 3, urgency: 3, aiSuggestion: null },
      { id: 'b', impact: null, urgency: null, aiSuggestion: sug(3, 3) },
      { id: 'c', impact: null, urgency: null, aiSuggestion: null },
    ]
    const { cells, tray } = placeAll(rows)
    expect(cells.get('3:3')!.map(x => [x.r.id, x.suggested])).toEqual([['a', false], ['b', true]])
    expect(tray.map(r => r.id)).toEqual(['c'])
  })

  it('labels keep the request\'s order and skip unknown ids; suggestions are open until confirmed; scores as percent', () => {
    const labels = [{ id: 'x', projectId: null, name: { th: 'เอ็กซ์', en: 'X' }, color: 'sky' as const, archived: false }, { id: 'y', projectId: 'p', name: { th: 'วาย', en: 'Y' }, color: 'rose' as const, archived: true }]
    expect(labelsOf(['y', 'gone', 'x'], labels).map(l => l.id)).toEqual(['y', 'x'])
    expect(suggestionOpen({ aiSuggestion: sug(1, 1) })).toBe(true)
    expect(suggestionOpen({ aiSuggestion: sug(1, 1, true) })).toBe(false)
    expect(suggestionOpen({ aiSuggestion: null })).toBe(false)
    expect(scorePercent(0.876)).toBe('88%')
  })
})
