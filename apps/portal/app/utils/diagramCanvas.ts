import { Graph, layout } from '@dagrejs/dagre'
import { shown, WS_LIMITS, WS_OPS_MAX, type FLOW_NODE_TYPES, type WorkspaceModel, type WsChange, type WsOp, type WsPos } from '@yoda/shared'

/**
 * The diagram canvas of the Diagrams tab (1.97.0): a flow, the use cases, the data (ER) or a lifecycle as boxes and
 * arrows people move and draw by hand. Everything here is plain functions: the model turned into the canvas's graph,
 * the boxes without a hand position laid out by code (dagre), and each hand edit turned into the workspace's
 * operations, so a hand edit goes through the same ops, versions and history as the AI's and the form editor's.
 */

/** Which diagram: `usecases`, `er`, or a flow's or a lifecycle's id. */
export type DiagramKey = string
export type DiagramKind = 'flow' | 'state' | 'usecase' | 'er'
export type FlowNodeType = (typeof FLOW_NODE_TYPES)[number]
export type NodeShape = FlowNodeType | 'state' | 'actor' | 'system' | 'usecase' | 'entity'

export type CanvasNode = {
  /** The node's id on the canvas: a flow node's or a state's short id, or an element id (actor, use case, entity). */
  id: string
  label: string
  shape: NodeShape
  /** Extra lines in the box: an entity's attributes; a flow node's lane (the actor's name). */
  lines: string[]
  /** A lifecycle's initial and final states. */
  initial: boolean
  final: boolean
  /** A flow node's lane (actor id). */
  lane: string | null
  /** The element the box stands for (null: a part of a flow or a lifecycle). */
  element: string | null
  change: WsChange | null
  /** The position kept in the model (null: never placed by hand). */
  pos: WsPos | null
}

export type CanvasEdge = {
  /** `<from>><to>#<n>`: n is the arrow's place in its list (flow edges, transitions, an entity's relations). */
  id: string
  from: string
  to: string
  label: string
  /** An ER relation's cardinality. */
  card: string | null
}

export type CanvasGraph = { kind: DiagramKind; key: DiagramKey; nodes: CanvasNode[]; edges: CanvasEdge[]; labels: boolean }

/** The arrow's list index in its id (`a>b#3` → 3). */
const edgeIndex = (edgeId: string): number => Number(edgeId.split('#').pop())

/** The diagram as the canvas draws it (null: no such diagram). */
export function diagramGraph(m: WorkspaceModel, key: DiagramKey, changes?: Map<string, WsChange> | null): CanvasGraph | null {
  const ch = (id: string): WsChange | null => {
    const c = changes?.get(id)
    return c === 'added' || c === 'changed' ? c : null
  }
  if (key === 'usecases') {
    const used = new Set(m.useCases.flatMap((u) => u.actors))
    const actors = m.actors.filter((a) => used.has(a.id) || a.pos)
    return {
      kind: 'usecase',
      key,
      labels: false,
      nodes: [
        ...actors.map((a) => node({ id: a.id, label: shown(a.title), shape: a.system ? 'system' : 'actor', element: a.id, change: ch(a.id), pos: a.pos })),
        ...m.useCases.map((u) => node({ id: u.id, label: shown(u.title), shape: 'usecase', element: u.id, change: ch(u.id), pos: u.pos })),
      ],
      edges: m.useCases.flatMap((u) => u.actors.filter((a) => actors.some((x) => x.id === a)).map((a) => ({ id: `${a}>${u.id}#0`, from: a, to: u.id, label: '', card: null }))),
    }
  }
  if (key === 'er') {
    const ids = new Set(m.entities.map((e) => e.id))
    return {
      kind: 'er',
      key,
      labels: true,
      nodes: m.entities.map((e) =>
        node({ id: e.id, label: shown(e.title), shape: 'entity', element: e.id, change: ch(e.id), pos: e.pos, lines: e.attributes.map((a) => `${a.required ? '* ' : ''}${a.name}: ${a.type}`) }),
      ),
      edges: m.entities.flatMap((e) => e.relations.map((r, i) => ({ id: `${e.id}>${r.to}#${i}`, from: e.id, to: r.to, label: shown(r.label), card: r.card })).filter((r) => ids.has(r.to))),
    }
  }
  const flow = m.flows.find((f) => f.id === key)
  if (flow) {
    const lane = (id: string | null) => (id ? shown(m.actors.find((a) => a.id === id)?.title) : '')
    return {
      kind: 'flow',
      key,
      labels: true,
      nodes: flow.nodes.map((n) => node({ id: n.id, label: shown(n.label), shape: n.type, lane: n.lane, lines: n.lane ? [lane(n.lane)] : [], change: ch(flow.id) === 'added' ? 'added' : null, pos: n.pos })),
      edges: flow.edges.map((e, i) => ({ id: `${e.from}>${e.to}#${i}`, from: e.from, to: e.to, label: shown(e.label), card: null })),
    }
  }
  const sm = m.stateMachines.find((x) => x.id === key)
  if (sm) {
    return {
      kind: 'state',
      key,
      labels: true,
      nodes: sm.states.map((s) => node({ id: s.id, label: shown(s.label), shape: 'state', initial: sm.initial === s.id, final: sm.finals.includes(s.id), change: ch(sm.id) === 'added' ? 'added' : null, pos: s.pos })),
      edges: sm.transitions.map((x, i) => ({ id: `${x.from}>${x.to}#${i}`, from: x.from, to: x.to, label: shown(x.event), card: null })),
    }
  }
  return null
}

