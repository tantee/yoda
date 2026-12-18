import { describe, expect, it } from 'vitest'
import { applyOps, diffModels, emptyModel, movedInOrder, opTargets, type WorkspaceModel, type WsOp } from '../src/index.js'

// 1.95.0: the story map arranged by hand: the `move` operation's `before`, steps that move, and reorders in the diff.

/** Two activities (two steps, one step), two release rows, four stories. */
function board(): WorkspaceModel {
  const ops: WsOp[] = [
    { op: 'add', kind: 'activity', fields: { title: 'Book', steps: [{ title: 'Find a slot' }, { title: 'Confirm' }] } },
    { op: 'add', kind: 'activity', fields: { title: 'Attend', steps: [{ title: 'Check in' }] } },
    { op: 'add', kind: 'slice', fields: { title: 'MVP' } },
    { op: 'add', kind: 'slice', fields: { title: 'Later' } },
    { op: 'add', kind: 'story', fields: { title: 'A', activity: 'ACT-1', step: 'ACT-1.1', slice: 'SL-1' } },
    { op: 'add', kind: 'story', fields: { title: 'B', activity: 'ACT-1', step: 'ACT-1.1', slice: 'SL-1' } },
    { op: 'add', kind: 'story', fields: { title: 'C', activity: 'ACT-1', step: 'ACT-1.2', slice: 'SL-1' } },
    { op: 'add', kind: 'story', fields: { title: 'D', activity: 'ACT-2', step: 'ACT-2.1', slice: 'SL-2' } },
  ]
  const r = applyOps(emptyModel(), ops, 'person')
  expect(r.problems).toEqual([])
  return r.model
}
const ids = (xs: { id: string }[]) => xs.map((x) => x.id)

describe('moving by a neighbour', () => {
  it('puts a story before another, or at the end of the list, with its new place on the map', () => {
    const m = board()
    const r = applyOps(m, [{ op: 'move', id: 'US-4', to: { activity: 'ACT-1', step: 'ACT-1.1', slice: 'SL-1', before: 'US-2' } }], 'person')
    expect(r.problems).toEqual([])
    expect(ids(r.model.stories)).toEqual(['US-1', 'US-4', 'US-2', 'US-3'])
    expect(r.model.stories[1]).toMatchObject({ activity: 'ACT-1', step: 'ACT-1.1', slice: 'SL-1' })
    expect(ids(applyOps(m, [{ op: 'move', id: 'US-1', to: { before: null } }], 'person').model.stories)).toEqual(['US-2', 'US-3', 'US-4', 'US-1'])
  })

  it('reorders activities and release rows', () => {
    const m = board()
    expect(ids(applyOps(m, [{ op: 'move', id: 'ACT-2', to: { before: 'ACT-1' } }], 'person').model.activities)).toEqual(['ACT-2', 'ACT-1'])
    expect(ids(applyOps(m, [{ op: 'move', id: 'SL-1', to: { before: null } }], 'person').model.slices)).toEqual(['SL-2', 'SL-1'])
  })

  it('refuses a neighbour of another list, and itself', () => {
    const m = board()
    expect(applyOps(m, [{ op: 'move', id: 'SL-1', to: { before: 'US-1' } }], 'person').problems[0]).toContain('before: US-1 is not in the same list')
    expect(applyOps(m, [{ op: 'move', id: 'SL-1', to: { before: 'SL-1' } }], 'person').problems[0]).toContain('cannot go before itself')
  })
})

