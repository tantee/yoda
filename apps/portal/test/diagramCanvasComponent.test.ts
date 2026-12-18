// @vitest-environment happy-dom
import { applyOps, emptyModel, type WorkspaceModel, type WsOp } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { nextTick } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import AppDialog from '../app/components/AppDialog.vue'
import DiagramCanvas from '../app/components/workspace/DiagramCanvas.vue'

// The diagram canvas (1.97.0) mounted: Vue Flow draws the boxes; hand edits go out as `edit` (the page's ops call),
// one at a time; the list under the canvas is the keyboard way to every box and arrow.

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never
// Vuetify's dialog places itself by the visual viewport, which happy-dom lacks.
;(globalThis as { visualViewport?: unknown }).visualViewport ??= Object.assign(new EventTarget(), { width: 1280, height: 800, scale: 1, offsetLeft: 0, offsetTop: 0 })

function model(): WorkspaceModel {
  return applyOps(
    emptyModel(),
    [
      {
        op: 'add',
        kind: 'flow',
        fields: {
          title: 'Book',
          nodes: [
            { id: 'S', type: 'start', label: 'Start' },
            { id: 'P', type: 'step', label: 'Pick a slot' },
            { id: 'E', type: 'end', label: 'Done' },
          ],
          edges: [
            { from: 'S', to: 'P' },
            { from: 'P', to: 'E' },
          ],
        },
      },
    ],
    'ai',
  ).model
}

type Sent = { ops: WsOp[]; done: (ok: boolean) => void }
const mounted: { unmount: () => void }[] = []
afterEach(() => {
  mounted.splice(0).forEach((w) => w.unmount())
  document.body.innerHTML = ''
})

function mountCanvas(canEdit = true) {
  const sent: Sent[] = []
  const w = mount(DiagramCanvas, {
    attachTo: document.body,
    props: { model: model(), diagram: 'FL-1', changes: null, canEdit, busy: false, error: '', label: 'Flow: Book', onEdit: (ops: WsOp[], done: (ok: boolean) => void) => sent.push({ ops, done }) },
    global: { plugins: [createVuetify({ components, directives })], components: { AppDialog } },
  })
  mounted.push(w)
  return { w, sent }
}

describe('diagram canvas (mounted)', () => {
  it('draws each box with its name, and the list names every box and arrow', async () => {
    const { w } = mountCanvas()
    await flushPromises()
    for (const id of ['S', 'P', 'E']) expect(w.find(`[data-testid="ws-canvas-node-${id}"]`).exists()).toBe(true)
    expect(w.find('[data-testid="ws-canvas-node-P"]').text()).toContain('Pick a slot')
    expect(w.find('[data-testid="ws-canvas-list"]').text()).toContain('Start → Pick a slot')
    expect(w.find('[data-testid="ws-canvas-add"]').exists()).toBe(true)
  })

  it('read only: no add buttons, no edit buttons in the list', async () => {
    const { w } = mountCanvas(false)
    await flushPromises()
    expect(w.find('[data-testid="ws-canvas-add"]').exists()).toBe(false)
    expect(w.find('[data-testid="ws-canvas-edit-P"]').exists()).toBe(false)
    expect(w.text()).toContain('workspace.canvas.readOnly')
  })

  it('deletes an arrow from the list as one update of the flow, and builds the next edit on the saved model only after the first is saved', async () => {
    const { w, sent } = mountCanvas()
    await flushPromises()
    await w.find('[data-testid="ws-canvas-unlink-S>P#0"]').trigger('click')
    await w.find('[data-testid="ws-canvas-unlink-P>E#1"]').trigger('click')
    await flushPromises()
    expect(sent).toHaveLength(1)
    expect(sent[0]!.ops).toEqual([{ op: 'update', id: 'FL-1', fields: expect.objectContaining({ edges: [{ from: 'P', to: 'E', label: null }] }) }])
    // Every box is written with where it sits, so the layout the person sees is the one kept.
    const nodes = (sent[0]!.ops[0] as { fields: { nodes: { pos: unknown }[] } }).fields.nodes
    expect(nodes.every((n) => n.pos && typeof n.pos === 'object')).toBe(true)
    // The page saves it (a new model comes in), then the queued edit is built on that newer model.
    const after = applyOps(model(), sent[0]!.ops, 'person').model
    await w.setProps({ model: after })
    sent[0]!.done(true)
    await flushPromises()
    await nextTick()
    await flushPromises()
    // The second click named the arrow by its place before the first was removed: on the newer model that arrow is
    // gone, so nothing is sent (no wrong arrow deleted) and the person is told why.
    expect(sent).toHaveLength(1)
    expect(w.find('[data-testid="ws-canvas-error"]').text()).toContain('workspace.canvas.why.gone')
  })

  it('renames a box from its dialog (the keyboard way to double-click)', async () => {
    const { w, sent } = mountCanvas()
    await flushPromises()
    await w.find('[data-testid="ws-canvas-edit-P"]').trigger('click')
    await flushPromises()
    const input = document.querySelector<HTMLInputElement>('[data-testid="ws-canvas-box-name"] input')!
    expect(input.value).toBe('Pick a slot')
    input.value = 'Pick a free slot'
    input.dispatchEvent(new Event('input'))
    await flushPromises()
    document.querySelector<HTMLButtonElement>('[data-testid="ws-canvas-box-save"]')!.click()
    await flushPromises()
    expect(sent).toHaveLength(1)
    const nodes = (sent[0]!.ops[0] as { fields: { nodes: { id: string; label: string }[] } }).fields.nodes
    expect(nodes.find((n) => n.id === 'P')!.label).toBe('Pick a free slot')
  })

  it('saves a box dragged on the canvas as a move', async () => {
    const { w, sent } = mountCanvas()
    await flushPromises()
    const flow = w.findComponent({ name: 'VueFlow' })
    flow.vm.$emit('nodeDragStop', { event: new MouseEvent('mouseup'), node: { id: 'E', position: { x: 333.4, y: 444.6 } }, nodes: [{ id: 'E', position: { x: 333.4, y: 444.6 } }] })
    await flushPromises()
    expect(sent).toHaveLength(1)
    const nodes = (sent[0]!.ops[0] as { fields: { nodes: { id: string; pos: unknown }[] } }).fields.nodes
    expect(nodes.find((n) => n.id === 'E')!.pos).toEqual({ x: 333, y: 445 })
  })

  it('draws an arrow dragged from one box to another', async () => {
    const { w, sent } = mountCanvas()
    await flushPromises()
    const flow = w.findComponent({ name: 'VueFlow' })
    flow.vm.$emit('connectStart', { nodeId: 'S' })
    flow.vm.$emit('connect', { source: 'S', target: 'E', sourceHandle: 's-b', targetHandle: 't-t' })
    flow.vm.$emit('connectEnd', new MouseEvent('mouseup'))
    await flushPromises()
    expect(sent).toHaveLength(1)
    const edges = (sent[0]!.ops[0] as { fields: { edges: { from: string; to: string }[] } }).fields.edges
    expect(edges.at(-1)).toMatchObject({ from: 'S', to: 'E' })
  })
})
