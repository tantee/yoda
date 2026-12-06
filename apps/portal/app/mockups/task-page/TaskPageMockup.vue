<script setup lang="ts">
import type { Attachment, BriefingSource, TaskKudos, TaskTip, FoundDefect, RequirementsData, TaskBriefingResponse, TaskInput, TaskViewData, TaskWithContext, TemplateTask, WorkItemCode } from '@yoda/shared'
import { composeResultText } from '@yoda/shared'
import MockShell from '../task-views/MockShell.vue'
import { checkItems, formViewOf, galleryImages, initialViewData, nextAction, plainBriefing } from '~/utils/taskView'
import { checklistCases } from '~/utils/testCases'
import type { KudosDraft } from '~/utils/motivation'

/**
 * Phase A screenshots (docs/design/task-views-proposal.md): the task page's real phase-A components (progress, plain
 * briefing, the four forms, done-when items, example, submit preview) laid out as on /todo/:id, with sample data.
 * Registered by `nuxt dev` only (nuxt.config.ts): /_mockups/task-page/<view>[?preview=1]. Nothing calls core.
 * Phase B: `?ai=1` shows the AI briefing (and ถาม AI with one answer), `?ai=pending` the plain one being summarized,
 * `?ai=noai` a project without AI, `?ai=open` the AI briefing unfolded.
 * Phase C: intake, design, test-cases, code-review, verify (with evidence), deploy and acceptance, and `editor` (the
 * workflow editor's task page section).
 * Phase D: `?d=1` adds ทำได้ดี (or ขอบคุณทีม for the requester) above the decision buttons, the kudos already given
 * on the task under the work card, and the learning tips in the side column (`?d=sent` as after a send-back).
 */
const route = useRoute()
const { t, te, locale } = useI18n()
const key = computed(() => (typeof route.params.view === 'string' ? route.params.view : 'requirements'))
const preview = computed(() => route.query.preview === '1')

const L = (th: string, en = th) => ({ th, en })
const inp = (key: string, title: string, text: string, over: Partial<TaskInput> = {}): TaskInput =>
  ({ templateTaskKey: key, title: L(title), kind: null, executor: 'ai', result: { text, attachmentIds: [] }, attachments: [], ...over }) as TaskInput

const steps = (current: number) =>
  ['รับเรื่อง', 'ข้อกำหนด', 'ออกแบบ', 'พัฒนา', 'ทดสอบ', 'ส่งมอบ'].map((n, i) => ({ key: `s${i}`, name: L(n), status: (i < current ? 'done' : i === current ? 'current' : 'pending') as 'done' | 'current' | 'pending' }))

const description = 'คลินิกได้รับโทรศัพท์ขอเลื่อนนัดวันละกว่า 80 สาย ผู้ป่วยต้องรอสายนาน อยากให้ผู้ป่วยนัดและเลื่อนนัดเองผ่าน LINE ได้\n\nรายละเอียดเพิ่มเติม…'
const draftReq = `## ร่างข้อกำหนด
US-1 ผู้ป่วยเลือกวันนัดเอง

## คำถามถึงผู้ขอ
- นัดล่วงหน้าได้สูงสุดกี่วัน
- ผู้ป่วยเลื่อนนัดได้กี่ครั้ง
- ต้องแจ้งเตือนทาง SMS ด้วยไหม`
const tests = `- TC-1: ผู้ป่วยเลือกวันว่างแล้วได้รับการยืนยัน [UAT]
- TC-2: วันที่เต็มแสดงวันว่างถัดไป 3 วัน [UAT]
- TC-3: เลื่อนนัดเกิน 2 ครั้งระบบแจ้งให้โทรหาคลินิก
- TC-4: ข้อความเตือนส่งก่อนวันนัด 1 วัน`

