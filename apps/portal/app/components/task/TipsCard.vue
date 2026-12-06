<script setup lang="ts">
import { computed, onMounted, ref, useApi, useI18n } from '#imports'
import type { TaskTip, TaskTips } from '@yoda/shared'

/**
 * เรียนรู้ต่อ (task views §6.4): knowledge entries the department or the project tagged for this kind of task
 * (`#tip-<view>`), only those the viewer may read (the server checks). After a send-back it leads with "เรียนรู้ต่อ".
 */
const props = defineProps<{ taskId: string; projectId: string; sentBack?: boolean; /** Mockups and tests. */ tips?: TaskTip[] }>()
const { t } = useI18n()
const api = useApi()
const loaded = ref<TaskTip[]>([])
const list = computed(() => props.tips ?? loaded.value)

onMounted(async () => {
  if (props.tips) return
  try {
    loaded.value = (await api<TaskTips>(`/tasks/${props.taskId}/tips`))?.tips ?? []
  }
  catch {
    loaded.value = []
  }
})
const link = (tip: TaskTip) => (tip.department ? `/shared?tab=knowledge&entry=${tip.entryId}` : `/projects/${tip.projectId ?? props.projectId}/knowledge/${tip.entryId}`)
</script>

<template>
  <v-card v-if="list.length" class="mb-4" data-testid="tips-card">
    <div class="card-head">
      <h2 class="text-subtitle-2 d-flex align-center ga-2">
        <v-icon icon="mdi-lightbulb-on-outline" size="18" color="amber-darken-2" aria-hidden="true" />{{ sentBack ? t('motivation.tips.afterSendBack') : t('motivation.tips.title') }}
      </h2>
    </div>
    <ul class="tc">
      <li v-for="tip in list" :key="tip.entryId" data-testid="tip">
        <NuxtLink :to="link(tip)" class="tc__title">{{ tip.title }}</NuxtLink>
        <span v-if="tip.teaser" class="tc__teaser">{{ tip.teaser }}</span>
        <span class="tc__src">{{ tip.department ? t('motivation.tips.department') : t('motivation.tips.project') }}</span>
      </li>
    </ul>
  </v-card>
</template>

<style scoped>
.tc { list-style: none; margin: 0; padding: 4px 16px 12px; display: flex; flex-direction: column; gap: 10px; }
.tc li { display: flex; flex-direction: column; gap: 2px; }
.tc__title { font-size: .875rem; font-weight: 600; overflow-wrap: anywhere; color: rgb(var(--v-theme-primary)); text-decoration: none; }
.tc__title:hover, .tc__title:focus-visible { text-decoration: underline; }
.tc__teaser { font-size: .8125rem; color: rgba(var(--v-theme-on-surface), .78); overflow-wrap: anywhere; }
.tc__src { font-size: .6875rem; color: rgba(var(--v-theme-on-surface), .6); }
</style>
