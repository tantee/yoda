// @vitest-environment happy-dom
import type { BoardColumn, BoardItem, ClosedBoardItem } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it } from 'vitest'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import PriorityMark from '../app/components/PriorityMark.vue'
import Board from '../app/components/status/Board.vue'
import BoardSection from '../app/components/status/BoardSection.vue'
import ClosedColumn from '../app/components/status/ClosedColumn.vue'
import { apiCalls, resetStates, setApiResponder, useState } from './support/imports'

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

const item = (id: string, o: Partial<BoardItem> = {}): BoardItem => ({
  id, title: id, priority: 'normal', targetDate: null, overdue: false, ownerId: 'me', ownerName: 'สมศรี', stuckDays: null, waiting: [], ...o,
})
const COLUMNS: BoardColumn[] = [
  { stepKey: 'dev', stepName: { th: 'พัฒนา', en: 'Develop' }, items: [item('a'), item('b', { ownerId: 'p2', ownerName: 'สมชาย', overdue: true, stuckDays: 7 })] },
  { stepKey: 'added-data-check', stepName: { th: 'ตรวจผลกระทบต่อข้อมูล', en: 'Data impact check' }, items: [item('c')] },
  { stepKey: 'close', stepName: { th: 'ปิดงาน', en: 'Close' }, items: [item('d', { ownerId: 'p2', ownerName: 'สมชาย', waiting: ['step', 'pm'] })] },
]

