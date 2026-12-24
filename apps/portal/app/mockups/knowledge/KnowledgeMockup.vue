<script setup lang="ts">
import KnowledgeReader from '~/components/knowledge/Reader.vue'
import KnowledgeTab from '~/components/project/KnowledgeTab.vue'
import MockShell from '../task-views/MockShell.vue'
import { entries, me, mockApi, PROJECT, REPOS } from './data'

/**
 * The project's Knowledge tab with invented sample data (1.118.0): repositories read and moved, proposals of every
 * kind, and the design document. /_mockups/knowledge is the tab; /_mockups/knowledge/<id> one entry (e.g. `design`).
 * Registered by `nuxt dev` only (nuxt.config.ts). Decisions change the sample data until the page reloads.
 */
;(window as { __yodaMockApi?: unknown }).__yodaMockApi = mockApi
useMe().me.value = me
const view = computed(() => String(useRoute().params.view ?? ''))
</script>

<template>
  <MockShell :crumbs="[{ label: 'โครงการ', to: '/' }, { label: 'คลินิกนัดหมาย', to: '/' }]" active-path="/projects" :person="me">
    <div class="pa-4">
      <KnowledgeReader v-if="view" :project-id="PROJECT" :entry-id="view" :entries="entries" :repos="REPOS" is-member />
      <KnowledgeTab v-else :project-id="PROJECT" is-member can-manage />
    </div>
  </MockShell>
</template>
