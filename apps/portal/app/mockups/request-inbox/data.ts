import type { CrossInbox, InboxRequest, RepoIssuePage, SavedView, InboxWaiting, Me, MyOpenRequest, MyRequest, RequestAiSuggestion, RequestInbox, RequestLabel, WorkflowTemplateSummary, WorkItem } from '@yoda/shared'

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
  intake: null, attachments: [], workItem: null, convertedBy: null, messages: [], createdAt: ago(5), updatedAt: ago(5), stateChangedAt: ago(5),
  labelIds: [], streamId: null, impact: null, urgency: null, priorityOverride: null, aiSuggestion: null, links: [],
  mergedInto: null, mergedFrom: [], splitFrom: null, splitInto: [], undoable: false, triager: null, can: { triage: true, decide: true }, ...o,
} as InboxRequest)

/** Phase B (1.111.0): the department's and the project's labels. */
const lid = (n: number) => `ab5b8f3d-1e6a-4b7c-8dcf-${String(n).padStart(12, '0')}`
export const labels: RequestLabel[] = [
  { id: lid(1), projectId: null, name: { th: 'รายงาน', en: 'Report' }, color: 'sky', archived: false },
  { id: lid(2), projectId: null, name: { th: 'ความปลอดภัยของผู้ป่วย', en: 'Patient safety' }, color: 'rose', archived: false },
  { id: lid(3), projectId: IDS.project, name: { th: 'หอผู้ป่วยใน', en: 'Inpatient wards' }, color: 'teal', archived: false },
  { id: lid(4), projectId: IDS.project, name: { th: 'ประสิทธิภาพ', en: 'Performance' }, color: 'sand', archived: false },
]
const ai = (o: Partial<RequestAiSuggestion>): RequestAiSuggestion => ({
  type: null, labelIds: [], newLabel: null, impact: null, urgency: null, workflow: null, streamId: null, confidence: 'medium', reasons: {}, model: 'claude-haiku-5-5', at: ago(1), confirmed: null, agreement: null, ...o,
})

