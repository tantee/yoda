// @vitest-environment happy-dom
import { applyOps, emptyModel, WorkspaceModel, type WsOp } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { nextTick, reactive } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import StoryMap from '../app/components/workspace/StoryMap.vue'
import { focusMoved, listKeyOp, preview, stepKeyOp, storyKeyOp, storyMoveOp, undoOp } from '../app/utils/storyMapMove'
import { storyMap } from '../app/utils/workspace'

// 1.95.0: the story map arranged by hand (drag and drop, Alt+arrow keys, undo).

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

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
    { op: 'add', kind: 'story', fields: { title: 'E' } },
  ]
  return applyOps(emptyModel(), ops, 'person').model
}
const apply = (m: WorkspaceModel, op: WsOp | null) => {
  expect(op).not.toBeNull()
  const r = applyOps(m, [op!], 'person')
  expect(r.problems).toEqual([])
  return r.model
}
/** The map as text: per row, per column, the story ids. */
const grid = (m: WorkspaceModel) => storyMap(m).rows.map((r) => `${r.slice ?? '-'}: ${r.stories.map((c) => c.map((s) => s.id).join('+') || '.').join(' | ')}`)

describe('moves as operations', () => {
  it('a story dropped in a cell goes at its end, or before the card it was dropped on', () => {
    const m = board()
    expect(grid(apply(m, storyMoveOp(m, 'US-4', { activity: 'ACT-1', step: 'ACT-1.1', slice: 'SL-1' })))).toEqual(['SL-1: US-1+US-2+US-4 | US-3 | .', 'SL-2: . | . | .'])
    expect(grid(apply(m, storyMoveOp(m, 'US-4', { activity: 'ACT-1', step: 'ACT-1.1', slice: 'SL-1' }, 'US-1')))).toEqual(['SL-1: US-4+US-1+US-2 | US-3 | .', 'SL-2: . | . | .'])
    // At the end of its own cell, before the story that follows the cell's last one in the list (not the list's end).
    expect(storyMoveOp(m, 'US-1', { activity: 'ACT-1', step: 'ACT-1.1', slice: 'SL-1' })).toEqual({ op: 'move', id: 'US-1', to: { activity: 'ACT-1', step: 'ACT-1.1', slice: 'SL-1', before: 'US-3' } })
    // Off the map: no activity, no step.
    expect(apply(m, storyMoveOp(m, 'US-1', { activity: null, step: null })).stories.find((s) => s.id === 'US-1')).toMatchObject({ activity: null, step: null, slice: 'SL-1' })
    // Dropped where it already is: nothing to send.
    expect(preview(m, storyMoveOp(m, 'US-2', { activity: 'ACT-1', step: 'ACT-1.1', slice: 'SL-1' }))).toBeNull()
  })

  it('Alt+arrow moves a story across columns, within its cell and into the next row', () => {
    const m = board()
    expect(grid(apply(m, storyKeyOp(m, 'US-1', 'right')))).toEqual(['SL-1: US-2 | US-3+US-1 | .', 'SL-2: . | . | US-4'])
    expect(grid(apply(m, storyKeyOp(m, 'US-1', 'down')))).toEqual(['SL-1: US-2+US-1 | US-3 | .', 'SL-2: . | . | US-4'])
    expect(grid(apply(m, storyKeyOp(m, 'US-2', 'up')))).toEqual(['SL-1: US-2+US-1 | US-3 | .', 'SL-2: . | . | US-4'])
    // Past the bottom of its cell: the row below; past the top: the row above.
    expect(grid(apply(m, storyKeyOp(m, 'US-2', 'down')))).toEqual(['SL-1: US-1 | US-3 | .', 'SL-2: US-2 | . | US-4'])
    expect(grid(apply(m, storyKeyOp(m, 'US-4', 'up')))).toEqual(['SL-1: US-1+US-2 | US-3 | US-4', 'SL-2: . | . | .'])
    // Left of the first column is off the map; right from off the map is the first column.
    expect(apply(m, storyKeyOp(m, 'US-1', 'left')).stories.find((s) => s.id === 'US-1')).toMatchObject({ activity: null })
    expect(apply(m, storyKeyOp(m, 'US-5', 'right')).stories.find((s) => s.id === 'US-5')).toMatchObject({ activity: 'ACT-1', step: 'ACT-1.1' })
    // Edges.
    expect(storyKeyOp(m, 'US-4', 'right')).toBeNull()
    expect(storyKeyOp(m, 'US-5', 'left')).toBeNull()
  })

  it('Alt+arrow moves steps (across activities at the edge), activities and release rows', () => {
    const m = board()
    expect(apply(m, stepKeyOp(m, 'ACT-1.1', 'right')).activities[0]!.steps.map((s) => s.id)).toEqual(['ACT-1.2', 'ACT-1.1'])
    const across = apply(m, stepKeyOp(m, 'ACT-1.2', 'right'))
    expect(across.activities.map((a) => a.steps.map((s) => s.id))).toEqual([['ACT-1.1'], ['ACT-2.2', 'ACT-2.1']])
    expect(across.stories[2]).toMatchObject({ id: 'US-3', activity: 'ACT-2', step: 'ACT-2.2' })
    expect(stepKeyOp(m, 'ACT-1.1', 'left')).toBeNull()
    expect(apply(m, listKeyOp(['ACT-1', 'ACT-2'], 'ACT-1', 'right')).activities.map((a) => a.id)).toEqual(['ACT-2', 'ACT-1'])
    expect(apply(m, listKeyOp(['SL-1', 'SL-2'], 'SL-2', 'up')).slices.map((a) => a.id)).toEqual(['SL-2', 'SL-1'])
    expect(listKeyOp(['SL-1', 'SL-2'], 'SL-2', 'down')).toBeNull()
  })

  it('an undo puts every kind of move back', () => {
    const m = board()
    const cases: WsOp[] = [
      storyMoveOp(m, 'US-4', { activity: 'ACT-1', step: 'ACT-1.1', slice: 'SL-1' }, 'US-1'),
      storyKeyOp(m, 'US-1', 'left')!,
      stepKeyOp(m, 'ACT-1.1', 'right')!,
      listKeyOp(['SL-1', 'SL-2'], 'SL-1', 'down')!,
      listKeyOp(['ACT-1', 'ACT-2'], 'ACT-2', 'left')!,
    ]
    for (const op of cases) {
      const after = apply(m, op)
      const back = apply(after, undoOp(m, after, op as Extract<WsOp, { op: 'move' }>))
      expect(grid(back), JSON.stringify(op)).toEqual(grid(m))
      expect(back.stories.map((s) => s.id)).toEqual(m.stories.map((s) => s.id))
      expect(back.activities.map((a) => a.id)).toEqual(m.activities.map((a) => a.id))
      expect(back.slices.map((a) => a.id)).toEqual(m.slices.map((a) => a.id))
    }
    // A step that went to another activity comes back (under a new id there) with its stories.
    const op = stepKeyOp(m, 'ACT-1.2', 'right')!
    const after = apply(m, op)
    const back = apply(after, undoOp(m, after, op)!)
    expect(back.activities.map((a) => a.steps.map((s) => s.title.team))).toEqual([['Find a slot', 'Confirm'], ['Check in']])
    expect(grid(back)).toEqual(grid(m))
  })
})

