// @vitest-environment happy-dom
import type { BoardColumn, LiveEvent } from '@yoda/shared'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as vue from 'vue'
import { createMemoryHistory, createRouter, RouterLink, useRoute, useRouter, type Router } from 'vue-router'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import PriorityMark from '../app/components/PriorityMark.vue'
import SubNav from '../app/components/project/SubNav.vue'
import Board from '../app/components/status/Board.vue'
import BoardSection from '../app/components/status/BoardSection.vue'
import ClosedColumn from '../app/components/status/ClosedColumn.vue'
import { useBoardFilters } from '../app/composables/useBoardFilters'
import { useProjectTabs } from '../app/composables/useProjectTabs'
import ProjectPage from '../app/pages/projects/[id]/index.vue'
import { apiCalls, resetStates, setApiResponder, translate, useI18n, useState } from './support/imports'

/** The real project page: its tabs, the board under งาน and the bulletin count. The other tabs' contents are stubs. */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never
globalThis.visualViewport ??= new EventTarget() as never

const ME = '00000000-0000-4000-8000-000000000001'
const P2 = '00000000-0000-4000-8000-000000000002'
const card = (id: string, ownerId: string, ownerName: string) => ({ id, title: id, priority: 'normal', targetDate: null, overdue: false, ownerId, ownerName, stuckDays: null, waiting: [] })
const BOARD = [
  { stepKey: 'dev', stepName: { th: 'พัฒนา', en: 'Develop' }, items: [card('a', ME, 'วิภา'), card('b', P2, 'สมชาย')] },
  { stepKey: 'added-data-check', stepName: { th: 'ตรวจข้อมูล', en: 'Data check' }, items: [card('c', ME, 'วิภา')] },
] as BoardColumn[]

let calls: string[]
let unacked: number
let statusFails: boolean
let roles: string[]
let projectStatus: string
let live: (e: LiveEvent) => void
let reconnected: () => void
let panel: { onLive: ReturnType<typeof vi.fn>; reloadBulletins: ReturnType<typeof vi.fn> }
let router: Router
let w: VueWrapper

const api = async (url: string) => {
  calls.push(url)
  switch (url) {
    case '/projects/p1':
      return { id: 'p1', name: 'ระบบแล็บ', kind: 'project', status: projectStatus, autonomy: 'propose', noAi: false, ownerUnit: null, members: [{ personId: ME, displayName: 'วิภา', roles }] }
    case '/projects/p1/status':
      if (statusFails) throw new Error('down')
      return { health: 'on_track', repos: [], board: BOARD }
    case '/projects/p1/work-items':
      return ['a', 'b', 'c'].map(id => ({ id, state: 'active', ownerId: ME })).concat({ id: 'd', state: 'done', ownerId: ME })
    case '/projects/p1/bulletins/summary':
      return { total: 4, unacked }
    case '/projects/p1/requests':
      return { requests: [], triage: { enabled: true } }
    default:
      return []
  }
}
const summaries = () => calls.filter(c => c.endsWith('/bulletins/summary')).length
const byId = (id: string) => w.find(`[data-testid="${id}"]`)
const event = (type: string) => ({ projectId: 'p1', type }) as unknown as LiveEvent

const StatusTab = vue.defineComponent({
  name: 'StatusProjectTab',
  emits: ['bulletins', 'showOverdue', 'refresh'],
  setup(_p, { expose }) {
    expose(panel)
    return () => vue.h('div', { 'data-testid': 'status-tab' })
  },
})
const ImportMenu = vue.defineComponent({
  props: { canWork: Boolean, canRequest: Boolean },
  setup: p => () => vue.h('div', { 'data-testid': 'import-menu-stub', 'can-work': String(p.canWork), 'can-request': String(p.canRequest) }),
})
const Slots = vue.defineComponent({ setup: (_p, { slots }) => () => vue.h('div', [slots.tabs?.(), slots.meta?.(), vue.h('div', { 'data-testid': 'header-actions' }, slots.actions?.())]) })

async function open(query = '') {
  router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/projects/:id', component: ProjectPage }, { path: '/:any(.*)*', component: { render: () => null } }] })
  await router.push(`/projects/p1${query}`)
  w = mount({ template: '<RouterView />' }, {
    global: {
      plugins: [router, createVuetify({ components, directives })],
      components: { NuxtLink: RouterLink, PageHeader: Slots, ProjectSubNav: SubNav, StatusProjectTab: StatusTab, StatusBoardSection: BoardSection, StatusBoard: Board, StatusClosedColumn: ClosedColumn, PriorityMark },
      stubs: { ProjectImportMenu: ImportMenu, WorkItemCreateDialog: true, AppDialog: true, transition: true },
      config: { warnHandler: () => {} },
    },
    attachTo: document.body,
  })
  await flushPromises()
}
/** Clicks a tab and waits for its address: a navigation can take longer than one flush. */
async function clickTab(id: string, tab: string) {
  await byId(id).trigger('click')
  await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({ tab }))
  await flushPromises()
}