const requests: InboxRequest[] = [
  base(1042, {
    title: 'เพิ่มรายงานสรุปผลแล็บรายวันสำหรับหอผู้ป่วยใน',
    summary: '**ต้องการ:** รายงานสรุปผลแล็บของผู้ป่วยในแต่ละหอ ส่งทุกเช้า 07:00\n\n**ใครใช้:** หัวหน้าพยาบาลหอผู้ป่วยใน 6 หอ\n\n**ตอนนี้ทำอย่างไร:** เปิดดูทีละคนในระบบ ใช้เวลาราว 40 นาทีต่อหอ',
    requestType: 'feature', priority: 'high', templateKey: 'software-change', state: 'triaging', source: 'line',
    labelIds: [lid(1), lid(3)], impact: 3, urgency: 2,
    aiSuggestion: ai({ type: 'feature', labelIds: [lid(1), lid(3)], impact: 3, urgency: 2, workflow: 'software-change', confidence: 'high', confirmed: { by: IDS.me, at: ago(4), how: 'accepted' }, agreement: { type: true, labels: true, impact: true, urgency: true, workflow: true }, reasons: { impact: 'ใช้ทุกหอผู้ป่วยใน 6 หอ', urgency: 'ไม่มีกำหนดวันชัดเจน แต่ใช้เวลาทำมือมาก' } }),
    requesters: [{ id: IDS.nurse, name: 'สุดา แก้วดี', role: 'original' }],
    intake: { complete: true, confidence: 0.86, missing: [] } as never,
    attachments: [{ id: rid(9001), fileName: 'ตัวอย่างรายงาน.xlsx' }],
    messages: [
      { id: rid(9101), kind: 'question', text: 'ต้องการให้รายงานแยกตามหอ หรือรวมเป็นไฟล์เดียวครับ', authorId: IDS.me, authorName: 'วิภา ทองดี', createdAt: ago(3) },
      { id: rid(9102), kind: 'answer', text: 'แยกตามหอค่ะ หัวหน้าแต่ละหอดูของหอตัวเอง', authorId: IDS.nurse, authorName: 'สุดา แก้วดี', createdAt: ago(2) },
    ] as never,
    createdAt: ago(26),
  }),
  base(1047, {
    title: 'หน้าผลแล็บโหลดช้าตอนเช้า', summary: 'ช่วง 07:00–09:00 เปิดหน้าผลแล็บใช้เวลาเกิน 20 วินาที', requestType: 'bug', priority: 'normal', state: 'new', source: 'chat',
    requesters: [{ id: rid(8001), name: 'ประเสริฐ มั่นคง', role: 'original' }, { id: rid(8005), name: 'กมล ใจดี', role: 'me_too' }], createdAt: ago(1),
    stateNote: 'อาจซ้ำกับคำขอหรืองานที่มีอยู่แล้ว (คล้ายกับ: เปิดหน้าผลแล็บช้ามาก)',
    messages: [{ id: rid(9103), kind: 'me_too', text: 'หอ 5 ก็เปิดหน้าผลแล็บช้าเหมือนกันค่ะ ช่วงเช้า', authorId: rid(8005), authorName: 'กมล ใจดี', createdAt: ago(0.5) }] as never,
    aiSuggestion: ai({ type: 'bug', labelIds: [lid(4)], newLabel: { th: 'ช่วงเวลาเร่งด่วน', en: 'Peak hours' }, impact: 3, urgency: 3, workflow: 'bug-fix', confidence: 'high', reasons: { impact: 'กระทบทุกหอช่วงตรวจเยี่ยมตอนเช้า', urgency: 'เกิดทุกวัน ส่งผลต่อการดูแลผู้ป่วย', labels: 'เกี่ยวกับความเร็วของหน้าจอ' } }),
    links: [
      { id: rid(9201), kind: 'possible_duplicate', score: 0.91, method: 'embedding', aiVerdict: 'same', reason: 'ทั้งสองเรื่องคือหน้าผลแล็บช้าช่วงเช้า', target: { kind: 'request', id: rid(1039), number: 1039, title: 'เปิดหน้าผลแล็บช้ามาก', state: 'triaging', projectId: IDS.project } },
      { id: rid(9202), kind: 'similar', score: 0.81, method: 'embedding', aiVerdict: 'related', reason: 'งานปรับฐานข้อมูลที่อาจแก้ปัญหานี้ด้วย', target: { kind: 'work_item', id: IDS.item, number: null, title: 'ปรับดัชนีตารางผลแล็บ', state: 'active', projectId: IDS.project } },
    ],
  }),
  base(1045, { title: 'ขอสิทธิ์ดูผลแล็บสำหรับเภสัชกรคลินิก', summary: 'เภสัชกร 4 คนต้องดูค่าการทำงานของไตก่อนจ่ายยา', requestType: 'access', state: 'needs_info', labelIds: [lid(2)], impact: 2, urgency: 3, priority: 'high', source: 'telegram', requesters: [{ id: rid(8002), name: 'อรทัย ศรีสวัสดิ์', role: 'original' }], createdAt: ago(20) }),
  base(1044, { title: 'ส่งออกผลแล็บเป็น PDF พร้อมลายเซ็น', summary: 'แพทย์ต้องการส่งผลให้ผู้ป่วยทางอีเมล', requestType: 'feature', priority: 'urgent', state: 'ready', source: 'meeting', labelIds: [lid(1)], impact: 1, urgency: 2, priorityOverride: { note: 'ผู้อำนวยการขอให้ทันการประชุมคณะกรรมการ', byName: 'วิภา ทองดี', at: ago(10) }, requesters: [{ id: rid(8003), name: 'นพ.ธนา วงศ์ใหญ่', role: 'original' }], filedBy: { id: IDS.me, name: 'วิภา ทองดี' }, createdAt: ago(30) }),
  base(1040, { title: 'แจ้งเตือนค่าวิกฤตทาง LINE ถึงแพทย์เวร', summary: 'จากการทบทวนโค้ดของรันเนอร์', requestType: 'change', priority: 'high', state: 'new', source: 'agent', aiSuggestion: ai({ type: 'change', labelIds: [lid(2)], impact: 3, urgency: 1, confidence: 'medium', reasons: { impact: 'ค่าวิกฤตเกี่ยวกับความปลอดภัยของผู้ป่วย' } }), requesters: [{ id: IDS.me, name: 'วิภา ทองดี', role: 'original' }], createdAt: ago(50) }),
  base(1039, { title: 'เปิดหน้าผลแล็บช้ามาก', summary: 'หอ 3 เปิดหน้าผลแล็บตอนเช้าแล้วค้างนาน ทุกเครื่องในหอ', requestType: 'bug', state: 'triaging', source: 'line', labelIds: [lid(4)], impact: 2, urgency: 3, priority: 'high', triager: { id: IDS.me, name: 'วิภา ทองดี' }, requesters: [{ id: rid(8008), name: 'รัชนี พรหมมา', role: 'original' }], createdAt: ago(40) }),
  base(1031, { title: 'เชื่อมผลแล็บกับแอปผู้ป่วย', summary: 'ให้ผู้ป่วยเห็นผลแล็บในแอป', requestType: 'feature', state: 'deferred', stateReason: 'รอแอปผู้ป่วยเวอร์ชันใหม่ออกก่อน', deferUntil: '2027-02-01', source: 'chat', requesters: [{ id: IDS.nurse, name: 'สุดา แก้วดี', role: 'original' }], createdAt: ago(300) }),
  base(1038, { title: 'ปรับสีกราฟแนวโน้มให้อ่านง่ายขึ้น', summary: 'คำขอเดิมที่ค้างก่อนเปิดกล่องคำขอ', requestType: 'small-change', priority: 'low', state: 'triaging', source: 'migrated', requesters: [{ id: rid(8004), name: 'มาลี จันทร์งาม', role: 'original' }], createdAt: ago(98) }),
]

