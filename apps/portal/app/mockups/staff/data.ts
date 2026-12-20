import type { HrAuditEntry, HrGrant, HrMe, Me, MyHrAuditEntry, OrgUnit, Person, ReportingLine, StaffDetail, StaffImportResult, StaffProfile, TeamMember, UnlinkedPerson } from '@yoda/shared'

/**
 * Sample data for the staff directory screenshots (/_mockups/staff/<view>): invented people and units only.
 * The page answers the portal's API calls itself (utils/devMockApi).
 */

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const unit = (n: number, code: string, nameTh: string, nameEn: string, parentId: string | null = null): OrgUnit => ({ id: id(900 + n), parentId, code, nameTh, nameEn, activeTo: null })
export const UNITS: OrgUnit[] = [
  unit(1, 'IT', 'ฝ่ายเทคโนโลยีสารสนเทศ', 'Information Technology'),
  unit(2, 'IT-DEV', 'งานพัฒนาระบบ', 'Software Development', id(901)),
  unit(3, 'IT-INFRA', 'งานโครงสร้างพื้นฐาน', 'Infrastructure', id(901)),
  unit(4, 'IT-SUP', 'งานบริการผู้ใช้', 'User Support', id(901)),
  { ...unit(5, 'IT-OLD', 'งานระบบเดิม', 'Legacy Systems', id(901)), activeTo: '2026-09-30' },
]
const U = Object.fromEntries(UNITS.map(u => [u.code, u]))

type Row = [n: number, name: string, username: string | null, emp: string, position: string, unitCode: string, sup: number | null, since: string | null, grants?: StaffProfile['grants']]
const ROWS: Row[] = [
  [1, 'กมล วิชาการ', 'kamol', '000412', 'หัวหน้าฝ่ายเทคโนโลยีสารสนเทศ', 'IT', null, null],
  [2, 'สมหญิง ใจดี', 'somying', '000587', 'นักวิชาการคอมพิวเตอร์ชำนาญการ', 'IT-DEV', 3, '2025-10-01'],
  [3, 'ธนา บริการ', 'thana', '000355', 'หัวหน้างานพัฒนาระบบ', 'IT-DEV', 1, '2024-01-15'],
  [4, 'ปรียา บุคคล', 'preeya', '000233', 'เจ้าหน้าที่บริหารงานทั่วไป', 'IT', 1, '2023-06-01', ['hr_admin']],
  [5, 'นภา ข้อมูล', 'napa', '000611', 'นักวิเคราะห์ระบบ', 'IT-DEV', 3, '2026-02-01', ['hr_viewer']],
  [6, 'วรา ระบบดี', 'wara', '000802', 'หัวหน้างานโครงสร้างพื้นฐาน', 'IT-INFRA', 1, '2025-04-01'],
  [7, 'ปกรณ์ เครือข่าย', null, '000701', 'เจ้าพนักงานเครื่องคอมพิวเตอร์', 'IT-INFRA', 6, '2026-11-01'],
  [8, 'อรุณ ช่วยเหลือ', 'arun', '000655', 'นักวิชาการคอมพิวเตอร์', 'IT-SUP', 1, '2025-08-15'],
]
const ref = (n: number) => {
  const r = ROWS.find(x => x[0] === n)!
  return { staffId: id(r[0]), personId: r[2] ? id(100 + r[0]) : null, name: r[1], employeeId: r[3] }
}
export const PROFILES: StaffProfile[] = ROWS.map(([n, name, username, emp, position, code, sup, since, grants]) => ({
  id: id(n), personId: username ? id(100 + n) : null, name, username, employeeId: emp, position, unit: U[code] ?? null,
  employment: 'active', leftOn: null, source: n === 7 ? 'import' : 'manual', linkSource: username ? (n === 8 ? 'claim' : 'hr') : null, pendingLink: null, supervisor: sup ? ref(sup) : null, supervisorSince: since, grants: grants ?? [], version: 3,
}))
PROFILES.push({ ...PROFILES[7]!, id: id(9), personId: null, name: 'สุดา เกษียณ', username: null, employeeId: '000118', position: 'นักวิชาการคอมพิวเตอร์ชำนาญการพิเศษ', employment: 'left', leftOn: '2026-09-30', supervisor: null, supervisorSince: null })

