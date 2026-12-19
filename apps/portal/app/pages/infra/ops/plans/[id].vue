<script setup lang="ts">
/**
 * One server plan (server operations phase 2, 1.104.0): the plan card in full (steps, why, risk reasons, dry run,
 * approvals) and the dry run's per-host log, masked by the runner before it left the site.
 */
definePageMeta({ crumbs: [{ key: 'nav.infra', to: '/infra' }, { key: 'infra.ops.list.title', to: '/infra/ops' }, { key: 'infra.ops.plan.kind' }] })
const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const id = computed(() => route.params.id as string)
/** Approving is enabled once the dry run's log below has loaded (review of #210, B1). */
const logReady = ref(false)
watch(id, () => (logReady.value = false))
</script>

<template>
  <div>
    <PageHeader :title="t('infra.ops.plan.kind')" />
    <v-card class="pa-4 mb-4">
      <InfraServerPlanCard :key="id" :plan-id="id" full :log-ready="logReady" @rechecked="(v) => router.push(`/infra/ops/plans/${v}`)" />
    </v-card>
    <h2 class="text-subtitle-1 mb-2">{{ t('infra.ops.log.dryRunTitle') }}</h2>
    <InfraServerRunLog :key="`log-${id}`" :url="`/infra/ops/plans/${id}/log`" @loaded="logReady = true" />
  </div>
</template>
