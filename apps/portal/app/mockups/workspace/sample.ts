import { applyOps, compileLook, composeShell, diffModels, emptyModel, MOCK_RUNTIME, mockCsp, mockFrameDocument, plainModel, srsChecks, srsMarkdown, srsParts, type LookApp, type RequesterAsk, type WorkspaceBehind, type WorkspaceDocument, type WorkspaceFullView, type WorkspaceMockDoc, type WorkspaceModel, type WorkspacePlainView, type WorkspaceScreenRound, type WorkspaceTeamPart, type WsOp } from '@yoda/shared'

/**
 * Sample data for the requirements workspace screenshots (1.89.0): an OPD follow-up booking requirement built with the
 * same operations the AI and people send, so the screens show a model core would accept.
 */
const S = (role: string, want: string, so: string, ac: string[], extra: Record<string, unknown> = {}) => ({ title: want, role, want, so, ac: ac.map((text) => ({ text })), ...extra })

const base: WsOp[] = [
  { op: 'add', kind: 'goal', fields: { title: 'ลดผู้ป่วยไม่มาตามนัด 30%' }, as: '$g' },
  { op: 'add', kind: 'actor', fields: { title: 'ผู้ป่วย' }, as: '$pt' },
  { op: 'add', kind: 'actor', fields: { title: 'พยาบาลคลินิก' }, as: '$rn' },
  { op: 'add', kind: 'actor', fields: { title: 'ระบบ HIS', system: true }, as: '$his' },
  { op: 'add', kind: 'feature', fields: { title: 'จัดการนัดเอง', goal: '$g' }, as: '$f1' },
  { op: 'add', kind: 'feature', fields: { title: 'แจ้งเตือน', goal: '$g' }, as: '$f2' },
  { op: 'add', kind: 'activity', fields: { title: 'ค้นหานัด', steps: [{ title: 'ดูนัดของฉัน' }] }, as: '$a1' },
  { op: 'add', kind: 'activity', fields: { title: 'จัดการนัด', steps: [{ title: 'เลื่อน / ยกเลิก' }] }, as: '$a2' },
  { op: 'add', kind: 'activity', fields: { title: 'แจ้งเตือน', steps: [{ title: 'เตือนก่อนนัด' }] }, as: '$a3' },
  { op: 'add', kind: 'activity', fields: { title: 'พยาบาลดูแล', steps: [{ title: 'ปรับตารางคลินิก' }] }, as: '$a4' },
  { op: 'add', kind: 'slice', fields: { title: 'รุ่นแรก (MVP)' }, as: '$s1' },
  { op: 'add', kind: 'slice', fields: { title: 'รุ่นถัดไป' }, as: '$s2' },
  { op: 'add', kind: 'story', fields: S('ผู้ป่วย', 'เห็นนัดที่จะถึง', 'ไม่ลืมวันนัด', ['เห็นนัดภายใน 90 วันข้างหน้า'], { feature: '$f1', activity: '$a1', step: 'ACT-1.1', slice: '$s1', priority: 'must' }) },
  { op: 'add', kind: 'story', fields: S('ผู้ป่วย', 'ดูรายละเอียดนัด', 'เตรียมตัวได้ถูก', ['เห็นแพทย์ ห้อง และการเตรียมตัว'], { feature: '$f1', activity: '$a1', step: 'ACT-1.1', slice: '$s1' }) },
  { op: 'add', kind: 'story', fields: S('ผู้ป่วย', 'เลื่อนนัดเอง (ไม่เกิน 2 ครั้ง)', 'ไม่ต้องโทรหาคลินิก', ['เลื่อนได้ไม่เกิน 2 ครั้งต่อนัด', 'เลื่อนได้ก่อนวันนัดอย่างน้อย 3 วัน'], { feature: '$f1', activity: '$a2', step: 'ACT-2.1', slice: '$s1', priority: 'must' }), as: '$us3' },
  { op: 'add', kind: 'story', fields: S('ผู้ป่วย', 'ยกเลิกนัด', 'คืนช่องให้ผู้ป่วยอื่น', ['ยกเลิกแล้วช่องว่างทันที'], { feature: '$f1', activity: '$a2', step: 'ACT-2.1', slice: '$s1' }) },
  { op: 'add', kind: 'story', fields: S('ผู้ป่วย', 'SMS เตือน 1 วันก่อน', 'มาตามนัด', ['ส่ง SMS 18:00 วันก่อนนัด'], { feature: '$f2', activity: '$a3', step: 'ACT-3.1', slice: '$s1', priority: 'must' }) },
  { op: 'add', kind: 'story', fields: S('พยาบาล', 'เห็นคิวที่ถูกเลื่อน', 'จัดคิวใหม่ได้', ['รายการนัดที่เลื่อนวันนี้'], { activity: '$a4', step: 'ACT-4.1', slice: '$s1' }) },
  { op: 'add', kind: 'story', fields: S('ผู้ป่วย', 'ดูนัดของบุตร (ผู้ปกครอง)', 'ดูแลนัดของลูกได้', [], { feature: '$f1', activity: '$a1', step: 'ACT-1.1', slice: '$s2' }) },
  { op: 'add', kind: 'story', fields: S('ผู้ป่วย', 'เลือกแพทย์คนเดิม', 'ได้หมอที่รู้ประวัติ', ['แสดงช่องว่างของแพทย์คนเดิมก่อน'], { feature: '$f1', activity: '$a2', step: 'ACT-2.1', slice: '$s2' }) },
  { op: 'add', kind: 'story', fields: S('ผู้ป่วย', 'LINE เตือน', 'ได้รับเตือนในแอปที่ใช้ประจำ', [], { feature: '$f2', activity: '$a3', step: 'ACT-3.1', slice: '$s2' }) },
  { op: 'add', kind: 'story', fields: S('พยาบาล', 'รายงานอัตราการเลื่อน', 'เห็นแนวโน้มของคลินิก', [], { activity: '$a4', step: 'ACT-4.1', slice: '$s2' }) },
  { op: 'add', kind: 'rule', fields: { title: 'เลื่อนได้ไม่เกิน 2 ครั้ง และก่อนนัดอย่างน้อย 3 วัน', stories: ['$us3'] } },
  { op: 'add', kind: 'nfr', fields: { title: 'รองรับ 2,000 คน/ชั่วโมง ช่วงเช้า', category: 'performance' } },
  { op: 'add', kind: 'outOfScope', fields: { title: 'ชำระเงินออนไลน์' } },
  { op: 'add', kind: 'term', fields: { title: 'นัดติดตาม', detail: 'นัดที่แพทย์สั่งให้กลับมาตรวจซ้ำ' } },
  { op: 'add', kind: 'useCase', fields: { title: 'เลื่อนนัด', actors: ['$pt', '$his'], stories: ['$us3'] } },
  { op: 'add', kind: 'useCase', fields: { title: 'ดูนัด', actors: ['$pt'], stories: ['US-1', 'US-2'] } },
  { op: 'add', kind: 'useCase', fields: { title: 'ปรับตารางคลินิก', actors: ['$rn'], stories: ['US-6'] } },
  {
    op: 'add',
    kind: 'flow',
    fields: {
      title: 'ผู้ป่วยเลื่อนนัดเอง',
      stories: ['$us3'],
      nodes: [
        { id: 's', type: 'start', label: 'เปิดนัดของฉัน', lane: '$pt' },
        { id: 'pick', type: 'step', label: 'เลือกนัดที่จะเลื่อน', lane: '$pt' },
        { id: 'ok', type: 'decision', label: 'เลื่อนไม่เกิน 2 ครั้ง และเหลือ ≥ 3 วัน?', lane: '$his' },
        { id: 'slot', type: 'step', label: 'เลือกวันเวลาใหม่', lane: '$pt' },
        { id: 'save', type: 'step', label: 'บันทึกนัดใหม่และส่ง SMS', lane: '$his' },
        { id: 'call', type: 'step', label: 'แจ้งให้โทรหาคลินิก', lane: '$his' },
        { id: 'e', type: 'end', label: 'เสร็จ', lane: '$pt' },
      ],
      edges: [
        { from: 's', to: 'pick' },
        { from: 'pick', to: 'ok' },
        { from: 'ok', to: 'slot', label: 'ได้' },
        { from: 'ok', to: 'call', label: 'ไม่ได้' },
        { from: 'slot', to: 'save' },
        { from: 'save', to: 'e' },
        { from: 'call', to: 'e' },
      ],
    },
  },
  { op: 'add', kind: 'question', fields: { title: 'แพทย์ลากะทันหัน ใครแจ้งผู้ป่วย?', to: 'team', blocks: ['US-6'] } },
  { op: 'add', kind: 'question', fields: { title: 'นับวันหยุดราชการใน 3 วันไหม', answer: 'ไม่นับ นับเฉพาะวันทำการ' } },
  // 1.93.0: the data, a lifecycle and the screens.
  {
    op: 'add',
    kind: 'entity',
    fields: {
      title: 'ผู้ป่วย',
      owner: 'A-2',
      attributes: [
        { name: 'hn', type: 'code', required: true, label: 'เลขประจำตัวผู้ป่วย', example: 'HN-000123 (สมมุติ)' },
        { name: 'name', type: 'text', required: true, label: 'ชื่อ-นามสกุล', example: 'สมหญิง ใจดี' },
        { name: 'phone', type: 'text', label: 'เบอร์มือถือรับ SMS', example: '08x-xxx-xxxx' },
      ],
    },
  },
  { op: 'add', kind: 'entity', fields: { title: 'แพทย์', attributes: [{ name: 'code', type: 'code', required: true, label: 'รหัสแพทย์' }, { name: 'name', type: 'text', required: true, label: 'ชื่อแพทย์' }] } },
  {
    op: 'add',
    kind: 'entity',
    fields: {
      title: 'นัดหมาย',
      owner: 'A-2',
      attributes: [
        { name: 'at', type: 'datetime', required: true, label: 'วันเวลานัด', example: '12 ม.ค. 09:30' },
        { name: 'clinic', type: 'text', required: true, label: 'คลินิก', example: 'อายุรกรรม 2' },
        { name: 'moved', type: 'number', required: true, label: 'จำนวนครั้งที่เลื่อนแล้ว', example: '1' },
        { name: 'status', type: 'code', required: true, label: 'สถานะ (ดู SM-1)' },
      ],
      relations: [
        { to: 'E-1', card: 'many-one', label: 'ของผู้ป่วย' },
        { to: 'E-2', card: 'many-one', label: 'ตรวจโดย' },
      ],
    },
  },
  {
    op: 'add',
    kind: 'stateMachine',
    fields: {
      title: 'สถานะของนัด',
      entity: 'E-3',
      states: [
        { id: 'booked', label: 'นัดแล้ว' },
        { id: 'moved', label: 'เลื่อนแล้ว' },
        { id: 'cancelled', label: 'ยกเลิก' },
        { id: 'done', label: 'มาตรวจแล้ว' },
        { id: 'noshow', label: 'ไม่มาตามนัด' },
      ],
      initial: 'booked',
      finals: ['cancelled', 'done', 'noshow'],
      transitions: [
        { from: 'booked', to: 'moved', event: 'ผู้ป่วยเลื่อนนัด', rule: 'BR-1' },
        { from: 'moved', to: 'moved', event: 'เลื่อนอีกครั้ง (ครั้งที่ 2)', rule: 'BR-1' },
        { from: 'booked', to: 'cancelled', event: 'ผู้ป่วยยกเลิก' },
        { from: 'moved', to: 'cancelled', event: 'ผู้ป่วยยกเลิก' },
        { from: 'booked', to: 'done', event: 'ลงทะเบียนหน้าคลินิก' },
        { from: 'moved', to: 'done', event: 'ลงทะเบียนหน้าคลินิก' },
        { from: 'booked', to: 'noshow', event: 'เลยวันนัด' },
      ],
    },
  },
  { op: 'add', kind: 'screen', fields: { title: 'นัดของฉัน', stories: ['US-1', 'US-2'], states: [{ id: 'list', label: 'มีนัด' }, { id: 'empty', label: 'ไม่มีนัด' }] } },
  { op: 'add', kind: 'screen', fields: { title: 'เลื่อนนัด', stories: ['US-3'], states: [{ id: 'pick', label: 'เลือกวัน' }, { id: 'blocked', label: 'เลื่อนไม่ได้' }] } },
  { op: 'add', kind: 'screen', fields: { title: 'คิวที่ถูกเลื่อน (พยาบาล)', stories: ['US-6'] } },
]
/** The change of version 7: what the AI did on the BA's last message. */
const last: WsOp[] = [
  { op: 'add', kind: 'story', fields: S('ผู้ป่วย', 'เห็นจำนวนครั้งที่เลื่อนได้', 'รู้ว่ายังเลื่อนได้อีกไหม', ['แสดง "เลื่อนได้อีก n ครั้ง" ที่หน้านัด'], { feature: 'F-1', activity: 'ACT-2', step: 'ACT-2.1', slice: 'SL-1' }) },
  { op: 'update', id: 'US-3', fields: { ac: [{ id: 'AC-3.1', text: 'เลื่อนได้ไม่เกิน 2 ครั้งต่อนัด' }, { id: 'AC-3.2', text: 'เลื่อนได้ก่อนวันนัดอย่างน้อย 3 วันทำการ' }, { text: 'เกินกำหนด แสดงเบอร์โทรคลินิก' }] } },
  { op: 'add', kind: 'question', fields: { title: 'เกินกำหนดเลื่อน แสดงเบอร์โทรคลินิกไหน (คลินิกหรือ call center)?', blocks: ['US-3'] } },
]

