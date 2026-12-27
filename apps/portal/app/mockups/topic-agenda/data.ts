import { Agenda, Deck, plainDeck, stitchMeetingDeck, type AgendaItem, type DeckResponse, type DeckVersionSummary, type Discussion, type DiscussionResponse, type KnowledgeEntry, type Me, type MeetingDeckResponse, type ProjectDetail, type RelatedDecision, type Slide, type TopicAction, type TopicFollowUp, type TopicKnowledge } from '@yoda/shared'
import sample from './t-his-deck.json'

/**
 * Sample data for the 1.58 screenshots (/_mockups/topic-agenda/...): the T-HIS mobile clinic topic, its meeting, deck,
 * actions and decision record. The mockup answers the portal's API calls from here (utils/devMockApi).
 */

export const IDS = {
  project: '7c1e5a90-3b2d-4f6e-9a8b-1c2d3e4f5a60',
  topic: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
  topicNew: '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e',
  topicNight: '3c4d5e6f-7a8b-4c9d-8e1f-2a3b4c5d6e7f',
  agenda: '4d5e6f7a-8b9c-4d0e-9f2a-3b4c5d6e7f80',
  item: '5e6f7a8b-9c0d-4e1f-8a3b-4c5d6e7f8091',
  itemNight: '6f7a8b9c-0d1e-4f2a-9b4c-5d6e7f8091a2',
  me: '8a9b0c1d-2e3f-4a5b-8c7d-9e0f1a2b3c4d',
  dev: '9b0c1d2e-3f4a-4b6c-9d8e-0f1a2b3c4d5e',
  nurse: 'a0b1c2d3-e4f5-4a6b-8c7d-8e9f0a1b2c3d',
  chief: 'b1c2d3e4-f5a6-4b7c-9d8e-9f0a1b2c3d4e',
  oldDecision: '0d6e2b7a-1c55-4f3e-8a9b-7c2d1e0f4a63',
  older4g: 'c2d3e4f5-a6b7-4c8d-8e9f-0a1b2c3d4e5f',
  record: 'd3e4f5a6-b7c8-4d9e-9f0a-1b2c3d4e5f60',
  draft: 'e4f5a6b7-c8d9-4e0f-8a1b-2c3d4e5f6071',
  capture: 'f5a6b7c8-d9e0-4f1a-9b2c-3d4e5f607182',
} as const

const PROJECT = 'T-HIS Mobile Clinic'
const MEETING = 'ประชุมคณะกรรมการเทคโนโลยีสารสนเทศ ครั้งที่ 12/2569'
const MEETING_AT = '2026-12-15T06:30:00.000Z'
const QUESTION = 'หน่วยตรวจเคลื่อนที่ T-HIS จะบันทึกข้อมูลผู้ป่วยแบบออฟไลน์หรือออนไลน์'
const NIGHT = 'ขยายเวลาให้บริการคลินิกนอกเวลาของ T-HIS ถึง 22.00 น.'

export const me: Me = { id: IDS.me, username: 'wipa', displayName: 'วิภา ทองดี', email: null, isStaff: true, isAdmin: false }
const people = [
  { ...me, skills: [], staffOverride: null },
  { id: IDS.dev, username: 'prayut', displayName: 'ประยุทธ์ ศรีสุข', email: null, isStaff: true, isAdmin: false, skills: [], staffOverride: null },
  { id: IDS.nurse, username: 'somying', displayName: 'สมหญิง ใจดี', email: null, isStaff: true, isAdmin: false, skills: [], staffOverride: null },
  { id: IDS.chief, username: 'anan', displayName: 'อนันต์ วงศ์ใหญ่', email: null, isStaff: true, isAdmin: false, skills: [], staffOverride: null },
]

const project = {
  id: IDS.project, name: PROJECT, description: 'บันทึกข้อมูลการตรวจของหน่วยเคลื่อนที่เข้า T-HIS', kind: 'project', status: 'active', noAi: false, autonomy: 'propose', aiBudgetUsd: 50,
  members: [
    { personId: IDS.me, displayName: 'วิภา ทองดี', roles: ['PM'] },
    { personId: IDS.dev, displayName: 'ประยุทธ์ ศรีสุข', roles: ['DEV'] },
    { personId: IDS.nurse, displayName: 'สมหญิง ใจดี', roles: ['BA'] },
  ],
} as unknown as ProjectDetail

