export type DiffRow =
  | { kind: 'same'; old: string; new: string }
  | { kind: 'changed'; old: string | null; new: string | null }

/** Above this many lines on either side the diff gives up on alignment and shows the texts as one changed block. */
export const DIFF_MAX_LINES = 2000

/**
 * A side-by-side line diff of two texts (knowledge versions, agent tasks §8.4): rows of unchanged lines and of
 * changed lines (removed on the left, added on the right, paired in order). Longest common subsequence over lines,
 * after trimming the common head and tail; O(n·m) in the middle, so very long texts fall back to one changed block.
 */
export function lineDiff(oldText: string, newText: string): DiffRow[] {
  const a = oldText.replace(/\r\n/g, '\n').split('\n')
  const b = newText.replace(/\r\n/g, '\n').split('\n')
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const midA = a.slice(head, a.length - tail)
  const midB = b.slice(head, b.length - tail)
  const rows: DiffRow[] = a.slice(0, head).map((l) => ({ kind: 'same', old: l, new: l }))
  if (midA.length > DIFF_MAX_LINES || midB.length > DIFF_MAX_LINES) {
    pair(rows, midA, midB)
  } else {
    // lcs[i][j]: length of the LCS of midA[i..] and midB[j..].
    const n = midA.length
    const m = midB.length
    const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) lcs[i]![j] = midA[i] === midB[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
    }
    let i = 0
    let j = 0
    let dels: string[] = []
    let adds: string[] = []
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) {
        pair(rows, dels, adds)
        dels = []
        adds = []
        rows.push({ kind: 'same', old: midA[i]!, new: midB[j]! })
        i++
        j++
      } else if (j < m && (i >= n || lcs[i]![j + 1]! >= lcs[i + 1]![j]!)) {
        adds.push(midB[j++]!)
      } else {
        dels.push(midA[i++]!)
      }
    }
    pair(rows, dels, adds)
  }
  for (const l of a.slice(a.length - tail)) rows.push({ kind: 'same', old: l, new: l })
  return rows
}

function pair(rows: DiffRow[], dels: string[], adds: string[]): void {
  for (let k = 0; k < Math.max(dels.length, adds.length); k++) rows.push({ kind: 'changed', old: dels[k] ?? null, new: adds[k] ?? null })
}

/** Did anything change? */
export const hasChanges = (rows: DiffRow[]) => rows.some((r) => r.kind === 'changed')