beforeEach(() => {
  calls = []
  unacked = 2
  statusFails = false
  roles = ['DEV']
  projectStatus = 'active'
  panel = { onLive: vi.fn(), reloadBulletins: vi.fn() }
  resetStates()
  apiCalls.length = 0
  setApiResponder(null)
  useState('me').value = { id: ME, isStaff: true, isAdmin: false }
  const { ref, computed, watch, onMounted, onBeforeUnmount } = vue
  const globals = {
    ref, computed, watch, onMounted, onBeforeUnmount, useI18n, useRoute, useRouter, useProjectTabs, useBoardFilters,
    useMe: () => ({ me: useState('me') }),
    useApi: () => api,
    useBreadcrumb: () => {},
    useOrgUnits: () => ({ load: async () => {} }),
    useLiveEvents: (fn: typeof live, again: typeof reconnected) => { live = fn; reconnected = again },
    errorKey: () => 'errors.generic',
  }
  for (const [k, v] of Object.entries(globals)) vi.stubGlobal(k, v)
})
afterEach(() => {
  w.unmount()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('the board under งาน', () => {
  it('งาน opens the board with every item and counts the active ones; the overview has no board', async () => {
    await open()
    expect(byId('status-tab').exists()).toBe(true)
    expect(byId('board-section').exists()).toBe(false)
    expect(byId('section-work-count').text()).toBe('3')
    await clickTab('section-work', 'board')
    expect(w.findAll('[data-testid="board-card"]').map(c => c.attributes('data-item'))).toEqual(['a', 'b', 'c'])
    await clickTab('tab-items', 'items')
    expect(byId('tab-items').attributes('aria-current')).toBe('page')
  })

  const shownIds = () => w.findAll('[data-testid="board-card"], [data-testid="board-closed-card"]').map(c => c.attributes('data-item'))
  const choose = async (id: string, value: string) => {
    w.findAllComponents(components.VSelect).find(s => s.attributes('data-testid') === id || s.find(`[data-testid="${id}"]`).exists())!.vm.$emit('update:modelValue', value)
    await vi.waitFor(() => expect(router.currentRoute.value.query).not.toEqual({ tab: 'board' }))
    await flushPromises()
  }

  it('its filters are held by the address and combine; leaving the board drops them', async () => {
    setApiResponder((_url, opts) => {
      const q = (opts as { query: { state: string; owner?: string } }).query
      return { items: [{ ...card(`${q.state}-1`, ME, 'วิภา'), state: q.state, closedAt: '2026-12-20T03:00:00.000Z' }], total: 7, next: null, owners: [{ id: ME, name: 'วิภา' }] }
    })
    await open('?tab=board')
    expect(apiCalls.filter(c => c.url.endsWith('/board/closed'))).toEqual([])
    await choose('board-filter-owner', 'mine')
    expect(router.currentRoute.value.query).toEqual({ tab: 'board', owner: ME })
    expect(shownIds()).toEqual(['a', 'c'])
    expect(byId('board-count').text()).toBe('2')
    await choose('board-filter-state', 'all')
    await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({ tab: 'board', owner: ME, state: 'all' }))
    await flushPromises()
    expect(shownIds()).toEqual(['a', 'c', 'done-1', 'cancelled-1'])
    expect(byId('board-count').text()).toBe('16')
    // The count on the tab is about active work, whatever the board shows.
    expect(byId('section-work-count').text()).toBe('3')
    await clickTab('tab-items', 'items')
  })

  it('a link opens the same view, and unknown values open the default one', async () => {
    setApiResponder(() => ({ items: [], total: 0, next: null, owners: [] }))
    await open(`?tab=board&state=done&owner=${P2}`)
    expect(apiCalls.at(-1)).toEqual({ url: '/projects/p1/board/closed', opts: { query: { state: 'done', limit: 20, owner: P2 } } })
    expect(byId('board').exists()).toBe(false)
    w.unmount()
    await open('?tab=board&state=nope&owner=x')
    expect(shownIds()).toEqual(['a', 'b', 'c'])
  })

  it('an old ?tab=items link opens the list, with the sub-tabs beside it', async () => {
    await open('?tab=items&overdue=1')
    expect(byId('tab-items').attributes('aria-current')).toBe('page')
    expect(byId('tab-board').exists()).toBe(true)
    expect(router.currentRoute.value.query).toEqual({ tab: 'items', overdue: '1' })
  })

  it('says when the board could not be loaded', async () => {
    statusFails = true
    await open('?tab=board')
    expect(byId('board-error').exists()).toBe(true)
    expect(byId('board-section').exists()).toBe(false)
  })
})

describe('the bulletin count on ภาพรวม', () => {
  it('comes from the open overview, and goes away when all are acknowledged', async () => {
    await open()
    expect(summaries()).toBe(0)
    const status = w.findComponent(StatusTab)
    status.vm.$emit('bulletins', { total: 4, unacked: 3 })
    await flushPromises()
    expect(byId('tab-status').find('[data-testid="tab-status-bulletins"]').text()).toBe('3')
    expect(byId('tab-status-bulletins').attributes('aria-label')).toBe(translate('bulletin.unackedCount', { n: 3 }))
    status.vm.$emit('bulletins', { total: 4, unacked: 0 })
    await flushPromises()
    expect(byId('tab-status-bulletins').exists()).toBe(false)
  })

  it('is loaded by the page while another tab is open, and follows new and deleted posts only', async () => {
    await open('?tab=board')
    expect(byId('tab-status-bulletins').text()).toBe('2')
    unacked = 3
    live(event('bulletin.changed'))
    await flushPromises()
    expect(summaries()).toBe(1)
    live(event('bulletin.posted'))
    await flushPromises()
    expect(byId('tab-status-bulletins').text()).toBe('3')
    unacked = 1
    reconnected()
    await flushPromises()
    expect(byId('tab-status-bulletins').text()).toBe('1')
  })

  it('a bulletin event reaches the open overview and reloads no work; other events do both', async () => {
    vi.useFakeTimers()
    try {
      await open()
      calls = []
      live(event('bulletin.posted'))
      await vi.advanceTimersByTimeAsync(6000)
      expect(panel.onLive).toHaveBeenCalledTimes(1)
      expect(calls).toEqual([])
      live(event('task.completed'))
      await vi.advanceTimersByTimeAsync(6000)
      expect(panel.onLive).toHaveBeenCalledTimes(2)
      expect(calls).toEqual(expect.arrayContaining(['/projects/p1/work-items', '/projects/p1/status']))
      live({ ...event('bulletin.posted'), projectId: 'other' } as LiveEvent)
      expect(panel.onLive).toHaveBeenCalledTimes(2)
      reconnected()
      expect(panel.reloadBulletins).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('the bell’s link (?tab=status) opens the overview from another tab of the project', async () => {
    await open('?tab=board')
    await router.push('/projects/p1?tab=status')
    await flushPromises()
    expect(byId('status-tab').exists()).toBe(true)
    expect(byId('tab-status').attributes('aria-selected')).toBe('true')
    // From here on the open overview answers.
    reconnected()
    expect(panel.reloadBulletins).toHaveBeenCalledTimes(1)
  })
})

describe('importing and archiving from the project page', () => {
  const menu = () => w.findComponent('[data-testid="import-menu-stub"]')
  it('งาน and คำขอ have the import menu, the Repository page does not', async () => {
    await open('?tab=board')
    expect(menu().attributes()).toMatchObject({ 'can-work': 'true', 'can-request': 'true' })
    await clickTab('tab-items', 'items')
    expect(menu().exists()).toBe(true)
    await router.push('/projects/p1?tab=repos')
    await flushPromises()
    expect(menu().exists()).toBe(false)
  })

  it('an archived project imports nothing', async () => {
    projectStatus = 'archived'
    await open('?tab=board')
    expect(menu().attributes()).toMatchObject({ 'can-work': 'false', 'can-request': 'false' })
  })

  it('a PM archives at the bottom of ทั่วไป, no longer from the header', async () => {
    roles = ['PM']
    await open('?tab=general')
    expect(byId('header-actions').find('[data-testid="project-archive"]').exists()).toBe(false)
    await byId('project-archive').trigger('click')
    const dialog = w.findAll('[data-testid="project-archive-dialog"]')[0]!
    expect(dialog.attributes('modelvalue')).toBe('true')
    expect(calls.filter(c => c.endsWith('/archive'))).toEqual([])
  })

  it('a member sees no Archive there; Restore stays in the header of an archived project', async () => {
    await open('?tab=general')
    expect(byId('project-archive-card').exists()).toBe(false)
    w.unmount()
    roles = ['PM']
    projectStatus = 'archived'
    await open('?tab=general')
    expect(byId('project-archive-card').exists()).toBe(false)
    expect(byId('header-actions').find('[data-testid="project-restore"]').exists()).toBe(true)
  })
})
