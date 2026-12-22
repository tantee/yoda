import { applyOps, diffModels, STEP_ID, type WorkspaceModel, type WsOp } from '@yoda/shared'
import { storyMap } from './workspace'

/**
 * The story map's hand editing (1.95.0): a drag and drop, or its keyboard twin, turned into one `move` operation, the
 * same one the AI uses (so it lands in the history, marks what changed and goes through core's checks). A place is
 * named by its neighbour (`before`), which survives the AI's changes made meanwhile.
 */

export type MoveKind = 'story' | 'step' | 'activity' | 'slice'
export type Dir = 'left' | 'right' | 'up' | 'down'
/** A cell of the map: the activity (null: not on the map), its step (null: the activity's own column) and the release row. */
export type Cell = { activity: string | null; step: string | null; slice?: string | null }
type MoveOp = Extract<WsOp, { op: 'move' }>

/**
 * `applyOps` on a plain copy (1.116.2). The page keeps the workspace in a deep ref, so the model arrives as a reactive
 * Proxy, which `structuredClone` inside `applyOps` refuses (DataCloneError): every drop and Alt+arrow threw and nothing
 * moved. A JSON round-trip, as `utils/taskView.ts` does: the model is plain JSON data.
 */
const apply = (m: WorkspaceModel, ops: WsOp[]) => applyOps(JSON.parse(JSON.stringify(m)) as WorkspaceModel, ops, 'person')

/** What `op` does to `m` (null: refused, or nothing would change). */
export function preview(m: WorkspaceModel, op: WsOp): WorkspaceModel | null {
  const r = apply(m, [op])
  if (r.problems.length || !diffModels(m, r.model).length) return null
  return r.model
}

/** Where a story sits: its row and column on the map (column -1: not on the map). */
function placeOf(m: WorkspaceModel, id: string): { row: number; col: number; at: number } | null {
  const map = storyMap(m)
  const loose = map.unplaced.findIndex((s) => s.id === id)
  if (loose >= 0) return { row: -1, col: -1, at: loose }
  for (const [r, row] of map.rows.entries())
    for (const [c, cell] of row.stories.entries()) {
      const at = cell.findIndex((s) => s.id === id)
      if (at >= 0) return { row: r, col: c, at }
    }
  return null
}

/** The release rows top to bottom (null: the "no slice" row, last when there are slices). */
const rowKeys = (m: WorkspaceModel): (string | null)[] => (m.slices.length ? [...m.slices.map((s) => s.id), null] : [null])

/**
 * Moves a story into a cell, just before `before` (a story of that cell) or at the cell's end. The story's place in
 * the whole list is what orders a cell, so "the end of the cell" is just after the cell's last story.
 */
export function storyMoveOp(m: WorkspaceModel, id: string, to: Cell, before?: string | null): MoveOp {
  const dest: MoveOp['to'] = { activity: to.activity, step: to.activity ? to.step : null }
  if (to.slice !== undefined) dest.slice = to.slice
  if (before && before !== id) return { op: 'move', id, to: { ...dest, before } }
  // Without a neighbour: after the cell's last story (as the cell will be once the story is in it).
  const placed = apply(m, [{ op: 'move', id, to: dest }]).model
  const map = storyMap(placed)
  const cell = map.unplaced.some((s) => s.id === id) ? map.unplaced : map.rows.flatMap((r) => r.stories).find((c) => c.some((s) => s.id === id))
  const last = (cell ?? []).filter((s) => s.id !== id).at(-1)
  if (!last) return { op: 'move', id, to: dest }
  const rest = placed.stories.filter((s) => s.id !== id)
  const next = rest[rest.findIndex((s) => s.id === last.id) + 1]
  return { op: 'move', id, to: { ...dest, before: next?.id ?? null } }
}

/** The story after `id` in its cell (skipping `skip`), for a drop on a card's lower half. */
export function nextInCell(m: WorkspaceModel, id: string, skip: string): string | null {
  const p = placeOf(m, id)
  if (!p) return null
  const map = storyMap(m)
  const cell = (p.col < 0 ? map.unplaced : map.rows[p.row]!.stories[p.col]!).filter((s) => s.id !== skip)
  return cell[cell.findIndex((s) => s.id === id) + 1]?.id ?? null
}

/** A cell of the map by its row and column. */
export function cellAt(m: WorkspaceModel, row: number, col: number): Cell {
  const map = storyMap(m)
  const c = map.columns[col]!
  return { activity: c.activity, step: c.step, slice: map.rows[row]?.slice ?? null }
}

/**
 * The keyboard twin of dragging a story (Alt+arrow): left and right to the next column, up and down within the cell,
 * and past the cell's top or bottom into the release row above or below. Null: it is already at that edge.
 */