const options = [
  { key: 'offline', title: 'ก. แท็บเล็ตออฟไลน์ ซิงก์เมื่อมีสัญญาณ', pros: 'ทำงานได้ทุกพื้นที่ เห็นประวัติแพ้ยาที่ดาวน์โหลดไว้', cons: 'ต้องพัฒนาการซิงก์และแก้ข้อมูลชนกัน' },
  { key: 'online', title: 'ข. ออนไลน์ผ่านเราเตอร์ 4G', pros: 'ใช้หน้าจอ T-HIS เดิม ข้อมูลเป็นปัจจุบัน', cons: '3 ใน 6 อำเภอสัญญาณไม่เสถียร' },
  { key: 'paper', title: 'ค. กระดาษเหมือนเดิม เพิ่มคนคีย์', pros: 'ไม่ต้องลงทุนระบบ', cons: 'ยังล่าช้า และประวัติแพ้ยาไม่พร้อมใช้' },
]

function topic(over: Partial<Discussion>): Discussion {
  return {
    id: IDS.topic, projectId: IDS.project, projectName: PROJECT, workItemId: null, workItemTitle: null, taskId: null, stepKey: null,
    question: QUESTION,
    details: 'หน่วยตรวจเคลื่อนที่ออกให้บริการ 6 อำเภอ บันทึกบนกระดาษแล้วคีย์เข้า T-HIS ย้อนหลัง 2–3 วัน ผลแล็บและประวัติแพ้ยาไม่พร้อมใช้ขณะตรวจ',
    priority: 'high', state: 'decided',
    brief: {
      context: 'ปี 2569 หน่วยเคลื่อนที่ให้บริการ 9,420 ครั้ง ข้อมูลเข้า T-HIS ช้า 2–3 วัน และคีย์ซ้ำสองรอบ พบข้อผิดพลาดร้อยละ 4 สัญญาณ 4G ผ่านเกณฑ์เพียง 3 จาก 6 อำเภอ',
      options, recommendation: 'เลือกแท็บเล็ตออฟไลน์ ใช้ได้ทุกพื้นที่ และใช้โมดูลซิงก์ของแอปเยี่ยมบ้านซ้ำได้', recommendedKey: 'offline', source: 'ai', status: 'ready', failReason: null,
    },
    raisedById: IDS.nurse, raisedByName: 'สมหญิง ใจดี',
    decision: 'ใช้แท็บเล็ตออฟไลน์ ซิงก์เมื่อมีสัญญาณ ทดลองที่อำเภอเมืองก่อนขยาย 6 อำเภอ', decidedOptionKey: 'offline', decidedById: IDS.me, decidedByName: 'วิภา ทองดี', decidedAt: '2026-12-15T07:10:00.000Z',
    agendaId: IDS.agenda, closedAt: null, closeReason: null,
    voteCounts: { offline: 4, online: 1 }, myVote: 'offline', responseCount: 5,
    createdAt: '2026-11-28T03:00:00.000Z', updatedAt: '2026-12-15T07:12:00.000Z',
    ...over,
  }
}
const topics: Record<string, Discussion> = {
  [IDS.topic]: topic({}),
  [IDS.topicNew]: topic({
    id: IDS.topicNew, question: 'แอปหน่วยตรวจเคลื่อนที่ ควรเก็บข้อมูลออฟไลน์ไว้ในแท็บเล็ตนานเท่าไร', state: 'open', priority: 'normal',
    details: 'ทีมพยาบาลถามว่าควรเก็บข้อมูลผู้ป่วยที่ยังไม่ซิงก์ไว้ในแท็บเล็ตได้นานสุดกี่วัน และต้องลบเมื่อใด',
    brief: null, decision: null, decidedOptionKey: null, decidedById: null, decidedByName: null, decidedAt: null, agendaId: null, voteCounts: {}, myVote: null, responseCount: 3,
    createdAt: '2026-12-16T02:00:00.000Z', updatedAt: '2026-12-16T02:00:00.000Z', raisedById: IDS.dev, raisedByName: 'ประยุทธ์ ศรีสุข',
  }),
  [IDS.topicNight]: topic({
    id: IDS.topicNight, question: NIGHT, state: 'scheduled', priority: 'normal', brief: null, decision: null, decidedOptionKey: null, decidedById: null, decidedByName: null, decidedAt: null,
    details: 'ผู้ป่วยนอกเวลาเพิ่มขึ้น ระบบนัดหมายต้องรองรับช่วงเวลาใหม่', voteCounts: {}, myVote: null, responseCount: 2,
  }),
}