describe('moving a step', () => {
  it('reorders the steps of an activity, keeping their ids and stories', () => {
    const r = applyOps(board(), [{ op: 'move', id: 'ACT-1.2', to: { before: 'ACT-1.1' } }], 'person')
    expect(r.problems).toEqual([])
    expect(ids(r.model.activities[0]!.steps)).toEqual(['ACT-1.2', 'ACT-1.1'])
    expect(r.touched).toEqual(['ACT-1'])
    expect(r.model.stories[2]).toMatchObject({ activity: 'ACT-1', step: 'ACT-1.2' })
  })

  it('moves a step to another activity under a new id there, and its stories follow it', () => {
    const r = applyOps(board(), [{ op: 'move', id: 'ACT-1.2', to: { activity: 'ACT-2', before: 'ACT-2.1' } }], 'person')
    expect(r.problems).toEqual([])
    expect(ids(r.model.activities[0]!.steps)).toEqual(['ACT-1.1'])
    expect(r.model.activities[1]!.steps.map((s) => [s.id, s.title.team])).toEqual([
      ['ACT-2.2', 'Confirm'],
      ['ACT-2.1', 'Check in'],
    ])
    expect(r.model.stories[2]).toMatchObject({ id: 'US-3', activity: 'ACT-2', step: 'ACT-2.2' })
    expect(r.touched).toEqual(['ACT-1', 'ACT-2', 'US-3'])
    // At the end when no neighbour is named.
    expect(ids(applyOps(board(), [{ op: 'move', id: 'ACT-1.1', to: { activity: 'ACT-2' } }], 'person').model.activities[1]!.steps)).toEqual(['ACT-2.1', 'ACT-2.2'])
  })

  it('refuses a step that does not exist, an unknown activity, a full one, and a design workspace', () => {
    const m = board()
    expect(applyOps(m, [{ op: 'move', id: 'ACT-1.9', to: { before: null } }], 'person').problems[0]).toContain('ACT-1.9 does not exist')
    expect(applyOps(m, [{ op: 'move', id: 'ACT-1.1', to: { activity: 'ACT-9' } }], 'person').problems[0]).toContain('activity ACT-9 does not exist')
    expect(applyOps(m, [{ op: 'move', id: 'ACT-1.1', to: { activity: null } }], 'person').problems[0]).toContain('a step belongs to an activity')
    expect(applyOps(m, [{ op: 'move', id: 'ACT-1.1', to: { before: 'ACT-2.1' } }], 'person').problems[0]).toContain('not a step of ACT-1')
    const full = applyOps(m, [{ op: 'update', id: 'ACT-2', fields: { steps: Array.from({ length: 12 }, (_, i) => ({ title: `S${i}` })) } }], 'person').model
    expect(applyOps(full, [{ op: 'move', id: 'ACT-1.1', to: { activity: 'ACT-2' } }], 'person').problems[0]).toContain('already has 12 steps')
    expect(applyOps(m, [{ op: 'move', id: 'ACT-1.1', to: { before: null } }], 'person', ['story']).problems[0]).toContain('cannot be changed in this workspace')
  })

  it('names what a move changes for the "changed since" check', () => {
    expect(opTargets({ op: 'move', id: 'ACT-1.2', to: { activity: 'ACT-2' } })).toEqual(['ACT-1', 'ACT-2'])
    expect(opTargets({ op: 'move', id: 'ACT-1.2', to: { before: null } })).toEqual(['ACT-1'])
    expect(opTargets({ op: 'move', id: 'US-1', to: { slice: 'SL-2' } })).toEqual(['US-1'])
    expect(opTargets({ op: 'add', kind: 'goal', fields: { title: 'x' } })).toEqual([])
  })
})

describe('reorders in the diff', () => {
  it('marks only the element that moved, so a reorder alone is a change (and a version)', () => {
    expect(movedInOrder(['a', 'b', 'c', 'd'], ['b', 'c', 'd', 'a'])).toEqual(['a'])
    expect(movedInOrder(['a', 'b', 'c', 'd'], ['d', 'a', 'b', 'c'])).toEqual(['d'])
    expect(movedInOrder(['a', 'b', 'c'], ['a', 'c'])).toEqual([])
    expect(movedInOrder([], ['x'])).toEqual([])
    // Two neighbours swapped: either could have moved.
    expect(movedInOrder(['a', 'b', 'c'], ['b', 'a', 'c'])).toEqual(['b', 'a'])
    const m = board()
    const after = applyOps(m, [{ op: 'move', id: 'US-3', to: { before: 'US-1' } }], 'person').model
    expect(diffModels(m, after)).toEqual([{ id: 'US-3', kind: 'story', change: 'changed', title: 'C', before: null, fields: ['position'] }])
    const steps = applyOps(m, [{ op: 'move', id: 'ACT-1.2', to: { before: 'ACT-1.1' } }], 'person').model
    expect(diffModels(m, steps).map((d) => [d.id, d.fields])).toEqual([['ACT-1', ['steps']]])
  })
})
