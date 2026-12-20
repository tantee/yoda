import type { HrMe, Me, MeCounts } from '@yoda/shared'

/** Which `/me/counts` field badges a rail item. */
export type CountKey = 'todo' | 'chat' | 'discussions' | 'answers'
/** `image`: a picture shown instead of the mdi `icon` (the extension's own icon). */
export type NavItem = { key: string; to: string; icon: string; count?: CountKey; image?: string }
/** `key` is the group label's i18n key; null for the requester rail, which has no labels. */
export type NavGroup = { key: string | null; items: NavItem[] }

const item = (key: string, to: string, icon: string, count?: CountKey): NavItem =>
  count ? { key: `nav.${key}`, to, icon, count } : { key: `nav.${key}`, to, icon }

const TODO = item('todo', '/todo', 'mdi-checkbox-marked-circle-outline', 'todo')
const CHAT = item('chat', '/chat', 'mdi-message-text-outline', 'chat')
/** บันทึกงาน (1.66.0): my own timesheet; the team view is a tab inside it. */
const TIMESHEET = item('timesheet', '/timesheet', 'mdi-clock-edit-outline')
/** ปฏิทิน (1.68.0): my meetings and dates. */
const CALENDAR = item('calendar', '/calendar', 'mdi-calendar-month-outline')
const PROJECTS = item('projects', '/projects', 'mdi-folder-outline')
/** ทำเนียบโครงการ (1.104.0): every project's card, search by name, package or API type. */
const PROJECT_DIRECTORY = item('projectDirectory', '/directory', 'mdi-book-open-page-variant-outline')
/** The department's shared space (งานส่วนกลาง, 1.43.0): `/shared` opens it. Its icon is SHARED_SPACE_ICON. */
const SHARED = item('shared', '/shared', 'mdi-folder-account-outline')
/** กล่องคำขอ (request triage phase C, 1.113.0): the requests of every inbox the person reads. */
const INBOX = item('inbox', '/inbox', 'mdi-inbox-arrow-down-outline')
const STATUS = item('status', '/status', 'mdi-chart-box-outline')
const REQUESTS = item('requests', '/requests', 'mdi-clipboard-text-outline')
const ANSWERS = item('answers', '/answers', 'mdi-comment-question-outline', 'answers')
const ASSISTANT = item('assistant', '/chat', 'mdi-message-text-outline')
/** Yoda Tester, the browser extension (install, connect, IT policy), with the extension's icon. */
const TESTER: NavItem = { ...item('tester', '/tester', 'mdi-puzzle-outline'), image: '/tester-icon.png' }

/** บุคลากร (staff directory, phase 1): my record, my team, and the directory for HR readers. */
const MY_RECORD = item('staff.me', '/staff/me', 'mdi-card-account-details-outline')
const MY_TEAM = item('staff.team', '/staff/team', 'mdi-account-supervisor-outline')
const DIRECTORY = item('staff.directory', '/admin/people', 'mdi-badge-account-horizontal-outline')
/** Phase 2 (1.74.0): the skill registry, the catalogue and cycles, for everyone in the directory. */
const SKILLS = item('staff.skills', '/staff/skills', 'mdi-lightbulb-group-outline')
const CATALOGUE = item('staff.catalogue', '/staff/catalogue', 'mdi-bookshelf')
const CYCLES = item('staff.cycles', '/staff/cycles', 'mdi-timeline-clock-outline')
/** Phase 3 (1.75.0): my expectation, IDP and certification; every team plan for HR readers (supervisors plan in ทีมของฉัน). */
const MY_COMPETENCY = item('staff.competency', '/staff/competency', 'mdi-school-outline')
const PLANS = item('staff.plans', '/staff/plans', 'mdi-clipboard-check-multiple-outline')
/** Phase 4 (1.76.0): my portfolio and evidence; my team's (supervisors) or everyone's (HR readers), read-only. */
const MY_PORTFOLIO = item('staff.portfolio', '/staff/portfolio', 'mdi-folder-account-outline')
const PORTFOLIOS = item('staff.portfolios', '/staff/portfolios', 'mdi-folder-multiple-outline')
/** Phase 5 (1.77.0): review queues, exams (HR admins and the committee), results and reports. */
const REVIEWS = item('staff.reviews', '/staff/reviews', 'mdi-clipboard-text-search-outline')
const EXAMS = item('staff.exams', '/staff/exams', 'mdi-clipboard-edit-outline')
const RESULTS = item('staff.results', '/staff/results', 'mdi-certificate-outline')
const REPORTS = item('staff.reports', '/staff/reports', 'mdi-chart-bar')

