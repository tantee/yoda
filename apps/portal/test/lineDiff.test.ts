import { describe, expect, it } from 'vitest'
import { DIFF_MAX_LINES, hasChanges, lineDiff } from '../app/utils/lineDiff'

describe('lineDiff', () => {
  it('keeps common lines and pairs removed with added lines', () => {
    const rows = lineDiff('a\nb\nc\nd', 'a\nB\nc\nd\ne')
    expect(rows).toEqual([
      { kind: 'same', old: 'a', new: 'a' },
      { kind: 'changed', old: 'b', new: 'B' },
      { kind: 'same', old: 'c', new: 'c' },
      { kind: 'same', old: 'd', new: 'd' },
      { kind: 'changed', old: null, new: 'e' },
    ])
    expect(hasChanges(rows)).toBe(true)
  })

  it('handles removals, empty texts and CRLF', () => {
    expect(lineDiff('x\r\ny\r\nz', 'x\nz')).toEqual([
      { kind: 'same', old: 'x', new: 'x' },
      { kind: 'changed', old: 'y', new: null },
      { kind: 'same', old: 'z', new: 'z' },
    ])
    expect(lineDiff('', 'new')).toEqual([{ kind: 'changed', old: '', new: 'new' }])
    expect(hasChanges(lineDiff('same\ntext', 'same\ntext'))).toBe(false)
  })

  it('falls back to one changed block for very long texts', () => {
    const a = Array.from({ length: DIFF_MAX_LINES + 5 }, (_, i) => `a${i}`).join('\n')
    const b = Array.from({ length: DIFF_MAX_LINES + 5 }, (_, i) => `b${i}`).join('\n')
    const rows = lineDiff(a, b)
    expect(rows).toHaveLength(DIFF_MAX_LINES + 5)
    expect(rows.every((r) => r.kind === 'changed')).toBe(true)
  })
})