const build = (ops: WsOp[], m: WorkspaceModel) => {
  const r = applyOps(m, ops, 'ai')
  if (r.problems.length) console.warn('sample ops refused', r.problems)
  return r.model
}
export const v6 = build(base, emptyModel())
export const v7 = build(last, v6)
export const diff7 = diffModels(v6, v7)

const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
const steps = (labels: string[]) => labels.map((label) => ({ kind: 'lookup', label, status: 'done' }))

export function sampleView(o: { noAi?: boolean; line?: boolean; ask?: boolean; drafting?: boolean } = {}): WorkspaceFullView {
  const v = baseView(o)
  if (!o.line) return v
  // An alternative looked at: its own version 8, forked from version 6.
  v.versions.push({ n: 8, summary: 'ทางเลือก: เลื่อนนัดผ่าน LINE OA แทนหน้าเว็บ', source: 'chat', authorKind: 'ai', authorName: 'วิภา ทองดี', authorId: null, agreedAt: null, agreedByName: null, agreedByEditor: false, added: 1, changed: 2, removed: 0, createdAt: at(18), alternativeId: ALT })
  v.messages.push({ id: 'm3', authorKind: 'person', authorName: 'วิภา ทองดี', authorId: null, text: 'ลองอีกแบบ: ให้ผู้ป่วยเลื่อนนัดผ่าน LINE OA แทนหน้าเว็บ', versionN: null, steps: [], alternativeId: ALT, createdAt: at(19) })
  return { ...v, headN: 8 }
}

