<script setup lang="ts">
import type { ActionCard } from '@yoda/shared'
import { hoursText, timesheetError } from '~/utils/timesheet'

/**
 * What the assistant just saved to my timesheet (D3: saved at once, with an undo): the rows, the total, ยกเลิก
 * (removes the rows of that reply, within a day, unless changed by hand since) and แก้ไข (the day on the sheet).
 */
const props = defineProps<{ card: Extract<ActionCard, { type: 'timesheet_logged' }>; messageId: string }>()
const { t } = useI18n()
const api = useApi()
const { dateShort } = useDateFormat()

const undone = ref(false)
const busy = ref(false)
const error = ref('')
async function undo() {
  busy.value = true
  error.value = ''
  try {
    const r = await api<{ deleted: number }>('/timesheet/undo', { method: 'POST', body: { messageId: props.messageId, entryIds: props.card.entryIds } })
    if (r.deleted) undone.value = true
    else error.value = t('timesheet.card.undoGone')
  } catch (e) {
    error.value = timesheetError(e, t)
  } finally {
    busy.value = false
  }
}
const day = computed(() => props.card.rows[0]?.date)
</script>

<template>
  <div data-testid="timesheet-logged">
    <div class="tsc__row">
      <span class="tsc__icon" :class="undone ? 'tsc__icon--info' : 'tsc__icon--success'"><v-icon icon="mdi-clock-check-outline" size="18" aria-hidden="true" /></span>
      <div class="tsc__main">
        <div class="tsc__kind">{{ undone ? t('timesheet.card.undone') : t('timesheet.card.logged') }}</div>
        <div class="tsc__title" :class="{ 'text-decoration-line-through text-medium-emphasis': undone }">{{ t('timesheet.card.total', { h: hoursText(card.totalMinutes) }) }}</div>
      </div>
    </div>
    <ul class="ts-card-rows" :class="{ 'text-medium-emphasis': undone }">
      <li v-for="(r, i) in card.rows" :key="i" class="text-body-2">
        <span class="ts-card-h">{{ hoursText(r.minutes) }}</span>
        <span>{{ r.label }}</span>
        <span class="text-caption text-medium-emphasis">· {{ dateShort(`${r.date}T12:00:00+07:00`) }}</span>
      </li>
    </ul>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-2">{{ error }}</v-alert>
    <div v-if="!undone" class="d-flex flex-wrap ga-2 mt-2">
      <v-btn v-if="messageId" size="small" variant="outlined" prepend-icon="mdi-undo" :loading="busy" data-testid="timesheet-undo" @click="undo">{{ t('timesheet.card.undo') }}</v-btn>
      <v-btn size="small" variant="tonal" color="primary" prepend-icon="mdi-pencil-outline" :to="`/timesheet?view=day&date=${day}`" data-testid="timesheet-card-edit">{{ t('timesheet.edit') }}</v-btn>
    </div>
  </div>
</template>

<style scoped>
.tsc__row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.tsc__icon { flex: none; width: 32px; height: 32px; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; }
.tsc__icon--success { background: rgb(var(--v-theme-success-soft)); color: rgb(var(--v-theme-success)); }
.tsc__icon--info { background: rgb(var(--v-theme-info-soft)); color: rgb(var(--v-theme-info)); }
.tsc__main { flex: 1 1 160px; min-width: 0; }
.tsc__kind { font-size: .75rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.tsc__title { font-weight: 600; overflow-wrap: anywhere; }
.ts-card-rows { list-style: none; margin: 8px 0 0; padding: 0; display: grid; gap: 2px; }
.ts-card-rows li { display: flex; flex-wrap: wrap; gap: 6px; align-items: baseline; }
.ts-card-h { font-weight: 600; min-width: 32px; text-align: end; font-variant-numeric: tabular-nums; }
</style>
