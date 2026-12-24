<script setup lang="ts">
import ProjectPage from '~/pages/projects/[id]/index.vue'
import MockShell from '../task-views/MockShell.vue'
import { me, mockApi, projectName } from './data'

/**
 * The project page with its seven sections (docs/design/project-tabs-consolidation.md) and invented sample data, seen
 * by its PM, a member, or a member of the shared space. Registered by `nuxt dev` only (nuxt.config.ts):
 * /_mockups/project-tabs/<id>?tab=<tab>, the ids being IDS in ./data. The page answers the API calls itself (utils/devMockApi).
 */
;(window as { __yodaMockApi?: unknown }).__yodaMockApi = mockApi
useMe().me.value = me
const id = String(useRoute().params.id)
</script>

<template>
  <MockShell :crumbs="[{ label: 'โครงการ', to: '/' }, { label: projectName(id), to: '/' }]" active-path="/projects" :person="me">
    <ProjectPage />
  </MockShell>
</template>