function baseView(o: { noAi?: boolean; line?: boolean; ask?: boolean; drafting?: boolean }): WorkspaceFullView {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    kind: 'requirements',
    workItemId: '00000000-0000-4000-8000-000000000002',
    workItemTitle: 'นัดตรวจติดตามผู้ป่วยนอกออนไลน์',
    projectId: '00000000-0000-4000-8000-000000000003',
    projectName: 'OPD Digital',
    taskId: '00000000-0000-4000-8000-000000000004',
    canHandOff: true,
    readOnly: null,
    headN: 7,
    headRev: 'sample-rev-7',
    agreedN: 5,
    model: v7,
    versions: [
      { n: 1, summary: 'ฉบับแรก: จากร่างข้อกำหนดและคำตอบของผู้ขอ', source: 'seed', authorKind: 'system', authorName: null, authorId: null, agreedAt: null, agreedByName: null, agreedByEditor: false, added: 9, changed: 0, removed: 0, createdAt: at(300), alternativeId: null },
      { n: 2, summary: 'จัด story ลง story map 4 กิจกรรม 2 รุ่น', source: 'chat', authorKind: 'ai', authorName: 'วิภา ทองดี', authorId: null, agreedAt: null, agreedByName: null, agreedByEditor: false, added: 6, changed: 8, removed: 0, createdAt: at(260), alternativeId: null },
      { n: 3, summary: 'วาด flow เลื่อนนัด และ use case', source: 'chat', authorKind: 'ai', authorName: 'วิภา ทองดี', authorId: null, agreedAt: null, agreedByName: null, agreedByEditor: false, added: 4, changed: 1, removed: 0, createdAt: at(240), alternativeId: null },
      { n: 4, summary: 'แก้ชื่อกิจกรรม และย้าย US-6', source: 'edit', authorKind: 'person', authorName: 'วิภา ทองดี', authorId: null, agreedAt: null, agreedByName: null, agreedByEditor: false, added: 0, changed: 2, removed: 0, createdAt: at(200), alternativeId: null },
      { n: 5, summary: 'เพิ่มกฎเลื่อนนัด BR-1 และ NFR-1', source: 'chat', authorKind: 'ai', authorName: 'วิภา ทองดี', authorId: null, agreedAt: at(120), agreedByName: 'วิภา ทองดี', agreedByEditor: true, added: 2, changed: 1, removed: 0, createdAt: at(150), alternativeId: null },
      { n: 6, summary: 'คำตอบจากผู้ขอ 1 ข้อ', source: 'edit', authorKind: 'person', authorName: 'วิภา ทองดี', authorId: null, agreedAt: null, agreedByName: null, agreedByEditor: false, added: 0, changed: 1, removed: 0, createdAt: at(40), alternativeId: null },
      { n: 7, summary: 'เพิ่ม US-11, เกณฑ์ AC-3.3 และคำถาม Q-3', source: 'chat', authorKind: 'ai', authorName: 'วิภา ทองดี', authorId: null, agreedAt: null, agreedByName: null, agreedByEditor: false, added: 2, changed: 1, removed: 0, createdAt: at(3), alternativeId: null },
    ],
    messages: o.noAi
      ? []
      : [
          { id: 'm1', authorKind: 'person', authorName: 'วิภา ทองดี', authorId: null, text: 'ผู้ป่วยต้องเลื่อนนัดเองได้ แต่ไม่เกิน 2 ครั้ง และต้องก่อนวันนัดอย่างน้อย 3 วัน ถ้าเกินให้โทรหาพยาบาล', versionN: null, steps: [], alternativeId: null, createdAt: at(5) },
          {
            id: 'm2',
            authorKind: 'ai',
            authorName: null, authorId: null,
            text: 'นโยบาย KB-118 กำหนดไว้ 3 วันทำการ จึงใช้ตามนั้น ผมเพิ่มเกณฑ์ AC-3.3 ให้ US-3 และ story ใหม่ US-11 ให้ผู้ป่วยเห็นจำนวนครั้งที่เหลือ ส่วนกรณี "เกินกำหนด" ยังไม่ชัดว่าแสดงเบอร์โทรคลินิกหรือ call center จึงตั้งเป็นคำถาม Q-3 ไว้',
            versionN: 7,
            steps: steps(['ค้นความรู้โครงการ: "นโยบายเลื่อนนัด OPD" (KB-118)', 'อ่านข้อกำหนดฉบับ 6', 'ปรับข้อกำหนด 3 จุด', 'ตรวจข้อกำหนด: ผ่าน']),
            alternativeId: null,
            createdAt: at(3),
          },
        ],
    canEdit: true,
    ai: o.noAi ? { available: false, reason: 'no_ai', turnsLeft: 0, busy: false } : { available: true, reason: null, turnsLeft: 46, busy: false },
    teamLang: 'th',
    // 1.94.0: the BA step as one workspace has no questions task; the BA asks the requester from here.
    questionsTask: o.ask ? null : { id: '00000000-0000-4000-8000-000000000005', state: 'accepted', newAnswers: 0 },
    asking: o.ask ? { requesterName: 'สมใจ ใจดี', canAsk: true, ask: { id: '00000000-0000-4000-8000-0000000000c1', state: 'open', questionIds: ['Q-2'], sentAt: at(2), answeredAt: null, answeredN: null } } : null,
    drafting: o.drafting ?? false,
    pins: [],
    design: null,
    ...sampleScreensPart(o.line ?? false),
    ...sampleTeamPart(),
  }
}

