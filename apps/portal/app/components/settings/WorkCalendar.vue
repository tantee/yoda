<script setup lang="ts">
import { OfficeHours, type CalendarFeed, type Holiday, type HolidaysSaved } from '@yoda/shared'
import { bangkokToday } from '~/utils/status'

/**
 * เวลาทำงานและวันหยุด (1.69.0, admins): the office hours the free-time finder looks in, the year's public holidays
 * (the fixed-date Thai ones load from a bundled list; the Buddhist and substitution days are added by hand), and every
 * calendar feed, to revoke any.
 */
const { t } = useI18n()
const api = useApi()
const { date: fmtDate, dateTime: fmtDateTime } = useDateFormat()

const hours = ref<OfficeHours | null>(null)
const hasBreak = ref(true)
const hoursSaved = ref(false)
const year = ref(Number(bangkokToday().slice(0, 4)))
const list = ref<Holiday[]>([])
const holidaysDirty = ref(false)
const holidaysSaved = ref(false)
/** Series meetings still to come that the last save cancelled (they fell on a new holiday). */
const holidayCancelled = ref(0)
const newDate = ref('')
const newTh = ref('')
const newEn = ref('')
const feeds = ref<CalendarFeed[]>([])
const busy = ref(false)
const error = ref('')
const yearItems = computed(() => {
  const now = Number(bangkokToday().slice(0, 4))
  return [now - 1, now, now + 1, now + 2]
})
const dayItems = computed(() => [1, 2, 3, 4, 5, 6, 7].map(n => ({ value: n, title: t(`meetings.weekday.${n}`) })))
const hoursValid = computed(() => !!hours.value && OfficeHours.safeParse(hoursBody()).success)

function hoursBody() {
  const h = hours.value!
  return { ...h, breakStart: hasBreak.value ? h.breakStart || '12:00' : null, breakEnd: hasBreak.value ? h.breakEnd || '13:00' : null }
}

async function loadHolidays() {
  list.value = await api<Holiday[]>('/holidays', { query: { from: `${year.value}-01-01`, to: `${year.value}-12-31` } })
  holidaysDirty.value = false
}
async function load() {
  error.value = ''
  try {
    const h = await api<OfficeHours>('/office-hours')
    hours.value = { ...h }
    hasBreak.value = h.breakStart !== null
    await loadHolidays()
    feeds.value = await api<CalendarFeed[]>('/admin/calendar-feeds')
  } catch (e) {
    error.value = t(errorKey(e))
  }
}
onMounted(load)
watch(year, () => loadHolidays().catch((e) => { error.value = t(errorKey(e)) }))

