<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, shallowRef, useI18n, watch } from '#imports'
import { Background, ConnectionMode, Handle, MarkerType, Position, VueFlow, setupVueFlow, type Connection, type Edge, type Node, type NodeDragEvent } from '@xyflow/vue'
import { shown, type WorkspaceModel, type WsChange, type WsOp, type WsPos } from '@yoda/shared'
import { diagramGraph, diagramOps, editProblem, nodeSize, placeNodes, type CanvasEdge, type CanvasNode, type DiagramEdit, type FlowNodeType, type NodeShape } from '~/utils/diagramCanvas'
import '@xyflow/vue/base.css'

/**
 * The diagram canvas (1.96.0): a flow, the use cases, the data (ER) or a lifecycle drawn as boxes and arrows the
 * person moves, adds, renames and deletes by hand, and draws arrows between by dragging. Each hand edit becomes the
 * workspace's operations (`diagramOps`) and goes out as `edit`, the same way the form editor's and the AI's changes
 * go, one after the other (each is built on the newest version, so no edit is lost next to the AI chat). Every drag
 * has a keyboard way: arrow keys move a picked box, F2 renames, Delete deletes, and the list under the canvas adds
 * arrows and edits every box and arrow. Read only (no edit right, or an older version): looked at, panned and zoomed.
 */
const props = defineProps<{
  model: WorkspaceModel
  diagram: string
  changes: Map<string, WsChange> | null
  canEdit: boolean
  busy: boolean
  error: string
  label: string
}>()
const emit = defineEmits<{ edit: [ops: WsOp[], done: (ok: boolean) => void]; open: [id: string] }>()
const { t } = useI18n()

const flowId = `ws-canvas-${Math.random().toString(36).slice(2, 8)}`
// @xyflow/vue (Vue Flow 2): this component makes the flow's store and the <VueFlow> below uses it.
const { getNodes, getNode, fitView, zoomIn, zoomOut, screenToFlowPosition } = setupVueFlow({ id: flowId })
const pane = ref<HTMLElement | null>(null)

const graph = computed(() => diagramGraph(props.model, props.diagram, props.changes))
const kind = computed(() => graph.value?.kind ?? 'flow')
const wide = computed(() => kind.value === 'usecase' || kind.value === 'er')

const CARD: Record<string, string> = { 'one-one': '1 : 1', 'one-many': '1 : N', 'many-one': 'N : 1', 'many-many': 'N : N' }
const edgeText = (e: CanvasEdge) => [e.card ? CARD[e.card] : '', e.label].filter(Boolean).join('  ')

/** The sides an arrow leaves and enters by, from where the two boxes are. */
function sides(from: WsPos, to: WsPos, a: CanvasNode, b: CanvasNode): { s: string; t: string } {
  const sa = nodeSize(a)
  const sb = nodeSize(b)
  const dx = to.x + sb.width / 2 - (from.x + sa.width / 2)
  const dy = to.y + sb.height / 2 - (from.y + sa.height / 2)
  if (Math.abs(dx) > Math.abs(dy) * 1.2) return dx >= 0 ? { s: 'r', t: 'l' } : { s: 'l', t: 'r' }
  return dy >= 0 ? { s: 'b', t: 't' } : { s: 't', t: 'b' }
}

const nodeAria = (n: CanvasNode) =>
  [t(`workspace.canvas.shape.${n.shape}`), n.label, n.initial ? t('workspace.canvas.initial') : '', n.final ? t('workspace.canvas.final') : '', n.change ? t(`workspace.legend.${n.change === 'added' ? 'new' : 'changed'}`) : '']
    .filter(Boolean)
    .join(', ')

