<script setup lang="ts">
import MockShell from '../task-views/MockShell.vue'
import CoordinatorBoard from '~/components/workItem/CoordinatorBoard.vue'
import CoordinatorCard from '~/components/settings/CoordinatorCard.vue'
import { sampleView } from './sample'

/**
 * Phase A screenshots of the phase coordinator as built (docs/design/phase-coordinator-proposal.md §11): the real
 * board and settings card with sample data. Registered by `nuxt dev` only (nuxt.config.ts):
 * /_mockups/coordinator-built/<view>, where the view is `panel`, `paused`, `stopped`, `project` or `department`.
 */
const route = useRoute()
const view = computed(() => (typeof route.params.view === 'string' ? route.params.view : 'panel'))
const now = new Date()
const data = computed(() =>
  view.value === 'paused'
    ? sampleView(now, { state: 'paused', paused: { byName: 'วิภา ทองดี', at: new Date(now.getTime() - 25 * 60_000).toISOString(), reason: 'รอคุยขอบเขตเฟส 3 กับผู้ขอ' } })
    : view.value === 'stopped'
      ? sampleView(now, { state: 'stopped', canControl: false })
      : sampleView(now),
)
const settings = computed(() => view.value === 'project' || view.value === 'department')
const crumbs = computed(() =>
  view.value === 'project'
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
      <template v-else>
        <PageHeader title="OPD-214 นัดและเลื่อนนัดผ่าน LINE"><template #context>OPD Digital · ขั้น พัฒนา</template></PageHeader>
        <CoordinatorBoard :view="data" :now="now" />
      </template>
    </div>
  </MockShell>
</template>

<style scoped>
.page { max-width: 1240px; }
</style>
