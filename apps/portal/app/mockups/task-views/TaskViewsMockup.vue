<script setup lang="ts">
import type { Component } from 'vue'
import MockShell from './MockShell.vue'
import TaskFrame from './TaskFrame.vue'
import MockDone from './MockDone.vue'
import MockEditor from './MockEditor.vue'
import MockSubmitPreview from './MockSubmitPreview.vue'
import ViewApproval from './ViewApproval.vue'
import ViewClose from './ViewClose.vue'
import ViewCodeReview from './ViewCodeReview.vue'
import ViewDeploy from './ViewDeploy.vue'
import ViewDesign from './ViewDesign.vue'
import ViewIntake from './ViewIntake.vue'
import ViewQuestions from './ViewQuestions.vue'
import ViewRequirements from './ViewRequirements.vue'
import ViewTestCases from './ViewTestCases.vue'
import ViewVerify from './ViewVerify.vue'
import { FALLBACK_TASK, TASKS } from './data'
import type { MockTask } from './types'

/**
 * Design mockups for docs/design/task-views-proposal.md, registered by `nuxt dev` only (nuxt.config.ts):
 * /_mockups/task-views/<view>. Sample data, no sign-in, no calls to core; nothing here is wired to the API.
 */
type Action = { label: string; primary?: boolean; icon?: string; danger?: boolean }
type Screen = {
  title: string
  task?: MockTask
  view?: Component
  /** A screen that is not the task page (done, editor, submit preview). */
  page?: Component
  requester?: boolean
  full?: boolean
  mode?: 'form' | 'text'
  noAi?: boolean
  actions?: Action[]
}

const SCREENS: Record<string, Screen> = {
  overview: { title: 'หน้างาน: ภาพรวม (ข้อกำหนด)', task: TASKS.requirements, view: ViewRequirements, full: true, actions: [{ label: 'ตรวจก่อนส่ง' }, { label: 'ส่งให้ผู้ขอยืนยัน', primary: true, icon: 'mdi-send' }] },
  intake: { title: 'รับเรื่อง', task: TASKS.intake, view: ViewIntake, actions: [{ label: 'ไม่รับ…' }, { label: 'ขอข้อมูลเพิ่ม' }, { label: 'รับเรื่อง', primary: true, icon: 'mdi-check' }] },
  questions: { title: 'ตอบคำถาม (ผู้ขอ)', task: TASKS.questions, view: ViewQuestions, requester: true, actions: [{ label: 'ส่งคำตอบ', primary: true, icon: 'mdi-send' }] },
  design: { title: 'การออกแบบ', task: TASKS.design, view: ViewDesign, actions: [{ label: 'ส่งกลับให้แก้…' }, { label: 'ผ่าน', primary: true, icon: 'mdi-check' }] },
  'test-cases': { title: 'กรณีทดสอบ', task: TASKS['test-cases'], view: ViewTestCases, actions: [{ label: 'ส่งงาน', primary: true, icon: 'mdi-send' }] },
  'code-review': { title: 'ตรวจโค้ด', task: TASKS['code-review'], view: ViewCodeReview, actions: [{ label: 'ส่งความเห็นให้ AI แก้ (1)', icon: 'mdi-creation-outline' }, { label: 'อนุมัติ', primary: true, icon: 'mdi-check' }] },
  verify: { title: 'ทดสอบ / UAT', task: TASKS.verify, view: ViewVerify, actions: [{ label: 'แจ้งข้อบกพร่อง', icon: 'mdi-bug-outline' }, { label: 'ส่งผลทดสอบ', primary: true, icon: 'mdi-send' }] },
  approval: { title: 'อนุมัติ', task: TASKS.approval, view: ViewApproval, actions: [{ label: 'ไม่อนุมัติ…', danger: true }, { label: 'อนุมัติ', primary: true, icon: 'mdi-check-decagram' }] },
  deploy: { title: 'นำขึ้นระบบ', task: TASKS.deploy, view: ViewDeploy, actions: [{ label: 'ถอยกลับ…', danger: true, icon: 'mdi-backup-restore' }, { label: 'เสร็จแล้ว ส่งงาน', primary: true, icon: 'mdi-send' }] },
  close: { title: 'ส่งมอบ / ตรวจรับ (ผู้ขอ)', task: TASKS.close, view: ViewClose, requester: true, actions: [{ label: 'ยังไม่ได้…' }, { label: 'รับงาน', primary: true, icon: 'mdi-check' }] },
  fallback: { title: 'ไม่ใช้ AI + ช่องข้อความ', task: FALLBACK_TASK, view: ViewRequirements, full: true, mode: 'text', noAi: true, actions: [{ label: 'ส่งงาน', primary: true, icon: 'mdi-send' }] },
  done: { title: 'งานเสร็จ: ทำได้ดี', page: MockDone },
  submit: { title: 'ตรวจก่อนส่ง', page: MockSubmitPreview },
  editor: { title: 'ตัวแก้ขั้นตอนงาน: มุมมองงาน', page: MockEditor },
}