const responses: DiscussionResponse[] = [
  { id: 'r1', discussionId: IDS.topic, authorId: IDS.nurse, authorName: 'สมหญิง ใจดี', kind: 'vote', optionKey: 'offline', text: 'พื้นที่ อ.ดอยสูง ไม่มีสัญญาณเกือบทั้งวัน ออฟไลน์จำเป็นมากค่ะ', createdAt: '2026-12-01T03:00:00.000Z' },
  { id: 'r2', discussionId: IDS.topic, authorId: IDS.dev, authorName: 'ประยุทธ์ ศรีสุข', kind: 'vote', optionKey: 'offline', text: 'ใช้โมดูลซิงก์ของแอปเยี่ยมบ้านได้ ลดเวลาพัฒนาราว 6 สัปดาห์', createdAt: '2026-12-02T04:00:00.000Z' },
  { id: 'r3', discussionId: IDS.topic, authorId: IDS.chief, authorName: 'อนันต์ วงศ์ใหญ่', kind: 'vote', optionKey: 'online', text: 'ถ้าเริ่มเร็ว 4G ทำได้ในเดือนเดียว', createdAt: '2026-12-03T05:00:00.000Z' },
].map(r => ({ ...r, id: `${r.id}000000-0000-4000-8000-000000000000`.slice(0, 36) })) as DiscussionResponse[]

const itemOptions = options.map((o, i) => ({ ...o, cost: ['1.2 ล้านบาท', '0.4 ล้านบาท', 'อัตรากำลัง 2 คน'][i]!, risk: ['ปานกลาง', 'สูง', 'สูง'][i]!, votes: [4, 1, 0][i]! }))
function item(over: Partial<AgendaItem>): AgendaItem {
  return {
    id: IDS.item, agendaId: IDS.agenda, agendaTitle: MEETING, meetingAt: MEETING_AT, discussionId: IDS.topic, question: QUESTION, projectId: IDS.project, projectName: PROJECT, position: 1,
    summary: 'เลือกแนวทางบันทึกข้อมูลของหน่วยตรวจเคลื่อนที่ ระหว่างแท็บเล็ตออฟไลน์ ออนไลน์ผ่าน 4G หรือกระดาษเหมือนเดิม',
    options: itemOptions, positions: 'ฝ่ายการพยาบาลและทีมพัฒนาเลือกออฟไลน์ (4 เสียง) · หัวหน้าฝ่ายสารสนเทศเลือก 4G (1 เสียง)',
    decisionNeeded: 'เลือกแนวทางบันทึกข้อมูล และอนุมัติงบประมาณ', minutesAllowed: 20,
    notes: 'ที่ประชุมมีมติเลือกแท็บเล็ตออฟไลน์ ทดลองที่อำเภอเมือง 1 เดือนก่อนขยาย ให้ทีมพัฒนาเสนอแผนภายใน 2 สัปดาห์',
    outcome: 'decided', deckState: 'ready', deckVersion: 3, deckWithheld: null,
    createdAt: '2026-12-08T02:00:00.000Z', updatedAt: '2026-12-15T07:10:00.000Z',
    ...over,
  }
}
const items: Record<string, AgendaItem> = {
  [IDS.item]: item({}),
  [IDS.itemNight]: item({ id: IDS.itemNight, discussionId: IDS.topicNight, question: NIGHT, position: 0, minutesAllowed: 15, summary: 'ขยายเวลาคลินิกนอกเวลา', options: [], positions: '', notes: '', outcome: 'continued', deckState: 'none', deckVersion: null }),
}

