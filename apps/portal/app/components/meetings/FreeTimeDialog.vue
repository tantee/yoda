<script setup lang="ts">
import { FREE_TIME_MAX_DAYS, type FreeSlot, type Person } from '@yoda/shared'
import { addDays } from '~/utils/timesheet'
import { bangkokParts } from '~/utils/meetings'
import { bangkokToday } from '~/utils/status'

/**
 * หาเวลาว่าง (1.69.0, §4.5): the earliest times in office hours when the people are free, from Yoda's own calendar
 * only (meetings, away days, public holidays). First the times that suit everyone, then those that miss only optional
 * people (named). Picking one hands its start and end back.
 */
const props = defineProps<{
  modelValue: boolean
  peopleIds?: string[]
  optionalIds?: string[]
  minutes?: number
  /** The first day to look at (`YYYY-MM-DD`); today when empty or past. */
  from?: string | null
  /** The meeting being moved (its own time is not busy). */
  excludeId?: string | null
}>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; pick: [{ start: string; end: string; peopleIds: string[]; optionalIds: string[] }] }>()
const { t, locale } = useI18n()
const api = useApi()
const { me } = useMe()
const open = computed({ get: () => props.modelValue, set: v => emit('update:modelValue', v) })

const required = ref<string[]>([])
const optional = ref<string[]>([])
const length = ref(60)
const from = ref('')
const days = ref(7)
const slots = ref<FreeSlot[] | null>(null)
const busy = ref(false)
const error = ref('')
const people = ref<Person[]>([])
const peopleItems = computed(() => people.value.filter(p => p.isStaff && p.id !== me.value?.id).map(p => ({ value: p.id, title: p.displayName })))
const lengthItems = [15, 30, 45, 60, 90, 120, 180].map(n => ({ value: n, title: t('meetings.freeTime.minutes', { n }) }))
const dayItems = [3, 7, 14].map(n => ({ value: n, title: t('meetings.freeTime.days', { n }) }))
const dateLocale = computed(() => (locale.value === 'th' ? 'th-TH' : 'en-GB'))

watch(open, (v) => {
  if (!v) return
  const today = bangkokToday()
  required.value = (props.peopleIds ?? []).filter(id => id !== me.value?.id)
  optional.value = [...(props.optionalIds ?? [])]
  length.value = props.minutes && props.minutes >= 15 && props.minutes <= 480 ? props.minutes : 60
  from.value = props.from && props.from >= today ? props.from : today
  slots.value = null
  error.value = ''
  if (!people.value.length) api<Person[]>('/people').then((l) => { people.value = l }).catch(() => { people.value = [] })
  find()
}, { immediate: true })

async function find() {
  busy.value = true
  error.value = ''
  try {
    slots.value = await api<FreeSlot[]>('/meetings/free-time', {
      method: 'POST',
      body: {
        personIds: required.value,
        optionalIds: optional.value.filter(id => !required.value.includes(id)),
        minutes: length.value,
        from: from.value,
        to: addDays(from.value, Math.min(days.value, FREE_TIME_MAX_DAYS) - 1),
        ...(props.excludeId ? { excludeId: props.excludeId } : {}),
      },
    })
  } catch (e) {
    error.value = t(errorKey(e))
    slots.value = []
  } finally {
    busy.value = false
  }
}

function pick(s: FreeSlot) {
  emit('pick', { start: s.start, end: s.end, peopleIds: required.value, optionalIds: optional.value })
  open.value = false
}

const slotLabel = (s: FreeSlot) => {
  const a = bangkokParts(s.start)
  const day = new Date(`${a.date}T12:00:00Z`).toLocaleDateString(dateLocale.value, { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' })
  return `${day} ${a.time}–${bangkokParts(s.end).time}`
}
</script>

<template>
  <AppDialog v-model="open" :title="t('meetings.freeTime.title')" size="form" :busy="busy" data-testid="free-time-dialog">
    <p class="text-caption text-medium-emphasis mb-3">{{ t('meetings.freeTime.yodaOnly') }}</p>
    <v-autocomplete v-model="required" :items="peopleItems" :label="t('meetings.attendees')" multiple chips closable-chips density="compact" data-testid="free-time-people" />
    <v-autocomplete v-model="optional" :items="peopleItems" :label="t('meetings.optional')" multiple chips closable-chips density="compact" data-testid="free-time-optional" />
    <div class="ft-opts">
      <v-select v-model="length" :items="lengthItems" :label="t('meetings.freeTime.length')" density="compact" data-testid="free-time-length" />
      <v-text-field v-model="from" type="date" :label="t('meetings.freeTime.from')" density="compact" data-testid="free-time-from" />
      <v-select v-model="days" :items="dayItems" :label="t('meetings.freeTime.range')" density="compact" data-testid="free-time-range" />
    </div>
    <v-btn color="primary" variant="tonal" prepend-icon="mdi-magnify" :loading="busy" class="mb-3" data-testid="free-time-search" @click="find">{{ t('meetings.freeTime.search') }}</v-btn>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-2">{{ error }}</v-alert>
    <p v-if="slots && !slots.length && !error" class="text-body-2 text-medium-emphasis" data-testid="free-time-none">{{ t('meetings.freeTime.none') }}</p>
    <ul v-else-if="slots" class="ft-slots" data-testid="free-time-slots">
      <li v-for="s in slots" :key="s.start">
        <button type="button" class="ft-slot" data-testid="free-time-slot" @click="pick(s)">
          <v-icon :icon="s.missing.length ? 'mdi-account-alert-outline' : 'mdi-account-check-outline'" :color="s.missing.length ? 'warning' : 'success'" size="18" aria-hidden="true" />
          <span class="tabular-nums">{{ slotLabel(s) }}</span>
          <span v-if="s.missing.length" class="text-caption text-medium-emphasis">{{ t('meetings.freeTime.missing', { names: s.missing.map(m => m.name).join(', ') }) }}</span>
          <span v-else class="text-caption text-medium-emphasis">{{ t('meetings.freeTime.everyone') }}</span>
        </button>
      </li>
    </ul>
    <template #actions>
      <v-btn variant="text" @click="open = false">{{ t('common.close') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.ft-opts { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: var(--field-gap) 12px; }
.ft-slots { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
.ft-slot { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; width: 100%; padding: 8px 10px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; background: none; color: inherit; text-align: left; cursor: pointer; }
.ft-slot:hover, .ft-slot:focus-visible { background: rgba(var(--v-theme-primary), .06); }
@media (max-width: 599px) {
  .ft-opts { grid-template-columns: 1fr; }
}
</style>
