import type { InboxRequest, InboxWaiting, Me, MyOpenRequest, MyRequest, RequestInbox, WorkflowTemplateSummary, WorkItem } from '@yoda/shared'

/**
 * Sample data for the 1.90 screenshots (/_mockups/request-inbox/...): the request inbox of an invented lab-report
 * project, and a nurse's own open requests. Every name and request is made up. The mockup answers the portal's API
 * calls from here (utils/devMockApi).
 */
export const IDS = {
  project: '5d0c3a8e-6f1b-4c2d-9e7a-0b1c2d3e4f50',
  me: '6e1d4b9f-7a2c-4d3e-8f8b-1c2d3e4f5a61',
  nurse: '7f2e5c0a-8b3d-4e4f-9a9c-2d3e4f5a6b72',
  item: '8a3f6d1b-9c4e-4f5a-8bad-3e4f5a6b7c83',
} as const
const PROJECT = 'ระบบรายงานผลแล็บ'
const rid = (n: number) => `9b4a7e2c-0d5f-4a6b-9cbe-${String(n).padStart(12, '0')}`
const ago = (h: number) => new Date(Date.UTC(2026, 11, 16, 3, 0) - h * 3_600_000).toISOString()

export const me: Me = { id: IDS.me, username: 'wipa', displayName: 'วิภา ทองดี', email: null, isStaff: true, isAdmin: false }
export const nurseMe: Me = { id: IDS.nurse, username: 'nurse', displayName: 'สุดา แก้วดี', email: null, isStaff: false, isAdmin: false }

const base = (n: number, o: Partial<InboxRequest>): InboxRequest => ({
  id: rid(n), number: n, projectId: IDS.project, projectName: PROJECT, title: '', summary: '', requestType: null, priority: 'normal',
  templateKey: null, state: 'new', stateReason: null, stateNote: null, deferUntil: null, source: 'chat', requesters: [], filedBy: null,
  intake: null, attachments: [], workItem: null, convertedBy: null, messages: [], createdAt: ago(5), updatedAt: ago(5), stateChangedAt: ago(5), ...o,
} as InboxRequest)

const requests: InboxRequest[] = [
  base(1042, {
    title: 'เพิ่มรายงานสรุปผลแล็บรายวันสำหรับหอผู้ป่วยใน',
    summary: '**ต้องการ:** รายงานสรุปผลแล็บของผู้ป่วยในแต่ละหอ ส่งทุกเช้า 07:00\n\n**ใครใช้:** หัวหน้าพยาบาลหอผู้ป่วยใน 6 หอ\n\n**ตอนนี้ทำอย่างไร:** เปิดดูทีละคนในระบบ ใช้เวลาราว 40 นาทีต่อหอ',
    requestType: 'feature', priority: 'high', templateKey: 'software-change', state: 'triaging', source: 'line',
    requesters: [{ id: IDS.nurse, name: 'สุดา แก้วดี', role: 'original' }],
    intake: { complete: true, confidence: 0.86, missing: [] } as never,
    attachments: [{ id: rid(9001), fileName: 'ตัวอย่างรายงาน.xlsx' }],
    messages: [
      { id: rid(9101), kind: 'question', text: 'ต้องการให้รายงานแยกตามหอ หรือรวมเป็นไฟล์เดียวครับ', authorId: IDS.me, authorName: 'วิภา ทองดี', createdAt: ago(3) },
      { id: rid(9102), kind: 'answer', text: 'แยกตามหอค่ะ หัวหน้าแต่ละหอดูของหอตัวเอง', authorId: IDS.nurse, authorName: 'สุดา แก้วดี', createdAt: ago(2) },
    ] as never,
    createdAt: ago(26),
  }),
  base(1047, { title: 'หน้าผลแล็บโหลดช้าตอนเช้า', summary: 'ช่วง 07:00–09:00 เปิดหน้าผลแล็บใช้เวลาเกิน 20 วินาที', requestType: 'bug', priority: 'urgent', state: 'new', source: 'chat', requesters: [{ id: rid(8001), name: 'ประเสริฐ มั่นคง', role: 'original' }], createdAt: ago(1) }),
  base(1045, { title: 'ขอสิทธิ์ดูผลแล็บสำหรับเภสัชกรคลินิก', summary: 'เภสัชกร 4 คนต้องดูค่าการทำงานของไตก่อนจ่ายยา', requestType: 'access', state: 'needs_info', source: 'telegram', requesters: [{ id: rid(8002), name: 'อรทัย ศรีสวัสดิ์', role: 'original' }], createdAt: ago(20) }),
  base(1044, { title: 'ส่งออกผลแล็บเป็น PDF พร้อมลายเซ็น', summary: 'แพทย์ต้องการส่งผลให้ผู้ป่วยทางอีเมล', requestType: 'feature', priority: 'normal', state: 'ready', source: 'meeting', requesters: [{ id: rid(8003), name: 'นพ.ธนา วงศ์ใหญ่', role: 'original' }], filedBy: { id: IDS.me, name: 'วิภา ทองดี' }, createdAt: ago(30) }),
  base(1040, { title: 'แจ้งเตือนค่าวิกฤตทาง LINE ถึงแพทย์เวร', summary: 'จากการทบทวนโค้ดของรันเนอร์', requestType: 'change', priority: 'high', state: 'new', source: 'agent', requesters: [{ id: IDS.me, name: 'วิภา ทองดี', role: 'original' }], createdAt: ago(50) }),
  base(1038, { title: 'ปรับสีกราฟแนวโน้มให้อ่านง่ายขึ้น', summary: 'คำขอเดิมที่ค้างก่อนเปิดกล่องคำขอ', requestType: 'small-change', priority: 'low', state: 'triaging', source: 'migrated', requesters: [{ id: rid(8004), name: 'มาลี จันทร์งาม', role: 'original' }], createdAt: ago(98) }),
]

