<script setup lang="ts">
import { planStatusColor, riskColor, runStatusColor } from '~/utils/infraOps'

/** งานบนเครื่อง (server operations, 1.103.0; maintenance windows 1.107.0): the windows, then the recent plans the person may see, newest first. */
definePageMeta({ crumbs: [{ key: 'nav.infra', to: '/infra' }, { key: 'infra.ops.list.title' }] })
type Row = { id: string; goalTh: string; status: string; risk: string; hosts: number; requestedByName: string | null; runId: string | null; runStatus: string | null; createdAt: string }
const { t } = useI18n()
const { dateTime, relative } = useDateFormat()
const api = useApi()
const rows = ref<Row[] | null>(null)
const loadError = ref<unknown>(null)
async function load() {
  try {
    rows.value = await api<Row[]>('/infra/ops/plans')
    loadError.value = null
  } catch (e) {
    loadError.value = e
  }
}
onMounted(load)
</script>

<template>
  <div>
    <PageHeader :title="t('infra.ops.list.title')">
      <template #meta>{{ t('infra.ops.list.intro') }}</template>
    </PageHeader>
    <InfraOpsWindows />
    <ErrorState v-if="loadError && !rows" :error="loadError" @retry="load" />
    <SkeletonList v-else-if="!rows" :rows="3" />
    <EmptyState v-else-if="!rows.length" icon="mdi-clipboard-list-outline" :title="t('infra.ops.list.empty')" :text="t('infra.ops.list.emptyHint')" data-testid="infra-ops-empty" />
    <v-card v-else>
      <v-list data-testid="infra-ops-list">
        <v-list-item v-for="r in rows" :key="r.id" :to="`/infra/ops/plans/${r.id}`">
          <v-list-item-title>{{ r.goalTh }}</v-list-item-title>
          <v-list-item-subtitle>
            {{ t('infra.ops.plan.hosts', { n: r.hosts }) }}<template v-if="r.requestedByName"> · {{ t('infra.ops.plan.by', { name: r.requestedByName }) }}</template>
            · <span :title="dateTime(r.createdAt)">{{ relative(r.createdAt) }}</span>
          </v-list-item-subtitle>
          <template #append>
            <div class="d-flex ga-1">
              <v-chip size="x-small" :color="riskColor(r.risk)" variant="tonal">{{ t(`infra.ops.risk.${r.risk}`) }}</v-chip>
              <v-chip v-if="r.runStatus" size="x-small" :color="runStatusColor(r.runStatus as never)" variant="tonal">{{ t(`infra.ops.runStatus.${r.runStatus}`) }}</v-chip>
              <v-chip v-else size="x-small" :color="planStatusColor(r.status as never)" variant="tonal">{{ t(`infra.ops.planStatus.${r.status}`) }}</v-chip>
            </div>
          </template>
        </v-list-item>
      </v-list>
    </v-card>
  </div>
</template>
