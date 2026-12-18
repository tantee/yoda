import { applyOps, emptyModel, shown, type WorkspaceModel, type WsOp, type WsPos } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { diagramGraph, diagramOps, editProblem, freeId, placeNodes, type DiagramEdit } from '../app/utils/diagramCanvas'

// The diagram canvas (1.96.0): the model drawn as boxes and arrows, and each hand edit as the workspace's operations.

function sample(): WorkspaceModel {
  const ops: WsOp[] = [
    { op: 'add', kind: 'actor', fields: { title: 'Patient' }, as: '$p' },
    { op: 'add', kind: 'actor', fields: { title: 'Nurse' }, as: '$n' },
    { op: 'add', kind: 'useCase', fields: { title: 'Book a visit', actors: ['$p'] } },
    { op: 'add', kind: 'useCase', fields: { title: 'Check in' } },
    {
      op: 'add',
      kind: 'flow',
      fields: {
        title: 'Book',
        nodes: [
          { id: 'S', type: 'start', label: 'Start' },
          { id: 'P', type: 'step', label: 'Pick a slot', lane: '$p' },
          { id: 'E', type: 'end', label: 'Done' },
        ],
        edges: [
          { from: 'S', to: 'P' },
          { from: 'P', to: 'E', label: 'booked' },
        ],
      },
    },
    { op: 'add', kind: 'entity', fields: { title: 'Patient', attributes: [{ name: 'hn', type: 'code', required: true }] }, as: '$e1' },
    { op: 'add', kind: 'entity', fields: { title: 'Appointment', relations: [{ to: '$e1', card: 'many-one', label: 'for' }] } },
    { op: 'add', kind: 'stateMachine', fields: { title: 'Appointment', states: [{ id: 'booked', label: 'Booked' }, { id: 'done', label: 'Done' }], initial: 'booked', finals: ['done'], transitions: [{ from: 'booked', to: 'done', event: 'seen' }] } },
  ]
  const r = applyOps(emptyModel(), ops, 'ai')
  expect(r.problems).toEqual([])
  return r.model
}

/** Applies a canvas edit the way the page does (the ops endpoint applies them as a person's edit). */
function edit(m: WorkspaceModel, key: string, e: DiagramEdit, at?: Map<string, WsPos>): WorkspaceModel {
  const g = diagramGraph(m, key)!
  const ops = diagramOps(m, key, e, at ?? placeNodes(g))
  expect(ops.length).toBeGreaterThan(0)
  const r = applyOps(m, ops, 'person')
  expect(r.problems).toEqual([])
  return r.model
}

describe('diagram canvas: the model as boxes and arrows', () => {
  it('draws a flow, the use cases (only linked or placed actors), the data and a lifecycle', () => {
    const m = sample()
    const flow = diagramGraph(m, 'FL-1')!
    expect(flow.nodes.map((n) => [n.id, n.shape, n.lines])).toEqual([
      ['S', 'start', []],
      ['P', 'step', ['Patient']],
      ['E', 'end', []],
    ])
    expect(flow.edges.map((e) => [e.id, e.label])).toEqual([
      ['S>P#0', ''],
      ['P>E#1', 'booked'],
    ])
    const uc = diagramGraph(m, 'usecases')!
    expect(uc.nodes.map((n) => n.id)).toEqual(['A-1', 'UC-1', 'UC-2'])
    expect(uc.edges.map((e) => e.id)).toEqual(['A-1>UC-1#0'])
    expect(uc.labels).toBe(false)
    const er = diagramGraph(m, 'er')!
    expect(er.nodes[0]).toMatchObject({ id: 'E-1', shape: 'entity', lines: ['* hn: code'] })
    expect(er.edges).toEqual([{ id: 'E-2>E-1#0', from: 'E-2', to: 'E-1', label: 'for', card: 'many-one' }])
    const sm = diagramGraph(m, 'SM-1')!
    expect(sm.nodes.map((n) => [n.id, n.initial, n.final])).toEqual([
      ['booked', true, false],
      ['done', false, true],
    ])
    expect(diagramGraph(m, 'FL-9')).toBeNull()
  })

  it('marks a new flow as new, and new or changed elements on the use case and data diagrams', () => {
    const m = sample()
    const changes = new Map([
      ['FL-1', 'added' as const],
      ['UC-2', 'changed' as const],
      ['E-1', 'removed' as const],
    ])
    expect(diagramGraph(m, 'FL-1', changes)!.nodes.every((n) => n.change === 'added')).toBe(true)
    expect(diagramGraph(m, 'usecases', changes)!.nodes.find((n) => n.id === 'UC-2')!.change).toBe('changed')
    expect(diagramGraph(m, 'er', changes)!.nodes.find((n) => n.id === 'E-1')!.change).toBeNull()
  })

  it('lays out a diagram the AI made (no positions), and keeps hand positions where they are', () => {
    const m = sample()
    const auto = placeNodes(diagramGraph(m, 'FL-1')!)
    expect(auto.size).toBe(3)
    // Top to bottom: start above the step above the end.
    expect(auto.get('S')!.y).toBeLessThan(auto.get('P')!.y)
    expect(auto.get('P')!.y).toBeLessThan(auto.get('E')!.y)
    const moved = edit(m, 'FL-1', { type: 'move', id: 'P', to: { x: 500, y: 300 } })
    const placed = placeNodes(diagramGraph(moved, 'FL-1')!)
    expect(placed.get('P')).toEqual({ x: 500, y: 300 })
    // The others were written with where the layout had put them: the layout stays as the person left it.
    expect(placed.get('S')).toEqual(auto.get('S'))
    expect(moved.flows[0]!.nodes.every((n) => n.pos)).toBe(true)
  })

  it('puts a box added later without a position below the hand-placed ones', () => {
    let m = sample()
    m = edit(m, 'FL-1', { type: 'move', id: 'S', to: { x: 0, y: 0 } })
    m = applyOps(m, [{ op: 'update', id: 'FL-1', fields: { nodes: [...m.flows[0]!.nodes.map((n) => ({ id: n.id, type: n.type, label: shown(n.label) })), { id: 'X', type: 'step', label: 'From the AI' }] } }], 'ai').model
    const at = placeNodes(diagramGraph(m, 'FL-1')!)
    const lowest = Math.max(...m.flows[0]!.nodes.filter((n) => n.pos).map((n) => n.pos!.y))
    expect(at.get('X')!.y).toBeGreaterThan(lowest)
  })
})

