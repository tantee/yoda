<script setup lang="ts">
import RequestsPage from '~/pages/requests/index.vue'
import MockShell from '../task-views/MockShell.vue'
import { IDS, inbox, items, me, mockApi, nurseMe, templates } from './data'

/**
 * 1.90 screenshots (request triage phase A): the real Requests tab (`inbox`), the to-do card (`todo`) and a
 * requester's My requests (`mine`), with invented sample data. 1.111.0 (phase B): the inbox with labels, the AI's
 * suggestion and possible duplicates (`inbox`, request R-1047 selected), the matrix (`matrix`), and the triage
 * settings (`settings`). Registered by `nuxt dev` only (nuxt.config.ts):
 * /_mockups/request-inbox/<view>. 1.113.0 (phase C): the board (`board`) and the inbox across projects (`cross`); merge,
 * bulk actions and the issue import are opened from those by clicking. The page answers the API calls itself (utils/devMockApi).
 */
;(window as { __yodaMockApi?: unknown }).__yodaMockApi = mockApi
const route = useRoute()
const view = computed(() => String(route.params.view ?? 'inbox'))
useMe().me.value = view.value === 'mine' ? nurseMe : me
const crumbs = computed(() => (view.value === 'cross' ? [{ label: 'กล่องคำขอ', to: '/' }] : view.value === 'mine' ? [{ label: 'คำขอของฉัน', to: '/' }] : view.value === 'todo' ? [{ label: 'งานที่ต้องทำ', to: '/' }] : [{ label: 'โครงการ', to: '/' }, { label: 'ระบบรายงานผลแล็บ', to: '/' }]))
useHead({ title: `${view.value} · mockup` })
</script>

<template>
  <MockShell :crumbs="crumbs" :requester="view === 'mine'" :person="view === 'mine' ? nurseMe : me" :active-path="view === 'mine' ? '/requests' : view === 'todo' ? '/todo' : view === 'cross' ? '/inbox' : '/projects'">
    <RequestsPage v-if="view === 'mine'" />
    <template v-else-if="view === 'settings'">
      <PageHeader title="ระบบรายงานผลแล็บ" />
      <v-card class="pa-4 mt-4"><TriageSettings :project-id="IDS.project" :triage="inbox.triage" :can-manage="true" :auto-assign="true" /></v-card>
    </template>
    <template v-else-if="view === 'cross'">
      <PageHeader title="กล่องคำขอ"><template #meta><span>คำขอของทุกโครงการที่คุณคัดแยก รวมไว้ที่เดียว</span></template></PageHeader>
      <TriageInboxView />
    </template>
    <template v-else-if="view === 'todo'">
      <PageHeader :title="'งานที่ต้องทำ'" />
      <TodoInboxCard />
    </template>
    <template v-else>
      <PageHeader title="ระบบรายงานผลแล็บ">
        <template #actions>
          <v-btn color="primary" prepend-icon="mdi-plus">งานใหม่</v-btn>
        </template>
        <template #tabs>
          <v-tabs :model-value="'requests'" density="compact" color="primary" show-arrows>
            <v-tab value="status">สถานะ</v-tab>
            <v-tab value="items">งาน<span class="count-pill ml-2">12</span></v-tab>
            <v-tab value="requests">คำขอ<span class="count-pill ml-2">6</span></v-tab>
            <v-tab value="overview">สมาชิกและการตั้งค่า</v-tab>
            <v-tab value="knowledge">ความรู้</v-tab>
          </v-tabs>
        </template>
      </PageHeader>
      <ProjectRequestsTab :project-id="IDS.project" :templates="templates" :items="items" :initial-view="view === 'matrix' ? 'matrix' : view === 'board' ? 'board' : 'list'" class="mt-4" />
    </template>
  </MockShell>
</template>