// Shallow: the canvas gets new arrays on each rebuild (and deep ref types of Vue Flow's nodes are too deep for TS).
const nodes = shallowRef<Node<CanvasNode>[]>([])
const edges = shallowRef<Edge<CanvasEdge>[]>([])
/** Builds the canvas from the model (again after each saved edit, or when the version looked at changes). */
function rebuild() {
  const g = graph.value
  if (!g) {
    nodes.value = []
    edges.value = []
    return
  }
  const at = placeNodes(g)
  nodes.value = g.nodes.map((n) => ({
    id: n.id,
    type: 'box',
    position: { ...at.get(n.id)! },
    data: n,
    ariaLabel: nodeAria(n),
    draggable: props.canEdit,
    connectable: props.canEdit,
  }))
  const byId = new Map(g.nodes.map((n) => [n.id, n]))
  edges.value = g.edges.map((e) => {
    const sd = sides(at.get(e.from)!, at.get(e.to)!, byId.get(e.from)!, byId.get(e.to)!)
    const text = edgeText(e)
    return {
      id: e.id,
      source: e.from,
      target: e.to,
      sourceHandle: `s-${sd.s}`,
      targetHandle: `t-${sd.t}`,
      type: g.kind === 'usecase' ? 'straight' : 'smoothstep',
      label: text || undefined,
      labelBgPadding: [6, 3] as [number, number],
      labelBgBorderRadius: 4,
      labelStyle: { fill: '#1A2433', fontSize: '12px' },
      labelBgStyle: { fill: '#FFFFFF', stroke: '#C9D3E0' },
      markerEnd: g.kind === 'usecase' || g.kind === 'er' ? undefined : { type: MarkerType.ArrowClosed, color: '#5B6B82', width: 18, height: 18 },
      style: { stroke: '#5B6B82', strokeWidth: 1.5 },
      ariaLabel: t('workspace.canvas.arrowAria', { from: byId.get(e.from)!.label, to: byId.get(e.to)!.label, label: text || t('workspace.canvas.noLabel') }),
      data: e,
    }
  })
}
watch([graph, () => props.canEdit], rebuild, { immediate: true })
/** The whole diagram in view, never larger than its real size. */
const fit = () => fitView({ padding: 0.12, maxZoom: 1 })
/** Fitted once the boxes are measured, the first time only (later edits keep the person's zoom and pan). */
let fitted = false
function firstFit() {
  if (fitted) return
  fitted = true
  void fit()
}
watch(
  () => props.diagram,
  () => nextTick(fit),
)

/** Where every box is on the canvas now (whole pixels). */
function positions(): Map<string, WsPos> {
  return new Map(getNodes.value.map((n) => [n.id, { x: Math.round(n.position.x), y: Math.round(n.position.y) }]))
}

// ---- Edits go out one at a time, each built on the newest model (a save in flight never races the next one). ----

const problem = ref('')
const pending = ref(0)
let queue: Promise<void> = Promise.resolve()
function run(e: DiagramEdit, after?: (ok: boolean) => void) {
  problem.value = ''
  pending.value++
  queue = queue.then(
    () =>
      new Promise<void>((resolve) => {
        const finish = (ok: boolean) => {
          pending.value--
          after?.(ok)
          // The page takes the new version before `done`: let the new model reach this component before the next edit.
          void nextTick(() => {
            if (!ok) rebuild()
            resolve()
          })
        }
        const why = editProblem(props.model, props.diagram, e)
        if (why) {
          problem.value = t(`workspace.canvas.why.${why}`)
          rebuild()
          return finish(false)
        }
        const ops = diagramOps(props.model, props.diagram, e, positions())
        if (!ops.length) return finish(true)
        emit('edit', ops, finish)
      }),
  )
}

// ---- Dragging ----

function onDragStop(ev: NodeDragEvent) {
  if (!props.canEdit) return
  for (const n of ev.nodes) run({ type: 'move', id: n.id, to: { x: Math.round(n.position.x), y: Math.round(n.position.y) } })
}

/** An arrow drawn by dragging from a box's dot to another box (dropped on a dot, or anywhere on the box). */
let connecting: { from: string; made: boolean } | null = null
function onConnectStart(p: { nodeId?: string | null }) {
  connecting = p.nodeId ? { from: p.nodeId, made: false } : null
}
function onConnect(c: Connection) {
  if (connecting) connecting.made = true
  if (c.source && c.target) connect(c.source, c.target)
}
function onConnectEnd(end?: { event?: MouseEvent | TouchEvent } | MouseEvent | TouchEvent) {
  const ev = end && 'event' in end ? end.event : (end as MouseEvent | TouchEvent | undefined)
  const c = connecting
  connecting = null
  if (!c || c.made || !ev) return
  const pt = 'changedTouches' in ev ? ev.changedTouches[0] : (ev as MouseEvent)
  if (!pt) return
  const el = document.elementFromPoint(pt.clientX, pt.clientY)?.closest('.vue-flow__node')
  const to = el?.getAttribute('data-id')
  if (to && to !== c.from) connect(c.from, to)
}
function connect(from: string, to: string) {
  if (!props.canEdit) return
  run({ type: 'connect', from, to })
}