describe('diagram canvas: hand edits as operations', () => {
  it('a flow: add, rename (type and lane), connect, label, unlink and remove, each one update of the flow', () => {
    let m = sample()
    const added = diagramOps(m, 'FL-1', { type: 'add', label: 'Confirm', at: { x: 10, y: 20 }, shape: 'decision' }, placeNodes(diagramGraph(m, 'FL-1')!))
    expect(added).toHaveLength(1)
    expect(added[0]).toMatchObject({ op: 'update', id: 'FL-1' })
    m = applyOps(m, added, 'person').model
    expect(m.flows[0]!.nodes.at(-1)).toMatchObject({ id: 'n1', type: 'decision', label: { team: 'Confirm', en: null }, pos: { x: 10, y: 20 } })
    m = edit(m, 'FL-1', { type: 'rename', id: 'n1', label: 'Confirm the slot', flowType: 'step', lane: 'A-2' })
    expect(m.flows[0]!.nodes.at(-1)).toMatchObject({ type: 'step', lane: 'A-2', label: { team: 'Confirm the slot' } })
    m = edit(m, 'FL-1', { type: 'connect', from: 'P', to: 'n1', label: 'ok' })
    expect(m.flows[0]!.edges.at(-1)).toMatchObject({ from: 'P', to: 'n1', label: { team: 'ok' } })
    m = edit(m, 'FL-1', { type: 'label', edge: 'P>E#1', label: '' })
    expect(m.flows[0]!.edges[1]!.label).toBeNull()
    m = edit(m, 'FL-1', { type: 'unlink', edge: 'S>P#0' })
    expect(m.flows[0]!.edges.map((e) => `${e.from}>${e.to}`)).toEqual(['P>E', 'P>n1'])
    m = edit(m, 'FL-1', { type: 'remove', id: 'n1' })
    expect(m.flows[0]!.nodes.map((n) => n.id)).toEqual(['S', 'P', 'E'])
    expect(m.flows[0]!.edges.map((e) => `${e.from}>${e.to}`)).toEqual(['P>E'])
    // The AI's English for untouched labels is kept (the person's edit writes the same team text).
    expect(m.flows[0]!.nodes[0]!.label).toEqual({ team: 'Start', en: 'Start' })
  })

  it('a lifecycle: a new state, initial and final marks, a transition with its event, removing a state clears it', () => {
    let m = sample()
    m = edit(m, 'SM-1', { type: 'add', label: 'Cancelled', at: { x: 0, y: 200 } })
    expect(m.stateMachines[0]!.states.at(-1)).toMatchObject({ id: 's1', pos: { x: 0, y: 200 } })
    m = edit(m, 'SM-1', { type: 'connect', from: 'booked', to: 's1', label: 'patient cancels' })
    m = edit(m, 'SM-1', { type: 'rename', id: 's1', label: 'Cancelled', final: true })
    expect(m.stateMachines[0]!.finals).toEqual(['done', 's1'])
    m = edit(m, 'SM-1', { type: 'rename', id: 's1', label: 'Cancelled', initial: true })
    expect(m.stateMachines[0]!.initial).toBe('s1')
    m = edit(m, 'SM-1', { type: 'remove', id: 's1' })
    expect(m.stateMachines[0]).toMatchObject({ initial: null, finals: ['done'] })
    expect(m.stateMachines[0]!.transitions).toHaveLength(1)
  })

  it('the use cases: add an actor or a use case with its place, link and unlink, rename and remove the element', () => {
    let m = sample()
    const at = placeNodes(diagramGraph(m, 'usecases')!)
    const ops = diagramOps(m, 'usecases', { type: 'add', label: 'Lab system', at: { x: 0, y: 400 }, shape: 'system' }, at)
    // The add, then the places of the boxes the layout had placed (so they stay put).
    expect(ops[0]).toEqual({ op: 'add', kind: 'actor', fields: { title: 'Lab system', pos: { x: 0, y: 400 }, system: true } })
    expect(ops.slice(1).map((o) => (o as { id: string }).id)).toEqual(['A-1', 'UC-1', 'UC-2'])
    m = applyOps(m, ops, 'person').model
    expect(m.actors.at(-1)).toMatchObject({ id: 'A-3', system: true, pos: { x: 0, y: 400 } })
    expect(diagramGraph(m, 'usecases')!.nodes.map((n) => n.id)).toContain('A-3')
    // Dragged from a use case to an actor: still the actor's link on the use case.
    m = edit(m, 'usecases', { type: 'connect', from: 'UC-2', to: 'A-3' })
    expect(m.useCases[1]!.actors).toEqual(['A-3'])
    m = edit(m, 'usecases', { type: 'unlink', edge: 'A-3>UC-2#0' })
    expect(m.useCases[1]!.actors).toEqual([])
    m = edit(m, 'usecases', { type: 'rename', id: 'UC-2', label: 'Check in at the kiosk' })
    expect(shown(m.useCases[1]!.title)).toBe('Check in at the kiosk')
    m = edit(m, 'usecases', { type: 'remove', id: 'UC-2' })
    expect(m.useCases.map((u) => u.id)).toEqual(['UC-1'])
  })

  it('the data: add an entity, draw a relation with its cardinality, relabel it, unlink', () => {
    let m = sample()
    m = edit(m, 'er', { type: 'add', label: 'Doctor', at: { x: 400, y: 0 } })
    expect(m.entities.at(-1)).toMatchObject({ id: 'E-3', pos: { x: 400, y: 0 } })
    m = edit(m, 'er', { type: 'connect', from: 'E-2', to: 'E-3', card: 'many-one', label: 'with' })
    expect(m.entities[1]!.relations.at(-1)).toMatchObject({ to: 'E-3', card: 'many-one', label: { team: 'with' } })
    m = edit(m, 'er', { type: 'label', edge: 'E-2>E-3#1', label: 'seen by', card: 'many-many' })
    expect(m.entities[1]!.relations[1]).toMatchObject({ card: 'many-many', label: { team: 'seen by' } })
    // The other relation keeps its AI English.
    expect(m.entities[1]!.relations[0]!.label).toEqual({ team: 'for', en: 'for' })
    m = edit(m, 'er', { type: 'unlink', edge: 'E-2>E-1#0' })
    expect(m.entities[1]!.relations.map((r) => r.to)).toEqual(['E-3'])
  })

  it('refuses what the model would refuse, with a reason (and no operations)', () => {
    const m = sample()
    const why = (key: string, e: DiagramEdit) => editProblem(m, key, e)
    expect(why('usecases', { type: 'connect', from: 'UC-1', to: 'UC-2' })).toBe('actorToUseCase')
    expect(why('usecases', { type: 'connect', from: 'A-1', to: 'UC-1' })).toBe('duplicate')
    expect(why('FL-1', { type: 'connect', from: 'S', to: 'P' })).toBe('duplicate')
    expect(why('FL-1', { type: 'connect', from: 'S', to: 'S' })).toBe('self')
    expect(why('FL-1', { type: 'rename', id: 'S', label: '  ' })).toBe('empty')
    expect(why('FL-1', { type: 'move', id: 'gone', to: { x: 0, y: 0 } })).toBe('gone')
    expect(why('FL-1', { type: 'unlink', edge: 'S>E#7' })).toBe('gone')
    expect(diagramOps(m, 'FL-1', { type: 'connect', from: 'S', to: 'S' }, new Map())).toEqual([])
    expect(freeId('n', ['n1', 'n2', 'n4'])).toBe('n3')
  })
})
