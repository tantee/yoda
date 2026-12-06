<script setup lang="ts">
import { onMounted, ref, useApi, useBreadcrumb, useI18n } from '#imports'
import type { MyStats } from '@yoda/shared'

/** ความคืบหน้าของฉัน (task views §6.3, D9): the signed-in person's own progress; the API serves no one else's. */
const { t } = useI18n()
const api = useApi()
const stats = ref<MyStats | null>(null)
const failed = ref(false)
useBreadcrumb(() => [{ label: t('motivation.page.title') }])
async function load() {
  failed.value = false
  try {
    stats.value = await api<MyStats>('/me/stats')
  }
  catch {
    failed.value = true
  }
}
onMounted(load)
</script>

<template>
  <div class="progress-page">
    <h1 class="text-h5 mb-1">{{ t('motivation.page.title') }}</h1>
    <p class="text-body-2 text-medium-emphasis mb-4">{{ t('motivation.page.lead') }}</p>
    <v-alert v-if="failed" type="error" variant="tonal" class="mb-4">
      {{ t('motivation.page.failed') }}
      <template #append><v-btn variant="text" size="small" @click="load">{{ t('motivation.page.retry') }}</v-btn></template>
    </v-alert>
    <SkeletonList v-else-if="!stats" />
    <MeProgressPanel v-else :stats="stats" />
  </div>
</template>
