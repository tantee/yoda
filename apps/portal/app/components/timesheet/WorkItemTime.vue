<script setup lang="ts">
import type { WorkItemTime } from '@yoda/shared'
import { hoursText } from '~/utils/timesheet'

/** Time spent on one work item, all time (บันทึกงาน, 1.66.0): people's hours, runner minutes and AI cost. */
const props = defineProps<{ workItemId: string }>()
const { t } = useI18n()
const api = useApi()
const data = ref<WorkItemTime | null>(null)
onMounted(() => {
  api<WorkItemTime>(`/work-items/${props.workItemId}/time`).then((d) => { data.value = d }).catch(() => { data.value = null })
})
</script>

<template>
  <v-card v-if="data" class="side-time" data-testid="side-time">
    <div class="card-head"><h2>{{ t('timesheet.item.title') }}</h2></div>
    <dl class="side-time__list">
      <dt>{{ t('timesheet.project.people') }}</dt><dd data-testid="side-time-hours">{{ t('timesheet.hoursShort', { h: hoursText(data.minutes) }) }}</dd>
      <dt>{{ t('timesheet.project.runner') }}</dt><dd>{{ t('timesheet.minutes', { m: data.runnerMinutes }) }}</dd>
      <dt>{{ t('timesheet.project.ai') }}</dt><dd>${{ data.aiUsd.toFixed(2) }}</dd>
    </dl>
  </v-card>
</template>

<style scoped>
.side-time__list { display: grid; grid-template-columns: 1fr auto; gap: 4px 12px; margin: 0; padding: 0 16px 12px; font-size: .875rem; }
.side-time__list dt { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.side-time__list dd { margin: 0; text-align: end; font-weight: 500; }
</style>