function linesOf(p: StaffProfile): ReportingLine[] {
  if (p.id !== id(2)) return p.supervisor ? [{ id: id(500 + Number(p.id.slice(-3))), staff: ref(Number(p.id.slice(-3))), supervisor: p.supervisor, validFrom: p.supervisorSince!, validTo: null, revokedAt: null, reason: '', current: true }] : []
  return [
    { id: id(601), staff: ref(2), supervisor: ref(3), validFrom: '2025-10-01', validTo: null, revokedAt: null, reason: 'ย้ายเข้างานพัฒนาระบบ', current: true },
    { id: id(602), staff: ref(2), supervisor: ref(8), validFrom: '2025-09-01', validTo: '2025-09-30', revokedAt: '2025-09-02T03:10:00Z', reason: 'บันทึกผิดคน', current: false },
    { id: id(603), staff: ref(2), supervisor: ref(1), validFrom: '2023-05-01', validTo: '2025-09-30', revokedAt: null, reason: '', current: false },
  ]
}
export const detail = (sid: string): StaffDetail | undefined => {
  const p = PROFILES.find(x => x.id === sid)
  return p && { ...p, lines: linesOf(p) }
}

export const GRANTS: HrGrant[] = [
  { id: id(701), personId: id(104), personName: 'ปรียา บุคคล', grant: 'hr_admin', scope: null, grantedBy: 'กมล วิชาการ', grantedAt: '2026-12-11T02:15:00Z' },
  { id: id(702), personId: id(105), personName: 'นภา ข้อมูล', grant: 'hr_viewer', scope: null, grantedBy: 'ปรียา บุคคล', grantedAt: '2026-12-11T02:40:00Z' },
]
export const UNLINKED: UnlinkedPerson[] = [
  { personId: id(120), name: 'ศิริพร มาใหม่', username: 'siriporn', lastSeenAt: '2026-12-11T01:05:00Z' },
  { personId: id(121), name: 'ชัยวัฒน์ ทดลองงาน', username: 'chaiwat', lastSeenAt: '2026-12-10T08:30:00Z' },
]
const at = (h: number) => new Date(Date.UTC(2026, 11, 11, h, 5)).toISOString()
export const AUDIT: HrAuditEntry[] = [
  { id: id(801), actorName: 'นภา ข้อมูล', subjectName: 'สมหญิง ใจดี', subjectCount: 1, action: 'view', objectKind: 'staff', reason: '', before: null, after: null, createdAt: at(7) },
  { id: id(802), actorName: 'นภา ข้อมูล', subjectName: null, subjectCount: 9, action: 'view_list', objectKind: 'staff', reason: '', before: null, after: { count: 9 }, createdAt: at(6) },
  { id: id(803), actorName: 'ปรียา บุคคล', subjectName: 'สมหญิง ใจดี', subjectCount: 1, action: 'update', objectKind: 'staff', reason: 'เลื่อนตำแหน่ง', before: { position: 'นักวิชาการคอมพิวเตอร์' }, after: { position: 'นักวิชาการคอมพิวเตอร์ชำนาญการ' }, createdAt: at(5) },
  { id: id(804), actorName: 'ปรียา บุคคล', subjectName: null, subjectCount: 0, action: 'import', objectKind: 'file', reason: 'csv import', before: null, after: { counts: { create: 6, update: 2 } }, createdAt: at(4) },
  { id: id(805), actorName: null, subjectName: 'อรุณ ช่วยเหลือ', subjectCount: 1, action: 'link', objectKind: 'staff', reason: 'employee_id claim', before: null, after: { username: 'arun' }, createdAt: at(3) },
  { id: id(806), actorName: 'กมล วิชาการ', subjectName: 'ปรียา บุคคล', subjectCount: 1, action: 'grant', objectKind: 'grant', reason: 'ผู้ดูแลทะเบียนของฝ่าย', before: null, after: { grant: 'hr_admin' }, createdAt: at(2) },
  { id: id(807), actorName: 'กมล วิชาการ', subjectName: null, subjectCount: 0, action: 'module', objectKind: 'module', reason: '', before: { enabled: false }, after: { enabled: true }, createdAt: at(2) },
]
export const MY_AUDIT: MyHrAuditEntry[] = [
  { id: id(811), actorName: 'นภา ข้อมูล', action: 'view', createdAt: at(7) },
  { id: id(812), actorName: 'ธนา บริการ', action: 'export', createdAt: at(6) },
  { id: id(813), actorName: 'ปรียา บุคคล', action: 'update', createdAt: at(5) },
  { id: id(814), actorName: 'ปรียา บุคคล', action: 'line_add', createdAt: '2025-09-30T03:00:00Z' },
]
export const TEAM: TeamMember[] = PROFILES.filter(p => p.supervisor?.staffId === id(3)).map(p => ({ staffId: p.id, personId: p.personId, name: p.name, employeeId: p.employeeId, position: p.position, unit: p.unit?.nameTh ?? null, since: p.supervisorSince! }))

