<script setup lang="ts">
import type { ServerRunView } from '@yoda/shared'

/**
 * One server run (server operations phase 2, 1.104.0): hosts by batch with pause / resume / stop, the AI summary, and
 * the per-host log (what each step ran, its masked output and file diffs). `?host=` narrows the log to one host.
 */
definePageMeta({ crumbs: [{ key: 'nav.infra', to: '/infra' }, { key: 'infra.ops.list.title', to: '/infra/ops' }, { key: 'infra.ops.run.title' }] })
const { t, locale } = useI18n()
const route = useRoute()
const id = computed(() => route.params.id as string)
const host = computed(() => (typeof route.query.host === 'string' ? route.query.host : null))
const run = ref<ServerRunView | null>(null)
const title = computed(() => (run.value ? (locale.value === 'th' ? run.value.goalTh : run.value.goal) : t('infra.ops.run.title')))
</script>

<template>
  <div>
    <PageHeader :title="title">
      <template v-if="run" #context>
        <NuxtLink :to="`/infra/ops/plans/${run.planId}`">{{ t('infra.ops.action.openPlan') }}</NuxtLink>
      </template>
    </PageHeader>
    <v-card class="pa-4 mb-4">
      <InfraServerRunCard :key="id" :run-id="id" full @loaded="(r) => (run = r)" />
    </v-card>
    <div class="d-flex align-center ga-2 mb-2">
      <h2 class="text-subtitle-1">{{ t('infra.ops.log.title') }}</h2>
      <v-chip v-if="host" size="small" closable :to="{ query: {} }" @click:close="$router.replace({ query: {} })">{{ run?.hosts.find((h) => h.assetId === host)?.name ?? host }}</v-chip>
    </div>
    <InfraServerRunLog :key="`log-${id}-${host}`" :url="`/infra/ops/runs/${id}/log`" :asset-id="host" :live="!!run && !['done', 'failed', 'stopped'].includes(run.status)" />
  </div>
</template>