// ---- 1.98.0: teammates (made-up people) ----

export const SAMPLE_ME = '00000000-0000-4000-8000-0000000000e1'
export function sampleTeamPart(): WorkspaceTeamPart {
  const ME = SAMPLE_ME
  const NOK = '00000000-0000-4000-8000-0000000000e2'
  const PAT = '00000000-0000-4000-8000-0000000000e3'
  return {
    access: 'owner',
    canAgree: true,
    team: {
      owner: { personId: ME, name: 'วิภา ทองดี' },
      members: [
        { personId: NOK, name: 'นก สายชล', role: 'editor', note: 'ช่วยทำหน้าจอนัดของฉัน', addedByName: 'วิภา ทองดี', addedAt: at(60), keptUntil: null },
        { personId: PAT, name: 'ภัทรา ใจดี', role: 'editor', note: null, addedByName: 'วิภา ทองดี', addedAt: at(40), keptUntil: null },
      ],
      byRole: [{ personId: '00000000-0000-4000-8000-0000000000e4', name: 'สมชาย ผู้จัดการ' }],
      canManage: true,
      max: 8,
    },
    present: [
      { personId: ME, name: 'วิภา ทองดี', tab: 'map', elementId: null, editing: false, at: new Date().toISOString() },
      { personId: NOK, name: 'นก สายชล', tab: 'map', elementId: 'US-3', editing: true, at: new Date().toISOString() },
      { personId: PAT, name: 'ภัทรา ใจดี', tab: 'screens', elementId: 'S-1', editing: false, at: new Date().toISOString() },
    ],
    screenLocks: [],
    editedSinceAgreed: { names: ['วิภา ทองดี', 'นก สายชล'], ai: true },
    turn: null,
  }
}

