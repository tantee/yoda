<script setup lang="ts">
import AssetPage from '~/pages/infra/assets/[id].vue'
import MockShell from '../task-views/MockShell.vue'
import { REMOVALS, assetMockApi, me } from './data'

/**
 * The server page (1.120.0) for retire, restore and delete for good, with invented sample data:
 * /_mockups/add-server-asset/<active|retired>/7b2c3d4e-0000-4000-8000-000000000001?removal=<removed|unreachable|expired|kept|not_allowed>
 * (the page reads the id from the address). Registered by `nuxt dev` only.
 */
const route = useRoute()
const state = route.params.state === 'retired' ? 'retired' : 'active'
;(window as { __yodaMockApi?: unknown }).__yodaMockApi = assetMockApi(state, REMOVALS.find((r) => r === route.query.removal) ?? 'removed')
useMe().me.value = me
</script>

<template>
  <MockShell :crumbs="[{ label: 'โครงสร้างพื้นฐาน', to: '/' }, { label: 'lab-report-db' }]" active-path="/infra" :person="me">
    <AssetPage />
  </MockShell>
</template>