// ---- Keyboard: Vue Flow moves a picked box with the arrow keys; it is saved when the keys rest. F2 and Delete. ----

let keyMove: ReturnType<typeof setTimeout> | null = null
const focusedNode = () => (document.activeElement?.closest('.vue-flow__node') as HTMLElement | null)?.getAttribute('data-id') ?? null
const focusedEdge = () => (document.activeElement?.closest('.vue-flow__edge') as HTMLElement | null)?.getAttribute('data-id') ?? null
function onKeyUp(ev: KeyboardEvent) {
  if (!props.canEdit || !ev.key.startsWith('Arrow')) return
  const moved = getNodes.value.filter((n) => n.selected)
  if (!moved.length) return
  if (keyMove) clearTimeout(keyMove)
  keyMove = setTimeout(() => {
    for (const n of moved) {
      const cur = getNode(n.id)
      if (cur) run({ type: 'move', id: n.id, to: { x: Math.round(cur.position.x), y: Math.round(cur.position.y) } })
    }
  }, 500)
}
function onKeyDown(ev: KeyboardEvent) {
  if (!props.canEdit || (ev.target as HTMLElement | null)?.closest('input, textarea')) return
  const nodeId = focusedNode()
  const edgeId = focusedEdge()
  if (ev.key === 'F2' && (nodeId || edgeId)) {
    ev.preventDefault()
    if (nodeId) openBox(nodeId)
    else if (edgeId) openArrow(edgeId)
  } else if ((ev.key === 'Delete' || ev.key === 'Backspace') && (nodeId || edgeId)) {
    ev.preventDefault()
    if (nodeId) askRemove(nodeId)
    else if (edgeId) unlink(edgeId)
  }
}
onBeforeUnmount(() => {
  if (keyMove) clearTimeout(keyMove)
})

// ---- The box dialog: add, rename (and a flow node's type and lane, a state's initial / final), delete ----

const FLOW_TYPES: FlowNodeType[] = ['step', 'decision', 'start', 'end']
const addShapes = computed<NodeShape[]>(() => (kind.value === 'flow' ? FLOW_TYPES : kind.value === 'usecase' ? ['usecase', 'actor', 'system'] : kind.value === 'er' ? ['entity'] : ['state']))
const box = reactive({ open: false, id: null as string | null, label: '', shape: 'step' as NodeShape, lane: null as string | null, initial: false, final: false, at: null as WsPos | null })
const boxNode = computed(() => (box.id ? (graph.value?.nodes.find((n) => n.id === box.id) ?? null) : null))
const lanes = computed(() => [{ value: null, title: t('workspace.canvas.noLane') }, ...props.model.actors.map((a) => ({ value: a.id, title: `${a.id} ${shown(a.title)}` }))])

/** Where a new box goes: the middle of what the canvas shows. */
function middle(): WsPos {
  const r = pane.value?.getBoundingClientRect()
  if (!r) return { x: 40, y: 40 }
  const p = screenToFlowPosition({ x: r.left + r.width / 2, y: r.top + r.height / 2 })
  const offset = (nodes.value.length % 5) * 16
  return { x: Math.round(p.x - 80 + offset), y: Math.round(p.y - 24 + offset) }
}
function addBox(shape: NodeShape) {
  Object.assign(box, { open: true, id: null, label: '', shape, lane: null, initial: false, final: false, at: middle() })
}
function openBox(id: string) {
  const n = graph.value?.nodes.find((x) => x.id === id)
  if (!n) return
  Object.assign(box, { open: true, id, label: n.label, shape: n.shape, lane: n.lane, initial: n.initial, final: n.final, at: null })
}
function saveBox() {
  const label = box.label.trim()
  if (!label) return
  const close = (ok: boolean) => {
    if (ok) box.open = false
  }
  if (!box.id) return run({ type: 'add', label, at: box.at ?? middle(), shape: box.shape }, close)
  const n = boxNode.value
  const e: DiagramEdit = { type: 'rename', id: box.id, label }
  if (kind.value === 'flow') Object.assign(e, { flowType: box.shape as FlowNodeType, lane: box.lane })
  if (kind.value === 'state') Object.assign(e, { initial: box.initial, final: box.final })
  const same = n && n.label === label && n.shape === box.shape && n.lane === box.lane && n.initial === box.initial && n.final === box.final
  if (same) return void (box.open = false)
  run(e, close)
}