// ---- 1.93.0: the mock screens, pins and alternatives ----

const ALT = '00000000-0000-4000-8000-0000000000a1'
const round = (n: number, key: string, source: 'sketch' | 'runner', states: { id: string; label: string }[], min: number, status: WorkspaceScreenRound['status'] = 'ready'): WorkspaceScreenRound => ({
  id: `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`,
  screenKey: key,
  round: 1,
  source,
  status,
  versionN: 7,
  alternativeId: null,
  states,
  look: null,
  images: source === 'runner' && status === 'ready' ? [{ attachmentId: '00000000-0000-4000-8000-000000000301', title: `${key}-desktop.png` }] : [],
  agentTaskId: null,
  agentTaskState: null,
  authorName: 'วิภา ทองดี',
  note: null,
  createdAt: at(min),
})
const ROUNDS: WorkspaceScreenRound[] = [
  round(1, 'S-1', 'sketch', [{ id: 'list', label: 'มีนัด' }, { id: 'empty', label: 'ไม่มีนัด' }], 30),
  round(2, 'S-2', 'sketch', [{ id: 'pick', label: 'เลือกวัน' }, { id: 'blocked', label: 'เลื่อนไม่ได้' }], 25),
  round(3, 'S-3', 'runner', [], 2, 'pending'),
]
const pin = (n: number, x: number, y: number, body: string, who: string, kind: 'staff' | 'requester', status: 'open' | 'sent' | 'question' | 'resolved' = 'open') => ({
  id: `00000000-0000-4000-8000-0000000002${String(n).padStart(2, '0')}`,
  screenKey: 'S-2',
  roundId: ROUNDS[1]!.id,
  state: 'pick',
  x,
  y,
  elementId: null,
  body,
  authorName: who,
  authorKind: kind,
  status,
  mine: false,
  createdAt: at(10 - n),
})

function sampleScreensPart(line: boolean) {
  return {
    screens: ROUNDS,
    screenPins: [
      pin(1, 0.5, 0.36, 'ควรบอกว่าเหลือเลื่อนได้อีกกี่ครั้งตรงนี้', 'คุณสมชาย (ผู้ขอ)', 'requester'),
      pin(2, 0.74, 0.62, 'ช่องเวลาเต็มแล้ว ควรเป็นสีเทากดไม่ได้', 'วิภา ทองดี', 'staff', 'sent'),
    ],
    alternatives: [
      { id: ALT, name: 'เลื่อนผ่าน LINE OA แทนเว็บ', headN: 8, fromN: 6, state: 'open' as const, createdAt: at(20) },
      { id: '00000000-0000-4000-8000-0000000000a2', name: 'ให้พยาบาลอนุมัติทุกการเลื่อน', headN: 4, fromN: 3, state: 'parked' as const, createdAt: at(220) },
    ],
    line: line ? ALT : null,
    sketchesLeft: 17,
    autoSketch: null,
    polish: true,
  }
}

