import { ProjectDetail, type BoardColumn, type Bulletin, type BulletinList, type ProjectStatus } from '@yoda/shared'
import { me } from '../project-bots/data'
import { items, mockApi as inboxApi, templates } from '../request-inbox/data'

/** Sample data for /_mockups/project-tabs/...: the inbox and work items are the request inbox mockup's. */
export { me }

const uuid = (n: number) => `6a1b2c3d-0000-4000-8000-${String(n).padStart(12, '0')}`
/** The three views are three projects: seen by its PM, by a member, and the shared space seen by a member. */
export const IDS = { pm: uuid(1), member: uuid(2), shared: uuid(3) }

export const projectName = (id: string) => (id === IDS.shared ? 'งานส่วนกลาง' : 'ระบบรายงานผลแล็บ')

const project = (id: string) =>
  ProjectDetail.parse({
    id, name: projectName(id), description: '', kind: id === IDS.shared ? 'shared' : 'project', autonomy: 'propose', noAi: false,
    aiBudgetUsd: 50, status: 'active', createdAt: '2026-11-24T02:00:00.000Z',
    members: [
      { personId: me.id, displayName: me.displayName, roles: [id === IDS.pm ? 'PM' : 'DEV'], openTasks: 3 },
      { personId: uuid(12), displayName: 'ประยุทธ์ ศรีสุข', roles: id === IDS.pm ? ['DEV'] : ['PM'], openTasks: 5 },
      { personId: uuid(13), displayName: 'สมหญิง ใจดี', roles: ['BA', 'QC'], openTasks: 2 },
    ],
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
export async function mockApi(path: string, opts: { method?: string; query?: { filter?: string } } = {}): Promise<unknown> {
  const [, id, rest] = path.split('?')[0]!.match(/^\/projects\/([^/]+)(\/.*)?$/) ?? []
  if (rest?.startsWith('/bulletins')) return bulletins(rest, opts.query?.filter === 'unacked')
  if (id && (opts.method ?? 'GET').toUpperCase() === 'GET') {
    if (!rest) return project(id)
    if (rest === '/status') return status(id)
    if (rest === '/work-items') return structuredClone(items)
    if (rest === '/requests' && id === IDS.shared) throw Object.assign(new Error('not found'), { statusCode: 404, data: { error: 'not_found' } })
    if (/^\/(repos|app-urls|streams|releases|release-trains)$/.test(rest)) return []
    if (rest === '/test-environment') return { environment: null }
  }
  if (path.startsWith('/workflow-templates')) return structuredClone(templates)
  if (/^\/(people|calendar)/.test(path)) return []
  if (path === '/org-units') return { units: [], mine: null, state: 'ready', canAdd: false, hrAdmins: [] }
  return inboxApi(path, opts)
}
