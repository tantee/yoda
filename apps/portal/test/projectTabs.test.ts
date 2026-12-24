// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { computed, defineComponent, h, ref } from 'vue'
import { createMemoryHistory, createRouter, RouterLink, useRoute, useRouter } from 'vue-router'
import SubNav from '../app/components/project/SubNav.vue'
import { useProjectTabs } from '../app/composables/useProjectTabs'
import { PROJECT_SECTIONS, projectSectionLabel, projectSections, projectSectionTestId, projectTabQuery, projectTabTestId, resolveProjectTab, type ProjectTab, type ProjectTabAccess } from '../app/utils/projectTabs'

const portal = join(dirname(fileURLToPath(import.meta.url)), '..')
const PM: ProjectTabAccess = { canManage: true, shared: false, inbox: true }
const MEMBER: ProjectTabAccess = { canManage: false, shared: false, inbox: true }
/** Every `?tab=` value from before the tabs were grouped. */
const OLD = ['status', 'items', 'requests', 'calendar', 'streams', 'releases', 'overview', 'repos', 'relations', 'appUrls', 'infra', 'knowledge', 'ai', 'bot', 'time', 'baseline']

describe('the project sections', () => {
  it('seven sections, in order, and every old tab value still opens its tab', () => {
    expect(projectSections(PM).map(s => s.key)).toEqual(['overview', 'work', 'requests', 'plan', 'knowledge', 'systems', 'settings'])
    for (const v of OLD) expect(resolveProjectTab(v, PM), v).toBe(v)
  })

  it('a member sees neither the time report nor the agent baseline; a link to one opens the overview', () => {
    const s = projectSections(MEMBER)
    expect(s).toHaveLength(7)
    expect(s.find(x => x.key === 'plan')!.tabs).toEqual(['calendar', 'streams', 'releases'])
    expect(s.find(x => x.key === 'settings')!.tabs).toEqual(['overview', 'general', 'ai', 'bot'])
    for (const v of ['time', 'baseline', 'nonsense', undefined, ['items']]) expect(resolveProjectTab(v, MEMBER)).toBe('status')
  })

  it('the shared space: no plan for members, only the time report for its PM, and no inbox without access', () => {
    const member = projectSections({ canManage: false, shared: true, inbox: false })
    expect(member.map(s => s.key)).toEqual(['overview', 'work', 'knowledge', 'systems', 'settings'])
    expect(member.find(s => s.key === 'systems')!.tabs).toEqual(['repos', 'appUrls', 'infra'])
    const plan = projectSections({ canManage: true, shared: true, inbox: true }).find(s => s.key === 'plan')!
    expect(plan.tabs).toEqual(['time'])
    expect([projectSectionLabel(plan), projectSectionTestId(plan)]).toEqual(['projects.tabs.time', 'tab-time'])
    for (const v of ['calendar', 'streams', 'releases', 'relations', 'requests']) expect(resolveProjectTab(v, { canManage: false, shared: true, inbox: false }), v).toBe('status')
  })

  it('test ids: the old ones stay on the tab or sub-tab, the groups get section ids', () => {
    expect(projectSections(PM).map(projectSectionTestId)).toEqual(['tab-status', 'section-work', 'tab-requests', 'section-plan', 'tab-knowledge', 'section-systems', 'section-settings'])
    expect(projectTabTestId('appUrls')).toBe('tab-app-urls')
  })

  it('งาน has the board first, then the list, for everyone', () => {
    for (const a of [PM, MEMBER, { canManage: false, shared: true, inbox: false }]) expect(projectSections(a).find(s => s.key === 'work')!.tabs).toEqual(['board', 'items'])
    expect(resolveProjectTab('board', MEMBER)).toBe('board')
  })

  it('a tab keeps its own query values and drops the others', () => {
    const q = { overdue: '1', xp: 'out', request: 'r1', layout: 'board', entry: 'e1', keep: 'x' }
    expect(projectTabQuery(q, 'infra')).toEqual({ keep: 'x', tab: 'infra' })
    expect(projectTabQuery(q, 'requests')).toEqual({ keep: 'x', xp: 'out', request: 'r1', layout: 'board', tab: 'requests' })
    expect(projectTabQuery(q, 'knowledge')).toEqual({ keep: 'x', entry: 'e1', tab: 'knowledge' })
    expect(projectTabQuery({ tab: 'board', state: 'done', owner: 'o1' }, 'items')).toEqual({ tab: 'items' })
    expect(projectTabQuery({ tab: 'board', state: 'done', owner: 'o1' }, 'board')).toEqual({ tab: 'board', state: 'done', owner: 'o1' })
    expect(projectTabQuery({ tab: 'status' }, 'items', { overdue: '1' })).toEqual({ tab: 'items', overdue: '1' })
  })

  it.each(['th', 'en'])('every section and tab has a %s name', (l) => {
    const p = JSON.parse(readFileSync(join(portal, `i18n/locales/${l}.json`), 'utf8')).projects
    for (const s of PROJECT_SECTIONS) {
      expect(p.sections[s.key], s.key).toBeTruthy()
      for (const tab of s.tabs) expect(p.tabs[tab], tab).toBeTruthy()
    }
  })

  it('the page has a panel for every tab', () => {
    const page = readFileSync(join(portal, 'app/pages/projects/[id]/index.vue'), 'utf8')
    for (const s of PROJECT_SECTIONS) for (const tab of s.tabs) expect(page).toMatch(new RegExp(`<v-window-item [^>]*value="${tab}"`))
  })
})

