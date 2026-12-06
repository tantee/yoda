<script setup lang="ts">
import type { BriefingSource, TaskBriefingResponse, TaskInput, TaskViewData, TaskWithContext } from '@yoda/shared'
import { composeResultText } from '@yoda/shared'
import MockShell from '../task-views/MockShell.vue'
import { checkItems, formViewOf, initialViewData, nextAction, plainBriefing } from '~/utils/taskView'
import { checklistCases } from '~/utils/testCases'

/**
 * Phase A screenshots (docs/design/task-views-proposal.md): the task page's real phase-A components (progress, plain
 * briefing, the four forms, done-when items, example, submit preview) laid out as on /todo/:id, with sample data.
 * Registered by `nuxt dev` only (nuxt.config.ts): /_mockups/task-page/<view>[?preview=1]. Nothing calls core.
 * Phase B: `?ai=1` shows the AI briefing (and ถาม AI with one answer), `?ai=pending` the plain one being summarized,
 * `?ai=noai` a project without AI, `?ai=open` the AI briefing unfolded.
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

type Sample = { task: TaskWithContext; requester?: boolean; step: number; data?: (d: TaskViewData) => TaskViewData; text?: string; ticked?: number[] }
const base = { id: 'mock', state: 'in_progress', projectId: 'p', projectName: 'ระบบนัดหมายผู้ป่วยนอก', workItemId: 'w', workItemTitle: 'ผู้ป่วยนัดและเลื่อนนัดเองผ่าน LINE', checklist: [], example: null, feedback: null } as const
const SAMPLES: Record<string, Sample> = {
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
    data: d => (d.view === 'verify' ? { ...d, cases: d.cases.map((c, i) => (i === 0 ? { ...c, status: 'pass' } : i === 2 ? { ...c, status: 'fail', note: 'เลื่อนครั้งที่ 3 ยังทำได้ ไม่มีข้อความแจ้ง' } : c)) } : d),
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
  const fresh = initialViewData(task.value, requester.value)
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
const previewOpen = ref(false)
watch(preview, (v) => { previewOpen.value = v }, { immediate: true })
const previewText = computed(() => composeResultText(viewData.value, text.value, locale.value === 'en' ? 'en' : 'th'))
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
</script>

<template>
  <MockShell :crumbs="crumbs" :requester="requester" :active-path="requester ? '/requests' : '/todo'">
    <PageHeader :title="requester ? t('requests.kind.question') : task.title.th">
      <template v-if="!requester" #context>
        <StatusChip kind="task" value="in_progress" />
        <StatusChip kind="taskType" :value="task.type" />
      </template>
    </PageHeader>
    <div class="layout" :class="{ 'layout--side': !requester }">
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
              <TodoTestChecklist v-else-if="viewData.view === 'verify'" v-model="verifyMarks" :cases="cases" staff work-item-id="w" />
            </template>
            <TaskApprovalSummary v-if="formView === 'approval'" :inputs="task.inputs" class="mb-4" />
            <v-textarea v-if="formView === 'approval' || workTab === 'text'" v-model="text" :label="t('task.comment')" rows="3" auto-grow />
          </div>
          <div class="actions">
            <span class="saved">{{ t('taskView.draft.saved', { time: 'เมื่อสักครู่' }) }}</span>
            <template v-if="formView === 'approval'">
              <v-btn variant="outlined">{{ t('task.requestChangesEllipsis') }}</v-btn>
              <v-btn color="primary" prepend-icon="mdi-check">{{ t('task.approve') }}</v-btn>
            </template>
            <v-btn v-else color="primary" @click="previewOpen = true">{{ requester ? t('task.requester.send') : t('task.submit') }}</v-btn>
          </div>
        </v-card>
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
        <TaskAskAi v-if="aiBriefing?.canAsk" task-id="mock" :suggestions="aiBriefing.briefing?.questions" :context="{ workItemId: 'w', projectId: 'p' }" :seed="aiMode === '1' ? askSeed : []" />
      </aside>
    </div>
    <TaskSubmitPreview v-model="previewOpen" :text="previewText" :unmet="items.filter(i => !i.done)" :requester="requester" />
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
