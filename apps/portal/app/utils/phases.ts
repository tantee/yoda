/**
 * Development phases (1.53.0): the plan editor's list operations. Dependencies are positions of earlier rows; when rows
 * move they follow their phases, and a dependency that would point at a later row is dropped.
 */
export type PlanRow = { dependsOn: number[]; locked?: boolean }

/** `next` holds the same row objects as `before` in a new order (some may be gone, new ones added). */
export function renumber<T extends PlanRow>(before: T[], next: T[]): T[] {
  return next.map((r, i) => ({ ...r, dependsOn: r.dependsOn.map(d => next.indexOf(before[d]!)).filter(d => d >= 0 && d < i) }))
}

export function moveRow<T extends PlanRow>(rows: T[], i: number, by: -1 | 1): T[] {
  const j = i + by
  if (j < 0 || j >= rows.length) return rows
  const next = [...rows]
  ;[next[i], next[j]] = [next[j]!, next[i]!]
  return renumber(rows, next)
}

export function removeRow<T extends PlanRow>(rows: T[], i: number): T[] {
  return renumber(rows, rows.filter((_, k) => k !== i))
}

/** Inserts `part` right after row `i`; it waits for that row. */
export function splitRow<T extends PlanRow>(rows: T[], i: number, part: T): T[] {
  const next = [...rows]
  next.splice(i + 1, 0, part)
  const out = renumber(rows, next)
  out[i + 1] = { ...out[i + 1]!, dependsOn: [i] }
  return out
}
