import { applyOps, designChecks, designMarkdown, designParts, diffModels, seedDesign, type WorkspaceDocument, type WorkspaceModel, type WorkspaceTeamPart, type WorkspaceView, type WsOp } from '@yoda/shared'
import { sampleView, v6 } from './sample'

/**
 * Sample data for the design workspace screenshots and tests (1.92.0): the SA's design of the OPD follow-up booking,
 * built on the agreed requirement (version 5 of the requirements sample) with the same operations the AI and people send.
 */
const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString()

const first: WsOp[] = [
  { op: 'add', kind: 'component', fields: { title: 'เว็บผู้ป่วย (OPD Portal)', type: 'app', tech: 'Nuxt' }, as: '$web' },
  { op: 'add', kind: 'component', fields: { title: 'บริการนัดหมาย', type: 'service', tech: 'Node / Fastify', stories: ['US-1', 'US-3', 'US-4'] }, as: '$svc' },
  { op: 'add', kind: 'component', fields: { title: 'ฐานข้อมูลนัด', type: 'database', tech: 'PostgreSQL' }, as: '$db' },
  { op: 'add', kind: 'component', fields: { title: 'งานส่ง SMS เตือน', type: 'job', tech: 'cron 18:00', stories: ['US-5'] }, as: '$job' },
  { op: 'add', kind: 'component', fields: { title: 'SMS Gateway', type: 'external' }, as: '$sms' },
  { op: 'add', kind: 'component', fields: { title: 'ระบบ HIS', type: 'external', tech: 'HL7 FHIR' }, as: '$his' },
  { op: 'update', id: '$web', fields: { uses: [{ to: '$svc', label: 'REST' }] } },
  { op: 'update', id: '$svc', fields: { uses: [{ to: '$db' }, { to: '$his', label: 'ตารางแพทย์' }] } },
  { op: 'update', id: '$job', fields: { uses: [{ to: '$db' }, { to: '$sms', label: 'ส่ง SMS' }] } },
  {
    op: 'add',
    kind: 'table',
    fields: {
      title: 'appointment',
      existing: true,
      stories: ['US-1', 'US-3', 'US-4'],
      columns: [
        { name: 'id', type: 'uuid', key: 'pk', nullable: false, mark: 'existing' },
        { name: 'patient_id', type: 'uuid', key: 'fk', nullable: false, mark: 'existing' },
        { name: 'starts_at', type: 'timestamptz', nullable: false, mark: 'existing' },
        { name: 'reschedule_count', type: 'smallint', nullable: false, mark: 'new', note: 'เลื่อนได้ไม่เกิน 2 ครั้ง (BR-1)' },
        { name: 'status', type: 'text', nullable: false, mark: 'changed', note: 'เพิ่มค่า cancelled_by_patient' },
      ],
    },
  },
  { op: 'add', kind: 'api', fields: { title: 'นัดที่จะถึงของฉัน', method: 'GET', path: '/appointments/upcoming', component: '$svc', stories: ['US-1', 'US-2'], response: 'รายการนัด 90 วันข้างหน้า' } },
  { op: 'add', kind: 'api', fields: { title: 'เลื่อนนัด', method: 'POST', path: '/appointments/{id}/reschedule', component: '$svc', stories: ['US-3'], request: 'ช่องเวลาใหม่', errors: '409 เลื่อนครบ 2 ครั้ง · 422 น้อยกว่า 3 วันทำการ' } },
  {
    op: 'add',
    kind: 'sequence',
    fields: {
      title: 'ผู้ป่วยเลื่อนนัด',
      participants: ['A-1', '$web', '$svc', '$db', '$his'],
      stories: ['US-3'],
      messages: [
        { from: 'A-1', to: '$web', label: 'เลือกช่องเวลาใหม่' },
        { from: '$web', to: '$svc', label: 'POST /appointments/{id}/reschedule' },
        { from: '$svc', to: '$db', label: 'ตรวจ reschedule_count < 2', group: 'transaction' },
        { from: '$svc', to: '$db', label: 'บันทึกนัดใหม่', group: 'transaction' },
        { from: '$svc', to: '$his', label: 'แจ้งเปลี่ยนนัด', kind: 'async' },
        { from: '$svc', to: '$web', label: '200 นัดใหม่', kind: 'reply' },
      ],
    },
  },
  { op: 'add', kind: 'decision', fields: { title: 'นับครั้งที่เลื่อนในตารางนัด ไม่แยกตารางประวัติ', context: 'ต้องตรวจกฎ BR-1 ทุกครั้งที่เลื่อน', options: [{ title: 'ตารางประวัติการเลื่อน', why: 'ต้อง join ทุกครั้ง ช้ากว่า' }], status: 'accepted' } },
  { op: 'add', kind: 'risk', fields: { title: 'HIS ตอบช้าช่วงเช้า', level: 'high', mitigation: 'ส่งแบบไม่รอ (queue) และลองใหม่ 3 ครั้ง' } },
  { op: 'add', kind: 'impact', fields: { title: 'apps/api/src/appointments/reschedule.ts', area: 'file', change: 'new' } },
  { op: 'add', kind: 'impact', fields: { title: 'apps/api/src/appointments/routes.ts', area: 'file', change: 'changed' } },
  { op: 'add', kind: 'impact', fields: { title: 'jobs/sms-reminder', area: 'job', change: 'new' } },
]
const second: WsOp[] = [
  { op: 'add', kind: 'api', fields: { title: 'ยกเลิกนัด', method: 'DELETE', path: '/appointments/{id}', component: 'C-2', stories: ['US-4'] } },
  { op: 'update', id: 'SEQ-1', fields: { detail: 'กฎ 3 วันทำการตาม KB-118' } },
]

