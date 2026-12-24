<script setup lang="ts">
import AddServerPage from '~/pages/infra/add-server.vue'
import AssetPage from '~/pages/infra/assets/[id].vue'
import ChangePage from '~/pages/infra/changes/[id].vue'
import IndexPage from '~/pages/infra/index.vue'
import OpsPage from '~/pages/infra/ops/index.vue'
import PlanPage from '~/pages/infra/ops/plans/[id].vue'
import SourcesPage from '~/pages/infra/sources.vue'
import VaultPage from '~/pages/infra/vault.vue'
import MockShell from '../task-views/MockShell.vue'
import { IDS, me, mockApi, runner } from './data'

/**
 * The real infrastructure pages with sample data: /_mockups/infra/<view>/<id>, `nuxt dev` only (nuxt.config.ts); <id> is any uuid.
 * `?state=empty|loading|error|pinned|nosites` changes the answers (data.ts). Used to check form spacing (1.117.39).
 */
;(window as { __yodaMockApi?: unknown }).__yodaMockApi = mockApi
useMe().me.value = me
const route = useRoute()
const view = computed(() => String(route.params.view))
const PAGES = { list: IndexPage, 'add-server': AddServerPage, asset: AssetPage, change: ChangePage, ops: OpsPage, plan: PlanPage, sources: SourcesPage, vault: VaultPage }
const page = computed(() => PAGES[view.value as keyof typeof PAGES])
const open = ref(true)
useHead({ title: `infra ${view.value} · mockup` })
</script>

<template>
  <MockShell :crumbs="[{ label: 'โครงสร้างพื้นฐาน', to: '/infra' }]" active-path="/infra" :person="me">
    <component :is="page" v-if="page" />
    <InfraTab v-else-if="view === 'project'" :project-id="IDS.project" can-edit can-manage />
    <RunnerDialog v-else-if="view === 'runner-add'" v-model="open" is-admin :me-id="me.id" />
    <RunnerEditDialog v-else-if="view === 'runner-edit'" :runner="open ? runner : null" @close="open = false" />
    <InfraPolicyDialog v-else-if="view === 'policy'" v-model="open" :project-id="IDS.project" is-admin />
    <InfraEmergencyDialog v-else-if="view === 'emergency'" v-model="open" :project-id="IDS.project" />
    <InfraChangeDialog v-else-if="view === 'request'" v-model="open" :project-id="IDS.project" />
  </MockShell>
</template>