export function storyKeyOp(m: WorkspaceModel, id: string, dir: Dir): MoveOp | null {
  const p = placeOf(m, id)
  const story = m.stories.find((s) => s.id === id)
  if (!p || !story) return null
  const map = storyMap(m)
  const keys = rowKeys(m)
  const slice = p.row < 0 ? story.slice : map.rows[p.row]!.slice
  const cellIds = (p.col < 0 ? map.unplaced : map.rows[p.row]!.stories[p.col]!).map((s) => s.id)
  if (dir === 'left' || dir === 'right') {
    if (!map.columns.length) return null
    const col = p.col < 0 ? (dir === 'right' ? 0 : -1) : p.col + (dir === 'right' ? 1 : -1)
    if (col >= map.columns.length) return null
    // Left of the first column is "not on the map yet".
    if (col < 0) return p.col < 0 ? null : storyMoveOp(m, id, { activity: null, step: null })
    const c = map.columns[col]!
    return storyMoveOp(m, id, { activity: c.activity, step: c.step, slice })
  }
  if (dir === 'up' && p.at > 0) return storyMoveOp(m, id, cellOf(m, p, slice), cellIds[p.at - 1])
  if (dir === 'down' && p.at < cellIds.length - 1) return storyMoveOp(m, id, cellOf(m, p, slice), cellIds[p.at + 2] ?? null)
  if (p.col < 0) return null
  // Past the edge of the cell: the row above (at its end) or below (at its start).
  const r = keys.indexOf(slice && keys.includes(slice) ? slice : null) + (dir === 'up' ? -1 : 1)
  if (r < 0 || r >= keys.length) return null
  const c = map.columns[p.col]!
  const to = { activity: c.activity, step: c.step, slice: keys[r]! }
  if (dir === 'up') return storyMoveOp(m, id, to)
  const row = map.rows.find((x) => x.slice === keys[r])
  const first = row?.stories[p.col]?.[0]?.id
  return storyMoveOp(m, id, to, first ?? null)
}

const cellOf = (m: WorkspaceModel, p: { col: number }, slice: string | null): Cell => {
  const c = storyMap(m).columns[p.col]
  return c ? { activity: c.activity, step: c.step, slice } : { activity: null, step: null }
}

/** The id after `id` in `ids` once `moving` is taken out (null: it is last), for a drop on an item's far half. */
export function nextOf(ids: readonly string[], id: string, moving: string): string | null {
  const rest = ids.filter((x) => x !== moving)
  return rest[rest.indexOf(id) + 1] ?? null
}

/** An activity or a release row put before another (null: at the end). */
export const listMoveOp = (id: string, before: string | null): MoveOp => ({ op: 'move', id, to: { before } })

/** A step put in an activity, before another of its steps (null: at the end). */
export const stepMoveOp = (id: string, activity: string, before: string | null): MoveOp => ({ op: 'move', id, to: { activity, before } })

/** The keyboard twin of dragging an activity (left, right) or a release row (up, down). */
export function listKeyOp(ids: readonly string[], id: string, dir: Dir): MoveOp | null {
  const i = ids.indexOf(id)
  if (i < 0) return null
  if (dir === 'left' || dir === 'up') return i > 0 ? listMoveOp(id, ids[i - 1]!) : null
  return i < ids.length - 1 ? listMoveOp(id, ids[i + 2] ?? null) : null
}

/** The keyboard twin of dragging a step: along its activity, and past its first or last place into the next activity. */
export function stepKeyOp(m: WorkspaceModel, stepId: string, dir: Dir): MoveOp | null {
  if (dir === 'up' || dir === 'down') return null
  const ai = m.activities.findIndex((a) => a.steps.some((s) => s.id === stepId))
  if (ai < 0) return null
  const a = m.activities[ai]!
  const ids = a.steps.map((s) => s.id)
  const i = ids.indexOf(stepId)
  if (dir === 'left' && i > 0) return stepMoveOp(stepId, a.id, ids[i - 1]!)
  if (dir === 'right' && i < ids.length - 1) return stepMoveOp(stepId, a.id, ids[i + 2] ?? null)
  const other = m.activities[ai + (dir === 'left' ? -1 : 1)]
  if (!other) return null
  // Into the activity on the left at its end, or the one on the right at its start.
  return stepMoveOp(stepId, other.id, dir === 'left' ? null : (other.steps[0]?.id ?? null))
}

/** The element a move put in place (a step that changed activity has a new id there). */
export function movedId(before: WorkspaceModel, after: WorkspaceModel, op: MoveOp): string {
  if (!STEP_ID.test(op.id) || !op.to.activity || op.id.startsWith(`${op.to.activity}.`)) return op.id
  const had = new Set(before.activities.find((a) => a.id === op.to.activity)?.steps.map((s) => s.id))
  return after.activities.find((a) => a.id === op.to.activity)?.steps.find((s) => !had.has(s.id))?.id ?? op.id
}

/**
 * The move that puts things back as they were before `op` (an undo is one more version, like any edit): the element
 * goes back before the one that followed it, into the cell or activity it left.
 */
export function undoOp(before: WorkspaceModel, after: WorkspaceModel, op: MoveOp): MoveOp | null {
  const id = movedId(before, after, op)
  if (STEP_ID.test(op.id)) {
    const from = before.activities.find((a) => a.steps.some((s) => s.id === op.id))
    if (!from) return null
    const ids = from.steps.map((s) => s.id)
    const next = ids[ids.indexOf(op.id) + 1] ?? null
    // A step that came back to its activity takes a new id there: the "before" is the old neighbour, still there.
    return stepMoveOp(id, from.id, next)
  }
  const s = before.stories.find((x) => x.id === op.id)
  if (s) {
    const i = before.stories.indexOf(s)
    return { op: 'move', id, to: { activity: s.activity, step: s.step, slice: s.slice, before: before.stories[i + 1]?.id ?? null } }
  }
  for (const list of [before.activities, before.slices]) {
    const i = list.findIndex((x) => x.id === op.id)
    if (i >= 0) return listMoveOp(id, list[i + 1]?.id ?? null)
  }
  return null
}

/**
 * Puts the focus back on a moved card or header. The id never goes into a selector (security review of #186, L3): a
 * model id is data (an imported model may hold any id up to 24 characters), and a quote or bracket in a selector
 * would throw; the cards are matched by their attribute's value instead.
 */
export function focusMoved(id: string, root: ParentNode = document): boolean {
  const el = [...root.querySelectorAll<HTMLElement>('[data-move]')].find((x) => x.getAttribute('data-move') === id)
  el?.focus()
  return !!el
}
