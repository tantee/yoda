<script setup lang="ts">
import { computed, useI18n } from '#imports'
import { completeness, type WorkspaceModel } from '@yoda/shared'

/** The small completeness chart (§5.2): what is still thin, counted by code from the model. */
const props = defineProps<{ model: WorkspaceModel }>()
const { t } = useI18n()
const bars = computed(() => completeness(props.model).map((b) => ({ ...b, pct: b.total ? Math.round((b.done / b.total) * 100) : 0 })))
const color = (pct: number) => (pct >= 80 ? 'success-dot' : pct >= 50 ? 'primary' : 'warning-dot')
</script>

<template>
  <section class="ws-card" data-testid="ws-completeness">
    <header class="ws-card__head"><v-icon icon="mdi-chart-box-outline" size="18" aria-hidden="true" /><h2 class="text-subtitle-2">{{ t('workspace.completeness.title') }}</h2></header>
    <div class="ws-card__body ws-bars">
      <template v-for="b in bars" :key="b.key">
        <span class="text-body-2">{{ t(`workspace.completeness.${b.key}`) }}</span>
        <v-progress-linear :model-value="b.pct" :color="color(b.pct)" bg-color="surface-light" height="8" rounded :aria-label="t(`workspace.completeness.${b.key}`)" />
        <span class="text-body-2 ws-bars__n">{{ b.done }}/{{ b.total }}</span>
      </template>
    </div>
  </section>
</template>

<style scoped>
.ws-bars { display: grid; grid-template-columns: auto 1fr auto; gap: 10px 12px; align-items: center; }
.ws-bars__n { font-variant-numeric: tabular-nums; }
</style>