const REQS: RequirementsData = {
  view: 'requirements', version: 1,
  stories: [
    { id: 'US-1', role: 'ผู้ป่วยที่ผูก LINE แล้ว', want: 'เลือกวันและเวลานัดเอง', so: 'ไม่ต้องโทรมาที่คลินิก', ac: [{ id: 'AC-1.1', text: 'เมื่อวันที่เลือกเต็ม ระบบเสนอวันว่างถัดไป 3 วัน' }, { id: 'AC-1.2', text: 'นัดได้ 1 วันทำการถึง 30 วันข้างหน้า' }] },
    { id: 'US-2', role: 'ผู้ป่วยที่นัดแล้ว', want: 'ได้รับข้อความเตือนก่อนวันนัด 1 วัน', so: 'ไม่ลืมมาตามนัด', ac: [{ id: 'AC-2.1', text: 'ส่งทาง LINE เวลา 09:00 ของวันก่อนนัด' }] },
  ],
  outOfScope: ['การชำระเงินออนไลน์'], openQuestions: [],
}
const intakeText = `ผู้ป่วยโทรมาขอเลื่อนนัดวันละกว่า 80 สาย อยากให้ผู้ป่วยนัดและเลื่อนนัดเองผ่าน LINE

ประเภท / Type: ขอปรับปรุงระบบ / Change to a system
ความเร่งด่วน / Urgency: ปกติ / normal

ระบบที่เกี่ยวข้อง / System:
> ระบบนัดหมาย OPD และ LINE OA ของโรงพยาบาล

ผู้ใช้ / Users:
> ผู้ป่วยนอกคลินิกอายุรกรรม

ต้องการภายใน / Wanted by:
(ผู้ขอไม่ทราบ / not known)`
const designText = `## ภาพรวม
ผู้ป่วยนัดผ่าน LINE OA โดยเรียก API ของระบบนัดหมาย OPD

## หน้าจอ
หน้าเลือกวัน หน้าเลือกเวลา และหน้ายืนยัน (ดูภาพ)

## ข้อมูล
เพิ่มตาราง \`line_bookings\` เก็บ LINE user id กับเลขนัด

## API และระบบที่เชื่อม
- \`GET /slots?clinic=&date=\`
- \`POST /appointments\`

## ความเสี่ยง
ผู้ป่วยผูก LINE ผิดคน: ต้องยืนยันด้วยวันเกิดและเลข HN 4 หลักท้าย`
const shot = (id: string, name: string): Attachment => ({ id, projectId: 'p', conversationId: null, workItemId: 'w', taskId: null, fileName: name, contentType: 'image/svg+xml', sizeBytes: 1, noAi: false, hasText: false, uploadedById: null, uploadedByName: '', createdAt: '' }) as Attachment
const screen = (title: string, color: string) => `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="390" height="300"><rect width="390" height="300" fill="#f4f6fb"/><rect width="390" height="48" fill="${color}"/><text x="16" y="30" font-family="sans-serif" font-size="16" fill="#fff">${title}</text><rect x="16" y="72" width="358" height="40" rx="8" fill="#fff" stroke="#ccd"/><rect x="16" y="124" width="358" height="40" rx="8" fill="#fff" stroke="#ccd"/><rect x="16" y="236" width="358" height="44" rx="22" fill="${color}"/></svg>`)}`
const shots = [shot('m1', 'เลือกวัน-mobile.png'), shot('m2', 'เลือกเวลา-mobile.png'), shot('m3', 'ยืนยันนัด-mobile.png')]
const shotUrls: Record<string, string> = { m1: screen('เลือกวันนัด', '#06c755'), m2: screen('เลือกเวลา', '#06c755'), m3: screen('ยืนยันนัด', '#3949ab') }
const files = [shot('e1', 'tc3-เลื่อนครั้งที่3.png'), shot('e2', 'tc1-ยืนยัน.png')]
const defects: FoundDefect[] = [{ workItemId: 'd1', title: 'เลื่อนนัดครั้งที่ 3 ไม่มีข้อความแจ้ง', severity: 'major', blocksRelease: false, blocking: false, state: 'active', createdAt: '' }]
const code: WorkItemCode = {
  repos: [], issues: [], connected: true, imported: null,
  mergeRequests: [{ id: 'mr1', repoId: 'r', mrIid: 42, title: 'นัดผ่าน LINE: เลือกวัน เลื่อนนัด และเตือนนัด', url: 'https://git.example/opd/-/merge_requests/42', state: 'opened', sourceBranch: 'yoda/line-booking', pipeline: 'success', updatedAt: '', changedFiles: ['src/appointments/cancel.ts', 'src/appointments/slots.ts', 'src/line/webhook.ts', 'src/line/reminder.job.ts', 'test/appointments/slots.test.ts'] }],
}

type Sample = { task: TaskWithContext; requester?: boolean; step: number; data?: (d: TaskViewData) => TaskViewData; text?: string; ticked?: number[] }
const base = { id: 'mock', state: 'in_progress', projectId: 'p', projectName: 'ระบบนัดหมายผู้ป่วยนอก', workItemId: 'w', workItemTitle: 'ผู้ป่วยนัดและเลื่อนนัดเองผ่าน LINE', checklist: [], example: null, feedback: null } as const
const SAMPLES: Record<string, Sample> = {
  intake: {
    step: 0,
    task: {
      ...base, key: 'accept-intake', type: 'approval', view: 'intake', title: L('รับเรื่องเข้าระบบ'),
      instructions: L('ตรวจสรุปคำขอที่ผู้ขอยืนยันแล้ว เติมสิ่งที่ขาด แล้วรับเรื่องหรือขอข้อมูลเพิ่ม'),
      inputs: [inp('ai-intake', 'สรุปคำขอจากผู้ช่วย AI (ผู้ขอยืนยันแล้ว)', intakeText, { result: { text: intakeText, attachmentIds: [], missing: ['มีกี่คลินิกที่จะใช้', 'ต้องรองรับผู้ป่วยที่ไม่มี LINE ไหม'] } })],
    } as unknown as TaskWithContext,
    data: d => (d.view === 'intake' ? { ...d, gaps: d.gaps.map((g, i) => (i === 1 ? { ...g, ask: false } : g)) } : d),
  },
  design: {
    step: 2,
    task: {
      ...base, key: 'approve-design', type: 'approval', view: 'design', title: L('อนุมัติแบบระบบ'),
      instructions: L('ตรวจแบบระบบทีละส่วน ให้ผลแต่ละส่วน แล้วอนุมัติหรือส่งกลับ'),
      inputs: [inp('draft-design', 'แบบระบบ (AI)', designText, { kind: 'design', attachments: shots })],
    } as unknown as TaskWithContext,
    data: d => (d.view === 'design'
      ? { ...d, sections: d.sections.map(x => (x.key === 'overview' ? { ...x, verdict: 'ok' } : x.key === 'data' ? { ...x, verdict: 'comments', comment: 'ตาราง line_bookings ต้องมี index ที่ line_user_id' } : x.key === 'screens' ? { ...x, verdict: 'ok' } : x)),
          diagram: { nodes: [{ id: 'B1', label: 'ผู้ป่วยใน LINE' }, { id: 'B2', label: 'LINE OA webhook' }, { id: 'B3', label: 'API นัดหมาย OPD' }, { id: 'B4', label: 'ฐานข้อมูลนัด' }], edges: [{ from: 'B1', to: 'B2', label: 'เลือกวัน' }, { from: 'B2', to: 'B3', label: 'POST' }, { from: 'B3', to: 'B4', label: null }] } }
      : d),
  },
  'test-cases': {
    step: 3,
    task: {
      ...base, key: 'write-tests', type: 'human', view: 'test-cases', title: L('ทำกรณีทดสอบ'),
      instructions: L('เขียนกรณีทดสอบจากเกณฑ์ยอมรับให้ครบ ระบุข้อที่ให้ผู้ขอลองเอง'),
      inputs: [inp('clarify-requirements', 'ข้อกำหนด', 'US-1, US-2', { executor: 'human', kind: 'requirements', result: { text: 'US-1, US-2', attachmentIds: [], data: REQS } })],
    } as unknown as TaskWithContext,
    data: d => (d.view === 'test-cases'
      ? { ...d, cases: d.cases.slice(0, 2).map((c, i) => (i === 0 ? { ...c, steps: 'เปิด LINE OA › นัดหมาย › เลือกวันที่เต็ม', expected: 'แสดงวันว่างถัดไป 3 วัน', priority: 'high' as const, uat: true } : { ...c, steps: 'เลือกวันที่ 31 วันข้างหน้า', expected: 'ระบบไม่ให้เลือก' })) }
      : d),
  },
  'code-review': {
    step: 3,
    task: {
      ...base, key: 'review-code', type: 'review', view: 'code-review', title: L('ตรวจโค้ด'),
      instructions: L('ตรวจโค้ดที่ AI เขียนตามแบบระบบ ถ้าต้องแก้ ให้เขียนความเห็นพร้อมไฟล์และบรรทัดแล้วส่งให้ AI แก้'),
      inputs: [inp('implement', 'โค้ดจาก AI', 'เพิ่มการนัดผ่าน LINE ใน MR !42 เทสต์ผ่าน 48 ข้อ')],
    } as unknown as TaskWithContext,
    data: d => (d.view === 'code-review' ? { ...d, checks: ['design', 'pipeline'], comments: [{ file: 'src/appointments/cancel.ts', line: 88, text: 'บรรทัดล็อกพิมพ์ HN ผู้ป่วย ให้ล็อกเลขนัดแทน' }, { file: 'src/line/reminder.job.ts', line: null, text: 'ยังไม่มีเทสต์ของการส่งข้อความเตือน' }] } : d),
  },
  deploy: {
    step: 5,
    task: {
      ...base, key: 'deploy-production', type: 'human', view: 'deploy', title: L('นำขึ้นระบบจริง'),
      instructions: L('นำขึ้นระบบจริงตามขั้นตอน ติ๊กทีละขั้น และแนบลิงก์ pipeline กับ release notes'),
      inputs: [inp('approve-release', 'อนุมัติขึ้นระบบจริง', 'อนุมัติ หลัง 18:00 น.', { executor: 'human', result: { text: 'อนุมัติ หลัง 18:00 น.', attachmentIds: [], decision: 'approve' } })],
    } as unknown as TaskWithContext,
    data: d => (d.view === 'deploy' ? { ...d, steps: d.steps.map((x, i) => (i < 3 ? { ...x, doneAt: `2026-12-07T11:0${i * 3}:00.000Z` } : x)), links: [{ title: 'Pipeline #1287', url: 'https://git.example/opd/-/pipelines/1287' }, { title: 'Release notes 2.4.0', url: 'https://git.example/opd/-/releases/2.4.0' }] } : d),
  },
  acceptance: {
    step: 5,
    requester: true,
    task: {
      ...base, key: 'accept-delivery', type: 'approval', view: 'acceptance', title: L('ตรวจรับงาน'),
      instructions: L('ลองใช้งานสิ่งที่ส่งมอบ แล้วรับงานหรือบอกว่ายังขาดอะไร'),
      inputs: [inp('release-notes', 'สิ่งที่ส่งมอบ', 'ผู้ป่วยนัดและเลื่อนนัดผ่าน LINE ได้แล้ว และได้ข้อความเตือนก่อนวันนัด 1 วัน', { executor: 'human' })],
      delivery: { items: ['เลือกวันและเวลานัดเอง', 'ได้รับข้อความเตือนก่อนวันนัด 1 วัน'], outOfScope: ['การชำระเงินออนไลน์'] },
    } as unknown as TaskWithContext,
    data: d => (d.view === 'acceptance' ? { ...d, items: d.items.map((x, i) => (i === 0 ? { ...x, ok: true } : x)) } : d),
  },
  requirements: {
    step: 1,
    task: {
      ...base, key: 'clarify-requirements', type: 'human', view: 'requirements', title: L('ทำข้อกำหนดให้ชัด'),
      instructions: L('อ่านคำขอและร่างข้อกำหนดจาก AI แล้วเขียนเรื่องผู้ใช้พร้อมเกณฑ์การยอมรับที่ทดสอบได้ ระบุสิ่งที่ไม่ทำ และคำถามที่ต้องถามผู้ขอ'),
      inputs: [inp('draft-requirements', 'ร่างข้อกำหนด (AI)', draftReq, { kind: 'requirements' })],
      checklist: [L('ทบทวนกับหัวหน้าคลินิกแล้ว', 'Reviewed with the clinic head')],
    } as unknown as TaskWithContext,
    data: d => (d.view === 'requirements'
      ? { ...d, stories: [
          { id: 'US-1', role: 'ผู้ป่วยที่ผูก LINE แล้ว', want: 'เลือกวันและเวลานัดเอง', so: 'ไม่ต้องโทรมาที่คลินิก', ac: [{ id: 'AC-1.1', text: 'เมื่อวันที่เลือกเต็ม ระบบเสนอวันว่างถัดไป 3 วัน' }, { id: 'AC-1.2', text: 'นัดได้ 1 วันทำการถึง 30 วันข้างหน้า' }] },
          { id: 'US-2', role: 'ผู้ป่วยที่นัดแล้ว', want: 'ได้รับข้อความเตือนก่อนวันนัด 1 วัน', so: 'ไม่ลืมมาตามนัด', ac: [{ id: 'AC-2.1', text: '' }] },
        ], outOfScope: ['การชำระเงินออนไลน์'], openQuestions: ['ผู้ป่วยเลื่อนนัดได้กี่ครั้ง'] }
      : d),
  },
  questions: {
    step: 1,
    requester: true,
    task: {
      ...base, key: 'answer-questions', type: 'human', view: 'questions', title: L('ตอบคำถามจากทีม'),
      instructions: L('ทีมมีคำถามเรื่องคำขอของคุณ ช่วยตอบทีละข้อ ตอบสั้น ๆ ได้'),
      inputs: [inp('clarify-requirements', 'ข้อกำหนด', draftReq, { executor: 'human' })],
    } as unknown as TaskWithContext,
    data: d => (d.view === 'questions' ? { ...d, answers: d.answers.map((a, i) => (i === 0 ? { ...a, answer: '30 วัน' } : i === 2 ? { ...a, teamDecides: true } : a)) } : d),
  },
  verify: {
    step: 4,
    task: {
      ...base, key: 'verify', type: 'human', view: 'verify', title: L('ทดสอบตามกรณีทดสอบ'),
      instructions: L('ทดสอบบนระบบทดสอบตามกรณีทดสอบทุกข้อ ใส่ผลและหมายเหตุ แนบหลักฐานของข้อที่ไม่ผ่าน'),
      inputs: [inp('draft-tests', 'กรณีทดสอบ', tests, { kind: 'test-cases' })],
      checklist: [L('แนบภาพหน้าจอของข้อที่ไม่ผ่านแล้ว', 'Screenshots of failures attached')],
    } as unknown as TaskWithContext,
    data: d => (d.view === 'verify' ? { ...d, cases: d.cases.map((c, i) => (i === 0 ? { ...c, status: 'pass', evidence: ['e2'] } : i === 2 ? { ...c, status: 'fail', note: 'เลื่อนครั้งที่ 3 ยังทำได้ ไม่มีข้อความแจ้ง', evidence: ['e1'], defects: ['d1'] } : c)) } : d),
  },
  approval: {
    step: 5,
    task: {
      ...base, key: 'approve-release', type: 'approval', view: 'approval', title: L('อนุมัติขึ้นระบบจริง'),
      instructions: L('ตรวจผลทดสอบและความเสี่ยง แล้วตัดสินใจว่าจะขึ้นระบบจริงหรือไม่'),
      inputs: [
        inp('verify', 'ผลการทดสอบ', 'ผ่าน 4 จาก 4', { executor: 'human', result: { text: 'ผ่าน 4 จาก 4', attachmentIds: [], cases: ['TC-1', 'TC-2', 'TC-3', 'TC-4'].map(id => ({ id, title: id, status: 'pass', note: '' })) } }),
        inp('uat', 'ผู้ขอทดสอบ (UAT)', 'ใช้ได้', { executor: 'human', result: { text: 'ใช้ได้', attachmentIds: [], cases: [{ id: 'TC-1', title: 'TC-1', status: 'pass', note: '' }, { id: 'TC-2', title: 'TC-2', status: 'fail', note: 'ข้อความเล็กไป' }] } }),
      ],
    } as unknown as TaskWithContext,
    text: 'ผลทดสอบผ่านครบ ขอขึ้นระบบหลัง 18:00 น.',
  },
}

const sample = computed(() => SAMPLES[key.value] ?? SAMPLES.requirements!)
const task = computed(() => sample.value.task)
const requester = computed(() => !!sample.value.requester)
const formView = computed(() => formViewOf(task.value, requester.value))
const viewData = ref<TaskViewData | null>(null)
const text = ref('')
const ticked = ref<number[]>([])
const workTab = ref<'form' | 'text'>('form')
watch(key, () => {
  const lang = locale.value === 'en' ? 'en' : 'th'
  const fresh = initialViewData(task.value, requester.value, { lang, deploySteps: [1, 2, 3, 4, 5].map(n => t(`taskView.deploy.default.s${n}`)), intakeChips: [] })
  viewData.value = fresh && sample.value.data ? sample.value.data(fresh) : fresh
  text.value = sample.value.text ?? ''
  ticked.value = sample.value.ticked ?? []
}, { immediate: true })

const items = computed(() => checkItems(task.value, viewData.value, ticked.value, locale.value))
const nextText = computed(() => {
  const n = nextAction(task.value, items.value, { assignee: true, requester: requester.value })
  return n ? t(n.key, n.params ?? {}) : null
})
const how = computed(() => [1, 2, 3, 4].map(n => `taskView.how.${formView.value ?? 'text'}${requester.value ? '.requester' : ''}.s${n}`).filter(k => te(k)).map(k => t(k)))
const briefing = computed(() => plainBriefing(task.value, { description: requester.value ? null : description, items: items.value, how: how.value, locale: locale.value }))
const exampleText = computed(() => t(`taskView.example.${formView.value}.text`))
const exampleTips = computed(() => [1, 2, 3].map(n => `taskView.example.${formView.value}.tip${n}`).filter(k => te(k)).map(k => t(k)))
const cases = computed(() => checklistCases(task.value.inputs, requester.value))
const verifyMarks = computed({
  get: () => (viewData.value?.view === 'verify' ? viewData.value.cases : []),
  set: (cases) => { if (viewData.value?.view === 'verify') viewData.value = { ...viewData.value, cases } },
})
const images = computed(() => galleryImages(task.value.inputs))
const decides = computed(() => task.value.type === 'approval' || task.value.type === 'review')
const reviewComments = computed(() => (viewData.value?.view === 'code-review' ? viewData.value.comments.length : 0))
const editorTask = ref<TemplateTask>({
  key: 'deploy-production', type: 'human', role: 'DEV', title: L('นำขึ้นระบบจริง', 'Deploy to production'), instructions: L('นำขึ้นระบบจริงตามขั้นตอน', 'Deploy following the runbook'), dependsOn: [],
  view: 'deploy', checklist: [L('แจ้งผู้ใช้ล่วงหน้าแล้ว', 'Users told in advance'), L('มีแผนถอยกลับ', 'A rollback plan exists')], example: L('10:02 สำรองข้อมูล · 10:14 smoke check ผ่าน', '10:02 backup · 10:14 smoke check passed'),
} as TemplateTask)
const previewOpen = ref(false)
watch(preview, (v) => { previewOpen.value = v }, { immediate: true })
const previewText = computed(() => composeResultText(viewData.value, text.value, locale.value === 'en' ? 'en' : 'th', decides.value ? 'approve' : undefined))
const toggle = (i: number) => { ticked.value = ticked.value.includes(i) ? ticked.value.filter(x => x !== i) : [...ticked.value, i] }

const aiMode = computed(() => (typeof route.query.ai === 'string' ? route.query.ai : ''))
const S = (id: string, kind: BriefingSource['kind'], title: string, key: string | null = null): BriefingSource => ({ id, kind, title, key, attachmentId: null, entryId: null, department: false })
const aiSources = [S('S1', 'request', 'ผู้ป่วยนัดและเลื่อนนัดเองผ่าน LINE'), S('S2', 'input', 'ร่างข้อกำหนด (AI)', 'draft-requirements'), S('S3', 'knowledge', 'นโยบายการนัดหมายผู้ป่วยนอก'), S('S4', 'knowledge', 'LINE Official Account ของโรงพยาบาล')]
const aiBriefing = computed<TaskBriefingResponse | null>(() => {
  if (!aiMode.value) return null
  if (aiMode.value === 'noai') return { state: 'plain', reason: 'no_ai', briefing: null, stale: false, sources: [], updatedAt: null, refreshesLeft: 0, canAsk: false }
  if (aiMode.value === 'pending') return { state: 'pending', reason: null, briefing: null, stale: false, sources: [], updatedAt: null, refreshesLeft: 2, canAsk: true }
  if (requester.value) {
    return {
      state: 'ready', reason: null, stale: false, sources: [], updatedAt: '2026-12-06T03:42:00Z', refreshesLeft: 0, canAsk: false,
      briefing: { what: 'ทีมขอให้คุณตอบ 3 คำถามเรื่องการนัดผ่าน LINE เพื่อให้ระบบทำงานตรงกับที่คลินิกใช้จริง', why: 'คำตอบนี้กำหนดว่าผู้ป่วยนัดล่วงหน้าได้กี่วันและเลื่อนได้กี่ครั้ง', doneWhen: 'ตอบครบทุกข้อ หรือเลือกให้ทีมตัดสินใจแทน', how: ['อ่านคำถามทีละข้อ', 'ตอบตามที่คลินิกทำอยู่ตอนนี้', 'ข้อไหนไม่แน่ใจ เลือกให้ทีมตัดสินใจ'], facts: [], links: [], next: null, questions: [], diagram: null },
    }
  }
  return {
    state: 'ready', reason: null, stale: false, sources: aiSources, updatedAt: '2026-12-06T03:42:00Z', refreshesLeft: 2, canAsk: true,
    briefing: {
      what: 'เขียนเรื่องผู้ใช้ของการนัดและเลื่อนนัดผ่าน LINE ให้ครบ พร้อมเกณฑ์ยอมรับที่ทดสอบได้',
      why: 'คลินิกรับสายขอเลื่อนนัดวันละกว่า 80 สาย การให้ผู้ป่วยทำเองจะลดภาระและเวลารอสาย',
      doneWhen: 'ทุกเรื่องมีเกณฑ์ยอมรับที่ทดสอบได้ และคำถามที่เหลือส่งถึงผู้ขอแล้ว',
      how: ['อ่านคำขอและร่างจาก AI', 'เขียนเรื่องผู้ใช้ทีละเรื่อง', 'ใส่เกณฑ์ยอมรับที่วัดได้', 'ระบุสิ่งที่ไม่ทำในรอบนี้', 'รวบรวมคำถามถึงผู้ขอ'],
      facts: [
        { text: 'คลินิกรับสายขอเลื่อนนัดวันละกว่า 80 สาย', source: 'S1' },
        { text: 'ร่างยังไม่ได้ระบุว่าผู้ป่วยเลื่อนนัดได้กี่ครั้ง', source: 'S2' },
        { text: 'นัดผู้ป่วยนอกล่วงหน้าได้ไม่เกิน 30 วัน', source: 'S3' },
        { text: 'โรงพยาบาลมี LINE OA ที่ผู้ป่วยผูกบัญชีไว้แล้ว', source: 'S4' },
      ],
      links: ['S2', 'S3', 'S1'],
      next: 'เติมเกณฑ์ยอมรับของ US-2 ก่อน',
      questions: ['เรื่องไหนยังขาดเกณฑ์ยอมรับ', 'ช่วยร่างเกณฑ์ของการยกเลิกนัด'],
      diagram: { nodes: [{ id: 'line', label: 'ผู้ป่วยใน LINE' }, { id: 'pick', label: 'เลือกวันนัด' }, { id: 'full', label: 'วันเต็ม: เสนอ 3 วัน' }, { id: 'ok', label: 'ยืนยันนัด' }, { id: 'remind', label: 'เตือนก่อน 1 วัน' }], edges: [{ from: 'line', to: 'pick', label: null }, { from: 'pick', to: 'ok', label: 'ว่าง' }, { from: 'pick', to: 'full', label: 'เต็ม' }, { from: 'full', to: 'ok', label: null }, { from: 'ok', to: 'remind', label: null }] },
    },
  }
})
const askSeed = [{ question: 'เรื่องไหนยังขาดเกณฑ์ยอมรับ', answer: ['US-2 (ข้อความเตือนก่อนวันนัด) ยังไม่มีเกณฑ์ยอมรับ ลองระบุเวลาที่ส่งและช่องทาง เช่น ส่งทาง LINE ก่อนวันนัด 1 วัน เวลา 09:00', 'US-1 มีเกณฑ์ครบแล้ว และสอดคล้องกับนโยบายนัดล่วงหน้าไม่เกิน 30 วัน'], sources: [aiSources[1]!, aiSources[2]!], handoff: false }]

const crumbs = computed(() => (requester.value
  ? [{ label: 'คำขอของฉัน', to: '#' }, { label: task.value.workItemTitle, to: '#' }, { label: t('requests.kind.question') }]
  : [{ label: 'งานของฉัน', to: '#' }, { label: task.value.projectName, to: '#' }, { label: task.value.title.th }]))
useHead({ title: () => `${task.value.title.th} · mockup` })

const phaseD = computed(() => typeof route.query.d === 'string')
const kudosDraft = ref<KudosDraft>({ on: true, tags: ['clean-code', 'well-tested'], note: 'แยกฟังก์ชันจองคิวอ่านง่าย เทสต์ครอบคลุมกรณีวันเต็ม' })
watch(requester, (r) => { if (r) kudosDraft.value = { on: true, tags: ['complete', 'helpful'], note: 'ทีมงานตอบคำถามเร็ว ใช้งานได้ตามที่ตกลงไว้' } }, { immediate: true })
const person = (id: string, displayName: string) => ({ id, displayName })
const sampleKudos: TaskKudos[] = [
  { id: 'k1', kind: 'kudos', taskId: 't', taskTitle: L('เขียนข้อกำหนด', 'Write the requirements'), workItemTitle: 'นัดและเลื่อนนัดผ่าน LINE', giver: person('g1', 'วิภา ทองดี'), receiver: person('mock', 'สมหญิง ใจดี'), tags: ['clear', 'testable'], note: 'เกณฑ์ยอมรับชัด ทดสอบได้ทุกข้อ', createdAt: '2026-12-07T03:00:00.000Z' },
  { id: 'k2', kind: 'thanks', taskId: 't', taskTitle: L('เขียนข้อกำหนด', 'Write the requirements'), workItemTitle: 'นัดและเลื่อนนัดผ่าน LINE', giver: person('g2', 'วรรณา (ผู้ขอ)'), receiver: person('mock', 'สมหญิง ใจดี'), tags: ['helpful'], note: '', createdAt: '2026-12-07T05:00:00.000Z' },
]
const sampleTips: TaskTip[] = [
  { entryId: 'e1', title: 'เขียนเกณฑ์ยอมรับให้ทดสอบได้', teaser: 'ทุกข้อควรบอกได้ว่าผ่านหรือไม่ผ่าน ใช้ตัวเลขแทนคำว่า "เร็ว" หรือ "ง่าย"', department: true, projectId: null },
  { entryId: 'e2', title: 'คำศัพท์ของระบบนัดหมาย OPD', teaser: 'นัด เลื่อนนัด และยกเลิกนัด ใช้คำเดียวกับหน้าจอของเวชระเบียน', department: false, projectId: 'p' },
]
</script>

<template>
  <MockShell :crumbs="crumbs" :requester="requester" :active-path="requester ? '/requests' : '/todo'">
    <PageHeader :title="requester ? t('requests.kind.question') : task.title.th">
      <template v-if="!requester" #context>
        <StatusChip kind="task" value="in_progress" />
        <StatusChip kind="taskType" :value="task.type" />
      </template>
    </PageHeader>
    <v-card v-if="key === 'editor'" class="pa-4" max-width="760">
      <WorkflowTaskViewEditor :task="editorTask" :readonly="false" @update="(n: TemplateTask) => (editorTask = n)" />
    </v-card>
    <div v-else class="layout" :class="{ 'layout--side': !requester }">
      <div class="main">
        <TaskProgress :steps="requester ? undefined : steps(sample.step)" :done="items.filter(i => i.done).length" :total="items.length" :next="nextText" :requester="requester" />
        <TaskBriefing :briefing="briefing" :requester="requester" :ai="aiBriefing" :context="{ workItemId: 'w', projectId: 'p' }" :start-open="aiMode === 'open'" />
        <v-card class="mb-4">
          <div class="card-head"><h2>{{ requester ? t('task.requester.answerLabel') : task.type === 'approval' ? t('task.yourDecision') : t('task.yourWork') }}</h2></div>
          <v-tabs v-if="formView && formView !== 'approval'" v-model="workTab" class="tabs">
            <v-tab value="form" prepend-icon="mdi-form-select">{{ t(`taskView.tab.${formView}`) }}</v-tab>
            <v-tab value="text" prepend-icon="mdi-text">{{ requester ? t('taskView.tab.requesterText') : t('taskView.tab.text') }}</v-tab>
          </v-tabs>
          <div class="card-body">
            <template v-if="viewData && workTab === 'form'">
              <TaskRequirementsForm v-if="viewData.view === 'requirements'" v-model="viewData" />
              <TaskQuestionsForm v-else-if="viewData.view === 'questions'" v-model="viewData" />
              <TodoTestChecklist v-else-if="viewData.view === 'verify'" v-model="verifyMarks" :cases="cases" staff work-item-id="w" :files="files" :defects="defects" evidence />
              <TaskIntakeForm v-else-if="viewData.view === 'intake'" v-model="viewData" />
              <TaskDesignForm v-else-if="viewData.view === 'design'" v-model="viewData" :design-text="designText" :images="images" :previews="shotUrls" />
              <TaskTestCasesForm v-else-if="viewData.view === 'test-cases'" v-model="viewData" :requirements="REQS" />
              <TaskCodeReviewForm v-else-if="viewData.view === 'code-review'" v-model="viewData" work-item-id="w" :code="code" />
              <TaskDeployForm v-else-if="viewData.view === 'deploy'" v-model="viewData" :inputs="task.inputs" />
              <TaskAcceptanceForm v-else-if="viewData.view === 'acceptance'" v-model="viewData" :title="task.workItemTitle" :out-of-scope="task.delivery?.outOfScope" />
            </template>
            <TaskApprovalSummary v-if="formView === 'approval'" :inputs="task.inputs" class="mb-4" />
            <v-textarea v-if="formView === 'approval' || workTab === 'text'" v-model="text" :label="t('task.comment')" rows="3" auto-grow />
          </div>
          <TaskKudosForm v-if="phaseD && decides" v-model="kudosDraft" :kind="requester ? 'thanks' : 'kudos'" class="mx-4" />
          <div class="actions">
            <span class="saved">{{ t('taskView.draft.saved', { time: 'เมื่อสักครู่' }) }}</span>
            <template v-if="decides">
              <v-btn v-if="reviewComments" variant="outlined" color="warning" prepend-icon="mdi-robot-outline">{{ t('taskView.codeReview.sendToAi', { n: reviewComments }) }}</v-btn>
              <v-btn v-else variant="outlined">{{ requester ? t('task.requester.notYet') : t('task.requestChangesEllipsis') }}</v-btn>
              <v-btn color="primary" prepend-icon="mdi-check" @click="previewOpen = true">{{ requester ? t('task.requester.accept') : t('task.approve') }}</v-btn>
            </template>
            <v-btn v-else color="primary" @click="previewOpen = true">{{ requester ? t('task.requester.send') : t('task.submit') }}</v-btn>
          </div>
        </v-card>
        <TaskKudosList v-if="phaseD && !decides" task-id="mock" :kudos="sampleKudos" />
        <section class="mb-4">
          <h2 class="text-subtitle-1 font-weight-bold mb-2">{{ requester ? t('task.requester.question') : t('task.fromPrevious') }}</h2>
          <v-card v-for="i in task.inputs" :id="`input-${i.templateTaskKey}`" :key="i.templateTaskKey" class="mb-3">
            <div class="card-head"><h3>{{ i.title.th }}</h3></div>
            <div class="card-body"><MarkdownView :source="i.result.text" /></div>
          </v-card>
        </section>
        <template v-if="requester">
          <TaskChecks v-if="items.length" :items="items" editable requester @toggle="toggle" />
          <TaskExample :example="exampleText" :tips="exampleTips" />
        </template>
      </div>
      <aside v-if="!requester" class="side">
        <TaskChecks v-if="items.length" :items="items" editable @toggle="toggle" />
        <TaskExample :example="exampleText" :tips="exampleTips" />
        <TaskTipsCard v-if="phaseD" task-id="mock" project-id="p" :tips="sampleTips" :sent-back="route.query.d === 'sent'" />
        <TaskAskAi v-if="aiBriefing?.canAsk" task-id="mock" :suggestions="aiBriefing.briefing?.questions" :context="{ workItemId: 'w', projectId: 'p' }" :seed="aiMode === '1' ? askSeed : []" />
      </aside>
    </div>
    <TaskSubmitPreview v-model="previewOpen" :text="previewText" :unmet="items.filter(i => !i.done)" :requester="requester" :approve="decides" />
  </MockShell>
</template>

<style scoped>
.layout { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; align-items: start; }
@media (min-width: 1280px) { .layout--side { grid-template-columns: minmax(0, 1fr) 340px; } }
.main, .side { min-width: 0; }
.tabs { border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px; padding: 0 16px 16px; }
.saved { margin-right: auto; font-size: .8125rem; color: rgba(var(--v-theme-on-surface), .72); }
</style>