function node(n: Partial<CanvasNode> & Pick<CanvasNode, 'id' | 'label' | 'shape'>): CanvasNode {
  return { lines: [], initial: false, final: false, lane: null, element: null, change: null, pos: null, ...n }
}

/** About how big a box is drawn (for the layout; the canvas measures the real size itself). */
export function nodeSize(n: CanvasNode): { width: number; height: number } {
  if (n.shape === 'start' || n.shape === 'end') return { width: 140, height: 44 }
  const width = Math.min(240, Math.max(140, 40 + n.label.length * 7.5))
  if (n.shape === 'entity') return { width: Math.max(width, 200), height: 44 + Math.min(n.lines.length, 12) * 20 }
  if (n.shape === 'decision') return { width: width + 20, height: 64 }
  return { width, height: n.lines.length ? 62 : 48 }
}

/**
 * Where each box sits: its kept position, or where dagre puts it (top-left corner). A diagram the AI made has no
 * positions, so it is laid out whole; boxes added later without one are placed by the layout too.
 */
export function placeNodes(g: CanvasGraph): Map<string, WsPos> {
  const out = new Map<string, WsPos>()
  const missing = g.nodes.filter((n) => !n.pos)
  if (missing.length) {
    const dg = new Graph({ multigraph: true })
    dg.setGraph({ rankdir: g.kind === 'usecase' || g.kind === 'er' ? 'LR' : 'TB', nodesep: 40, ranksep: 60, marginx: 20, marginy: 20 })
    dg.setDefaultEdgeLabel(() => ({}))
    for (const n of g.nodes) dg.setNode(n.id, nodeSize(n))
    for (const e of g.edges) if (dg.hasNode(e.from) && dg.hasNode(e.to)) dg.setEdge(e.from, e.to, { label: e.label, width: e.label ? Math.min(160, e.label.length * 7) : 0, height: e.label ? 18 : 0 }, e.id)
    layout(dg)
    // Boxes placed by hand stay put; the laid-out ones go below the hand-placed ones when both are on the canvas.
    const placed = g.nodes.filter((n) => n.pos)
    const dy = placed.length ? Math.max(...placed.map((n) => n.pos!.y + nodeSize(n).height)) + 60 : 0
    const top = placed.length ? Math.min(...missing.map((n) => dg.node(n.id).y - nodeSize(n).height / 2)) : 0
    for (const n of missing) {
      const p = dg.node(n.id)
      const { width, height } = nodeSize(n)
      out.set(n.id, { x: Math.round(p.x - width / 2), y: Math.round(p.y - height / 2 - top + dy) })
    }
  }
  for (const n of g.nodes) if (n.pos) out.set(n.id, n.pos)
  return out
}

/** A hand edit on the canvas. */
export type DiagramEdit =
  | { type: 'add'; label: string; at: WsPos; shape?: NodeShape }
  | { type: 'move'; id: string; to: WsPos }
  | { type: 'rename'; id: string; label: string; flowType?: FlowNodeType; lane?: string | null; initial?: boolean; final?: boolean }
  | { type: 'remove'; id: string }
  | { type: 'connect'; from: string; to: string; label?: string; card?: string }
  | { type: 'label'; edge: string; label: string; card?: string }
  | { type: 'unlink'; edge: string }

