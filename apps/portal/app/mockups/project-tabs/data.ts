import { ProjectDetail, type BoardColumn, type ClosedBoardItem, type ClosedBoardPage, type Bulletin, type BulletinList, type ProjectStatus, type Repo } from '@yoda/shared'
import { me } from '../project-bots/data'
import { items, mockApi as inboxApi, templates } from '../request-inbox/data'

/** Sample data for /_mockups/project-tabs/...: the inbox and work items are the request inbox mockup's. */
export { me }

const uuid = (n: number) => `6a1b2c3d-0000-4000-8000-${String(n).padStart(12, '0')}`
/** The three views are three projects: seen by its PM, by a member, and the shared space seen by a member. */
export const IDS = { pm: uuid(1), member: uuid(2), shared: uuid(3) }

export const projectName = (id: string) => (id === IDS.shared ? 'งานส่วนกลาง' : 'ระบบรายงานผลแล็บ')

/** What the settings saved in this visit, so a switch stays where it was put. */
const saved: Record<string, Record<string, unknown>> = {}
const repos = (id: string): Repo[] => (id === IDS.shared ? [] : ['lab/report-api', 'lab/report-web']).map((path, n) => ({
  id: uuid(301 + n), projectId: id, externalId: 301 + n, gitlabProjectId: 301 + n, pathWithNamespace: path, webUrl: `https://gitlab.example.org/${path}`,
  defaultBranch: 'main', connection: { id: uuid(300), slug: 'gitlab', name: 'GitLab', type: 'gitlab' }, createdAt: '2026-11-24T02:00:00.000Z',
}) as unknown as Repo)

const project = (id: string) =>
  ProjectDetail.parse({
    id, name: projectName(id), description: '', kind: id === IDS.shared ? 'shared' : 'project', autonomy: 'propose', noAi: false,
    aiBudgetUsd: 50, status: 'active', createdAt: '2026-11-24T02:00:00.000Z',
    members: [
      { personId: me.id, displayName: me.displayName, roles: [id === IDS.pm ? 'PM' : 'DEV'], openTasks: 3 },
      { personId: uuid(12), displayName: 'ประยุทธ์ ศรีสุข', roles: id === IDS.pm ? ['DEV'] : ['PM'], openTasks: 5 },
      { personId: uuid(13), displayName: 'สมหญิง ใจดี', roles: ['BA', 'QC'], openTasks: 2 },
    ],
    ...saved[id],
  })

const card = (n: number, title: string, o: Partial<BoardColumn['items'][number]> = {}): BoardColumn['items'][number] =>
  ({ id: uuid(n), title, priority: 'normal', targetDate: null, overdue: false, ownerId: me.id, ownerName: me.displayName, stuckDays: null, waiting: [], ...o })
const other = { ownerId: uuid(12), ownerName: 'ประยุทธ์ ศรีสุข' }
const board: BoardColumn[] = [
  { stepKey: 'intake', stepName: { th: 'รับเรื่อง', en: 'Intake' }, items: [card(101, 'เพิ่มรายงานสรุปผลแล็บรายวัน', { waiting: ['assign'] })] },
  { stepKey: 'dev', stepName: { th: 'พัฒนา', en: 'Develop' }, items: [
    card(102, 'ปรับปรุงหน้ารายงานผลแล็บ (เฟส 2)', { priority: 'high', overdue: true, targetDate: '2026-12-20', stuckDays: 6 }),
    card(103, 'ส่งออกผลแล็บเป็น PDF', other),
  ] },
  { stepKey: 'added-data-check', stepName: { th: 'ตรวจผลกระทบต่อข้อมูล', en: 'Data impact check' }, items: [card(104, 'ย้ายรหัสหอผู้ป่วย', { ...other, waiting: ['pm'] })] },
  { stepKey: 'uat', stepName: { th: 'ผู้ขอทดสอบ', en: 'UAT' }, items: [] },
]

const TITLES = ['แก้ช่องค้นหาผู้ป่วยไม่ขึ้นผล', 'เพิ่มปุ่มพิมพ์ใบรายงานผล', 'ปรับสิทธิ์ดูผลแล็บของหอผู้ป่วยใน', 'รายงานจำนวนสิ่งส่งตรวจรายเดือนแยกตามหน่วยงานที่ส่งและชนิดสิ่งส่งตรวจ', 'แก้วันที่รับสิ่งส่งตรวจผิด']
const closed = (state: 'done' | 'cancelled', count: number): ClosedBoardItem[] =>
  Array.from({ length: count }, (_, i) => ({
    id: uuid((state === 'done' ? 1000 : 2000) + i), title: `${TITLES[i % TITLES.length]} (${count - i})`, priority: 'normal', state,
    ...(i % 3 === 1 ? other : i % 7 === 3 ? { ownerId: uuid(13), ownerName: 'สมหญิง ใจดี' } : { ownerId: me.id, ownerName: me.displayName }),
    closedAt: new Date(Date.parse('2026-12-23T08:00:00Z') - i * 2.6 * 86_400_000).toISOString(),
  }))
