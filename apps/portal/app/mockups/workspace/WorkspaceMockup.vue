<script setup lang="ts">
import MockShell from '../task-views/MockShell.vue'
import WorkspaceScreen from '~/components/workspace/Screen.vue'
import { sampleDocument, sampleView, diff7 } from './sample'

/**
 * Screenshots of the requirements workspace as built (1.89.0): the real screen with sample data. Registered by
 * `nuxt dev` only (nuxt.config.ts): /_mockups/workspace/<view>, where the view is `map` (the story map beside the
 * chat), `tree`, `diagram` (a flow), `usecase`, `questions`, `history`, `doc` (the SRS before hand-off), `edit` (the
 * visual editor on a story), `noai` (a "no AI" project: no chat, the editor only) or `working` (the AI's steps live).
 */
const route = useRoute()
const view = computed(() => (typeof route.params.view === 'string' ? route.params.view : 'map'))
const data = computed(() => sampleView({ noAi: view.value === 'noai' }))
const tab = computed(() => (({ tree: 'tree', diagram: 'diagrams', usecase: 'diagrams', questions: 'questions', history: 'history' }) as const)[view.value as 'tree'] ?? 'map')
const chat = computed(() =>
  view.value === 'working'
    ? { busy: true, error: '', working: [{ kind: 'lookup', label: 'ค้นความรู้โครงการ: "ใครแจ้งผู้ป่วยเมื่อแพทย์ลา"', status: 'done' as const }, { kind: 'lookup', label: 'อ่านข้อกำหนดฉบับ 7', status: 'done' as const }, { kind: 'workspace', label: 'ปรับข้อกำหนด 2 จุด', status: 'running' as const }] }
    : { busy: false, working: [], error: '' },
)
const doc = computed(() => ({ open: view.value === 'doc', loading: false, value: view.value === 'doc' ? sampleDocument() : null, busy: false, error: '' }))
const crumbs = [{ label: 'โครงการ', to: '/projects' }, { label: 'OPD Digital', to: '/projects' }, { label: 'WI-482 นัดตรวจติดตามผู้ป่วยนอกออนไลน์', to: '/projects' }, { label: 'พื้นที่ทำงานข้อกำหนด' }]
const screen = ref<InstanceType<typeof WorkspaceScreen> | null>(null)
onMounted(() => {
  if (view.value === 'edit') (screen.value as unknown as { open?: (id: string) => void })?.open?.('US-3')
})
useHead({ title: () => `พื้นที่ทำงานข้อกำหนด (${view.value}) · mockup` })
</script>

<template>
  <MockShell :crumbs="crumbs" active-path="/projects">
    <WorkspaceScreen
      ref="screen"
      :view="data"
      :viewing="data.headN"
      :model="data.model"
      :diff="diff7"
      :chat="chat"
      :saving="false"
      edit-error=""
      :doc="doc"
      :initial-tab="tab"
      :initial-diagram="view === 'diagram' ? 'FL-1' : undefined"
      :initial-pane="view === 'phone-chat' || view === 'working' ? 'chat' : 'visual'"
    />
  </MockShell>
</template>