/** Why an edit cannot be made (an i18n key under `workspace.canvas.why`), or null. */
export function editProblem(m: WorkspaceModel, key: DiagramKey, e: DiagramEdit): string | null {
  const g = diagramGraph(m, key)
  if (!g) return 'gone'
  if (e.type === 'connect') {
    const from = g.nodes.find((n) => n.id === e.from)
    const to = g.nodes.find((n) => n.id === e.to)
    if (!from || !to) return 'gone'
    if (g.kind === 'usecase') {
      const actor = [from, to].find((n) => n.shape === 'actor' || n.shape === 'system')
      const uc = [from, to].find((n) => n.shape === 'usecase')
      if (!actor || !uc) return 'actorToUseCase'
      if (g.edges.some((x) => x.from === actor.id && x.to === uc.id)) return 'duplicate'
      if (m.useCases.find((u) => u.id === uc.id)!.actors.length >= 10) return 'full'
      return null
    }
    if (g.kind === 'flow' && e.from === e.to) return 'self'
    if (g.edges.some((x) => x.from === e.from && x.to === e.to)) return 'duplicate'
    const max = g.kind === 'flow' ? WS_LIMITS.flowEdges : g.kind === 'state' ? WS_LIMITS.transitions : WS_LIMITS.relations
    const count = g.kind === 'er' ? g.edges.filter((x) => x.from === e.from).length : g.edges.length
    if (count >= max) return 'full'
    return null
  }
  if (e.type === 'add') {
    const max = { flow: WS_LIMITS.flowNodes, state: WS_LIMITS.states, er: WS_LIMITS.entities, usecase: e.shape === 'actor' || e.shape === 'system' ? WS_LIMITS.actors : WS_LIMITS.useCases }[g.kind]
    const count = g.kind === 'usecase' ? (e.shape === 'actor' || e.shape === 'system' ? m.actors.length : m.useCases.length) : g.kind === 'er' ? m.entities.length : g.nodes.length
    if (count >= max) return 'full'
    if (!e.label.trim()) return 'empty'
    return null
  }
  if (e.type === 'rename' && !e.label.trim()) return 'empty'
  if ((e.type === 'label' || e.type === 'unlink') && !g.edges.some((x) => x.id === e.edge)) return 'gone'
  if ((e.type === 'move' || e.type === 'rename' || e.type === 'remove') && !g.nodes.some((n) => n.id === e.id)) return 'gone'
  return null
}

/** A short id for a new flow node or state (`n3`, `s4`): the first free one. */
export function freeId(prefix: string, taken: readonly string[]): string {
  const used = new Set(taken)
  for (let i = 1; ; i++) if (!used.has(`${prefix}${i}`)) return `${prefix}${i}`
}

/**
 * A hand edit as the workspace's operations. `at` is where every box is on the canvas now: a flow's or a lifecycle's
 * boxes are all written with their positions (one operation), so the layout stays as the person left it; on the
 * use-case and data diagrams, a move or an add also keeps the positions of the boxes the layout placed.
 */
