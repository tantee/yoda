<script setup lang="ts">
import MockShell from '../task-views/MockShell.vue'
import CoordinatorBoard from '~/components/workItem/CoordinatorBoard.vue'
import CoordinatorCard from '~/components/settings/CoordinatorCard.vue'
import CoordinatorAsk from '~/components/workItem/CoordinatorAsk.vue'
import { sampleActView, sampleView } from './sample'

/**
 * Phase A and B screenshots of the phase coordinator as built (docs/design/phase-coordinator-proposal.md §11): the real
 * board, question card and settings card with sample data. Registered by `nuxt dev` only (nuxt.config.ts):
 * /_mockups/coordinator-built/<view>, where the view is `panel`, `paused`, `stopped`, `project`, `department`, and for
 * phase B `act` (it acts and asks), `budget` (a cap reached), `rules` (a noAi project) or `todo` (To-do).
 */
const route = useRoute()
const view = computed(() => (typeof route.params.view === 'string' ? route.params.view : 'panel'))
const now = new Date()
const data = computed(() =>
  view.value === 'paused'
    ? sampleView(now, { state: 'paused', paused: { byName: 'วิภา ทองดี', at: new Date(now.getTime() - 25 * 60_000).toISOString(), reason: 'รอคุยขอบเขตเฟส 3 กับผู้ขอ' } })
    : view.value === 'stopped'
      ? sampleView(now, { state: 'stopped', canControl: false, acting: 'stopped' })
      : view.value === 'act'
        ? sampleActView(now)
        : view.value === 'budget'
          ? sampleActView(now, { acting: 'budget', budget: { usd: 15.4, capUsd: 15, minutes: 340, capMinutes: 600 } })
          : view.value === 'rules'
            ? sampleActView(now, { rulesOnly: true, asks: sampleActView(now).asks.map((a) => ({ ...a, recommended: 'take_over', recommendedBy: 'rules', aiReason: null, split: null, choices: a.choices.filter((c) => c !== 'split') })) })
            : sampleView(now),
)
const settings = computed(() => view.value === 'project' || view.value === 'department')
const todoAsks = computed(() => [
  { ...sampleActView(now).asks[0]!, itemTitle: 'OPD-214 นัดและเลื่อนนัดผ่าน LINE', projectName: 'OPD Digital' },
  { ...sampleActView(now).asks[0]!, id: 'b', phaseNumber: 1, reason: 'runner_gone' as const, params: { runner: 'lab-mac-05' }, choices: ['move_now', 'wait'] as const, recommended: 'move_now' as const, recommendedBy: 'rules' as const, aiReason: null, split: null, itemTitle: 'OPD-220 ใบนัดออนไลน์', projectName: 'OPD Digital' },
])
const crumbs = computed(() =>
  view.value === 'todo'
    ? [{ label: 'สิ่งที่ต้องทำ' }]
    : view.value === 'project'
    ? [{ label: 'โครงการ', to: '#' }, { label: 'OPD Digital', to: '#' }, { label: 'AI' }]
    : view.value === 'department'
      ? [{ label: 'ตั้งค่าระบบ', to: '#' }, { label: 'AI' }]
      : [{ label: 'งาน', to: '#' }, { label: 'OPD Digital', to: '#' }, { label: 'OPD-214 นัดและเลื่อนนัดผ่าน LINE' }],
)
const dept = { killSwitch: false, capUsd: 15, capRunnerMinutes: 600 }
useHead({ title: () => `ผู้ประสานงาน AI (${view.value}) · mockup` })
</script>

<template>
  <MockShell :crumbs="crumbs" :active-path="settings ? (view === 'project' ? '/projects' : '/admin') : '/projects'">
    <div class="page">
      <template v-if="view === 'project'">
        <PageHeader title="OPD Digital"><template #context>โครงการ · แท็บ AI</template></PageHeader>
        <CoordinatorCard mode="project" :value="{ enabled: true, capUsd: 10, capRunnerMinutes: null }" :department="dept" editable saved />
      </template>
      <template v-else-if="view === 'department'">
        <PageHeader title="AI"><template #context>ตั้งค่าระบบ</template></PageHeader>
        <CoordinatorCard mode="department" :value="dept" editable />
      </template>
      <template v-else-if="view === 'todo'">
        <PageHeader title="สิ่งที่ต้องทำ"><template #context>ผู้ประสานงาน AI ถาม</template></PageHeader>
        <div class="todo-grid">
          <CoordinatorAsk v-for="a in todoAsks" :key="a.id" :ask="{ ...a, choices: [...a.choices] }" :now="now" :item-title="a.itemTitle" :project-name="a.projectName" />
        </div>
      </template>
      <template v-else>
        <PageHeader title="OPD-214 นัดและเลื่อนนัดผ่าน LINE"><template #context>OPD Digital · ขั้น พัฒนา</template></PageHeader>
        <CoordinatorBoard :view="data" :now="now" />
      </template>
    </div>
  </MockShell>
</template>

<style scoped>
.page { max-width: 1240px; }
.todo-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 12px; }
</style>