const mountIt = (columns = COLUMNS, props: Record<string, unknown> = {}) => {
  const w = mount(BoardSection as never, {
    props: { projectId: 'p1', columns, members: [{ id: 'p3', name: 'มานี' }], ...props, 'onUpdate:owner': (owner: string | null) => w.setProps({ owner } as never), 'onUpdate:state': (state: string) => w.setProps({ state } as never) },
    global: {
      plugins: [createVuetify({ components })],
      components: { StatusBoard: Board, StatusClosedColumn: ClosedColumn, PriorityMark },
      stubs: { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' }, ErrorState: { template: '<button @click="$emit(\'retry\')" />' } },
    },
  })
  return w
}
type Wrapper = ReturnType<typeof mountIt>
const ids = (w: Wrapper) => w.findAll('[data-testid="board-card"]').map((c) => c.attributes('data-item'))
const count = (w: Wrapper) => w.find('[data-testid="board-count"]').text()
const select = (w: Wrapper, name: string) => w.findAllComponents(components.VSelect).find((s) => s.props('label') === `status.boardFilter.${name}`)!
const owner = (w: Wrapper) => select(w, 'owner')
const pick = async (w: Wrapper, value: string) => {
  owner(w).vm.$emit('update:modelValue', value)
  await flushPromises()
}
const pickState = async (w: Wrapper, value: string) => {
  select(w, 'state').vm.$emit('update:modelValue', value)
  await flushPromises()
}

describe('the project board', () => {
  beforeEach(() => {
    resetStates()
    apiCalls.length = 0
    setApiResponder(null)
    useState('me').value = { id: 'me', isStaff: true }
  })

  it('shows every item at first, at added steps too, and says what each waits for', () => {
    const w = mountIt()
    expect(ids(w)).toEqual(['a', 'b', 'c', 'd'])
    expect(count(w)).toBe('4')
    expect(w.find('[data-step="added-data-check"]').text()).toContain('ตรวจผลกระทบต่อข้อมูล')
    expect(w.findAll('[data-testid="board-waiting"]').map((c) => c.text())).toEqual(['status.boardWaiting.step', 'status.boardWaiting.pm'])
    expect(w.find('[data-item="b"] [data-testid="board-overdue"]').exists()).toBe(true)
    expect(w.find('[data-item="b"] [data-testid="board-stuck"]').exists()).toBe(true)
    expect(w.find('[data-item="d"]').attributes('href')).toBe('/work-items/d')
  })

  it('filters by owner, and the count follows', async () => {
    const w = mountIt()
    expect((owner(w).props('items') as { value: string }[]).map((i) => i.value)).toEqual(['all', 'mine', 'p2'])
    await pick(w, 'mine')
    expect(ids(w)).toEqual(['a', 'c'])
    expect(count(w)).toBe('2')
    expect(w.findAll('[data-testid="board-column"]')).toHaveLength(3)
    await pick(w, 'p2')
    expect(ids(w)).toEqual(['b', 'd'])
  })

  it('says so when the reader owns nothing, and goes back to everyone', async () => {
    useState('me').value = { id: 'other', isStaff: true }
    const w = mountIt()
    await pick(w, 'mine')
    expect(w.find('[data-testid="board-no-match"]').exists()).toBe(true)
    await w.find('[data-testid="board-filter-clear"]').trigger('click')
    expect(ids(w)).toHaveLength(4)
  })

  it('keeps the picked person when a reload takes their last item away, and names someone a link points to', async () => {
    const w = mountIt()
    await pick(w, 'p2')
    await w.setProps({ columns: [COLUMNS[1]!] } as never)
    expect(ids(w)).toEqual([])
    expect(w.find('[data-testid="board-no-match"]').exists()).toBe(true)
    const names = (x: Wrapper) => (owner(x).props('items') as { value: string; title: string }[]).slice(2)
    expect(names(mountIt(COLUMNS, { owner: 'p3' }))).toContainEqual({ value: 'p3', title: 'มานี' })
    expect(names(mountIt(COLUMNS, { owner: 'gone' }))).toContainEqual({ value: 'gone', title: 'status.boardFilter.unknownOwner' })
  })

  it('says so when the project has no open items; the filters stay, to look at closed ones', () => {
    const w = mountIt([])
    expect(w.find('[data-testid="board-empty"]').exists()).toBe(true)
    expect(select(w, 'state').exists()).toBe(true)
  })
})

describe('done and cancelled items on the board', () => {
  const done = Array.from({ length: 45 }, (_, i): ClosedBoardItem => ({ id: `d${i}`, title: `งาน ${i}`, priority: 'normal', state: 'done', ownerId: i % 2 ? 'p2' : 'p9', ownerName: i % 2 ? 'สมชาย' : 'ปิติ', closedAt: '2026-12-20T03:00:00.000Z' }))
  type Q = { state: string; limit: number; owner?: string; after?: string }
  const queries = () => apiCalls.map((c) => (c.opts as { query: Q }).query)
  const closedIds = (w: Wrapper) => w.findAll('[data-testid="board-closed-card"]').map((c) => c.attributes('data-item'))

  beforeEach(() => {
    resetStates()
    useState('me').value = { id: 'me', isStaff: true }
    apiCalls.length = 0
    setApiResponder((_url, opts) => {
      const q = (opts as { query: Q }).query
      const rows = q.state === 'done' ? done.filter((i) => !q.owner || i.ownerId === q.owner) : []
      const from = q.after ? Number(q.after) : 0
      const items = rows.slice(from, from + q.limit)
      return { items, total: rows.length, next: from + items.length < rows.length ? String(from + items.length) : null, owners: q.state === 'done' ? [{ id: 'p2', name: 'สมชาย' }, { id: 'p9', name: 'ปิติ' }] : [] }
    })
  })

  it('asks for nothing until they are shown', async () => {
    const w = mountIt()
    await flushPromises()
    expect(apiCalls).toEqual([])
    expect(w.find('[data-testid="board-closed"]').exists()).toBe(false)
    expect((select(w, 'state').props('items') as { value: string }[]).map((i) => i.value)).toEqual(['open', 'done', 'cancelled', 'all'])
  })

  it('done: only the closed list, with the day each closed, the total, and more on request', async () => {
    const w = mountIt()
    await pickState(w, 'done')
    expect(w.find('[data-testid="board"]').exists()).toBe(false)
    expect(closedIds(w)).toHaveLength(20)
    expect(count(w)).toBe('45')
    expect(w.find('[data-testid="board-closed-at"]').text()).toBe('status.closed.on.done(date=2026-12-20T03:00:00.000Z)')
    expect(w.find('[data-testid="board-waiting"]').exists()).toBe(false)
    expect(w.find('[data-testid="board-closed-shown"]').text()).toBe('status.closed.shown(n=20,total=45)')
    for (const n of [40, 45]) {
      await w.find('[data-testid="board-closed-more"]').trigger('click')
      await flushPromises()
      expect(closedIds(w)).toHaveLength(n)
    }
    expect(new Set(closedIds(w)).size).toBe(45)
    expect(w.find('[data-testid="board-closed-more"]').exists()).toBe(false)
    expect(queries().map((q) => q.after)).toEqual([undefined, '20', '40'])
  })

  it('all: the steps first, then done and cancelled in their own columns; the owner filter and the count cover both', async () => {
    const w = mountIt()
    await pickState(w, 'all')
    expect(ids(w)).toEqual(['a', 'b', 'c', 'd'])
    const parts = w.findAll('[data-testid="board-column"], [data-testid="board-closed"]').map((c) => c.attributes('data-step') ?? c.attributes('data-state'))
    expect(parts).toEqual(['dev', 'added-data-check', 'close', 'done', 'cancelled'])
    expect(w.find('[data-testid="board"]').attributes('style')).toContain('--board-cols: 5')
    expect(count(w)).toBe('49')
    expect(w.find('[data-testid="board-closed-empty"]').text()).toBe('status.closed.empty.cancelled')
    // Someone with closed items only can be picked too.
    expect((owner(w).props('items') as { value: string }[]).map((i) => i.value)).toContain('p9')
    await pick(w, 'p2')
    expect(count(w)).toBe('24')
    expect(queries().slice(-2)).toMatchObject([{ state: 'done', owner: 'p2' }, { state: 'cancelled', owner: 'p2' }])
  })

  it('an answer for a filter no longer set is dropped', async () => {
    const waiting: ((v: unknown) => void)[] = []
    setApiResponder(() => new Promise((ok) => waiting.push(ok)))
    const w = mountIt()
    await pickState(w, 'done')
    expect(count(w)).toBe('…')
    await pick(w, 'p2')
    waiting[1]!({ items: [done[1]], total: 1, next: null, owners: [] })
    await flushPromises()
    waiting[0]!({ items: done.slice(0, 5), total: 45, next: null, owners: [] })
    await flushPromises()
    expect(closedIds(w)).toEqual(['d1'])
    expect(count(w)).toBe('1')
  })

  it('loads again when an item closes or reopens, not at every reload, and keeps what is on screen', async () => {
    const w = mountIt()
    await pickState(w, 'done')
    await w.find('[data-testid="board-closed-more"]').trigger('click')
    await flushPromises()
    await w.setProps({ columns: structuredClone(COLUMNS) } as never)
    await flushPromises()
    expect(apiCalls).toHaveLength(2)
    await w.setProps({ columns: COLUMNS.slice(1) } as never)
    await flushPromises()
    expect(queries().at(-1)).toMatchObject({ limit: 40 })
    expect(closedIds(w)).toHaveLength(40)
  })

  it('a failed load offers to try again', async () => {
    const answer = () => ({ items: done.slice(0, 1), total: 1, next: null, owners: [] })
    setApiResponder(() => { throw new Error('down') })
    const w = mountIt()
    await pickState(w, 'done')
    expect(w.find('[data-testid="board-closed-error"]').exists()).toBe(true)
    setApiResponder(answer)
    await w.find('[data-testid="board-closed-error"]').trigger('click')
    await flushPromises()
    expect(closedIds(w)).toEqual(['d0'])
  })
})