export function diagramOps(m: WorkspaceModel, key: DiagramKey, e: DiagramEdit, at: Map<string, WsPos>): WsOp[] {
  const g = diagramGraph(m, key)
  if (!g || editProblem(m, key, e)) return []
  const p = (id: string) => at.get(id) ?? g.nodes.find((n) => n.id === id)?.pos ?? null
  const label = (s: string) => s.trim().slice(0, 200)
  const edge = (id: string) => g.edges.find((x) => x.id === id)!

  if (g.kind === 'flow') {
    const flow = m.flows.find((f) => f.id === key)!
    let nodes = flow.nodes.map((n) => ({ id: n.id, type: n.type as FlowNodeType, label: shown(n.label), lane: n.lane, pos: p(n.id) }))
    let edges = flow.edges.map((x) => ({ from: x.from, to: x.to, label: x.label ? shown(x.label) : null }))
    switch (e.type) {
      case 'add': {
        const type = (['start', 'step', 'decision', 'end'] as const).find((t) => t === e.shape) ?? 'step'
        nodes.push({ id: freeId('n', nodes.map((n) => n.id)), type, label: label(e.label), lane: null, pos: e.at })
        break
      }
      case 'move':
        nodes = nodes.map((n) => (n.id === e.id ? { ...n, pos: e.to } : n))
        break
      case 'rename':
        nodes = nodes.map((n) => (n.id === e.id ? { ...n, label: label(e.label), type: e.flowType ?? n.type, lane: e.lane !== undefined ? e.lane : n.lane } : n))
        break
      case 'remove':
        nodes = nodes.filter((n) => n.id !== e.id)
        edges = edges.filter((x) => x.from !== e.id && x.to !== e.id)
        break
      case 'connect':
        edges.push({ from: e.from, to: e.to, label: e.label?.trim() ? e.label.trim().slice(0, 100) : null })
        break
      case 'label':
        edges = edges.map((x, i) => (i === edgeIndex(e.edge) ? { ...x, label: e.label.trim() ? e.label.trim().slice(0, 100) : null } : x))
        break
      case 'unlink':
        edges = edges.filter((_x, i) => i !== edgeIndex(e.edge))
        break
    }
    return [{ op: 'update', id: flow.id, fields: { nodes, edges } }]
  }

  if (g.kind === 'state') {
    const sm = m.stateMachines.find((x) => x.id === key)!
    let states = sm.states.map((s) => ({ id: s.id, label: shown(s.label), pos: p(s.id) }))
    let transitions = sm.transitions.map((x) => ({ from: x.from, to: x.to, event: x.event ? shown(x.event) : null, rule: x.rule }))
    let initial = sm.initial
    let finals = [...sm.finals]
    switch (e.type) {
      case 'add': {
        const sid = freeId('s', states.map((s) => s.id))
        states.push({ id: sid, label: label(e.label), pos: e.at })
        if (!initial) initial = sid
        break
      }
      case 'move':
        states = states.map((s) => (s.id === e.id ? { ...s, pos: e.to } : s))
        break
      case 'rename':
        states = states.map((s) => (s.id === e.id ? { ...s, label: label(e.label) } : s))
        if (e.initial === true) initial = e.id
        if (e.initial === false && initial === e.id) initial = null
        if (e.final !== undefined) finals = e.final ? [...new Set([...finals, e.id])] : finals.filter((x) => x !== e.id)
        break
      case 'remove':
        states = states.filter((s) => s.id !== e.id)
        transitions = transitions.filter((x) => x.from !== e.id && x.to !== e.id)
        if (initial === e.id) initial = null
        finals = finals.filter((x) => x !== e.id)
        break
      case 'connect':
        transitions.push({ from: e.from, to: e.to, event: e.label?.trim() ? e.label.trim().slice(0, 120) : null, rule: null })
        break
      case 'label':
        transitions = transitions.map((x, i) => (i === edgeIndex(e.edge) ? { ...x, event: e.label.trim() ? e.label.trim().slice(0, 120) : null } : x))
        break
      case 'unlink':
        transitions = transitions.filter((_x, i) => i !== edgeIndex(e.edge))
        break
    }
    return [{ op: 'update', id: sm.id, fields: { states, transitions, initial, finals } }]
  }

  // The use cases and the data: each box is an element of the model.
  /** The positions of the boxes the layout placed (so they stay where they are), besides `skip`. */
  const keep = (skip: string | null): WsOp[] => g.nodes.filter((n) => !n.pos && n.id !== skip && at.has(n.id)).map((n) => ({ op: 'update', id: n.id, fields: { pos: at.get(n.id)! } }))
  const bounded = (ops: WsOp[]): WsOp[] => ops.slice(0, WS_OPS_MAX)
  switch (e.type) {
    case 'add': {
      const kind = g.kind === 'er' ? 'entity' : e.shape === 'actor' || e.shape === 'system' ? 'actor' : 'useCase'
      const fields: Record<string, unknown> = { title: label(e.label), pos: e.at }
      if (kind === 'actor') fields.system = e.shape === 'system'
      return bounded([{ op: 'add', kind, fields }, ...keep(null)])
    }
    case 'move':
      return bounded([{ op: 'update', id: e.id, fields: { pos: e.to } }, ...keep(e.id)])
    case 'rename':
      return [{ op: 'update', id: e.id, fields: { title: label(e.label) } }]
    case 'remove':
      return [{ op: 'remove', id: e.id, reason: 'removed on the diagram' }]
    case 'connect': {
      if (g.kind === 'usecase') {
        const fromNode = g.nodes.find((n) => n.id === e.from)!
        const [actor, ucId] = fromNode.shape === 'usecase' ? [e.to, e.from] : [e.from, e.to]
        const uc = m.useCases.find((u) => u.id === ucId)!
        return [{ op: 'update', id: uc.id, fields: { actors: [...uc.actors, actor] } }]
      }
      const ent = m.entities.find((x) => x.id === e.from)!
      return [{ op: 'update', id: ent.id, fields: { relations: [...relationsOf(ent), { to: e.to, card: e.card ?? 'one-many', label: e.label?.trim() ? e.label.trim().slice(0, 100) : null }] } }]
    }
    case 'label': {
      const x = edge(e.edge)
      const ent = m.entities.find((en) => en.id === x.from)!
      const i = edgeIndex(e.edge)
      return [{ op: 'update', id: ent.id, fields: { relations: relationsOf(ent).map((r, j) => (j === i ? { ...r, label: e.label.trim() ? e.label.trim().slice(0, 100) : null, card: e.card ?? r.card } : r)) } }]
    }
    case 'unlink': {
      const x = edge(e.edge)
      if (g.kind === 'usecase') {
        const uc = m.useCases.find((u) => u.id === x.to)!
        return [{ op: 'update', id: uc.id, fields: { actors: uc.actors.filter((a) => a !== x.from) } }]
      }
      const ent = m.entities.find((en) => en.id === x.from)!
      const i = edgeIndex(e.edge)
      return [{ op: 'update', id: ent.id, fields: { relations: relationsOf(ent).filter((_r, j) => j !== i) } }]
    }
  }
}

const relationsOf = (ent: WorkspaceModel['entities'][number]) => ent.relations.map((r) => ({ to: r.to, card: r.card, label: r.label ? shown(r.label) : null }))