export const IMPORT_RESULT: StaffImportResult = {
  dryRun: true, applied: false, fileError: null, newUnits: ['IT-SEC'],
  counts: { create: 2, update: 3, unchanged: 4, error: 1, newUnits: 1 },
  rows: [
    { line: 3, employeeId: '000590', outcome: 'create', changes: [{ field: 'unit', before: null, after: 'IT-SEC' }, { field: 'supervisor', before: null, after: '000412 (2026-12-15)' }], errors: [] },
    { line: 4, employeeId: '000591', outcome: 'create', changes: [{ field: 'unit', before: null, after: 'IT-SEC' }], errors: [] },
    { line: 5, employeeId: '000587', outcome: 'update', changes: [{ field: 'position', before: 'นักวิชาการคอมพิวเตอร์', after: 'นักวิชาการคอมพิวเตอร์ชำนาญการ' }], errors: [] },
    { line: 6, employeeId: '000701', outcome: 'update', changes: [{ field: 'username', before: null, after: 'pakorn' }], errors: [] },
    { line: 8, employeeId: '000655', outcome: 'update', changes: [{ field: 'supervisor', before: '000412', after: '000802 (2026-12-15)' }], errors: [] },
    { line: 11, employeeId: '00045', outcome: 'error', changes: [], errors: [{ code: 'unknown_supervisor', value: '009999' }] },
  ],
}

export type View = 'directory' | 'unlinked' | 'units' | 'grants' | 'audit' | 'admin' | 'me' | 'team' | 'not-enrolled'

export function meFor(view: View): Me {
  // The Yoda administrator (admin view) holds no HR role; the others are the HR admin or a staff member.
  if (view === 'admin') return { id: id(101), username: 'kamol', displayName: 'กมล วิชาการ', email: null, isStaff: true, isAdmin: true } as Me
  if (view === 'me' || view === 'not-enrolled') return { id: id(102), username: 'somying', displayName: 'สมหญิง ใจดี', email: null, isStaff: true, isAdmin: false } as Me
  if (view === 'team') return { id: id(103), username: 'thana', displayName: 'ธนา บริการ', email: null, isStaff: true, isAdmin: false } as Me
  return { id: id(104), username: 'preeya', displayName: 'ปรียา บุคคล', email: null, isStaff: true, isAdmin: false } as Me
}

export function hrMeFor(view: View): HrMe {
  const base: HrMe = { module: true, enrolled: true, profile: null, grants: [], isSupervisor: false, hrAdmins: [] }
  if (view === 'admin') return { ...base, profile: PROFILES[0]!, isSupervisor: true }
  if (view === 'me') return { ...base, profile: PROFILES[1]!, hrAdmins: ['ปรียา บุคคล'] }
  if (view === 'not-enrolled') return { ...base, enrolled: false, profile: null, hrAdmins: ['ปรียา บุคคล'] }
  if (view === 'team') return { ...base, profile: PROFILES[2]!, isSupervisor: true, hrAdmins: ['ปรียา บุคคล'] }
  return { ...base, profile: PROFILES[3]!, grants: ['hr_admin'], hrAdmins: ['ปรียา บุคคล'] }
}

const PEOPLE: Person[] = PROFILES.filter(p => p.personId).map(p => ({ id: p.personId!, username: p.username!, displayName: p.name, email: null, isStaff: true, isAdmin: p.id === id(1), skills: p.id === id(2) ? ['Vue', 'HIS'] : [], staffOverride: null, signedIn: true }))

export function mockApiFor(view: View) {
  return async (path: string, opts: { method?: string; body?: unknown } = {}): Promise<unknown> => {
    const clean = path.split('?')[0]!
    const method = opts.method ?? 'GET'
    if (method === 'POST' && clean === '/hr/import') return structuredClone(IMPORT_RESULT)
    if (method !== 'GET') return {}
    const routes: [RegExp, (m: RegExpMatchArray) => unknown][] = [
      [/^\/hr\/me$/, () => hrMeFor(view)],
      [/^\/hr\/me\/audit$/, () => MY_AUDIT],
      [/^\/hr\/staff$/, () => PROFILES],
      [/^\/hr\/staff\/([^/]+)$/, m => detail(m[1]!)],
      [/^\/hr\/units$/, () => UNITS],
      [/^\/hr\/unlinked$/, () => UNLINKED],
      [/^\/hr\/grants$/, () => GRANTS],
      [/^\/hr\/audit$/, () => AUDIT],
      [/^\/hr\/team$/, () => TEAM],
      [/^\/admin\/staff-module$/, () => ({ enabled: true, hrAdminExists: true, keycloakWarnings: [] })],
      [/^\/people$/, () => PEOPLE],
      [/^\/admin\/keycloak\/console$/, () => ({ builtin: true, url: 'https://portal.example.org/auth/admin/yoda/console/', realm: 'yoda' })],
      [/^\/ui-config$/, () => ({ funMode: false, staffModule: true })],
    ]
    for (const [re, fn] of routes) {
      const m = clean.match(re)
      if (m) {
        const out = fn(m)
        if (out !== undefined) return structuredClone(out)
      }
    }
    console.warn('[mockup] no sample data for', path)
    throw Object.assign(new Error('not found'), { statusCode: 404, data: { error: 'not_found' } })
  }
}