/** The tabs on a real router, as the project page uses them. */
async function open(url: string, start: ProjectTabAccess | null) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/projects/:id', component: { render: () => null } }] })
  await router.push(url)
  const access = ref(start)
  let tabs!: ReturnType<typeof useProjectTabs>
  const Page = defineComponent({
    components: { SubNav },
    setup() {
      tabs = useProjectTabs(useRoute(), useRouter(), computed(() => access.value))
      return () => tabs.section.value && h(SubNav, { section: tabs.section.value, tab: tabs.tab.value, to: tabs.tabTo, counts: { repos: 4 } })
    },
  })
  const w = mount(Page, { global: { plugins: [router], components: { NuxtLink: RouterLink }, stubs: { VIcon: true } }, attachTo: document.body })
  await flushPromises()
  return { w, router, access, tabs, query: () => router.currentRoute.value.query }
}
const back = async (router: Awaited<ReturnType<typeof open>>['router']) => {
  router.back()
  await new Promise(r => setTimeout(r))
  await flushPromises()
}

afterEach(() => { document.body.innerHTML = '' })

describe('moving between tabs', () => {
  it('a link to another tab of the open project opens it', async () => {
    const { router, tabs } = await open('/projects/p1?tab=items', PM)
    await router.push('/projects/p1?tab=relations')
    expect(tabs.tab.value).toBe('relations')
    expect(tabs.section.value?.key).toBe('systems')
  })

  it('a section opens its last used sub-tab, and Back returns through the tabs', async () => {
    const { router, tabs } = await open('/projects/p1', PM)
    expect(tabs.tab.value).toBe('status')
    await tabs.openSection('plan')
    expect(tabs.tab.value).toBe('calendar')
    await tabs.openTab('releases')
    await tabs.openSection('knowledge')
    await tabs.openSection('plan')
    expect(tabs.tab.value).toBe('releases')
    const seen: ProjectTab[] = []
    for (let i = 0; i < 4; i++) {
      await back(router)
      seen.push(tabs.tab.value)
    }
    expect(seen).toEqual(['knowledge', 'releases', 'calendar', 'status'])
  })

  it('leaving a tab drops its query values; Back brings them back', async () => {
    const { router, tabs, query } = await open('/projects/p1?tab=requests&xp=out&request=r1', PM)
    await tabs.openTab('items', { overdue: '1' })
    expect(query()).toEqual({ tab: 'items', overdue: '1' })
    await tabs.openSection('systems')
    expect(query()).toEqual({ tab: 'repos' })
    await back(router)
    expect(query()).toEqual({ tab: 'items', overdue: '1' })
  })

  it('waits for the project before turning a link down, so a PM’s direct link to the time report opens', async () => {
    const pm = await open('/projects/p1?tab=time', null)
    expect(pm.query()).toEqual({ tab: 'time' })
    pm.access.value = PM
    await flushPromises()
    expect(pm.tabs.tab.value).toBe('time')

    const member = await open('/projects/p1?tab=time', null)
    member.access.value = MEMBER
    await flushPromises()
    expect(member.tabs.tab.value).toBe('status')
    expect(member.query()).toEqual({ tab: 'status' })
  })

  it('losing access to the open tab (the shared inbox answers 404) opens the overview', async () => {
    const { access, tabs, query } = await open('/projects/p1?tab=requests&request=r1', PM)
    access.value = { ...PM, inbox: false }
    await flushPromises()
    expect(tabs.tab.value).toBe('status')
    expect(query()).toEqual({ tab: 'status' })
  })

  it('the sub-tab row links to each sub-tab and marks the open one', async () => {
    const { w, tabs } = await open('/projects/p1?tab=repos', PM)
    expect(w.findAll('a').map(a => a.attributes('data-testid'))).toEqual(['tab-repos', 'tab-app-urls', 'tab-infra', 'tab-relations'])
    expect(w.find('[data-testid="tab-repos"]').text()).toContain('4')
    await w.find('[data-testid="tab-infra"]').trigger('click')
    await flushPromises()
    expect(tabs.tab.value).toBe('infra')
    expect(w.find('[aria-current="page"]').attributes('data-testid')).toBe('tab-infra')
    await tabs.openSection('settings')
    await flushPromises()
    expect(w.find('nav').classes()).toContain('sub-nav--side')
  })
})
