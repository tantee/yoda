import { describe, expect, it } from 'vitest'
import { afterEdit, editBase, type EditBase } from '../app/utils/editQueue'

// Re-review of #193, N1 (1.98.1): a queued edit goes onto the page's own previous edit only when that one went straight
// onto the version the page had; otherwise it is sent from what the page showed, so core checks it for clashes.
describe('the edit queue', () => {
  const at: EditBase = { base: 3, rev: 'r3', line: null }

  it('chains onto its own edit made on the same state', () => {
    const last = afterEdit(at, at, { n: 4, rev: 'r4', onBase: true })
    expect(last).toEqual({ from: at, to: { base: 4, rev: 'r4', line: null } })
    expect(editBase(last, { ...at })).toEqual({ base: 4, rev: 'r4', line: null })
  })

  it('does not chain when the edit took in someone else\'s change (folded or behind)', () => {
    expect(afterEdit(at, at, { n: 4, rev: 'r4', onBase: false })).toBeNull()
    expect(editBase(null, at)).toBe(at)
  })

  it('does not chain without a new version or a revision (an older core)', () => {
    expect(afterEdit(at, at, { n: null, rev: null, onBase: true })).toBeNull()
    expect(afterEdit(at, at, { n: 4 })).toBeNull()
  })

  it('does not chain once the page moved on (another version, revision or line)', () => {
    const last = afterEdit(at, at, { n: 4, rev: 'r4', onBase: true })
    for (const other of [{ ...at, base: 4 }, { ...at, rev: 'r3b' }, { ...at, line: 'alt-1' }]) expect(editBase(last, other)).toBe(other)
  })

  it('keeps the line the edit went to', () => {
    const onLine: EditBase = { base: 2, rev: 'a2', line: 'alt-1' }
    expect(afterEdit(onLine, onLine, { n: 3, rev: 'a3', onBase: true })?.to).toEqual({ base: 3, rev: 'a3', line: 'alt-1' })
  })
})