describe('the story map component', () => {
  const mountMap = (props: Record<string, unknown>) =>
    mount(StoryMap as never, { props: { changes: null, canEdit: true, ...props }, global: { plugins: [createVuetify({ components, directives })] }, attachTo: document.body })
  afterEach(() => {
    document.body.innerHTML = ''
  })
  const fire = async (el: Element, type: string, init: Record<string, unknown> = {}) => {
    const e = new Event(type, { bubbles: true, cancelable: true })
    Object.assign(e, { dataTransfer: { setData() {}, effectAllowed: '', dropEffect: '' }, clientX: 0, clientY: 0, ...init })
    el.dispatchEvent(e)
    await nextTick()
  }
  const story = (w: ReturnType<typeof mountMap>, id: string) => w.find(`[data-move="${id}"]`).element

  it('a drag to another cell sends one move, shows it at once and offers an undo', async () => {
    const m = board()
    const w = mountMap({ model: m })
    await fire(story(w, 'US-4'), 'dragstart')
    expect(w.find('.ws-map').classes()).toContain('ws-map--drag-story')
    const cells = w.findAll('[data-testid="ws-map-cell"]')
    await fire(cells[0]!.element, 'dragover')
    expect(cells[0]!.classes()).toContain('ws-drop--in')
    await fire(cells[0]!.element, 'drop')
    const sent = w.emitted('edit') as [WsOp[], (ok: boolean) => void][]
    expect(sent).toHaveLength(1)
    expect(sent[0]![0]).toEqual([{ op: 'move', id: 'US-4', to: { activity: 'ACT-1', step: 'ACT-1.1', slice: 'SL-1', before: 'US-3' } }])
    // Shown before core answers.
    expect(w.findAll('[data-testid="ws-map-cell"]')[0]!.text()).toContain('US-4')
    // Core answers with the new model.
    const after = apply(m, sent[0]![0][0]!)
    await w.setProps({ model: after })
    sent[0]![1](true)
    await flushPromises()
    expect(w.find('[data-testid="ws-map-undo"]').exists()).toBe(true)
    expect(w.find('[data-testid="ws-map-live"]').text()).toBe('workspace.map.moved(title=D)')
    await w.find('[data-testid="ws-map-undo"]').trigger('click')
    expect((w.emitted('edit') as unknown[][])[1]![0]).toEqual([{ op: 'move', id: 'US-4', to: { activity: 'ACT-2', step: 'ACT-2.1', slice: 'SL-2', before: 'US-5' } }])
  })

  // 1.116.2: the page reads the workspace into a deep ref, so the map gets a reactive (Proxy) model, which
  // structuredClone refuses (DataCloneError): every drop and Alt+arrow did nothing on the real page.
  it('drops and Alt+arrow moves work on the reactive model the page passes', async () => {
    const m = reactive(board()) as WorkspaceModel
    expect(() => structuredClone(m)).toThrow()
    const w = mountMap({ model: m })
    await fire(story(w, 'US-4'), 'dragstart')
    await fire(w.findAll('[data-testid="ws-map-cell"]')[0]!.element, 'dragover')
    await fire(w.findAll('[data-testid="ws-map-cell"]')[0]!.element, 'drop')
    const sent = w.emitted('edit') as [WsOp[], (ok: boolean) => void][]
    expect(sent?.[0]?.[0]).toEqual([{ op: 'move', id: 'US-4', to: { activity: 'ACT-1', step: 'ACT-1.1', slice: 'SL-1', before: 'US-3' } }])
    expect(w.findAll('[data-testid="ws-map-cell"]')[0]!.text()).toContain('US-4')
    sent[0]![1](false)
    await flushPromises()
    await w.find('[data-move="US-1"]').trigger('keydown', { key: 'ArrowRight', altKey: true })
    expect(sent[1]?.[0]).toEqual([{ op: 'move', id: 'US-1', to: { activity: 'ACT-1', step: 'ACT-1.2', slice: 'SL-1', before: 'US-4' } }])
    // The helpers themselves take a reactive model too.
    expect(preview(m, { op: 'move', id: 'US-5', to: { activity: 'ACT-2', step: 'ACT-2.1' } })).not.toBeNull()
    expect(storyKeyOp(m, 'US-1', 'down')).not.toBeNull()
    expect(stepKeyOp(m, 'ACT-1.1', 'right')).not.toBeNull()
  })

  it('a drop on the upper half of a card goes before it; a refused move puts the map back', async () => {
    const m = board()
    const w = mountMap({ model: m, error: 'workspace.error.changedSince' })
    await fire(story(w, 'US-2'), 'dragstart')
    await fire(story(w, 'US-1'), 'dragover', { clientY: -10 })
    expect(story(w, 'US-1').classList).toContain('ws-drop--before')
    await fire(story(w, 'US-1'), 'drop', { clientY: -10 })
    const sent = w.emitted('edit') as [WsOp[], (ok: boolean) => void][]
    expect(sent[0]![0]).toEqual([{ op: 'move', id: 'US-2', to: { activity: 'ACT-1', step: 'ACT-1.1', slice: 'SL-1', before: 'US-1' } }])
    sent[0]![1](false)
    await flushPromises()
    expect(w.find('[data-testid="ws-map-error"]').exists()).toBe(true)
    expect(w.findAll('[data-testid="ws-map-cell"]')[0]!.text().indexOf('US-1')).toBeLessThan(w.findAll('[data-testid="ws-map-cell"]')[0]!.text().indexOf('US-2'))
    expect(w.find('[data-testid="ws-map-undo"]').exists()).toBe(false)
  })

  it('drags a step into another activity, an activity and a release row along the others', async () => {
    const m = board()
    const w = mountMap({ model: m })
    await fire(story(w, 'ACT-1.2'), 'dragstart')
    const acts = w.findAll('[data-testid="ws-map-activity"]')
    await fire(acts[1]!.element, 'dragover')
    await fire(acts[1]!.element, 'drop')
    expect((w.emitted('edit') as unknown[][])[0]![0]).toEqual([{ op: 'move', id: 'ACT-1.2', to: { activity: 'ACT-2', before: null } }])

    const w2 = mountMap({ model: m })
    await fire(w2.findAll('[data-testid="ws-map-activity"]')[1]!.element, 'dragstart')
    await fire(w2.findAll('[data-testid="ws-map-activity"]')[0]!.element, 'dragover', { clientX: -5 })
    await fire(w2.findAll('[data-testid="ws-map-activity"]')[0]!.element, 'drop', { clientX: -5 })
    expect((w2.emitted('edit') as unknown[][])[0]![0]).toEqual([{ op: 'move', id: 'ACT-2', to: { before: 'ACT-1' } }])

    const w3 = mountMap({ model: m })
    const rows = w3.findAll('.ws-map__slice')
    await fire(rows[0]!.element, 'dragstart')
    await fire(rows[1]!.element, 'dragover', { clientY: 5 })
    await fire(rows[1]!.element, 'drop', { clientY: 5 })
    expect((w3.emitted('edit') as unknown[][])[0]![0]).toEqual([{ op: 'move', id: 'SL-1', to: { before: null } }])
  })

  it('finds a card to focus by an id with quotes or brackets (security review of #186, L3)', () => {
    for (const id of ['US-"1]', "ACT-1'] , *", 'US-1\\']) {
      document.body.innerHTML = ''
      const el = document.createElement('div')
      el.tabIndex = 0
      el.setAttribute('data-move', id)
      document.body.append(el)
      expect(focusMoved(id), id).toBe(true)
      expect(document.activeElement, id).toBe(el)
    }
    expect(focusMoved('US-9')).toBe(false)
  })

  it('Alt+arrow keys move the focused card; Enter opens it; nothing moves for a reader', async () => {
    const m = board()
    const w = mountMap({ model: m })
    await w.find('[data-move="US-1"]').trigger('keydown', { key: 'ArrowRight', altKey: true })
    expect((w.emitted('edit') as unknown[][])[0]![0]).toEqual([{ op: 'move', id: 'US-1', to: { activity: 'ACT-1', step: 'ACT-1.2', slice: 'SL-1', before: 'US-4' } }])
    await w.find('[data-move="SL-1"]').trigger('keydown', { key: 'Enter' })
    expect(w.emitted('open')).toEqual([['SL-1']])

    const ro = mountMap({ model: m, canEdit: false })
    expect(ro.find('[draggable="true"]').exists()).toBe(false)
    expect(ro.find('[data-testid="ws-map-hint"]').exists()).toBe(false)
    await ro.find('[data-move="US-1"]').trigger('keydown', { key: 'ArrowRight', altKey: true })
    expect(ro.emitted('edit')).toBeUndefined()
  })
})