export const inbox: RequestInbox = {
  requests,
  canTriage: true,
  canDecide: true,
  triage: { enabled: true },
  counts: { new: 2, triaging: 2, needs_info: 1, ready: 1, deferred: 2, parked: 1 } as never,
}

export const templates: WorkflowTemplateSummary[] = [
  { key: 'software-change', version: 1, name: { th: 'เปลี่ยนแปลงซอฟต์แวร์', en: 'Software change' }, description: null, weight: 3, policyTags: [], requestTypes: ['feature', 'change'], fastTrack: false, scope: 'builtin', steps: [] },
  { key: 'bug-fix', version: 1, name: { th: 'แก้ไขปัญหา', en: 'Bug fix' }, description: null, weight: 2, policyTags: [], requestTypes: ['bug'], fastTrack: false, scope: 'builtin', steps: [] },
  { key: 'small-change', version: 1, name: { th: 'ปรับเล็กน้อย', en: 'Small change' }, description: null, weight: 1, policyTags: [], requestTypes: ['small-change'], fastTrack: true, scope: 'builtin', steps: [] },
] as never

export const items: WorkItem[] = [
  { id: IDS.item, title: 'ปรับปรุงหน้ารายงานผลแล็บ (เฟส 2)', state: 'active' } as never,
]

export const waiting: InboxWaiting = [
  { projectId: IDS.project, projectName: PROJECT, waiting: 6, oldest: ago(98) },
  { projectId: rid(7001), projectName: 'ระบบนัดหมายออนไลน์', waiting: 2, oldest: ago(7) },
]

export const open: MyOpenRequest[] = [
  { id: rid(1045), number: 1045, title: 'ขอสิทธิ์ดูผลแล็บสำหรับเภสัชกรคลินิก', projectName: PROJECT, state: 'needs_info', reason: null, deferUntil: null, question: 'ต้องการสิทธิ์ให้เภสัชกรกี่คน และต้องดูผลแล็บประเภทใดบ้างครับ', filedByName: null, filedForName: null, workItemId: null, canWithdraw: true, createdAt: ago(20), updatedAt: ago(4) },
  { id: rid(1042), number: 1042, title: 'เพิ่มรายงานสรุปผลแล็บรายวันสำหรับหอผู้ป่วยใน', projectName: PROJECT, state: 'considering', reason: null, deferUntil: null, question: null, filedByName: null, filedForName: null, workItemId: null, canWithdraw: true, createdAt: ago(26), updatedAt: ago(2) },
  { id: rid(1031), number: 1031, title: 'เชื่อมผลแล็บกับแอปผู้ป่วย', projectName: PROJECT, state: 'deferred', reason: 'รอแอปผู้ป่วยเวอร์ชันใหม่ออกก่อน', deferUntil: '2027-02-01', question: null, filedByName: null, filedForName: null, workItemId: null, canWithdraw: true, createdAt: ago(300), updatedAt: ago(200) },
]

const mine: MyRequest[] = [
  { workItemId: IDS.item, title: 'แก้ชื่อหอผู้ป่วยในรายงานให้ตรงกับระบบใหม่', projectName: PROJECT, status: 'in_progress', currentStepName: { th: 'พัฒนา', en: 'Development' }, updatedAt: ago(6), currentStepKey: 'dev', steps: [], targetDate: '2026-12-22', contactName: 'วิภา ทองดี' } as never,
]

type Handler = (m: RegExpMatchArray, method: string) => unknown
const ROUTES: [RegExp, Handler][] = [
  [/^\/projects\/[^/]+\/requests$/, () => inbox],
  [/^\/projects\/[^/]+\/workflow-templates$/, () => templates],
  [/^\/workflow-templates$/, () => templates],
  [/^\/requests\/([^/]+)$/, m => requests.find(r => r.id === m[1])],
  [/^\/me\/inbox-waiting$/, () => waiting],
  [/^\/me\/requests\/open$/, () => open],
  [/^\/me\/requests\/pending$/, () => []],
  [/^\/me\/requests$/, () => mine],
  [/^\/me\/answers$/, () => []],
  [/^\/me\/actions$/, () => []],
  [/^\/projects$/, () => [{ id: IDS.project, name: PROJECT, status: 'active' }]],
]

/** The mock API: answers from the sample data; anything else succeeds with nothing. */
export async function mockApi(path: string, opts: { method?: string } = {}): Promise<unknown> {
  const clean = path.split('?')[0]!
  const method = (opts.method ?? 'GET').toUpperCase()
  for (const [re, fn] of ROUTES) {
    const m = clean.match(re)
    if (m) {
      const out = fn(m, method)
      if (out !== undefined) return structuredClone(out)
    }
  }
  if (method !== 'GET') return {}
  console.warn('[mockup] no sample data for', path)
  throw Object.assign(new Error('not found'), { statusCode: 404, data: { error: 'not_found' } })
}