async function run(fn: () => Promise<void>) {
  busy.value = true
  error.value = ''
  try {
    await fn()
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}

const saveHours = () =>
  run(async () => {
    hoursSaved.value = false
    hours.value = { ...(await api<OfficeHours>('/admin/office-hours', { method: 'PUT', body: hoursBody() })) }
    hoursSaved.value = true
  })

function sortList() {
  list.value = [...list.value].sort((a, b) => a.date.localeCompare(b.date))
}
function addHoliday() {
  if (!newDate.value.startsWith(`${year.value}-`) || !newTh.value.trim()) return
  list.value = [...list.value.filter(h => h.date !== newDate.value), { date: newDate.value, nameTh: newTh.value.trim(), nameEn: newEn.value.trim() }]
  sortList()
  newDate.value = ''
  newTh.value = ''
  newEn.value = ''
  holidaysDirty.value = true
}
function removeHoliday(h: Holiday) {
  list.value = list.value.filter(x => x.date !== h.date)
  holidaysDirty.value = true
}
/** The fixed-date Thai holidays for the year, added to the list (not saved until บันทึก). */
const loadThai = () =>
  run(async () => {
    const thai = await api<Holiday[]>(`/admin/holidays/${year.value}/thai`)
    const have = new Set(list.value.map(h => h.date))
    list.value = [...list.value, ...thai.filter(h => !have.has(h.date))]
    sortList()
    holidaysDirty.value = true
  })
const saveHolidays = () =>
  run(async () => {
    holidaysSaved.value = false
    const saved = await api<HolidaysSaved>(`/admin/holidays/${year.value}`, { method: 'PUT', body: { holidays: list.value } })
    list.value = saved.holidays
    holidayCancelled.value = saved.cancelledMeetings
    holidaysDirty.value = false
    holidaysSaved.value = true
  })
const revoke = (f: CalendarFeed) =>
  run(async () => {
    await api(`/admin/calendar-feeds/${f.id}`, { method: 'DELETE' })
    feeds.value = feeds.value.filter(x => x.id !== f.id)
  })
</script>

<template>
  <div data-testid="work-calendar">
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4">{{ error }}</v-alert>

    <v-card v-if="hours" class="mb-4" data-testid="office-hours">
      <div class="card-head">
        <h2><v-icon icon="mdi-clock-outline" size="20" class="mr-1" aria-hidden="true" />{{ t('settings.workCalendar.hours') }}</h2>
        <span v-if="hoursSaved" class="text-caption text-medium-emphasis d-flex align-center ga-1"><v-icon icon="mdi-check" size="14" color="success" aria-hidden="true" />{{ t('notifications.settings.saved') }}</span>
      </div>
      <div class="card-body">
        <p class="text-body-2 text-medium-emphasis">{{ t('settings.workCalendar.hoursHint') }}</p>
        <v-chip-group v-model="hours.days" multiple column selected-class="text-primary" :aria-label="t('settings.workCalendar.days')" data-testid="office-days">
          <v-chip v-for="d in dayItems" :key="d.value" :value="d.value" filter size="small" variant="outlined">{{ d.title }}</v-chip>
        </v-chip-group>
        <div class="wc-times">
          <v-text-field v-model="hours.start" type="time" :label="t('settings.workCalendar.start')" density="compact" data-testid="office-start" />
          <v-text-field v-model="hours.end" type="time" :label="t('settings.workCalendar.end')" density="compact" data-testid="office-end" />
        </div>
        <v-switch v-model="hasBreak" color="primary" inset hide-details :label="t('settings.workCalendar.lunch')" class="mb-2" data-testid="office-lunch" />
        <div v-if="hasBreak" class="wc-times">
          <v-text-field v-model="hours.breakStart" type="time" :label="t('settings.workCalendar.breakStart')" density="compact" data-testid="office-break-start" />
          <v-text-field v-model="hours.breakEnd" type="time" :label="t('settings.workCalendar.breakEnd')" density="compact" data-testid="office-break-end" />
        </div>
        <v-alert v-if="!hoursValid" type="warning" variant="tonal" density="compact" class="mb-2">{{ t('settings.workCalendar.hoursInvalid') }}</v-alert>
        <v-btn color="primary" :disabled="!hoursValid" :loading="busy" data-testid="office-save" @click="saveHours">{{ t('common.save') }}</v-btn>
      </div>
    </v-card>

    <v-card class="mb-4" data-testid="holidays">
      <div class="card-head">
        <h2><v-icon icon="mdi-flag-variant-outline" size="20" class="mr-1" aria-hidden="true" />{{ t('settings.workCalendar.holidays') }}</h2>
        <span v-if="holidaysSaved && !holidaysDirty" class="text-caption text-medium-emphasis d-flex align-center ga-1"><v-icon icon="mdi-check" size="14" color="success" aria-hidden="true" />{{ t('notifications.settings.saved') }}</span>
      </div>
      <div class="card-body">
        <p class="text-body-2 text-medium-emphasis">{{ t('settings.workCalendar.holidaysHint') }}</p>
        <v-alert v-if="holidaysSaved && !holidaysDirty && holidayCancelled" type="info" variant="tonal" density="compact" class="mb-3" data-testid="holidays-cancelled">{{ t('settings.workCalendar.holidayCancelled', { n: holidayCancelled }) }}</v-alert>
        <div class="d-flex flex-wrap align-center ga-2 mb-3">
          <v-select v-model="year" :items="yearItems" :label="t('settings.workCalendar.year')" density="compact" hide-details class="wc-year" data-testid="holidays-year" />
          <v-btn variant="tonal" prepend-icon="mdi-download-outline" :loading="busy" data-testid="holidays-thai" @click="loadThai">{{ t('settings.workCalendar.loadThai') }}</v-btn>
        </div>
        <p v-if="!list.length" class="text-body-2 text-medium-emphasis" data-testid="holidays-none">{{ t('settings.workCalendar.noHolidays') }}</p>
        <ul v-else class="wc-list" data-testid="holidays-list">
          <li v-for="h in list" :key="h.date" class="wc-row" data-testid="holiday-row">
            <span class="wc-row__date tabular-nums">{{ fmtDate(h.date) }}</span>
            <span class="wc-row__name">{{ h.nameTh }}<span v-if="h.nameEn" class="text-medium-emphasis"> · {{ h.nameEn }}</span></span>
            <v-btn icon="mdi-close" variant="text" size="small" :aria-label="t('settings.workCalendar.remove', { name: h.nameTh })" data-testid="holiday-remove" @click="removeHoliday(h)" />
          </li>
        </ul>
        <div class="wc-add">
          <v-text-field v-model="newDate" type="date" :min="`${year}-01-01`" :max="`${year}-12-31`" :label="t('settings.workCalendar.date')" density="compact" data-testid="holiday-date" />
          <v-text-field v-model="newTh" :label="t('settings.workCalendar.nameTh')" maxlength="120" density="compact" data-testid="holiday-name-th" />
          <v-text-field v-model="newEn" :label="t('settings.workCalendar.nameEn')" maxlength="120" density="compact" data-testid="holiday-name-en" />
          <v-btn variant="tonal" prepend-icon="mdi-plus" :disabled="!newDate.startsWith(`${year}-`) || !newTh.trim()" class="mt-1" data-testid="holiday-add" @click="addHoliday">{{ t('settings.workCalendar.add') }}</v-btn>
        </div>
        <v-btn color="primary" :disabled="!holidaysDirty" :loading="busy" data-testid="holidays-save" @click="saveHolidays">{{ t('common.save') }}</v-btn>
      </div>
    </v-card>

    <v-card class="mb-4" data-testid="admin-feeds">
      <div class="card-head"><h2><v-icon icon="mdi-calendar-sync-outline" size="20" class="mr-1" aria-hidden="true" />{{ t('settings.workCalendar.feeds') }}</h2></div>
      <div class="card-body">
        <p class="text-body-2 text-medium-emphasis">{{ t('settings.workCalendar.feedsHint') }}</p>
        <p v-if="!feeds.length" class="text-body-2 text-medium-emphasis mb-0" data-testid="admin-feeds-none">{{ t('settings.workCalendar.noFeeds') }}</p>
        <ul v-else class="wc-list">
          <li v-for="f in feeds" :key="f.id" class="wc-row" data-testid="admin-feed-row">
            <span class="wc-row__name">
              {{ f.personName ?? '–' }} · {{ f.scope === 'project' ? t('calendar.feeds.projectFeed', { name: f.projectName ?? '' }) : t('calendar.feeds.myFeed') }}
              <span class="d-block text-caption text-medium-emphasis">{{ f.lastUsedAt ? t('calendar.feeds.used', { when: fmtDateTime(f.lastUsedAt) }) : t('calendar.feeds.neverUsed') }}</span>
            </span>
            <v-btn variant="text" color="error" size="small" :disabled="busy" data-testid="admin-feed-revoke" @click="revoke(f)">{{ t('calendar.feeds.revoke') }}</v-btn>
          </li>
        </ul>
      </div>
    </v-card>
  </div>
</template>

<style scoped>
.wc-times { display: grid; grid-template-columns: 1fr 1fr; gap: var(--field-gap) 12px; max-width: 420px; }
.wc-year { max-width: 140px; }
.wc-list { list-style: none; margin: 0 0 12px; padding: 0; }
.wc-row { display: flex; align-items: center; gap: 12px; padding: 4px 0; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.wc-row__date { flex: none; width: 120px; font-size: .875rem; }
.wc-row__name { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.wc-add { display: grid; grid-template-columns: 1fr 1.5fr 1.5fr auto; gap: var(--field-gap) 12px; align-items: start; }
@media (max-width: 599px) {
  .wc-add { grid-template-columns: 1fr; }
  .wc-row__date { width: 96px; }
}
</style>
