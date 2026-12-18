<script setup lang="ts">
import PrototypePage from '~/pages/agent-tasks/[id]/prototype.vue'
import MockShell from '../task-views/MockShell.vue'
import { ME_ID, mockApi, TASK } from './data'

/**
 * 1.100.1 screenshots: the UI mockup gallery with bigger thumbnails, the viewer (fit to width, 100 %, phone, comments
 * folded) and the clickable prototype page, with made-up T-HIS pharmacy screens. Registered by `nuxt dev` only
 * (nuxt.config.ts): /_mockups/mockup-viewer/<view>, the view one of `gallery`, `viewer`, `viewer-100`,
 * `viewer-phone`, `viewer-folded`, `prototype` (with the sample task id after it, as the real page needs one:
 * /_mockups/mockup-viewer/prototype/7a1c0000-0000-4000-8000-000000000001). The page answers the API calls itself
 * (utils/devMockApi).
 */
;(window as { __yodaMockApi?: unknown }).__yodaMockApi = mockApi
useMe().me.value = { id: ME_ID, name: 'สมหญิง ใจดี', displayName: 'สมหญิง ใจดี', isStaff: true, isAdmin: false } as never

const route = useRoute()
const view = computed(() => String(route.params.view ?? 'gallery'))
const crumbs = computed(() =>
  view.value === 'prototype'
    ? [{ label: 'โครงการ', to: '/' }, { label: 'ต้นแบบหน้าจอ', to: '/' }]
    : [{ label: 'โครงการ', to: '/' }, { label: 'T-HIS', to: '/' }, { label: 'T-HIS ระบบยา: ข้อมูลการแพ้ยาและปฏิกิริยา', to: '/' }, { label: 'ร่างการออกแบบ', to: '/' }],
)
useHead({ title: `${view.value} · mockup` })
try {
  window.localStorage.setItem('yoda.mockupViewer.comments', view.value === 'viewer-folded' ? 'closed' : 'open')
} catch {
  // No storage.
}

/** Opens the viewer the way a person would: a click on the tile, then the zoom button. */
async function until(sel: string): Promise<HTMLElement> {
  for (let i = 0; i < 100; i++) {
    const el = document.querySelector<HTMLElement>(sel)
    if (el) return el
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`not found: ${sel}`)
}
onMounted(async () => {
  if (!view.value.startsWith('viewer')) return
  await until('[data-testid="mockup-tile"] img')
  const tiles = document.querySelectorAll<HTMLElement>('[data-testid="mockup-tile"]')
  tiles[view.value === 'viewer-phone' ? 1 : 0]?.click()
  if (view.value === 'viewer-100') (await until('[data-testid="mockup-viewer-actual"]')).click()
})
</script>

<template>
  <MockShell :crumbs="crumbs" active-path="/todo">
    <PrototypePage v-if="view === 'prototype'" />
    <template v-else>
      <PageHeader title="ร่างการออกแบบ">
        <template #context>T-HIS ระบบยา: ข้อมูลการแพ้ยาและปฏิกิริยา · ขั้นออกแบบระบบ</template>
      </PageHeader>
      <v-card variant="outlined" class="pa-4">
        <div class="d-flex align-center ga-2 mb-1">
          <v-icon icon="mdi-robot-outline" color="primary" />
          <span class="text-subtitle-1 font-weight-medium">ออกแบบหน้าจอ (UI mockup)</span>
          <v-chip size="small" color="primary" variant="tonal">รอบที่ 2</v-chip>
          <v-chip size="small" variant="tonal">รอตรวจ</v-chip>
        </div>
        <p class="text-body-2 text-medium-emphasis mb-2">ออกแบบหน้าจอบันทึกการแพ้ยา ประวัติแพ้ยา และการตรวจแพ้ยาซ้ำที่ห้องยา</p>
        <AgentMockupGallery :task="TASK" :can-decide="true" />
      </v-card>
    </template>
  </MockShell>
</template>