/**
 * What the menu needs from `GET /hr/me`: null while unknown, for requesters, or with the module off (the default).
 * `reader`: holds hr_admin or hr_viewer; `hrAdmin`: holds hr_admin.
 */
export type HrNav = { isSupervisor: boolean; reader: boolean; hrAdmin: boolean; enrolled: boolean; committee?: boolean } | null

export function hrNavOf(hr: HrMe | null | undefined): HrNav {
  if (!hr?.module) return null
  return {
    isSupervisor: hr.isSupervisor,
    reader: hr.grants.includes('hr_admin') || hr.grants.includes('hr_viewer'),
    hrAdmin: hr.grants.includes('hr_admin'),
    enrolled: hr.enrolled,
    committee: (hr.committeeGroups ?? []).length > 0,
  }
}

/** The side rail (proposal §5.1, §5.2). */
export function navGroupsFor(me: Me, hr: HrNav = null): NavGroup[] {
  if (!me.isStaff) return [{ key: null, items: [REQUESTS, ANSWERS, ASSISTANT] }]
  const groups: NavGroup[] = [
    { key: 'nav.group.mine', items: [TODO, CHAT, CALENDAR, TIMESHEET] },
    {
      key: 'nav.group.projects',
      items: [SHARED, INBOX, PROJECTS, PROJECT_DIRECTORY, STATUS, item('workflows', '/workflows', 'mdi-sitemap-outline'), item('infra', '/infra', 'mdi-server-outline'), item('runners', '/runners', 'mdi-server-network-outline'), item('runnerQueue', '/runner-queue', 'mdi-tray-full'), TESTER],
    },
    {
      key: 'nav.group.meetings',
      items: [
        item('discussions', '/discussions', 'mdi-forum-outline', 'discussions'),
        item('agendas', '/agendas', 'mdi-calendar-text-outline'),
      ],
    },
  ]
  if (hr) {
    const items = [MY_RECORD]
    if (hr.enrolled) items.push(MY_COMPETENCY, MY_PORTFOLIO)
    if (hr.isSupervisor) items.push(MY_TEAM)
    if (hr.enrolled || hr.reader) items.push(SKILLS, CATALOGUE, CYCLES)
    if (hr.reader) items.push(PLANS)
    if (hr.isSupervisor || hr.reader) items.push(PORTFOLIOS)
    if (hr.isSupervisor || hr.reader || hr.committee) items.push(REVIEWS)
    if (hr.hrAdmin || hr.committee) items.push(EXAMS)
    if (hr.reader) items.push(RESULTS)
    if (hr.isSupervisor || hr.reader || hr.committee) items.push(REPORTS)
    // A Yoda administrator reaches the directory from ระบบ → บุคลากร.
    if (hr.reader && !me.isAdmin) items.push(DIRECTORY)
    groups.push({ key: 'nav.group.staff', items })
  }
  if (me.isAdmin) {
    groups.push({
      key: 'nav.group.system',
      items: [
        item('admin.people', '/admin/people', 'mdi-account-group-outline'),
        item('admin.ai', '/admin/ai', 'mdi-cash-multiple'),
        // One item for every system setting (D5); GitLab and the notification channels are its categories.
        item('admin.settings', '/admin/settings', 'mdi-cog-outline'),
        // Yoda Tester grants: everyone's connected browsers.
        item('admin.browsers', '/admin/browsers', 'mdi-monitor-cellphone'),
        // 1.83.0: the agent baseline every runner's Claude agent gets.
        item('admin.agentBaseline', '/admin/agent-baseline', 'mdi-robot-happy-outline'),
        // Request triage phase B (1.111.0): the department's request labels and the duplicate thresholds.
        item('admin.requestTriage', '/admin/request-triage', 'mdi-tag-multiple-outline'),
      ],
    })
  }
  return groups
}

export function navItemsFor(me: Me, hr: HrNav = null): NavItem[] {
  return navGroupsFor(me, hr).flatMap(g => g.items)
}

