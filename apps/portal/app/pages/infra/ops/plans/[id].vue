<script setup lang="ts">
import type { RunLogEntry } from '@yoda/shared'

/**
 * One server plan (server operations phase 2, 1.103.0): the plan card in full (steps, why, risk reasons, dry run,
 * approvals) and the dry run's per-host log, masked by the runner before it left the site.
 */
definePageMeta({ crumbs: [{ key: 'nav.infra', to: '/infra' }, { key: 'infra.ops.list.title', to: '/infra/ops' }, { key: 'infra.ops.plan.kind' }] })
const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const id = computed(() => route.params.id as string)
/**
 * Approving is enabled once the dry run's log below has loaded, and sends the digest of the rows it showed; core checks
 * it (review of #210, B1, N6). The log loads again when the plan's status moves (the dry run finishing).
 */
const logDigest = ref<string | null>(null)
/** The rows that digest covers: the card lists what goes from them. */
const log = ref<RunLogEntry[] | null>(null)
const planStatus = ref('')
watch(id, () => ((logDigest.value = null), (log.value = null)))
function onStatus(s: string) {
  if (s !== planStatus.value) logDigest.value = null
  planStatus.value = s
}
</script>

<template>
  <div>
    <PageHeader :title="t('infra.ops.plan.kind')" />
    <v-card class="pa-4 mb-4">
      <InfraServerPlanCard :key="id" :plan-id="id" full :log-digest="logDigest" :log="log" @status="onStatus" @rechecked="(v) => router.push(`/infra/ops/plans/${v}`)" />
    </v-card>
    <h2 class="text-subtitle-1 mb-2">{{ t('infra.ops.log.dryRunTitle') }}</h2>
    <InfraServerRunLog :key="`log-${id}-${planStatus}`" :url="`/infra/ops/plans/${id}/log`" @loaded="(d: string, rows: RunLogEntry[]) => ((log = rows), (logDigest = d))" />
  </div>
</template>