export const inbox: RequestInbox = {
  requests,
  canTriage: true,
  canDecide: true,
  triage: { enabled: true, alwaysReview: ['access'], maxWaiting: 8, autoAccept: false, incidentsAtOnce: true },
  labels,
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


/** Phase C (1.113.0): another project's requests for the cross-project inbox, saved views, a repository's issues. */
const OTHER = rid(7001)
const crossRequests: InboxRequest[] = [
  ...requests,
  base(2011, { projectId: OTHER, projectName: 'ระบบนัดหมายออนไลน์', title: 'จองคิวตรวจเลือดล่วงหน้าผ่านแอป', summary: 'ผู้ป่วยต้องการจองเวลาเจาะเลือดก่อนพบแพทย์', requestType: 'feature', state: 'new', source: 'line', impact: 2, urgency: 2, requesters: [{ id: rid(8006), name: 'ศิริพร บุญมา', role: 'original' }], createdAt: ago(3), can: { triage: true, decide: false } }),
  base(2009, { projectId: OTHER, projectName: 'ระบบนัดหมายออนไลน์', title: 'SMS เตือนนัดส่งซ้ำสองครั้ง', summary: 'ผู้ป่วยได้รับ SMS เตือนนัดเดียวกันสองข้อความ', requestType: 'bug', priority: 'high', state: 'triaging', source: 'chat', triager: { id: IDS.me, name: 'วิภา ทองดี' }, requesters: [{ id: rid(8007), name: 'สมชาย รักดี', role: 'original' }], createdAt: ago(12), can: { triage: true, decide: false } }),
]
export const cross: CrossInbox = {
  requests: crossRequests,
  projects: [
    { id: IDS.project, name: PROJECT, shared: false, canTriage: true, canDecide: true },
    { id: OTHER, name: 'ระบบนัดหมายออนไลน์', shared: false, canTriage: true, canDecide: false },
  ],
  counts: { new: 3, triaging: 3, needs_info: 1, ready: 1, deferred: 2, parked: 1 } as never,
  labels,
  truncated: false,
}
const views: SavedView[] = [
  { id: rid(9301), name: 'รอนานเกิน 3 วัน', projectId: IDS.project, shared: true, mine: true, ownerName: 'วิภา ทองดี', filters: { state: 'open', layout: 'list', q: '', projectIds: [], requestTypes: [], labelIds: [], sources: [], priorities: [], impact: [], urgency: [], triager: 'any', duplicate: false, unconfirmed: false, olderThanDays: 3 }, createdAt: ago(100) },
]
const repos = [{ id: rid(9401), projectId: IDS.project, externalId: 11, gitlabProjectId: 11, pathWithNamespace: 'lab/lab-report', webUrl: 'https://gitlab.example.test/lab/lab-report', defaultBranch: 'main', connection: null }]
const issues: RepoIssuePage = {
  items: [
    { number: 87, title: 'ค่า eGFR ไม่แสดงในรายงานผู้ป่วยนอก', url: 'https://gitlab.example.test/lab/lab-report/-/issues/87', imported: null },
    { number: 85, title: 'เพิ่มตัวกรองตามแพทย์ผู้สั่งตรวจ', url: 'https://gitlab.example.test/lab/lab-report/-/issues/85', imported: null },
    { number: 82, title: 'หน้าผลแล็บโหลดช้าตอนเช้า', url: 'https://gitlab.example.test/lab/lab-report/-/issues/82', imported: { requestNumber: 1047, workItemId: null } },
    { number: 79, title: 'ปุ่มพิมพ์ซ้อนกับเมนูบนจอเล็ก', url: 'https://gitlab.example.test/lab/lab-report/-/issues/79', imported: null },
  ],
  more: false,
}
const mergeDraft = {
  title: 'หน้าผลแล็บโหลดช้าช่วงเช้า (หลายหอผู้ป่วย)',
  summary: '**ปัญหา:** ช่วง 07:00–09:00 เปิดหน้าผลแล็บใช้เวลาเกิน 20 วินาที\n\n**จาก R-1039:** เกิดกับทุกเครื่องในหอ 3\n\n**จาก R-1047:** หอ 5 พบเหมือนกันตอนตรวจเยี่ยมเช้า',
}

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
  // Phase B (1.111.0): labels and the department's thresholds.
  [/^\/projects\/[^/]+\/request-labels$/, (_m, method) => (method === 'GET' ? labels.filter(l => l.projectId) : undefined)],
  [/^\/request-labels$/, () => labels.filter(l => !l.projectId)],
  [/^\/admin\/request-triage$/, () => ({ similarity: { likely: 0.88, similar: 0.78 } })],
  [/^\/projects\/[^/]+\/streams$/, () => []],
  // Phase C (1.113.0).
  [/^\/inbox$/, () => cross],
  [/^\/request-views$/, (_m, method) => (method === 'GET' ? views : undefined)],
  [/^\/projects\/[^/]+\/triagers$/, () => [{ id: IDS.me, name: 'วิภา ทองดี' }, { id: rid(8010), name: 'ปิยะ ศักดิ์ดี' }]],
  [/^\/requests\/merge\/draft$/, () => mergeDraft],
  [/^\/projects\/[^/]+\/repos$/, () => repos],
  [/^\/projects\/[^/]+\/repos\/[^/]+\/issues$/, () => issues],
  [/^\/projects\/[^/]+\/work-items$/, () => items],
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