const route = useRoute()
const key = computed(() => (typeof route.params.view === 'string' ? route.params.view : ''))
const screen = computed(() => SCREENS[key.value] ?? null)
const crumbs = computed(() => {
  const s = screen.value
  if (!s) return [{ label: 'Mockups: task views' }]
  if (key.value === 'editor') return [{ label: 'ขั้นตอนงาน', to: '#' }, { label: 'งานพัฒนาฟีเจอร์ใหม่ (สำเนาของฝ่าย)' }]
  if (s.requester) return [{ label: 'คำขอของฉัน', to: '#' }, { label: s.task?.workItem ?? '', to: '#' }, { label: s.task?.title ?? '' }]
  const t = s.task ?? TASKS.requirements!
  return [{ label: 'งานของฉัน', to: '#' }, { label: t.project, to: '#' }, { label: t.title }]
})
useHead({ title: () => `${screen.value?.title ?? 'Task views'} · mockup` })
</script>

<template>
  <MockShell :crumbs="crumbs" :requester="screen?.requester" :active-path="screen?.requester ? '/requests' : key === 'editor' ? '/workflows' : '/todo'">
    <div v-if="!screen" class="index">
      <h1 class="text-h5 mb-1">Task views: mockups</h1>
      <p class="text-body-2 text-medium-emphasis mb-4">docs/design/task-views-proposal.md · ข้อมูลตัวอย่าง ไม่ได้เชื่อมกับระบบ</p>
      <div class="index__grid">
        <NuxtLink v-for="(s, k) in SCREENS" :key="k" :to="`/_mockups/task-views/${k}`" class="index__item">
          <b>{{ k }}</b><span>{{ s.title }}</span>
        </NuxtLink>
      </div>
    </div>
    <component :is="screen.page" v-else-if="screen.page" />
    <TaskFrame
      v-else-if="screen.task"
      :task="screen.task"
      :compact-briefing="!screen.full"
      :requester="screen.requester"
      :mode="screen.mode"
      :no-ai="screen.noAi"
    >
      <template #work><component :is="screen.view" /></template>
      <template v-if="key === 'fallback'" #text>
        <v-textarea
          label="เขียนผลงานเป็นข้อความ"
          rows="9"
          model-value="US-1 ในฐานะผู้ป่วยที่ผูก LINE แล้ว ฉันต้องการเลือกวันและเวลานัดเอง เพื่อไม่ต้องโทรมาที่คลินิก
- เมื่อวันที่เลือกเต็ม ระบบเสนอวันว่างถัดไป 3 วัน
- นัดได้ 1 วันทำการถึง 30 วันข้างหน้า

US-2 ในฐานะผู้ป่วยที่นัดแล้ว ฉันต้องการได้รับข้อความเตือนก่อนวันนัด 1 วัน
- "
        />
      </template>
      <template #actions>
        <v-btn
          v-for="a in screen.actions"
          :key="a.label"
          :color="a.primary ? 'primary' : a.danger ? 'error' : undefined"
          :variant="a.primary ? 'flat' : 'outlined'"
          :prepend-icon="a.icon"
          :size="a.primary ? 'large' : 'default'"
        >{{ a.label }}</v-btn>
      </template>
    </TaskFrame>
  </MockShell>
</template>

<style scoped>
.index__grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 8px; }
.index__item { display: flex; flex-direction: column; gap: 2px; padding: 12px 14px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; background: #fff; text-decoration: none; color: inherit; }
.index__item span { font-size: .875rem; color: rgba(var(--v-theme-on-surface), .72); }
</style>
