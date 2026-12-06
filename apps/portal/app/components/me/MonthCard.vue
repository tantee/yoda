<script setup lang="ts">
import { onMounted, ref, useApi, useI18n } from '#imports'
import type { MyStats } from '@yoda/shared'

/** The private "this month" card on the to-do page (task views §6.3): the person's own numbers and a link to more. */
const props = defineProps<{ /** Mockups and tests. */ stats?: MyStats }>()
const { t } = useI18n()
const api = useApi()
const data = ref<MyStats | null>(props.stats ?? null)
onMounted(async () => {
  if (props.stats) return
  try {
    data.value = (await api<MyStats>('/me/stats')) ?? null
  }
  catch {
    data.value = null
  }
})
</script>

<template>
  <NuxtLink v-if="data" to="/progress" class="mc" data-testid="month-card" :aria-label="t('motivation.card.label')">
    <v-icon icon="mdi-chart-timeline-variant-shimmer" size="20" color="primary" aria-hidden="true" />
    <span class="mc__title">{{ t('motivation.card.title') }}</span>
    <span class="mc__stat"><b class="tabular-nums">{{ data.month.done }}</b> {{ t('motivation.card.done') }}</span>
    <span class="mc__stat"><b class="tabular-nums">{{ data.month.firstTime }}</b> {{ t('motivation.card.firstTime') }}</span>
    <span class="mc__stat"><b class="tabular-nums">{{ data.month.kudos }}</b> {{ t('motivation.card.kudos') }}</span>
    <v-icon icon="mdi-chevron-right" size="18" class="ms-auto" aria-hidden="true" />
  </NuxtLink>
</template>

<style scoped>
.mc { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 14px; padding: 10px 14px; margin-bottom: 16px; border-radius: 10px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); background: rgb(var(--v-theme-surface)); color: inherit; text-decoration: none; }
.mc:hover, .mc:focus-visible { border-color: rgb(var(--v-theme-primary)); }
.mc__title { font-size: .875rem; font-weight: 600; }
.mc__stat { font-size: .8125rem; color: rgba(var(--v-theme-on-surface), .78); }
.mc__stat b { color: rgb(var(--v-theme-on-surface)); font-size: .9375rem; }
</style>
