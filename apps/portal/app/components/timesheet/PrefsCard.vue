<script setup lang="ts">
import type { TimesheetPrefs } from '@yoda/shared'

/**
 * My บันทึกงาน reminders (1.66.0, §3.4, D6): the end-of-day nudge (on by default) on the days and at the time I
 * choose, and the Friday weekly summary. They arrive on the channels chosen for "บันทึกงาน" in the grid above.
 */
const { t, locale } = useI18n()
const api = useApi()
const prefs = ref<TimesheetPrefs | null>(null)
const busy = ref(false)
const saved = ref(false)
const error = ref('')
onMounted(() => {
  api<TimesheetPrefs>('/timesheet/prefs').then((p) => { prefs.value = p }).catch(() => { prefs.value = null })
})
const DAYS = [1, 2, 3, 4, 5, 6, 7]
// 2024-01-01 was a Monday: day n is 2024-01-0n.
const dayName = (d: number) => new Date(Date.UTC(2024, 0, d, 12)).toLocaleDateString(locale.value === 'th' ? 'th-TH' : 'en-GB', { weekday: 'short', timeZone: 'UTC' })
// At most 23:45: the reminders are checked every 15 minutes within the day.
const timeValid = computed(() => !!prefs.value && /^([01]\d|2[0-3]):[0-5]\d$/.test(prefs.value.reminderTime) && prefs.value.reminderTime <= '23:45')

async function save() {
  if (!prefs.value || !timeValid.value) return
  busy.value = true
  saved.value = false
  error.value = ''
  try {
    prefs.value = await api<TimesheetPrefs>('/timesheet/prefs', { method: 'PUT', body: { ...prefs.value, days: [...prefs.value.days].sort() } })
    saved.value = true
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <v-card v-if="prefs" id="timesheet" class="mt-6" data-testid="prefs-timesheet">
    <div class="card-head">
      <h2>{{ t('timesheet.prefs.title') }}</h2>
      <span v-if="saved" class="text-caption text-medium-emphasis d-flex align-center ga-1"><v-icon icon="mdi-check" size="14" color="success" aria-hidden="true" />{{ t('notifications.settings.saved') }}</span>
    </div>
    <div class="card-body">
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3">{{ error }}</v-alert>
      <p class="text-body-2 text-medium-emphasis mb-2">{{ t('timesheet.prefs.hint') }}</p>
      <v-switch v-model="prefs.reminder" color="primary" inset hide-details :label="t('timesheet.prefs.reminder')" data-testid="prefs-timesheet-reminder" />
      <div v-if="prefs.reminder" class="ts-prefs-row">
        <v-text-field
          v-model="prefs.reminderTime"
          type="time"
          max="23:45"
          :label="t('timesheet.prefs.time')"
          density="compact"
          :error-messages="timeValid ? '' : t('timesheet.prefs.timeInvalid')"
          class="ts-prefs-time"
          data-testid="prefs-timesheet-time"
        />
        <v-btn-toggle v-model="prefs.days" multiple density="compact" variant="outlined" color="primary" :aria-label="t('timesheet.prefs.days')" data-testid="prefs-timesheet-days">
          <v-btn v-for="d in DAYS" :key="d" :value="d" size="small">{{ dayName(d) }}</v-btn>
        </v-btn-toggle>
      </div>
      <v-switch v-model="prefs.weekly" color="primary" inset hide-details :label="t('timesheet.prefs.weekly')" data-testid="prefs-timesheet-weekly" />
      <v-btn color="primary" variant="tonal" class="mt-3" :loading="busy" :disabled="!timeValid" data-testid="prefs-timesheet-save" @click="save">{{ t('timesheet.save') }}</v-btn>
    </div>
  </v-card>
</template>

<style scoped>
.ts-prefs-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; margin: 8px 0; }
.ts-prefs-time { flex: 0 0 160px; }
</style>