const agenda: Agenda = Agenda.parse({
  id: IDS.agenda, title: MEETING, meetingAt: MEETING_AT, createdById: IDS.me, chairId: IDS.me, chairName: people.find(p => p.id === IDS.me)?.displayName ?? null,
  endsAt: new Date(Date.parse(MEETING_AT) + 3600_000).toISOString(),
  attendees: people.map(p => ({ id: p.id, name: p.displayName, role: p.id === IDS.me ? 'chair' : 'required', response: 'accepted' })),
  items: [
    { discussionId: IDS.topicNight, agendaItemId: IDS.itemNight, position: 0, question: NIGHT, projectName: 'T-HIS', state: 'scheduled', priority: 'normal', minutesAllowed: 15, outcome: 'continued', deckState: 'none' },
    { discussionId: IDS.topic, agendaItemId: IDS.item, position: 1, question: QUESTION, projectName: PROJECT, state: 'decided', priority: 'high', minutesAllowed: 20, outcome: 'decided', deckState: 'ready' },
  ],
  createdAt: '2026-12-08T02:00:00.000Z',
})

export const deck = Deck.parse(sample)

function action(n: number, over: Partial<TopicAction>): TopicAction {
  return {
    id: `0000000${n}-aaaa-4bbb-8ccc-dddddddddddd`, discussionId: IDS.topic, question: QUESTION, agendaId: IDS.agenda, agendaTitle: MEETING, agendaItemId: IDS.item, projectId: IDS.project, projectName: PROJECT,
    kind: 'todo', title: '', details: '', ownerId: IDS.me, ownerName: 'วิภา ทองดี', dueDate: null, workItemId: null, workItemTitle: null, templateKey: null, followDiscussionId: null, knowledgeId: null,
    state: 'open', overdue: false, source: 'ai', confidence: 0.82, autoNote: null, closedReason: null, createdByName: null, confirmedByName: 'วิภา ทองดี', createdAt: '2026-12-15T07:15:00.000Z', doneAt: null,
    ...over,
  }
}
const actions: TopicAction[] = [
  action(1, { kind: 'work_item', title: 'พัฒนาแอปหน่วยตรวจเคลื่อนที่แบบออฟไลน์ (ระยะทดลอง)', ownerId: IDS.dev, ownerName: 'ประยุทธ์ ศรีสุข', dueDate: '2027-03-31', templateKey: 'feature', workItemTitle: 'แอปหน่วยตรวจเคลื่อนที่ออฟไลน์', workItemId: '11111111-2222-4333-8444-555555555555' }),
  action(2, { kind: 'todo', title: 'ขอใบเสนอราคาแท็บเล็ต 20 เครื่อง', ownerId: IDS.me, ownerName: 'วิภา ทองดี', dueDate: '2026-12-10', overdue: true, source: 'person', confidence: null }),
  action(3, { kind: 'topic', title: 'กำหนดระยะเวลาเก็บข้อมูลออฟไลน์ในแท็บเล็ต', ownerId: IDS.nurse, ownerName: 'สมหญิง ใจดี', state: 'done', doneAt: '2026-12-16T02:00:00.000Z', followDiscussionId: IDS.topicNew }),
  action(4, { kind: 'task', title: 'ทดสอบการซิงก์ที่อำเภอเมือง 1 เดือน', ownerId: IDS.nurse, ownerName: 'สมหญิง ใจดี', dueDate: '2027-04-30', state: 'proposed', confirmedByName: null, workItemId: '11111111-2222-4333-8444-555555555555', workItemTitle: 'แอปหน่วยตรวจเคลื่อนที่ออฟไลน์' }),
  action(5, { kind: 'knowledge', title: 'บันทึกเหตุผลที่ไม่เลือก 4G ไว้ในคลังความรู้', ownerId: IDS.me, ownerName: 'วิภา ทองดี', state: 'proposed', confirmedByName: null, confidence: 0.64 }),
  // 1.128.3: no owner and no due date (the dashes), and a title of several lines.
  action(8, { kind: 'work_item', title: 'สร้างคำขอใน odoo-hospital เพื่อพัฒนาฝั่ง Odoo รองรับ payer_discounts', ownerId: null, ownerName: null, templateKey: 'software-change', agendaTitle: null, state: 'proposed', confirmedByName: null }),
  action(9, { kind: 'todo', title: 'นัดทีมหน่วยตรวจเคลื่อนที่ เจ้าหน้าที่สารสนเทศของโรงพยาบาลชุมชน และผู้ดูแลระบบ T-HIS มาทดลองบันทึกข้อมูลแบบออฟไลน์แล้วซิงก์กลับพร้อมกันทั้งหกอำเภอ ก่อนเริ่มใช้จริง', ownerId: null, ownerName: null, agendaTitle: null, state: 'proposed', confirmedByName: null }),
]
const followUp: TopicFollowUp = { stage: 'following', open: 2, done: 1, proposed: 4, overdue: 1, closedAt: null, closedReason: null, closedByName: null, proposing: false, canManage: true }
const earlier = [
  action(6, { title: 'สำรวจสัญญาณ 4G ใน 6 อำเภอ', ownerId: IDS.dev, ownerName: 'ประยุทธ์ ศรีสุข', dueDate: '2026-11-30', state: 'done', doneAt: '2026-11-29T09:00:00.000Z', agendaTitle: 'ประชุมคณะกรรมการเทคโนโลยีสารสนเทศ ครั้งที่ 11/2569', agendaId: '99999999-8888-4777-8666-555555555555' }),
  action(7, { title: 'ขอใบเสนอราคาแท็บเล็ต 20 เครื่อง', dueDate: '2026-12-10', overdue: true, agendaTitle: 'ประชุมคณะกรรมการเทคโนโลยีสารสนเทศ ครั้งที่ 11/2569', agendaId: '99999999-8888-4777-8666-555555555555' }),
]