/** The sample pages (hand-written here, as the AI's sketch would be after Yoda's sanitizer: no scripts, `data-goto`). */
const PAGES: Record<string, string> = {
  'S-1': `<style>.top{background:#0B5CAD;color:#fff;padding:14px 20px;font-weight:600}.wrap{max-width:760px;margin:0 auto;padding:20px}.card{border:1px solid #D7DEE8;border-radius:10px;padding:14px 16px;margin-bottom:12px;display:flex;gap:14px;align-items:center}.date{background:#EAF2FB;border-radius:8px;padding:8px 10px;text-align:center;min-width:64px;color:#0B5CAD;font-weight:600}.grow{flex:1}.muted{color:#5B6B80;font-size:13px}.btn{border:1px solid #0B5CAD;color:#0B5CAD;background:#fff;border-radius:8px;padding:6px 12px;font:inherit}.empty{text-align:center;padding:48px 0;color:#5B6B80}</style>
<div class="top">โรงพยาบาลตัวอย่าง · นัดของฉัน</div><div class="wrap"><h2>นัดที่จะถึง</h2>
<div data-state="list"><div class="card"><div class="date">12<br>ม.ค.</div><div class="grow"><b>อายุรกรรม 2</b><div class="muted">09:30 · พญ.ตัวอย่าง สมมุติ · ห้อง 214</div><div class="muted">งดน้ำงดอาหาร 8 ชั่วโมงก่อนเจาะเลือด</div></div><button class="btn" data-goto="S-2">เลื่อนนัด</button></div>
<div class="card"><div class="date">3<br>ก.พ.</div><div class="grow"><b>ตา</b><div class="muted">13:00 · นพ.ตัวอย่าง ทดสอบ · ห้อง 108</div></div><button class="btn" data-goto="S-2">เลื่อนนัด</button></div></div>
<div data-state="empty" class="empty">ยังไม่มีนัดใน 90 วันข้างหน้า</div></div>`,
  'S-2': `<style>.top{background:#0B5CAD;color:#fff;padding:14px 20px;font-weight:600}.wrap{max-width:760px;margin:0 auto;padding:20px}.note{background:#FFF6E0;border-radius:8px;padding:10px 14px;margin:8px 0 16px}.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}.slot{border:1px solid #D7DEE8;border-radius:8px;padding:10px;text-align:center}.on{background:#0B5CAD;color:#fff;border-color:#0B5CAD}.full{background:#F1F3F6;color:#9AA6B5}.row{display:flex;gap:10px;justify-content:flex-end;margin-top:20px}.btn{border-radius:8px;padding:8px 16px;font:inherit;border:1px solid #0B5CAD;background:#fff;color:#0B5CAD}.pri{background:#0B5CAD;color:#fff}.stop{border:1px solid #E5B4B4;background:#FDF1F1;border-radius:10px;padding:16px}</style>
<div class="top">เลื่อนนัด · อายุรกรรม 2</div><div class="wrap">
<div data-state="pick"><div class="note">เลื่อนได้อีก 1 ครั้ง · ต้องก่อนวันนัดอย่างน้อย 3 วันทำการ</div><h3>เลือกวันใหม่</h3>
<div class="grid"><div class="slot">15 ม.ค.<br>09:00</div><div class="slot on">15 ม.ค.<br>10:30</div><div class="slot full">16 ม.ค.<br>เต็ม</div><div class="slot">17 ม.ค.<br>13:00</div></div>
<div class="row"><button class="btn" data-goto="S-1">ยกเลิก</button><button class="btn pri" data-goto="S-1">ยืนยันเลื่อนนัด</button></div></div>
<div data-state="blocked" class="stop"><b>เลื่อนเองไม่ได้แล้ว</b><p>นัดนี้เลื่อนครบ 2 ครั้ง หรือเหลือน้อยกว่า 3 วันทำการ กรุณาโทร 0-2xxx-xxxx (เบอร์สมมุติ)</p><button class="btn" data-goto="S-1">กลับไปนัดของฉัน</button></div></div>`,
}

let hash: Promise<string> | null = null
const runtimeHash = () => (hash ??= crypto.subtle.digest('SHA-256', new TextEncoder().encode(MOCK_RUNTIME)).then((b) => `sha256-${btoa(String.fromCharCode(...new Uint8Array(b)))}`))
/** The frame's document for a sample round, wrapped exactly as core wraps a page (the same CSP and script). */
export async function sampleDoc(roundId: string, state: string | null): Promise<WorkspaceMockDoc> {
  const r = ROUNDS.find((x) => x.id === roundId)!
  const doc = mockFrameDocument({ head: '', body: PAGES[r.screenKey] ?? '' }, { csp: mockCsp(await runtimeHash()), state: state ?? r.states[0]?.id ?? null })
  return { id: r.id, screenKey: r.screenKey, doc, states: r.states }
}