/** Version 1: the agreed requirement copied in; then the AI's draft (2) and the SA's change (3). */
export const d1: WorkspaceModel = seedDesign(v6, { workspaceId: '00000000-0000-4000-8000-000000000001', n: 5 })
export const d2 = applyOps(d1, first, 'ai').model
export const d3 = applyOps(d2, second, 'person').model
export const diffD3 = diffModels(d2, d3)

export function designView(o: { reviewer?: boolean; newer?: boolean } = {}): WorkspaceView & WorkspaceTeamPart {
  const base = sampleView()
  return {
    ...base,
    id: '00000000-0000-4000-8000-000000000011',
    kind: 'design',
    taskId: '00000000-0000-4000-8000-000000000014',
    headN: 3,
    agreedN: 2,
    model: d3,
    canEdit: !o.reviewer,
    canAgree: !o.reviewer,
    access: o.reviewer ? 'viewer' : 'owner',
    canHandOff: !o.reviewer,
    questionsTask: null,
    versions: [
      { n: 1, summary: 'ฉบับแรก: จากข้อกำหนดที่ยืนยันแล้ว (ฉบับ 5) และรายงานสำรวจระบบเดิม', source: 'seed', authorKind: 'system', authorName: null, authorId: null, agreedAt: null, agreedByName: null, agreedByEditor: false, added: 3, changed: 0, removed: 0, createdAt: at(200), alternativeId: null },
      { n: 2, summary: 'ร่างการออกแบบ: 6 ส่วนประกอบ ตาราง appointment, 2 API, sequence เลื่อนนัด', source: 'chat', authorKind: 'ai', authorName: 'สมชาย ใจดี', authorId: null, agreedAt: at(60), agreedByName: 'สมชาย ใจดี', agreedByEditor: true, added: 14, changed: 0, removed: 0, createdAt: at(180), alternativeId: null },
      { n: 3, summary: 'เพิ่ม API ยกเลิกนัด', source: 'edit', authorKind: 'person', authorName: 'สมชาย ใจดี', authorId: null, agreedAt: null, agreedByName: null, agreedByEditor: false, added: 1, changed: 1, removed: 0, createdAt: at(10), alternativeId: null },
    ],
    messages: [
      { id: 'd1', authorKind: 'person', authorName: 'สมชาย ใจดี', authorId: null, text: 'ใช้ตาราง appointment เดิม เพิ่มตัวนับการเลื่อน และแจ้ง HIS แบบไม่รอ', versionN: null, steps: [], createdAt: at(185), alternativeId: null },
      {
        id: 'd2',
        authorKind: 'ai',
        authorName: null, authorId: null,
        text: 'รายงานสำรวจพบตาราง appointment และ routes.ts อยู่แล้ว ผมเพิ่มคอลัมน์ reschedule_count, API เลื่อนนัด และ sequence SEQ-1 ที่ตรวจกฎ BR-1 ใน transaction เดียว ส่วน US-4 และ US-7 ยังไม่มีส่วนใดรองรับ',
        versionN: 2,
        steps: [{ kind: 'lookup', label: 'อ่านข้อกำหนดฉบับ 5 และรายงานสำรวจระบบ', status: 'done' }, { kind: 'workspace', label: 'ปรับการออกแบบ 14 จุด', status: 'done' }, { kind: 'workspace', label: 'ตรวจการออกแบบ: 3 ข้อยังขาด', status: 'done' }],
        createdAt: at(180),
        alternativeId: null,
      },
    ],
    pins: [
      { id: '00000000-0000-4000-8000-0000000000a1', kind: 'review', elementId: 'API-2', text: 'ควรตรวจ 3 วันทำการที่ฝั่ง server ด้วย ไม่ใช่แค่หน้าเว็บ', authorName: 'ธนา (DEV)', versionN: 3, createdAt: at(5), resolvedAt: null },
      { id: '00000000-0000-4000-8000-0000000000a2', kind: 'review', elementId: 'TB-1', text: 'reschedule_count ต้องมี default 0', authorName: 'ธนา (DEV)', versionN: 3, createdAt: at(4), resolvedAt: null },
    ],
    design: {
      requirementsId: '00000000-0000-4000-8000-000000000001',
      newerAgreedN: o.newer ? 7 : null,
      canPin: true,
      sendBackTo: o.reviewer ? null : { key: 'requirements', name: 'เก็บความต้องการ' },
    },
  }
}

export function designDocument(): WorkspaceDocument {
  const o = { lang: 'th', title: 'นัดตรวจติดตามผู้ป่วยนอกออนไลน์', versionN: 2, agreedAt: new Date().toISOString(), intro: 'ออกแบบบนระบบ OPD เดิม: เพิ่มบริการนัดหมาย ใช้ตาราง appointment เดิม และแจ้ง HIS แบบไม่รอ' } as const
  return { n: 2, markdown: designMarkdown(d2, o), parts: designParts(d2, o), checks: designChecks(d2, true, 2), aiIntro: true }
}
