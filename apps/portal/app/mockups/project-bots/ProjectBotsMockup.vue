<script setup lang="ts">
import ChatPage from '~/pages/chat.vue'
import MockShell from '../task-views/MockShell.vue'
import { IDS, me, mockApi } from './data'

/**
 * 1.72 screenshots: the project bot tab (บอทโครงการ) and a member's chat with the bot, with the T-HIS Mobile Clinic
 * sample data. Registered by `nuxt dev` only (nuxt.config.ts): /_mockups/project-bots/<view>, where the view is
 * `settings` or `chat`. The page answers the API calls itself (utils/devMockApi).
 */
;(window as { __yodaMockApi?: unknown }).__yodaMockApi = mockApi
useMe().me.value = me

const route = useRoute()
const view = computed(() => String(route.params.view ?? 'settings'))
const crumbs = computed(() => (view.value === 'chat' ? [{ label: 'แชต', to: '/' }] : [{ label: 'โครงการ', to: '/' }, { label: 'T-HIS Mobile Clinic', to: '/' }]))
useHead({ title: `${view.value} · mockup` })
</script>

<template>
  <MockShell :crumbs="crumbs" :active-path="view === 'chat' ? '/chat' : '/projects'">
    <ChatPage v-if="view === 'chat'" />
    <template v-else>
      <PageHeader title="T-HIS Mobile Clinic">
        <template #actions>
          <v-btn color="primary" variant="tonal" prepend-icon="mdi-robot-outline">คุยกับ ผู้ช่วย T-HIS</v-btn>
        </template>
        <template #tabs>
          <v-tabs :model-value="'bot'" density="compact" color="primary" show-arrows>
            <v-tab value="status">สถานะ</v-tab>
            <v-tab value="items">งาน</v-tab>
            <v-tab value="overview">ภาพรวม</v-tab>
            <v-tab value="knowledge">ความรู้</v-tab>
            <v-tab value="ai">AI</v-tab>
            <v-tab value="bot">บอทโครงการ</v-tab>
          </v-tabs>
        </template>
      </PageHeader>
      <ProjectBotTab :project-id="IDS.project" class="mt-4" />
    </template>
  </MockShell>
</template>