const CLOSED = { done: closed('done', 134), cancelled: closed('cancelled', 6) }
function closedPage(q: { state?: 'done' | 'cancelled'; owner?: string; after?: string; limit?: number }): ClosedBoardPage {
  const all = CLOSED[q.state ?? 'done']
  const rows = all.filter(i => !q.owner || i.ownerId === q.owner)
  const from = q.after ? rows.findIndex(i => i.id === q.after) + 1 : 0
  const page = rows.slice(from, from + (q.limit ?? 20))
  return {
    items: page, total: rows.length, next: from + page.length < rows.length ? page.at(-1)!.id : null,
    owners: [...new Map(all.map(i => [i.ownerId, { id: i.ownerId, name: i.ownerName }])).values()],
  }
}

const post = (projectId: string, n: number, title: string, o: Partial<Bulletin> = {}): Bulletin => ({
  id: uuid(n), projectId, author: { id: uuid(12), name: other.ownerName }, title, body: 'ปิดระบบ **คืนนี้ 22:00–23:00** เพื่ออัปเกรดฐานข้อมูล', pinned: false,
  createdAt: '2026-12-24T01:00:00.000Z', editedAt: null, ackedAt: null, needsAck: true, ackedCount: 1, audienceCount: 2,
  canEdit: false, canDelete: false, canPin: false, canSeePending: false, ...o,
})
const posts = [post(IDS.pm, 201, 'ปิดระบบคืนนี้', { pinned: true }), post(IDS.pm, 202, 'ทีมหยุดปีใหม่ 31 ธ.ค.')]
function bulletins(rest: string, unackedOnly: boolean): BulletinList | undefined {
  if (rest.endsWith('/ack')) Object.assign(posts.find(p => rest.includes(p.id))!, { needsAck: false, ackedAt: '2026-12-24T02:00:00.000Z', ackedCount: 2 })
  const unacked = posts.filter(p => p.needsAck)
  const items = structuredClone(unackedOnly ? unacked : posts)
  return { items, matching: items.length, total: posts.length, unacked: unacked.length, canPost: true, canPin: false }
}

const status = (id: string): ProjectStatus => ({
  projectId: id, name: projectName(id), kind: 'project', health: 'at_risk', reasons: [], activeItems: items.length, overdueItems: 1,
  openDiscussions: 0, countsByStep: {}, stepNames: {}, aiSpendUsd: 12.4, aiBudgetUsd: 50, board, people: [], recentEvents: [],
  discussions: [], repos: [], weeklySummary: null, weeklyInProgress: null, currentWeek: '2026-W52', aiConfigured: true,
})

/** The mock API: the project's own reads, else the request inbox mockup's. */
export async function mockApi(path: string, opts: { method?: string; body?: unknown; query?: { filter?: string } & Parameters<typeof closedPage>[0] } = {}): Promise<unknown> {
  const [, id, rest] = path.split('?')[0]!.match(/^\/projects\/([^/]+)(\/.*)?$/) ?? []
  if (rest?.startsWith('/bulletins')) return bulletins(rest, opts.query?.filter === 'unacked')
  const method = (opts.method ?? 'GET').toUpperCase()
  if (id && !rest && method === 'PATCH') return Object.assign((saved[id] ??= {}), opts.body) && project(id)
  if (id && rest === '/archive') return Object.assign((saved[id] ??= {}), { status: 'archived' }) && project(id)
  if (id && rest === '/restore') return Object.assign((saved[id] ??= {}), { status: 'active' }) && project(id)
  if (id && method === 'GET') {
    if (rest === '/repos') return repos(id)
    if (!rest) return project(id)
    if (rest === '/status') return status(id)
    if (rest === '/board/closed') return closedPage(opts.query ?? {})
    if (rest === '/work-items') return structuredClone(items)
    if (rest === '/requests' && id === IDS.shared) throw Object.assign(new Error('not found'), { statusCode: 404, data: { error: 'not_found' } })
    if (/^\/(app-urls|streams|releases|release-trains)$/.test(rest)) return []
    if (rest === '/test-environment') return { environment: null }
  }
  if (path.startsWith('/workflow-templates')) return structuredClone(templates)
  if (/^\/(people|calendar)/.test(path)) return []
  if (path === '/org-units') return { units: [], mine: null, state: 'ready', canAdd: false, hrAdmins: [] }
  return inboxApi(path, opts)
}