/** Mobile bottom navigation (proposal §4.3): the daily pages. */
export function bottomNavFor(me: Me): NavItem[] {
  if (!me.isStaff) return [REQUESTS, ANSWERS, ASSISTANT]
  return [TODO, CHAT, PROJECTS, STATUS]
}

export function isNavActive(to: string, path: string): boolean {
  return path === to || path.startsWith(to + '/')
}

/** The rail item the path belongs to (longest match), or null (e.g. a work item, reached from a project). */
export function activeNavItem(items: NavItem[], path: string): NavItem | null {
  let best: NavItem | null = null
  for (const i of items) if (isNavActive(i.to, path) && (!best || i.to.length > best.to.length)) best = i
  return best
}

/** A badge text: nothing for 0, capped at `cap`+ (rail 99+, bell 9+). */
export function capCount(n: number, cap = 99): string | null {
  if (!n || n < 0) return null
  return n > cap ? `${cap}+` : String(n)
}

export function navCount(i: NavItem, counts: MeCounts | null): string | null {
  if (!i.count || !counts || !(i.count in counts)) return null
  return capCount((counts as Record<string, number>)[i.count] ?? 0)
}

const STAFF_PREFIXES = ['/todo', '/inbox', '/discussions', '/agendas', '/status', '/shared', '/projects', '/work-items', '/workflows', '/runners', '/runner-queue', '/directory', '/admin', '/tester', '/help', '/timesheet', '/calendar', '/staff']

export function isStaffPath(path: string): boolean {
  // A single task page (/todo/<id>) is also reached by requesters, from notifications and "answers".
  if (/^\/todo\/[^/]+\/?$/.test(path)) return false
  return STAFF_PREFIXES.some(p => path === p || path.startsWith(p + '/'))
}

/** The admin page an HR reader who is not a Yoda administrator may open: บุคลากร, as the staff directory. */
export const HR_DIRECTORY_PATH = '/admin/people'

/** Why `me` may not open `path` ('staff' pages, 'admin' pages), or null. The server enforces it either way. */
export function forbiddenFor(me: Me, path: string, hr: HrNav = null): 'staff' | 'admin' | null {
  if (!me.isStaff && isStaffPath(path)) return 'staff'
  if (hr?.reader && (path === HR_DIRECTORY_PATH || path === HR_DIRECTORY_PATH + '/')) return null
  if ((path === '/admin' || path.startsWith('/admin/')) && !me.isAdmin) return 'admin'
  return null
}

export function homeFor(me: Me): string {
  return me.isStaff ? '/todo' : '/requests'
}

/** The user menu's role line, as i18n keys joined with " · ". */
export function roleLineKeys(me: Me): string[] {
  if (!me.isStaff) return ['shell.role.requester']
  return me.isAdmin ? ['shell.role.staff', 'shell.role.admin'] : ['shell.role.staff']
}

// Thai leading vowels (เ แ โ ใ ไ) come before the consonant they are spoken after.
const LEADING_VOWEL = /^[เ-ไ]/

/** Avatar initials: the first letter of the first two words (Thai: the first consonant). */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean).slice(0, 2)
  const letters = words.map(w => [...w.replace(LEADING_VOWEL, '')][0] ?? '').join('').toUpperCase()
  return letters || '?'
}

/** The bottom bar uses short labels where the rail's are long. */
export function bottomLabelKey(i: NavItem): string {
  return i.key === 'nav.status' ? 'nav.short.status' : i.key === 'nav.assistant' ? 'nav.short.assistant' : i.key
}

/** The id in a work item deep link (`/work-items/<id>`, not its sub-pages), else null. */
export function workItemIdOf(path: string): string | null {
  return /^\/work-items\/([^/]+)\/?$/.exec(path)?.[1] ?? null
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** The route params that are always record ids (uuids) on the portal's detail pages. */
const ID_PARAMS = ['id', 'entryId'] as const

/** Whether a detail route carries an id that cannot be one (1.62): its page shows "not found". */
export function malformedIdParam(params: Record<string, string | string[] | undefined>): boolean {
  return ID_PARAMS.some((k) => {
    const v = params[k]
    return v !== undefined && (typeof v !== 'string' || !UUID.test(v))
  })
}