function entry(over: Partial<KnowledgeEntry>): KnowledgeEntry {
  return {
    id: IDS.record, lineageId: IDS.record, version: 1, scope: 'project', projectId: IDS.project, workItemId: null, type: 'decision', title: '', body: '', status: 'confirmed', sourceKind: 'person', sourceRef: IDS.topic,
    noAi: false, attachmentId: null, createdById: IDS.me, createdByName: 'วิภา ทองดี', supersededAt: null, createdAt: '2026-12-15T07:10:00.000Z', checkedAt: null,
    sources: [{ discussionId: IDS.topic, agendaItemId: IDS.item }], supersedesId: null, due: null, discussionId: IDS.topic, decisionState: 'active', replacedById: null, replacedAt: null,
    ...over,
  } as KnowledgeEntry
}
const ADR = `## คำถาม
${QUESTION}

## บริบท
หน่วยตรวจเคลื่อนที่ให้บริการ 9,420 ครั้งในปี 2569 ข้อมูลเข้า T-HIS ช้า 2–3 วัน [S1] สัญญาณ 4G ผ่านเกณฑ์เพียง 3 จาก 6 อำเภอ [S4]

## ทางเลือก
- **ก. แท็บเล็ตออฟไลน์** — ข้อดี: ใช้ได้ทุกพื้นที่ · ข้อเสีย: ต้องพัฒนาการซิงก์
- **ข. ออนไลน์ผ่าน 4G** — ข้อดี: ใช้หน้าจอเดิม · ข้อเสีย: สัญญาณไม่เสถียร
- **ค. กระดาษ** — ข้อดี: ไม่ลงทุนระบบ · ข้อเสีย: ล่าช้าเหมือนเดิม

## ข้อตัดสินใจและเหตุผล
ใช้แท็บเล็ตออฟไลน์ ซิงก์เมื่อมีสัญญาณ ทดลองที่อำเภอเมืองก่อน เพราะใช้ได้ทุกพื้นที่และใช้โมดูลซิงก์ของแอปเยี่ยมบ้านซ้ำได้ [S2][S5]

ตัดสินใจโดย: วิภา ทองดี · 15 ธ.ค. 2569 · ${MEETING}

## งานติดตาม
- พัฒนาแอปหน่วยตรวจเคลื่อนที่แบบออฟไลน์ — ประยุทธ์ ศรีสุข · 31 มี.ค. 2570
- ขอใบเสนอราคาแท็บเล็ต 20 เครื่อง — วิภา ทองดี

แทนที่ข้อตัดสินใจเดิม: ใช้ 4G สำหรับหน่วยตรวจเคลื่อนที่ (2568)`
const record = entry({ title: `ข้อตัดสินใจ: ${QUESTION}`, body: `ตัดสินใจ: ใช้แท็บเล็ตออฟไลน์ ซิงก์เมื่อมีสัญญาณ\n\nตัดสินใจโดย: วิภา ทองดี · 15 ธ.ค. 2569` })
const old4g = entry({ id: IDS.older4g, lineageId: IDS.older4g, title: 'ข้อตัดสินใจ: หน่วยตรวจเคลื่อนที่ใช้ 4G ส่งข้อมูลเข้า T-HIS', createdAt: '2025-06-12T03:00:00.000Z', discussionId: '12121212-3434-4565-8787-909090909090', sourceRef: null, sources: [] })
const knowledge: TopicKnowledge = {
  entries: [record],
  drafts: [{
    captureId: IDS.capture, kind: 'decision', state: 'drafted', reason: null, confidence: 'high',
    draft: entry({ id: IDS.draft, version: 2, status: 'draft', sourceKind: 'ai', title: `ข้อตัดสินใจ: ${QUESTION}`, body: ADR, supersedesId: IDS.record, createdByName: null }),
    target: record, replaces: old4g, decidedByName: 'วิภา ทองดี', createdAt: '2026-12-15T07:12:00.000Z',
  }],
  pending: false, withheld: null, canDecide: true,
}
const related: RelatedDecision[] = [
  { id: IDS.oldDecision, title: 'ข้อตัดสินใจ: การซิงก์ข้อมูลของแอปเยี่ยมบ้าน ใช้ออฟไลน์ก่อน', snippet: 'แอปเยี่ยมบ้านเก็บข้อมูลในเครื่องและซิงก์เมื่อมีสัญญาณ', decisionState: 'active', projectId: IDS.project, discussionId: '23232323-4545-4676-8989-010101010101', replacedById: null, createdAt: '2025-03-04T03:00:00.000Z' },
  { id: IDS.older4g, title: old4g.title, snippet: 'ใช้เราเตอร์ 4G ส่งข้อมูลเข้า T-HIS ระหว่างออกหน่วย', decisionState: 'active', projectId: IDS.project, discussionId: old4g.discussionId, replacedById: null, createdAt: old4g.createdAt },
]
const relatedNew: RelatedDecision[] = [
  { id: IDS.record, title: record.title, snippet: 'ใช้แท็บเล็ตออฟไลน์ ซิงก์เมื่อมีสัญญาณ', decisionState: 'active', projectId: IDS.project, discussionId: IDS.topic, replacedById: null, createdAt: record.createdAt },
  { id: IDS.older4g, title: old4g.title, snippet: 'ใช้เราเตอร์ 4G', decisionState: 'superseded', projectId: IDS.project, discussionId: old4g.discussionId, replacedById: IDS.record, createdAt: old4g.createdAt },
]

