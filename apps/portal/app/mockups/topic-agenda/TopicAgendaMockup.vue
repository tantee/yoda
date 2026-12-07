<script setup lang="ts">
import TopicPage from '~/pages/discussions/[id].vue'
import DeckPage from '~/pages/agenda-items/[id]/deck.vue'
import PresentPage from '~/pages/agenda-items/[id]/present.vue'
import MeetingPage from '~/pages/agendas/[id]/index.vue'
import MeetingSlidesPage from '~/pages/agendas/[id]/slides.vue'
import MockShell from '../task-views/MockShell.vue'
import { me, mockApi } from './data'

/**
 * 1.58 screenshots: the real topic, deck, presenter and meeting pages with the T-HIS mobile clinic sample data.
 * Registered by `nuxt dev` only (nuxt.config.ts): /_mockups/topic-agenda/<view>/<id>, where the view is `topic`,
 * `deck`, `present`, `meeting`, `slides` or `todo`, and the id is the page's own (see `data.ts` IDS). The page answers
 * the API calls itself (utils/devMockApi).
 */
;(window as { __yodaMockApi?: unknown }).__yodaMockApi = mockApi
useMe().me.value = me

const route = useRoute()
const view = computed(() => String(route.params.view ?? 'topic'))
const pageCrumbs = usePageCrumbs()
const ROOT = { topic: 'ประเด็นหารือ', deck: 'วาระการประชุม', meeting: 'วาระการประชุม', slides: 'วาระการประชุม', todo: 'งานของฉัน' } as Record<string, string>
const crumbs = computed(() => [{ label: ROOT[view.value] ?? 'ประเด็นหารือ', to: '/' }, ...(view.value === 'todo' ? [] : (pageCrumbs.value?.crumbs ?? []))])
const PAGES = { topic: TopicPage, deck: DeckPage, meeting: MeetingPage } as const
const active = computed(() => ({ topic: '/discussions', deck: '/agendas', meeting: '/agendas', slides: '/agendas', todo: '/todo' })[view.value] ?? '/discussions')
useHead({ title: `${view.value} · mockup` })
</script>

<template>
  <PresentPage v-if="view === 'present'" />
  <MeetingSlidesPage v-else-if="view === 'slides'" />
  <MockShell v-else :crumbs="crumbs" :active-path="active">
    <template v-if="view === 'todo'">
      <PageHeader title="งานของฉัน" />
      <MeActionsCard />
    </template>
    <component :is="PAGES[view as keyof typeof PAGES]" v-else />
  </MockShell>
</template>
