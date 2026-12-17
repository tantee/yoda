import { applyOps, diffModels, emptyModel, srsChecks, srsMarkdown, srsParts, type WorkspaceDocument, type WorkspaceModel, type WorkspaceView, type WsOp } from '@yoda/shared'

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

export function sampleView(o: { noAi?: boolean } = {}): WorkspaceView {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    kind: 'requirements',
    workItemId: '00000000-0000-4000-8000-000000000002',
    workItemTitle: 'นัดตรวจติดตามผู้ป่วยนอกออนไลน์',
    projectId: '00000000-0000-4000-8000-000000000003',
    projectName: 'OPD Digital',
    taskId: '00000000-0000-4000-8000-000000000004',
    canHandOff: true,
    headN: 7,
    agreedN: 5,
    model: v7,
    versions: [
      { n: 1, summary: 'ฉบับแรก: จากร่างข้อกำหนดและคำตอบของผู้ขอ', source: 'seed', authorKind: 'system', authorName: null, agreedAt: null, added: 9, changed: 0, removed: 0, createdAt: at(300) },
      { n: 2, summary: 'จัด story ลง story map 4 กิจกรรม 2 รุ่น', source: 'chat', authorKind: 'ai', authorName: 'วิภา ทองดี', agreedAt: null, added: 6, changed: 8, removed: 0, createdAt: at(260) },
      { n: 3, summary: 'วาด flow เลื่อนนัด และ use case', source: 'chat', authorKind: 'ai', authorName: 'วิภา ทองดี', agreedAt: null, added: 4, changed: 1, removed: 0, createdAt: at(240) },
      { n: 4, summary: 'แก้ชื่อกิจกรรม และย้าย US-6', source: 'edit', authorKind: 'person', authorName: 'วิภา ทองดี', agreedAt: null, added: 0, changed: 2, removed: 0, createdAt: at(200) },
      { n: 5, summary: 'เพิ่มกฎเลื่อนนัด BR-1 และ NFR-1', source: 'chat', authorKind: 'ai', authorName: 'วิภา ทองดี', agreedAt: at(120), added: 2, changed: 1, removed: 0, createdAt: at(150) },
      { n: 6, summary: 'คำตอบจากผู้ขอ 1 ข้อ', source: 'edit', authorKind: 'person', authorName: 'วิภา ทองดี', agreedAt: null, added: 0, changed: 1, removed: 0, createdAt: at(40) },
      { n: 7, summary: 'เพิ่ม US-11, เกณฑ์ AC-3.3 และคำถาม Q-3', source: 'chat', authorKind: 'ai', authorName: 'วิภา ทองดี', agreedAt: null, added: 2, changed: 1, removed: 0, createdAt: at(3) },
    ],
    messages: o.noAi
      ? []
      : [
          { id: 'm1', authorKind: 'person', authorName: 'วิภา ทองดี', text: 'ผู้ป่วยต้องเลื่อนนัดเองได้ แต่ไม่เกิน 2 ครั้ง และต้องก่อนวันนัดอย่างน้อย 3 วัน ถ้าเกินให้โทรหาพยาบาล', versionN: null, steps: [], createdAt: at(5) },
          {
            id: 'm2',
            authorKind: 'ai',
            authorName: null,
            text: 'นโยบาย KB-118 กำหนดไว้ 3 วันทำการ จึงใช้ตามนั้น ผมเพิ่มเกณฑ์ AC-3.3 ให้ US-3 และ story ใหม่ US-11 ให้ผู้ป่วยเห็นจำนวนครั้งที่เหลือ ส่วนกรณี "เกินกำหนด" ยังไม่ชัดว่าแสดงเบอร์โทรคลินิกหรือ call center จึงตั้งเป็นคำถาม Q-3 ไว้',
            versionN: 7,
            steps: steps(['ค้นความรู้โครงการ: "นโยบายเลื่อนนัด OPD" (KB-118)', 'อ่านข้อกำหนดฉบับ 6', 'ปรับข้อกำหนด 3 จุด', 'ตรวจข้อกำหนด: ผ่าน']),
            createdAt: at(3),
          },
        ],
    canEdit: true,
    ai: o.noAi ? { available: false, reason: 'no_ai', turnsLeft: 0, busy: false } : { available: true, reason: null, turnsLeft: 46, busy: false },
    teamLang: 'th',
    questionsTask: { id: '00000000-0000-4000-8000-000000000005', state: 'accepted', newAnswers: 0 },
    pins: [],
    design: null,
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
