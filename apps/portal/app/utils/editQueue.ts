/**
 * The workspace page's queued edits (1.97.0; security review of #193, L5; re-review N1, 1.98.1). Each edit names the
 * head, revision and line the page showed when it was made. An edit made on the same state as this page's previous
 * edit goes on top of that edit's result only when core put that edit straight onto the state the page had
 * (`onBase`): a result that took in a teammate's change must not become the base of an edit that never saw it, or the
 * clash check would not run. Otherwise the edit goes out on its own state, and core refuses it if it clashes.
 */
export type EditBase = { base: number; rev: string; line: string | null }
export type OwnEdit = { from: EditBase; to: EditBase }

const same = (a: EditBase, b: EditBase) => a.base === b.base && a.rev === b.rev && a.line === b.line

/** The state an edit made on `at` is sent with. */
export function editBase(last: OwnEdit | null, at: EditBase): EditBase {
  return last && same(last.from, at) ? last.to : at
}

/** What the next edit may chain onto after core answered one sent on `sent`, made on `at` (null: nothing). */
export function afterEdit(at: EditBase, sent: EditBase, r: { n: number | null; rev?: string | null; onBase?: boolean }): OwnEdit | null {
  if (!r.onBase || r.n === null || !r.rev) return null
  return { from: at, to: { base: r.n, rev: r.rev, line: sent.line } }
}