// ---- 1.119.0: screens in the look of the project's design document (made-up values) ----

const DESIGN: LookApp = {
  name: 'OPD Digital web',
  colors: [
    { name: 'primary', role: 'primary', value: '#0F766E' },
    { name: 'on-primary', role: 'on-primary', value: '#ffffff' },
    { name: 'background', role: 'background', value: '#F4F7F6' },
    { name: 'surface', role: 'surface', value: '#ffffff' },
    { name: 'text', role: 'text', value: '#17302D' },
    { name: 'border', role: 'border', value: '#CFDCD9' },
  ],
  typography: [{ name: 'body', family: 'Sarabun, sans-serif', size: '15px', weight: '400', lineHeight: '1.6' }],
  radius: [{ name: 'button', value: '999px' }],
  kit: {
    text: { h1: { size: '24px', weight: '600' } },
    button: { height: '40px', radius: '999px', padX: '20px', weight: '600', primary: 'solid', secondary: 'outline' },
    field: { height: '44px', radius: '10px', variant: 'outlined', label: 'above' },
    card: { radius: '14px', padding: '20px', border: 'none', shadow: '0 1px 3px rgba(16,48,45,.18)' },
    alert: { radius: '10px', variant: 'tonal', guess: true },
    choice: { radius: '12px', height: '64px' },
    shell: { kind: 'sidebar', navWidth: '208px', barHeight: '56px', itemRadius: '999px', navBg: '#12403B', navText: '#E2F1EE', activeBg: '#0F766E', activeText: '#ffffff', brand: 'OPD Digital', menu: [{ label: 'นัดของฉัน' }, { label: 'ผลตรวจ' }, { label: 'ข้อมูลส่วนตัว' }] },
  },
}
const LOOK_PAGES: Record<string, string> = {
  'S-1': `<div data-state="list"><h1>นัดที่จะถึง</h1><div class="y-card y-row y-between"><div class="y-grow"><h3>อายุรกรรม 2</h3><p class="y-muted">12 ม.ค. 09:30 · พญ.ตัวอย่าง สมมุติ · ห้อง 214</p></div><span class="y-chip is-success">ยืนยันแล้ว</span><button class="y-btn" type="button" data-goto="S-2">เลื่อนนัด</button></div></div><div data-state="empty" class="y-empty">ยังไม่มีนัดใน 90 วันข้างหน้า</div>`,
  'S-2': `<div data-state="pick"><h1>เลื่อนนัด อายุรกรรม 2</h1><div class="y-alert">เลื่อนได้อีก 1 ครั้ง ต้องก่อนวันนัดอย่างน้อย 3 วันทำการ</div><div class="y-card"><h2>เลือกวันใหม่</h2><div class="y-choices"><button class="y-choice" type="button">15 ม.ค.<br>09:00</button><button class="y-choice is-on" type="button">15 ม.ค.<br>10:30</button><button class="y-choice is-off" type="button">16 ม.ค.<br>เต็ม</button><button class="y-choice" type="button">17 ม.ค.<br>13:00</button></div><label class="y-field"><span class="y-label">เหตุผล</span><input class="y-input" type="text" placeholder="เช่น ติดงาน"></label><div class="y-actions"><button class="y-btn" type="button" data-goto="S-1">ยกเลิก</button><button class="y-btn is-primary" type="button" data-goto="S-1">ยืนยันเลื่อนนัด</button></div></div></div><div data-state="blocked"><div class="y-alert is-error">นัดนี้เลื่อนครบ 2 ครั้ง กรุณาโทร 0-2xxx-xxxx (เบอร์สมมุติ)</div><button class="y-btn" type="button" data-goto="S-1">กลับไปนัดของฉัน</button></div>`,
}
/** The sample's rounds and pages as core makes them from a confirmed design document, or in the neutral look. */
export function lookSample(neutral: boolean) {
  const { css, shell, ...said } = compileLook(neutral ? null : DESIGN)
  const from = neutral ? { neutral: 'unconfirmed' as const, entryId: null, version: null, app: null } : { neutral: null, entryId: '00000000-0000-4000-8000-0000000000e1', version: 3, app: DESIGN.name }
  return {
    rounds: ROUNDS.map((r) => (r.source === 'sketch' ? { ...r, look: { ...from, ...said } } : r)),
    loadDoc: async (roundId: string, state: string | null): Promise<WorkspaceMockDoc> => {
      const r = ROUNDS.find((x) => x.id === roundId)!
      const body = composeShell(shell, { title: r.screenKey === 'S-2' ? 'เลื่อนนัด' : 'นัดของฉัน', active: 'นัดของฉัน', content: LOOK_PAGES[r.screenKey] ?? '' })
      return { id: r.id, screenKey: r.screenKey, doc: mockFrameDocument({ head: '', body }, { csp: mockCsp(await runtimeHash()), lookCss: css, state: state ?? r.states[0]?.id ?? null }), states: r.states }
    },
  }
}

