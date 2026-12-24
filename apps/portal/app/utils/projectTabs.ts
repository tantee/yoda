/**
 * The project page's tabs (docs/design/project-tabs-consolidation.md): seven sections, most with sub-tabs. `?tab=`
 * names the sub-tab, never the section, and keeps the values from when each was a tab of its own, so notifications,
 * calendar entries and bookmarks stay valid. (`overview` is the members list, not the section called Overview.)
 */
export const PROJECT_SECTIONS = [
  { key: 'overview', tabs: ['status'] },
  { key: 'work', tabs: ['board', 'items'] },
  { key: 'requests', tabs: ['requests'] },
  { key: 'plan', tabs: ['calendar', 'streams', 'releases', 'time'] },
  { key: 'knowledge', tabs: ['knowledge'] },
  { key: 'systems', tabs: ['repos', 'appUrls', 'infra', 'relations'] },
  { key: 'settings', tabs: ['overview', 'general', 'ai', 'bot', 'baseline'] },
] as const

export type ProjectSectionKey = (typeof PROJECT_SECTIONS)[number]['key']
export type ProjectTab = (typeof PROJECT_SECTIONS)[number]['tabs'][number]
export type ProjectSection = { key: ProjectSectionKey; tabs: ProjectTab[] }
export const DEFAULT_PROJECT_TAB: ProjectTab = 'status'

/** `shared`: the department's shared space; `inbox`: the person reads its request inbox. */
export type ProjectTabAccess = { canManage: boolean; shared: boolean; inbox: boolean }

export function projectTabVisible(tab: ProjectTab, access: ProjectTabAccess): boolean {
  switch (tab) {
    case 'requests':
      return access.inbox
    case 'calendar':
    case 'streams':
    case 'releases':
    case 'relations':
      return !access.shared
    case 'time':
    case 'baseline':
      return access.canManage
    default:
      return true
  }
}

/** The sections the person sees, each with the sub-tabs they may open; a section with none is left out. */
export function projectSections(access: ProjectTabAccess): ProjectSection[] {
  return PROJECT_SECTIONS
    .map(s => ({ key: s.key, tabs: (s.tabs as readonly ProjectTab[]).filter(tab => projectTabVisible(tab, access)) }))
    .filter(s => s.tabs.length)
}

export const sectionOfTab = (tab: ProjectTab): ProjectSectionKey =>
  PROJECT_SECTIONS.find(s => (s.tabs as readonly ProjectTab[]).includes(tab))!.key

/** The tab a `?tab=` value opens: itself when the person may open it, else the default (never an empty page). */
export function resolveProjectTab(value: unknown, access: ProjectTabAccess): ProjectTab {
  return projectSections(access).flatMap(s => s.tabs).find(tab => tab === value) ?? DEFAULT_PROJECT_TAB
}

/** The query values that belong to one tab; every other tab's address goes without them. */
const TAB_QUERY: Partial<Record<ProjectTab, readonly string[]>> = {
  board: ['state', 'owner'],
  items: ['overdue'],
  requests: ['xp', 'request', 'layout'],
  knowledge: ['entry'],
}

/** The query for a tab: `extra` set, and what belongs to other tabs dropped. */
export function projectTabQuery<V>(query: Record<string, V>, tab: ProjectTab, extra: Record<string, string> = {}): Record<string, V | string> {
  const foreign = new Set(Object.entries(TAB_QUERY).flatMap(([owner, keys]) => (owner === tab ? [] : keys)))
  return { ...Object.fromEntries(Object.entries(query).filter(([k]) => !foreign.has(k))), tab, ...extra }
}

/** The label's i18n key: a sub-tab's name. */
export const projectTabLabel = (tab: ProjectTab) => `projects.tabs.${tab}`
/** A section with one sub-tab has no sub-tab row and carries that sub-tab's name and test id. */
export const projectSectionLabel = (s: ProjectSection) => (s.tabs.length === 1 ? projectTabLabel(s.tabs[0]!) : `projects.sections.${s.key}`)
export const projectTabTestId = (tab: ProjectTab) => `tab-${tab === 'appUrls' ? 'app-urls' : tab}`
export const projectSectionTestId = (s: ProjectSection) => (s.tabs.length === 1 ? projectTabTestId(s.tabs[0]!) : `section-${s.key}`)