// ---- Deleting a box: a part of a flow or a lifecycle goes at once; an element (use case, actor, entity) is asked first ----

const removing = reactive({ open: false, id: '' })
const removingNode = computed(() => graph.value?.nodes.find((n) => n.id === removing.id) ?? null)
function askRemove(id: string) {
  Object.assign(removing, { open: true, id })
}
function remove() {
  const id = removing.id
  run({ type: 'remove', id }, (ok) => {
    if (ok) {
      removing.open = false
      box.open = false
    }
  })
}

// ---- The arrow dialog: add one by choosing two boxes (the keyboard way to drag), edit its label, delete it ----

const arrow = reactive({ open: false, id: null as string | null, from: null as string | null, to: null as string | null, label: '', card: 'one-many' })
const choices = computed(() => (graph.value?.nodes ?? []).map((n) => ({ value: n.id, title: `${n.label} (${n.element ?? n.id})` })))
const CARDS = ['one-one', 'one-many', 'many-one', 'many-many']
function addArrow() {
  Object.assign(arrow, { open: true, id: null, from: null, to: null, label: '', card: 'one-many' })
}
function openArrow(id: string) {
  const e = graph.value?.edges.find((x) => x.id === id)
  if (!e) return
  Object.assign(arrow, { open: true, id, from: e.from, to: e.to, label: e.label, card: e.card ?? 'one-many' })
}
function saveArrow() {
  const close = (ok: boolean) => {
    if (ok) arrow.open = false
  }
  if (!arrow.id) {
    if (!arrow.from || !arrow.to) return
    return run({ type: 'connect', from: arrow.from, to: arrow.to, label: arrow.label, card: kind.value === 'er' ? arrow.card : undefined }, close)
  }
  const e = graph.value?.edges.find((x) => x.id === arrow.id)
  if (e && e.label === arrow.label.trim() && (e.card ?? 'one-many') === arrow.card) return void (arrow.open = false)
  run({ type: 'label', edge: arrow.id, label: arrow.label, card: kind.value === 'er' ? arrow.card : undefined }, close)
}
function unlink(id: string) {
  run({ type: 'unlink', edge: id }, (ok) => {
    if (ok) arrow.open = false
  })
}

const boxTitle = computed(() => (box.id ? t('workspace.canvas.editBox', { what: t(`workspace.canvas.shape.${box.shape}`) }) : t('workspace.canvas.addBox', { what: t(`workspace.canvas.shape.${box.shape}`) })))
const help = computed(() => (props.canEdit ? t(kind.value === 'usecase' ? 'workspace.canvas.helpUseCase' : 'workspace.canvas.help') : t('workspace.canvas.readOnly')))
defineExpose({ run, addBox, openBox, addArrow, openArrow })
</script>