function deckResponse(over: Partial<DeckResponse> = {}): DeckResponse {
  return { state: 'ready', reason: null, failClass: null, failureId: null, pendingSlide: null, version: 3, origin: 'person', deck, updatedAt: '2026-12-12T09:30:00.000Z', updatedByName: 'วิภา ทองดี', canEdit: true, canGenerate: true, runsLeft: 8, ...over }
}
const versions: DeckVersionSummary[] = [
  { version: 3, origin: 'person', reason: null, slides: 9, createdByName: 'วิภา ทองดี', createdAt: '2026-12-12T09:30:00.000Z' },
  { version: 2, origin: 'ai', reason: null, slides: 9, createdByName: null, createdAt: '2026-12-08T02:05:00.000Z' },
  { version: 1, origin: 'plain', reason: null, slides: 7, createdByName: 'วิภา ทองดี', createdAt: '2026-12-08T02:00:00.000Z' },
]

function meetingDeck(): MeetingDeckResponse {
  const night = plainDeck({
    question: NIGHT, details: 'ผู้ป่วยนอกเวลาเพิ่มขึ้น ระบบนัดหมายต้องรองรับช่วงเวลาใหม่\nต้องปรับรอบสำรองข้อมูลกลางคืน', summary: 'ขยายเวลาคลินิกนอกเวลา',
    options: [], positions: '', decisionNeeded: 'เลือกช่วงวันที่ขยายเวลา', minutesAllowed: 15, recommendation: null, projectName: 'T-HIS', meetingTitle: MEETING, meetingAt: '15 ธันวาคม 2569 13:30', images: [], lang: 'th',
  })
  const d = stitchMeetingDeck({ title: MEETING, when: '15 ธันวาคม 2569 เวลา 13:30 น.', lang: 'th' }, [
    { question: NIGHT, minutesAllowed: 15, deck: night },
    { question: QUESTION, minutesAllowed: 20, deck },
  ])
  const follow: Slide = {
    key: 'follow', layout: 'table', title: 'ติดตามจากครั้งก่อน', subtitle: '', bullets: [], options: [], diagram: null, image: null, notes: '', aiSuggested: false,
    table: { columns: ['งาน', 'ผู้รับผิดชอบ', 'กำหนด', 'สถานะ'], rows: [['สำรวจสัญญาณ 4G ใน 6 อำเภอ', 'ประยุทธ์ ศรีสุข', '30 พ.ย. 2569', 'เสร็จแล้ว'], ['ขอใบเสนอราคาแท็บเล็ต 20 เครื่อง', 'วิภา ทองดี', '10 ธ.ค. 2569', 'เกินกำหนด']] },
  }
  d.slides.splice(1, 0, follow)
  return { agendaId: IDS.agenda, deck: d, plainItems: [IDS.itemNight] }
}

