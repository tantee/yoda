// @vitest-environment happy-dom
import type { BoardColumn, BoardItem } from '@yoda/shared'
import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it } from 'vitest'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import PriorityMark from '../app/components/PriorityMark.vue'
import Board from '../app/components/status/Board.vue'
import BoardSection from '../app/components/status/BoardSection.vue'
import { resetStates, useState } from './support/imports'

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

const mountIt = (columns = COLUMNS) =>
  mount(BoardSection as never, {
    props: { columns },
    global: {
      plugins: [createVuetify({ components })],
      components: { StatusBoard: Board, PriorityMark },
      stubs: { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } },
    },
  })
type Wrapper = ReturnType<typeof mountIt>
const ids = (w: Wrapper) => w.findAll('[data-testid="board-card"]').map((c) => c.attributes('data-item'))
const count = (w: Wrapper) => w.find('[data-testid="board-count"]').text()
const owner = (w: Wrapper) => w.findComponent(components.VSelect)
const pick = async (w: Wrapper, value: string) => {
  owner(w).vm.$emit('update:modelValue', value)
  await w.vm.$nextTick()
}

describe('the project board', () => {
  beforeEach(() => {
    resetStates()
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

  it('goes back to everyone when a reload takes the picked person off the board', async () => {
    const w = mountIt()
    await pick(w, 'p2')
    await w.setProps({ columns: [COLUMNS[1]!] } as never)
    expect(ids(w)).toEqual(['c'])
  })

  it('says so when the project has no items, without a filter', () => {
    const w = mountIt([])
    expect(w.find('[data-testid="board-empty"]').exists()).toBe(true)
    expect(w.findAllComponents(components.VSelect)).toHaveLength(0)
  })
})