<template>
  <div class="dc" :class="{ 'dc--edit': canEdit }" data-testid="ws-canvas">
    <div class="dc-bar">
      <template v-if="canEdit">
        <v-menu v-if="addShapes.length > 1">
          <template #activator="{ props: p }">
            <v-btn v-bind="p" size="small" variant="flat" color="primary" prepend-icon="mdi-plus" append-icon="mdi-menu-down" data-testid="ws-canvas-add">{{ t('workspace.canvas.add') }}</v-btn>
          </template>
          <v-list density="compact">
            <v-list-item v-for="s in addShapes" :key="s" :title="t(`workspace.canvas.shape.${s}`)" :data-testid="`ws-canvas-add-${s}`" @click="addBox(s)" />
          </v-list>
        </v-menu>
        <v-btn v-else size="small" variant="flat" color="primary" prepend-icon="mdi-plus" data-testid="ws-canvas-add" @click="addBox(addShapes[0]!)">{{ t('workspace.canvas.addOne', { what: t(`workspace.canvas.shape.${addShapes[0]}`) }) }}</v-btn>
        <v-btn size="small" variant="outlined" color="primary" prepend-icon="mdi-arrow-right-thin" :disabled="(graph?.nodes.length ?? 0) < (kind === 'flow' ? 2 : 1)" data-testid="ws-canvas-add-arrow" @click="addArrow">{{ t('workspace.canvas.addArrow') }}</v-btn>
      </template>
      <span class="dc-bar__help text-caption">{{ help }}</span>
      <v-progress-circular v-if="pending || busy" indeterminate size="16" width="2" color="primary" :aria-label="t('workspace.canvas.saving')" />
      <div class="dc-bar__zoom">
        <v-btn icon="mdi-magnify-minus-outline" size="small" variant="text" :aria-label="t('workspace.canvas.zoomOut')" @click="zoomOut()" />
        <v-btn icon="mdi-magnify-plus-outline" size="small" variant="text" :aria-label="t('workspace.canvas.zoomIn')" @click="zoomIn()" />
        <v-btn icon="mdi-fit-to-screen-outline" size="small" variant="text" :aria-label="t('workspace.canvas.fit')" @click="fit()" />
      </div>
    </div>
    <v-alert v-if="problem || error" type="warning" variant="tonal" density="compact" class="mb-2" data-testid="ws-canvas-error">{{ problem || error }}</v-alert>

    <div ref="pane" class="dc-pane" :class="{ 'dc-pane--wide': wide }" :aria-label="label" role="region" @keydown="onKeyDown" @keyup="onKeyUp">
      <VueFlow
        :id="flowId"
        v-model:nodes="nodes"
        v-model:edges="edges"
        :nodes-draggable="canEdit"
        :nodes-connectable="canEdit"
        :elements-selectable="true"
        :edges-reconnectable="false"
        :delete-key-code="null"
        :connection-mode="ConnectionMode.Loose"
        :connection-radius="30"
        :min-zoom="0.2"
        :max-zoom="2"
        :zoom-on-double-click="false"
        :snap-to-grid="true"
        :snap-grid="[8, 8]"
        :default-edge-options="{ interactionWidth: 18 }"
        :connection-line-style="{ stroke: '#1F5FBF', strokeWidth: 1.5 }"
        @nodes-initialized="firstFit"
        @node-drag-stop="onDragStop"
        @connect-start="onConnectStart"
        @connect="onConnect"
        @connect-end="onConnectEnd"
        @node-double-click="({ node }) => (canEdit ? openBox(node.id) : node.data.element && emit('open', node.data.element))"
        @edge-double-click="({ edge }) => canEdit && openArrow(edge.id)"
        @edge-click="({ edge }) => canEdit && openArrow(edge.id)"
      >
        <template #node-box="{ data, selected }">
          <div
            class="dc-node"
            :class="[`dc-node--${data.shape}`, { 'dc-node--new': data.change === 'added', 'dc-node--changed': data.change === 'changed', 'dc-node--selected': selected }]"
            :data-testid="`ws-canvas-node-${data.id}`"
          >
            <Handle v-for="s in ['t', 'r', 'b', 'l']" :id="`s-${s}`" :key="`s-${s}`" type="source" :position="{ t: Position.Top, r: Position.Right, b: Position.Bottom, l: Position.Left }[s]" class="dc-handle" />
            <Handle v-for="s in ['t', 'r', 'b', 'l']" :id="`t-${s}`" :key="`t-${s}`" type="target" :position="{ t: Position.Top, r: Position.Right, b: Position.Bottom, l: Position.Left }[s]" class="dc-handle dc-handle--target" />
            <div class="dc-node__head">
              <v-icon v-if="data.shape === 'actor'" icon="mdi-account-outline" size="16" aria-hidden="true" />
              <v-icon v-else-if="data.shape === 'system'" icon="mdi-cog-outline" size="16" aria-hidden="true" />
              <v-icon v-else-if="data.shape === 'decision'" icon="mdi-rhombus-outline" size="14" aria-hidden="true" />
              <i v-if="data.initial" class="dc-node__initial" :title="t('workspace.canvas.initial')" aria-hidden="true" />
              <span class="dc-node__label">{{ data.label }}</span>
              <i v-if="data.final" class="dc-node__final" :title="t('workspace.canvas.final')" aria-hidden="true" />
              <span v-if="data.element" class="dc-node__id">{{ data.element }}</span>
            </div>
            <div v-if="data.change" class="dc-node__mark"><WorkspaceChangeMark :change="data.change" :on-dark="data.shape === 'entity'" /></div>
            <div v-if="data.lane" class="dc-node__lane text-caption">{{ data.lines[0] }}</div>
            <ul v-else-if="data.lines.length" class="dc-node__lines">
              <li v-for="(l, i) in data.lines.slice(0, 12)" :key="i">{{ l }}</li>
              <li v-if="data.lines.length > 12">… +{{ data.lines.length - 12 }}</li>
            </ul>
          </div>
        </template>
        <Background color="#C9D3E0" :gap="16" :size="1" />
      </VueFlow>
      <p v-if="!graph?.nodes.length" class="dc-empty text-body-2">{{ canEdit ? t('workspace.canvas.emptyEdit') : t('workspace.diagram.noNodes') }}</p>
    </div>

    <!-- The keyboard and screen-reader way to every box and arrow. -->
    <details class="dc-list" data-testid="ws-canvas-list">
      <summary class="text-body-2">{{ t('workspace.canvas.list', { boxes: graph?.nodes.length ?? 0, arrows: graph?.edges.length ?? 0 }) }}</summary>
      <div class="dc-list__cols">
        <div>
          <h3 class="text-caption">{{ t('workspace.canvas.boxes') }}</h3>
          <ul>
            <li v-for="n in graph?.nodes ?? []" :key="n.id" class="text-body-2">
              <span class="dc-list__name">{{ n.label }}</span>
              <span class="text-caption text-medium-emphasis">{{ t(`workspace.canvas.shape.${n.shape}`) }}</span>
              <v-btn v-if="canEdit" size="x-small" variant="text" icon="mdi-pencil-outline" :aria-label="t('workspace.canvas.editNamed', { name: n.label })" :data-testid="`ws-canvas-edit-${n.id}`" @click="openBox(n.id)" />
              <v-btn v-if="canEdit" size="x-small" variant="text" icon="mdi-delete-outline" :aria-label="t('workspace.canvas.deleteNamed', { name: n.label })" @click="askRemove(n.id)" />
              <v-btn v-if="n.element" size="x-small" variant="text" icon="mdi-open-in-app" :aria-label="t('workspace.canvas.openNamed', { name: n.label })" @click="emit('open', n.element)" />
            </li>
          </ul>
        </div>
        <div>
          <h3 class="text-caption">{{ t('workspace.canvas.arrows') }}</h3>
          <ul>
            <li v-for="e in graph?.edges ?? []" :key="e.id" class="text-body-2">
              <span class="dc-list__name">{{ graph?.nodes.find((n) => n.id === e.from)?.label }} → {{ graph?.nodes.find((n) => n.id === e.to)?.label }}</span>
              <span v-if="edgeText(e)" class="text-caption text-medium-emphasis">{{ edgeText(e) }}</span>
              <v-btn v-if="canEdit && graph?.labels" size="x-small" variant="text" icon="mdi-pencil-outline" :aria-label="t('workspace.canvas.editArrow')" :data-testid="`ws-canvas-arrow-${e.id}`" @click="openArrow(e.id)" />
              <v-btn v-if="canEdit" size="x-small" variant="text" icon="mdi-delete-outline" :aria-label="t('workspace.canvas.deleteArrow')" :data-testid="`ws-canvas-unlink-${e.id}`" @click="unlink(e.id)" />
            </li>
          </ul>
        </div>
      </div>
    </details>

    <AppDialog v-model="box.open" :title="boxTitle" size="form" :busy="busy" data-testid="ws-canvas-box">
      <v-text-field v-model="box.label" :label="t('workspace.canvas.name')" maxlength="200" autofocus class="mb-2" data-testid="ws-canvas-box-name" @keydown.enter="saveBox" />
      <template v-if="kind === 'flow'">
        <v-select v-model="box.shape" :items="FLOW_TYPES.map((s) => ({ value: s, title: t(`workspace.canvas.shape.${s}`) }))" :label="t('workspace.canvas.type')" data-testid="ws-canvas-box-type" />
        <v-select v-if="box.id" v-model="box.lane" :items="lanes" :label="t('workspace.canvas.lane')" />
      </template>
      <template v-if="kind === 'state' && box.id">
        <v-checkbox v-model="box.initial" :label="t('workspace.canvas.initial')" density="compact" hide-details />
        <v-checkbox v-model="box.final" :label="t('workspace.canvas.final')" density="compact" hide-details />
      </template>
      <p v-if="box.id && boxNode?.element" class="text-caption text-medium-emphasis mb-0">{{ t('workspace.canvas.moreInEditor') }}</p>
      <template #actions>
        <v-btn v-if="box.id" color="error" variant="text" prepend-icon="mdi-delete-outline" data-testid="ws-canvas-box-delete" @click="askRemove(box.id)">{{ t('workspace.canvas.delete') }}</v-btn>
        <v-btn v-if="box.id && boxNode?.element" variant="text" @click="(box.open = false), emit('open', boxNode.element)">{{ t('workspace.canvas.openEditor') }}</v-btn>
        <v-spacer />
        <v-btn variant="text" @click="box.open = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :disabled="!box.label.trim()" :loading="busy" data-testid="ws-canvas-box-save" @click="saveBox">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog v-model="arrow.open" :title="arrow.id ? t('workspace.canvas.editArrow') : t('workspace.canvas.addArrow')" size="form" :busy="busy" data-testid="ws-canvas-arrow">
      <template v-if="!arrow.id">
        <v-select v-model="arrow.from" :items="choices" :label="t('workspace.canvas.from')" autofocus data-testid="ws-canvas-arrow-from" />
        <v-select v-model="arrow.to" :items="choices" :label="t('workspace.canvas.to')" data-testid="ws-canvas-arrow-to" />
      </template>
      <p v-else class="text-body-2">{{ graph?.nodes.find((n) => n.id === arrow.from)?.label }} → {{ graph?.nodes.find((n) => n.id === arrow.to)?.label }}</p>
      <v-select v-if="kind === 'er'" v-model="arrow.card" :items="CARDS.map((c) => ({ value: c, title: CARD[c] }))" :label="t('workspace.canvas.card')" />
      <v-text-field v-if="graph?.labels" v-model="arrow.label" :label="t(kind === 'state' ? 'workspace.canvas.event' : 'workspace.canvas.arrowLabel')" maxlength="100" :autofocus="!!arrow.id" data-testid="ws-canvas-arrow-label" @keydown.enter="saveArrow" />
      <template #actions>
        <v-btn v-if="arrow.id" color="error" variant="text" prepend-icon="mdi-delete-outline" data-testid="ws-canvas-arrow-delete" @click="unlink(arrow.id)">{{ t('workspace.canvas.delete') }}</v-btn>
        <v-spacer />
        <v-btn variant="text" @click="arrow.open = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :disabled="!arrow.id && (!arrow.from || !arrow.to)" :loading="busy" data-testid="ws-canvas-arrow-save" @click="saveArrow">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog v-model="removing.open" :title="t('workspace.canvas.deleteTitle', { name: removingNode?.label ?? '' })" size="confirm" :busy="busy" data-testid="ws-canvas-remove">
      <p class="text-body-2 mb-0">{{ removingNode?.element ? t('workspace.canvas.deleteElement', { id: removingNode.element }) : t('workspace.canvas.deletePart') }}</p>
      <template #actions>
        <v-btn variant="text" autofocus @click="removing.open = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="error" variant="flat" :loading="busy" data-testid="ws-canvas-remove-confirm" @click="remove">{{ t('workspace.canvas.delete') }}</v-btn>
      </template>
    </AppDialog>
  </div>
