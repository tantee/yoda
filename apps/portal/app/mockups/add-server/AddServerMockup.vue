<script setup lang="ts">
import type { PublicConfig } from '@yoda/shared'
import AddServerPage from '~/pages/infra/add-server.vue'
import MockShell from '../task-views/MockShell.vue'
import { ASSET, FORM_VIEWS, VIEWS, me, mockApiFor, type View } from './data'

/**
 * The one-page Add server (1.120.0) with invented sample data, at each stage: /_mockups/add-server/<view> with view
 * one of `form`, `progress`, `done`, `failed`, `keyonly`, `patient`; the `press…` views start on the form. Registered by `nuxt dev` only (nuxt.config.ts).
 * The page answers the API calls itself (utils/devMockApi).
 */
const route = useRoute()
const router = useRouter()
const view = (VIEWS as readonly string[]).includes(String(route.params.view)) ? (String(route.params.view) as View) : 'form'
;(window as { __yodaMockApi?: unknown }).__yodaMockApi = mockApiFor(view)
useMe().me.value = me
const publicUrl = view === 'presshttp' || view === 'keynohttps' ? 'http://yoda.example.org' : 'https://yoda.example.org'
usePublicConfig().config.value = { ...usePublicConfig().config.value, extension: { publicUrl } } as unknown as PublicConfig
if (!FORM_VIEWS.includes(view) && route.query.asset !== ASSET) await router.replace({ query: { asset: ASSET } })
</script>

<template>
  <MockShell :crumbs="[{ label: 'โครงสร้างพื้นฐาน', to: '/' }, { label: 'เพิ่มเครื่อง' }]" active-path="/infra" :person="me">
    <AddServerPage />
  </MockShell>
</template>
