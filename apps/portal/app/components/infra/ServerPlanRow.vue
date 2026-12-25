<script setup lang="ts">
import { riskColor, type HostPlan } from '~/utils/infraOps'

/** One server plan (or the run it became) of a server: when, its goal as a link, risk and state. */
defineProps<{ plan: HostPlan; assetId: string }>()
const { t } = useI18n()
const { dateTime, relative } = useDateFormat()
</script>

<template>
  <div>
    <span class="text-caption text-medium-emphasis tabular-nums" :title="dateTime(plan.createdAt)">{{ relative(plan.createdAt) }}</span>
    · <NuxtLink :to="plan.runId ? `/infra/ops/runs/${plan.runId}?host=${assetId}` : `/infra/ops/plans/${plan.id}`">{{ plan.goalTh }}</NuxtLink>
    <v-chip size="x-small" :color="riskColor(plan.risk)" variant="tonal" class="ml-1">{{ t(`infra.ops.risk.${plan.risk}`) }}</v-chip>
    <v-chip size="x-small" variant="outlined" class="ml-1">{{ plan.runStatus ? t(`infra.ops.runStatus.${plan.runStatus}`) : t(`infra.ops.planStatus.${plan.status}`) }}</v-chip>
  </div>
</template>