const ROUTES: [RegExp, (m: RegExpMatchArray) => unknown][] = [
  [/^\/me$/, () => me],
  [/^\/people$/, () => people],
  [/^\/agendas\/permissions$/, () => ({ canEdit: true })],
  [/^\/agendas$/, () => [agenda]],
  [/^\/me\/actions$/, () => [actions[1], actions[0]].map(a => ({ ...a, ownerId: IDS.me, ownerName: 'วิภา ทองดี' }))],
  [/^\/projects\/[^/]+$/, () => project],
  [/^\/discussions$/, () => Object.values(topics).filter(t => t.state === 'open')],
  [/^\/discussions\/([^/]+)$/, m => topics[m[1]!]],
  [/^\/discussions\/([^/]+)\/responses$/, m => (m[1] === IDS.topic ? responses : [])],
  [/^\/discussions\/([^/]+)\/agenda-items$/, m => Object.values(items).filter(i => i.discussionId === m[1])],
  [/^\/discussions\/([^/]+)\/related-decisions$/, m => (m[1] === IDS.topicNew ? relatedNew : related)],
  [/^\/discussions\/([^/]+)\/files$/, m => (m[1] === IDS.topic ? [{ id: 'f3a9c1d2-5e6b-4a7c-8d9e-0a1b2c3d4e5f', fileName: 'สถิติผู้รับบริการหน่วยเคลื่อนที่ 2569.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', noAi: false, image: false }] : [])],
  [/^\/discussions\/([^/]+)\/actions$/, m => (m[1] === IDS.topic ? { followUp, actions } : { followUp: { ...followUp, stage: 'none', open: 0, done: 0, proposed: 0, overdue: 0 }, actions: [] })],
  [/^\/discussions\/([^/]+)\/decision-records$/, m => (m[1] === IDS.topic ? knowledge : { entries: [], drafts: [], pending: false, withheld: null, canDecide: true })],
  [/^\/agenda-items\/([^/]+)$/, m => items[m[1]!]],
  [/^\/agenda-items\/[^/]+\/deck$/, () => deckResponse()],
  [/^\/agenda-items\/[^/]+\/deck\/versions$/, () => versions],
  [/^\/agendas\/[^/]+$/, () => agenda],
  [/^\/agendas\/[^/]+\/actions$/, () => ({ actions: actions.filter(a => a.state !== 'proposed'), followUps: earlier })],
  [/^\/agendas\/[^/]+\/deck$/, () => meetingDeck()],
]

/** The mock API: GETs from the sample data; anything else succeeds with nothing. */
export async function mockApi(path: string, opts: { method?: string } = {}): Promise<unknown> {
  const clean = path.split('?')[0]!
  if (opts.method && opts.method !== 'GET') return {}
  for (const [re, fn] of ROUTES) {
    const m = clean.match(re)
    if (m) {
      const out = fn(m)
      if (out !== undefined) return structuredClone(out)
    }
  }
  console.warn('[mockup] no sample data for', path)
  throw Object.assign(new Error('not found'), { statusCode: 404, data: { error: 'not_found' } })
}
