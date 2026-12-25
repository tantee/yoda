<script setup lang="ts">
import MockShell from '../task-views/MockShell.vue'
import DesignScreen from '~/components/workspace/design/Screen.vue'
import { designDocument, designView, diffD3, diffGraphql, longWorking } from './design-sample'
import { sampleBehind } from './sample'

/**
 * Screenshots of the design workspace as built (1.92.0): the real screen with sample data. Registered by `nuxt dev`
 * only (nuxt.config.ts): /_mockups/design/<view>, where the view is `overview` (components, trace, pins), `sequences`,
 * `data`, `api`, `decisions`, `impact`, `requirement` (read-only, send-back), `history`, `doc`, `edit` (the editor on a
 * table), `pin` (a reviewer's pin), `sendback`, `newer` (a newer agreed requirement), `review` (a DEV reviewer's view)
 * `phone-chat`, or `chat-long` (1.100.0: long paths, code and a table in the chat, and a turn at work), `api-graphql` (a GraphQL
 * service's API as cards) or `edit-api` (the editor on a GraphQL mutation). 1.125.1: `behind` and `doc-behind` (the
 * agreed version's document is older than the requirements' screens).
 */
const route = useRoute()
const view = computed(() => (typeof route.params.view === 'string' ? route.params.view : 'overview'))
const data = computed(() => ({ ...designView({ reviewer: view.value === 'review' || view.value === 'pin', newer: view.value === 'newer', longChat: view.value === 'chat-long', graphql: view.value.startsWith('api-') || view.value === 'edit-api' }), ...(view.value === 'behind' ? { agreedN: 2, headN: 2, behind: sampleBehind(2) } : {}) }))
const TABS = ['overview', 'sequences', 'data', 'api', 'decisions', 'impact', 'requirement', 'history'] as const
const tab = computed(() => (TABS.includes(view.value as never) ? (view.value as (typeof TABS)[number]) : view.value === 'edit' ? 'data' : view.value.startsWith('api-') || view.value === 'edit-api' ? 'api' : view.value === 'sendback' ? 'requirement' : 'overview'))
const docOpen = computed(() => view.value === 'doc' || view.value === 'doc-behind')
const doc = computed(() => ({ open: docOpen.value, loading: false, value: docOpen.value ? { ...designDocument(), ...(view.value === 'doc-behind' ? { behind: sampleBehind(2) } : {}) } : null, busy: false, error: '' }))
const crumbs = [{ label: 'โครงการ', to: '/projects' }, { label: 'OPD Digital', to: '/projects' }, { label: 'WI-482 นัดตรวจติดตามผู้ป่วยนอกออนไลน์', to: '/projects' }, { label: 'การออกแบบระบบ' }]
const screen = ref<InstanceType<typeof DesignScreen> | null>(null)
onMounted(() => {
  const s = screen.value as unknown as { open?: (id: string) => void; pinFor?: (id: string) => void; sendBackFor?: (id: string) => void } | null
  if (view.value === 'edit') s?.open?.('TB-1')
  if (view.value === 'edit-api') s?.open?.('API-7')
  if (view.value === 'pin') s?.pinFor?.('API-2')
  if (view.value === 'sendback') s?.sendBackFor?.('US-6')
})
useHead({ title: () => `การออกแบบระบบ (${view.value}) · mockup` })
</script>

<template>
  <MockShell :crumbs="crumbs" active-path="/projects">
    <DesignScreen
      ref="screen"
      :view="data"
      :viewing="data.headN"
      :model="data.model"
      :diff="view.startsWith('api-') || view === 'edit-api' ? diffGraphql : diffD3"
      :chat="{ busy: view === 'chat-long', working: view === 'chat-long' ? longWorking : [], error: '' }"
      :saving="false"
      edit-error=""
      :doc="doc"
      :note="{ busy: false, error: '' }"
      :initial-tab="tab"
      :initial-pane="view === 'phone-chat' ? 'chat' : 'visual'"
    />
  </MockShell>
</template>