</template>

<style scoped>
.dc-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
.dc-bar__help { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.dc-bar__zoom { margin-left: auto; display: flex; }
.dc-pane { position: relative; height: 520px; border: 1px solid rgba(26, 36, 51, 0.12); border-radius: 8px; background: #F7F9FC; overflow: hidden; }
.dc-pane--wide { height: 560px; }
.dc-empty { position: absolute; inset: 0; display: grid; place-items: center; margin: 0; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); pointer-events: none; padding: 24px; text-align: center; }

.dc-node { position: relative; min-width: 140px; max-width: 240px; padding: 10px 14px; background: rgb(var(--v-theme-surface)); border: 1px solid #B8C4D4; border-radius: 6px; color: rgb(var(--v-theme-on-surface)); font-size: 13px; line-height: 1.35; box-shadow: 0 1px 2px rgba(11, 37, 69, 0.06); }
.dc-node__head { display: flex; align-items: center; gap: 6px; justify-content: center; text-align: center; }
.dc-node__label { overflow-wrap: anywhere; font-weight: 500; }
.dc-node__lines { list-style: none; margin: 6px -14px -10px; padding: 6px 12px 8px; border-top: 1px solid #DCE3EC; font-family: 'IBM Plex Mono', ui-monospace, monospace; font-size: 11.5px; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); text-align: left; }
.dc-node__lane { margin-top: 2px; text-align: center; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); font-size: 11px !important; line-height: 1.3; }
.dc-node__id { flex: none; font-size: 10px; font-weight: 500; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); opacity: 0.85; }
.dc-node--start, .dc-node--end { border-radius: 999px; background: rgb(var(--v-theme-primary-soft)); border-color: rgb(var(--v-theme-primary)); }
.dc-node--end { box-shadow: 0 0 0 3px rgb(var(--v-theme-surface)), 0 0 0 4px rgb(var(--v-theme-primary)); }
.dc-node--decision { border: 1.5px solid rgb(var(--v-theme-primary)); border-radius: 2px; background: rgb(var(--v-theme-surface)); }
.dc-node--usecase { border-radius: 999px; background: rgb(var(--v-theme-primary-soft)); border-color: rgb(var(--v-theme-primary)); padding: 12px 20px; }
.dc-node--actor, .dc-node--system { border-color: rgb(var(--v-theme-secondary)); }
.dc-node--system { background: rgb(var(--v-theme-neutral-soft)); }
.dc-node--entity { padding: 0; min-width: 200px; overflow: hidden; }
.dc-node--entity .dc-node__head { background: rgb(var(--v-theme-secondary)); color: rgb(var(--v-theme-on-secondary)); padding: 8px 12px; }
.dc-node--entity .dc-node__lines { margin: 0; border-top: 0; padding: 6px 12px 8px; }
.dc-node--entity .dc-node__id { color: #C9D6EA; }
.dc-node--state { border-radius: 14px; }
.dc-node__initial { width: 10px; height: 10px; border-radius: 50%; background: rgb(var(--v-theme-secondary)); flex: none; }
.dc-node__final { width: 12px; height: 12px; border-radius: 50%; border: 2px solid rgb(var(--v-theme-secondary)); box-shadow: inset 0 0 0 2px rgb(var(--v-theme-surface)), inset 0 0 0 6px rgb(var(--v-theme-secondary)); flex: none; }
.dc-node--new { outline: 2px solid rgb(var(--v-theme-success-dot)); outline-offset: 2px; }
.dc-node--changed { outline: 2px dashed rgb(var(--v-theme-warning-dot)); outline-offset: 2px; }
.dc-node__mark { display: flex; justify-content: center; margin-top: 4px; }
.dc-node--selected { border-color: rgb(var(--v-theme-primary)); box-shadow: 0 0 0 3px rgba(31, 95, 191, 0.25); }
:deep(.vue-flow__node:focus-visible) { outline: none; }
:deep(.vue-flow__node:focus-visible) .dc-node { box-shadow: 0 0 0 3px rgba(31, 95, 191, 0.45); }

.dc-handle { width: 9px; height: 9px; background: rgb(var(--v-theme-surface)); border: 1.5px solid rgb(var(--v-theme-primary)); opacity: 0; transition: opacity 0.12s; }
.dc-handle--target { pointer-events: none; }
.dc--edit .dc-node:hover .dc-handle:not(.dc-handle--target), .dc--edit .dc-node--selected .dc-handle:not(.dc-handle--target) { opacity: 1; }
.dc:not(.dc--edit) .dc-handle { display: none; }
:deep(.vue-flow__edge.selected .vue-flow__edge-path), :deep(.vue-flow__edge:focus-visible .vue-flow__edge-path) { stroke: rgb(var(--v-theme-primary)) !important; stroke-width: 2.5 !important; }
:deep(.vue-flow__edge:hover .vue-flow__edge-path) { stroke: rgb(var(--v-theme-primary)) !important; }

.dc-list { margin-top: 10px; }
.dc-list summary { cursor: pointer; color: rgba(var(--v-theme-on-surface), var(--v-high-emphasis-opacity)); }
.dc-list__cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; margin-top: 8px; }
.dc-list h3 { margin: 0 0 4px; font-weight: 600; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); text-transform: uppercase; letter-spacing: 0.04em; }
.dc-list ul { list-style: none; margin: 0; padding: 0; }
.dc-list li { display: flex; align-items: center; gap: 6px; min-height: 30px; border-bottom: 1px solid rgba(26, 36, 51, 0.06); }
.dc-list__name { flex: 1; min-width: 0; overflow-wrap: anywhere; }
</style>
