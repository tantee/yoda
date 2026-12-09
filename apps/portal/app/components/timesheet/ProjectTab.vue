<script setup lang="ts">
import type { ProjectTimesheet } from '@yoda/shared'
import { categoryLabel, hoursText } from '~/utils/timesheet'
import { bangkokToday } from '~/utils/status'

/**
 * The project's "เวลา" tab (บันทึกงาน, 1.66.0, §3.5): people's hours in a month next to the AI cost and the runner
 * minutes, by item, by person and by type. PMs and admins only (the server says 403 to anyone else).
 */
const props = defineProps<{ projectId: string }>()
const { t, locale } = useI18n()
const api = useApi()
const { month: fmtMonth } = useDateFormat()

const month = ref(bangkokToday().slice(0, 7))
const data = ref<ProjectTimesheet | null>(null)
const loadError = ref<unknown>(null)
let seq = 0
async function load() {
  const mine = ++seq
  try {
    const d = await api<ProjectTimesheet>(`/projects/${props.projectId}/timesheet`, { query: { month: month.value } })
    if (mine !== seq) return
    data.value = d
    loadError.value = null
  } catch (e) {
    if (mine === seq) loadError.value = e
  }
}
watch(month, load)
onMounted(load)
function step(n: number) {
  const [y, m] = month.value.split('-').map(Number) as [number, number]
  month.value = new Date(Date.UTC(y, m - 1 + n, 15)).toISOString().slice(0, 7)
}
const usd = (n: number) => `$${n.toFixed(2)}`
</script>

<template>
  <div data-testid="project-timesheet">
    <div class="d-flex align-center flex-wrap ga-2 mb-4">
      <v-btn icon="mdi-chevron-left" variant="text" size="small" :aria-label="t('timesheet.prev')" @click="step(-1)" />
      <span class="font-weight-medium">{{ fmtMonth(month) }}</span>
      <v-btn icon="mdi-chevron-right" variant="text" size="small" :aria-label="t('timesheet.next')" @click="step(1)" />
    </div>
    <ErrorState v-if="loadError && !data" :error="loadError" @retry="load" />
    <v-card v-else-if="!data"><SkeletonList :rows="3" quiet /></v-card>
    <template v-else>
      <div class="ts-stats mb-4">
        <v-card class="ts-stat"><div class="text-caption text-medium-emphasis">{{ t('timesheet.project.people') }}</div><div class="ts-stat__n" data-testid="project-timesheet-hours">{{ t('timesheet.hoursShort', { h: hoursText(data.totalMinutes) }) }}</div></v-card>
        <v-card class="ts-stat"><div class="text-caption text-medium-emphasis">{{ t('timesheet.project.ai') }}</div><div class="ts-stat__n">{{ usd(data.aiUsd) }}</div></v-card>
        <v-card class="ts-stat"><div class="text-caption text-medium-emphasis">{{ t('timesheet.project.runner') }}</div><div class="ts-stat__n">{{ t('timesheet.minutes', { m: data.runnerMinutes }) }}</div></v-card>
      </div>
      <EmptyState v-if="!data.totalMinutes" data-testid="project-timesheet-empty" icon="mdi-clock-outline" :title="t('timesheet.project.empty')" :text="t('timesheet.project.emptyText')" />
      <div v-else class="ts-cols">
        <v-card>
          <div class="card-head"><h2>{{ t('timesheet.project.byItem') }}</h2></div>
          <ul class="ts-rows">
            <li v-for="w in data.byWorkItem" :key="w.workItemId ?? 'none'">
              <NuxtLink v-if="w.workItemId" :to="`/work-items/${w.workItemId}`" class="row-link">{{ w.title }}</NuxtLink>
              <span v-else class="text-medium-emphasis">{{ t('timesheet.project.noItem') }}</span>
              <span class="font-weight-medium">{{ hoursText(w.minutes) }}</span>
            </li>
          </ul>
        </v-card>
        <v-card>
          <div class="card-head"><h2>{{ t('timesheet.project.byPerson') }}</h2></div>
          <ul class="ts-rows">
            <li v-for="p in data.byPerson" :key="p.personId"><span>{{ p.name }}</span><span class="font-weight-medium">{{ hoursText(p.minutes) }}</span></li>
          </ul>
        </v-card>
        <v-card>
          <div class="card-head"><h2>{{ t('timesheet.month.byCategory') }}</h2></div>
          <ul class="ts-rows">
            <li v-for="c in data.byCategory" :key="c.category"><span>{{ categoryLabel(c.category, locale) }}</span><span class="font-weight-medium">{{ hoursText(c.minutes) }}</span></li>
          </ul>
        </v-card>
      </div>
    </template>
  </div>
</template>

<style scoped>
.ts-stats { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 12px; }
.ts-stat { padding: 12px 16px; }
.ts-stat__n { font-size: 1.25rem; font-weight: 600; }
.ts-cols { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 16px; align-items: start; }
.ts-rows { list-style: none; margin: 0; padding: 0; }
.ts-rows li { display: flex; justify-content: space-between; gap: 12px; padding: 6px 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.ts-rows li:first-child { border-top: 0; }
.ts-rows li > :first-child { min-width: 0; overflow-wrap: anywhere; }
</style>
