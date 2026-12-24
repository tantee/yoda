import { computed, reactive, watch, type Ref } from 'vue'
import type { LocationQuery, LocationQueryRaw } from 'vue-router'
import { projectSections, projectTabQuery, resolveProjectTab, sectionOfTab, type ProjectSectionKey, type ProjectTab, type ProjectTabAccess } from '~/utils/projectTabs'

/** What this needs of the router (Nuxt's and vue-router's types differ). */
type QueryRouter = Record<'push' | 'replace', (to: { query: LocationQueryRaw }) => Promise<unknown>>

/**
 * The project page's open tab. The address is the only state: a link to another tab, Back and a click all go through
 * `?tab=`. `access` is null until the project is loaded; only then is a tab the person may not open replaced.
 */
export function useProjectTabs(route: { query: LocationQuery }, router: QueryRouter, access: Ref<ProjectTabAccess | null>) {
  const sections = computed(() => (access.value ? projectSections(access.value) : []))
  const tab = computed(() => resolveProjectTab(route.query.tab, access.value ?? { canManage: true, shared: false, inbox: true }))
  const section = computed(() => sections.value.find(s => s.key === sectionOfTab(tab.value)) ?? null)

  /** The sub-tab last open in each section, for as long as the page is. */
  const last = reactive<Partial<Record<ProjectSectionKey, ProjectTab>>>({})
  watch([() => route.query.tab, tab, access], ([asked, open]) => {
    if (!access.value) return
    last[sectionOfTab(open)] = open
    if (asked !== undefined && asked !== open) void router.replace({ query: projectTabQuery(route.query, open) })
  }, { immediate: true })

  const tabTo = (to: ProjectTab, extra: Record<string, string> = {}) => ({ query: projectTabQuery(route.query, to, extra) })
  /** Opens a tab as a new history entry, so Back returns to the one before. */
  const openTab = (to: ProjectTab, extra: Record<string, string> = {}) => router.push(tabTo(to, extra))
  function openSection(key: unknown) {
    const s = sections.value.find(x => x.key === key)
    if (!s || s.key === section.value?.key) return
    const before = last[s.key]
    return openTab(before && s.tabs.includes(before) ? before : s.tabs[0]!)
  }
  return { tab, sections, section, tabTo, openTab, openSection }
}