/** The requester's plain view of the same requirement. */
export function samplePlainView(): WorkspacePlainView {
  const model = plainModel(v7)
  return {
    workspaceId: '00000000-0000-4000-8000-000000000001',
    versionN: 5,
    agreed: true,
    projectName: 'OPD Digital',
    model,
    questions: [{ id: 'Q-3', title: 'เกินกำหนดเลื่อน แสดงเบอร์โทรคลินิกไหน (คลินิกหรือ call center)?', blocks: ['US-3'] }],
    screens: ROUNDS.filter((r) => r.status === 'ready'),
    pins: [{ ...sampleScreensPart(false).screenPins[0]!, mine: true }, { ...sampleScreensPart(false).screenPins[0]!, id: '00000000-0000-4000-8000-000000000299', screenKey: null, roundId: null, state: null, x: null, y: null, elementId: 'US-3', body: 'ถ้าเลื่อนครบแล้ว อยากให้มีปุ่มโทรหาคลินิกเลย', mine: true }],
    canPin: true,
  }
}

export function sampleDocument(): WorkspaceDocument {
  const o = { lang: 'th', title: 'นัดตรวจติดตามผู้ป่วยนอกออนไลน์', versionN: 5, agreedAt: new Date().toISOString(), systemName: 'OPD Digital', intro: 'ระบบนี้ให้ผู้ป่วยนอกดู เลื่อน และยกเลิกนัดตรวจติดตามได้เอง ตามนโยบายเลื่อนนัด (KB-118) เพื่อลดผู้ป่วยที่ไม่มาตามนัด (G-1)' } as const
  return {
    n: 5,
    markdown: srsMarkdown(v6, o),
    parts: srsParts(v6, o),
    checks: srsChecks(v6, true),
    aiIntro: true,
  }
}

/** 1.125.1: what the workspace has that the agreed version's document does not. */
export function sampleBehind(n: number): WorkspaceBehind {
  return {
    n,
    state: 'sample',
    canUpdate: true,
    total: 3,
    changes: [
      { id: 'S-1', kind: 'screen', change: 'changed', title: 'รายการนัดของฉัน', picture: true, content: false, part: 'requirements' },
      { id: 'S-2', kind: 'screen', change: 'changed', title: 'เลื่อนนัด', picture: true, content: true, part: 'requirements' },
      { id: 'US-6', kind: 'story', change: 'added', title: 'รับการแจ้งเตือนก่อนวันนัด', picture: false, content: true, part: 'requirements' },
    ],
  }
}

// ---- 1.94.0: the requester's answer page (questions sent from the workspace) ----

/** What the requester sees: only the questions and what each one holds up, in plain words. */
export function sampleAsk(state: 'open' | 'answered' = 'open'): RequesterAsk {
  const answered = state === 'answered'
  return {
    id: '00000000-0000-4000-8000-0000000000c1',
    state,
    workItemId: '00000000-0000-4000-8000-000000000002',
    workItemTitle: 'นัดตรวจติดตามผู้ป่วยนอกออนไลน์',
    projectName: 'OPD Digital',
    askedBy: 'วิภา ทองดี',
    note: 'ช่วยตอบภายในวันศุกร์นี้ เพื่อให้ทันประชุมสรุปขอบเขต',
    sentAt: at(2),
    answeredAt: answered ? at(1) : null,
    questions: [
      {
        id: 'Q-2',
        question: 'ถ้าผู้ป่วยเลื่อนนัดเกินกำหนด ให้ติดต่อเบอร์ไหนของคลินิก',
        blocks: [
          { id: 'US-3', kind: 'story', title: 'เลื่อนนัดเอง', lines: ['ในฐานะ ผู้ป่วยนอก ต้องการ เลื่อนนัดตรวจติดตามเอง เพื่อ ไม่ต้องโทรหาคลินิก', '• เลื่อนได้ไม่เกิน 2 ครั้งต่อนัด', '• เลื่อนได้ก่อนวันนัดอย่างน้อย 3 วัน'] },
        ],
        answer: answered ? 'เบอร์คลินิกอายุรกรรม 02-201-1234 ต่อ 5' : null,
        teamDecides: false,
      },
      {
        id: 'Q-4',
        question: 'นับวันหยุดราชการเป็นวันที่เลื่อนได้หรือไม่',
        blocks: [{ id: 'FL-1', kind: 'flow', title: 'เลื่อนนัด', lines: ['• เลือกนัดที่จะเลื่อน', '• เลือกวันใหม่', '• ยืนยัน'] }],
        answer: answered ? '' : null,
        teamDecides: answered,
      },
      { id: 'Q-5', question: 'ต้องแจ้งเตือนผู้ป่วยทาง SMS ด้วยหรือไม่', blocks: [], answer: null, teamDecides: false },
    ],
  }
}
