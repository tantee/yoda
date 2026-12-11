<script setup lang="ts">
import { PERSONAL_REMINDER_CHOICES, type ActionCard, type MeetingConflict, type PersonalEntry, type PersonalLogEntry, type PersonalScope } from '@yoda/shared'
import { isoWeekdayOf, timeRange } from '~/utils/meetings'
import { blankForm, formFrom, personalBody, personalRepeatBody, personalTimes, type PersonalForm } from '~/utils/personal'
import { bangkokToday } from '~/utils/status'

/**
 * นัดหมายส่วนตัว (1.71.0): add, change or delete one of my own calendar entries. Private to me unless I let colleagues
 * see the title when they look for a time with me; others only ever see "ไม่ว่าง". A repeating entry is changed or
 * deleted for that day only, from that day on, or every time. My meetings and other entries at the same time are
 * pointed out (never blocking). From a chat card (`card`), saving confirms the card as edited.
 */
const props = defineProps<{
  modelValue: boolean
  /** The entry to change; null adds one. */
  entryId?: string | null
  /** A repeating entry's day that was opened, with its times. */
  occurrence?: { date: string; start: string; end: string } | null
  /** A new entry's day and times. */
  day?: string | null
  start?: string | null
  end?: string | null
  /** The chat's card to confirm as edited (create or update). */
  card?: { messageId: string; n: number; card: Extract<ActionCard, { type: 'personal_entry' }> } | null
}>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; saved: [entryId: string | null]; deleted: [] }>()
const { t } = useI18n()
const api = useApi()
const { me } = useMe()
const { dateTime } = useDateFormat()
const open = computed({ get: () => props.modelValue, set: v => emit('update:modelValue', v) })

const form = ref<PersonalForm>(blankForm(bangkokToday()))
const entry = ref<PersonalEntry | null>(null)
const scope = ref<PersonalScope>('this')
const loading = ref(false)
const busy = ref(false)
const tried = ref(false)
const error = ref('')
const conflicts = ref<MeetingConflict[]>([])
const confirmDelete = ref(false)
const history = ref<PersonalLogEntry[] | null>(null)
const historyOpen = ref(false)

const editing = computed(() => !!props.entryId)
const repeating = computed(() => !!entry.value?.repeat)
/** A change to one day of a repeat does not repeat. */
const showRepeat = computed(() => !editing.value || !repeating.value || scope.value !== 'this')
const times = computed(() => personalTimes(form.value))
const body = computed(() => personalBody(form.value))
const urlValid = computed(() => !form.value.onlineUrl.trim() || /^https:\/\/\S+$/i.test(form.value.onlineUrl.trim()))
const reminderItems = computed(() =>
  PERSONAL_REMINDER_CHOICES.map(m => ({ value: m, title: m >= 1440 ? t('personal.reminderDays', { n: m / 1440 }) : m >= 60 ? t('meetings.reminderHours', { n: m / 60 }) : t('meetings.reminderMinutes', { n: m }) })),
)
const freqItems = computed(() => (['none', 'daily', 'weekly', 'monthly'] as const).map(v => ({ value: v, title: t(`personal.repeat.${v}`) })))
const endItems = computed(() => (['never', 'until', 'count'] as const).map(v => ({ value: v, title: t(`meetings.repeat.end.${v}`) })))
const weekdayItems = computed(() => [1, 2, 3, 4, 5, 6, 7].map(n => ({ value: n, title: t(`meetings.weekday.${n}`) })))
const dirty = computed(() => !!form.value.title.trim())
const dialogTitle = computed(() => (editing.value ? t('personal.edit') : t('personal.new')))

async function reset() {
  error.value = ''
  tried.value = false
  conflicts.value = []
  confirmDelete.value = false
  history.value = null
  historyOpen.value = false
  scope.value = 'this'
  entry.value = null
  if (props.card) {
    form.value = formFrom(props.card.card.draft)
    return
  }
  if (!props.entryId) {
    form.value = blankForm(props.day ?? bangkokToday(), props.start ?? '09:00', props.end ?? undefined)
    if (props.start && !props.end) form.value.end = form.value.start.replace(/^(\d{2})/, h => String(Math.min(23, Number(h) + 1)).padStart(2, '0'))
    return
  }
  loading.value = true
  try {
    entry.value = await api<PersonalEntry>(`/me/calendar-entries/${props.entryId}`)
    form.value = formFrom(entry.value, props.occurrence ?? null)
    scope.value = entry.value.repeat ? 'this' : 'all'
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    loading.value = false
  }
}

watch(open, (v) => { if (v) reset() }, { immediate: true })

// Weekly repeats start on the entry's own weekday; all-day entries are not busy unless said.
watch(() => form.value.repeat.freq, (f) => {
  if (f === 'weekly' && !form.value.repeat.weekdays.length && form.value.day) form.value.repeat.weekdays = [isoWeekdayOf(form.value.day)]
})
watch(() => form.value.allDay, (v, old) => {
  if (old !== undefined && v !== old) form.value.busy = !v
})

// My own clashes (meetings, other entries), a moment after the time changes.
let timer: ReturnType<typeof setTimeout> | null = null
let seq = 0
watch([times, () => form.value.busy], () => {
  if (timer) clearTimeout(timer)
  if (!open.value) return
  timer = setTimeout(async () => {
    const r = times.value
    if (!r || r.allDay || !me.value || !form.value.busy) {
      conflicts.value = []
      return
    }
    const mine = ++seq
    const list = await api<MeetingConflict[]>('/meetings/conflicts', { method: 'POST', body: { personIds: [me.value.id], meetingAt: r.startsAt, endsAt: r.endsAt, excludeEntryId: props.entryId ?? undefined } }).catch(() => [] as MeetingConflict[])
    if (mine === seq) conflicts.value = list.filter(c => !c.away || c.personId === me.value?.id)
  }, 300)
}, { deep: true, immediate: true })
onBeforeUnmount(() => { if (timer) clearTimeout(timer) })

function errorText(e: unknown): string {
  const reason = (e as { data?: { reason?: string } }).data?.reason
  return reason && ['time_range', 'repeat_too_long', 'repeat_until', 'not_an_occurrence', 'date_range', 'too_many_entries', 'series_too_big'].includes(reason) ? t(`personal.errors.${reason}`) : t(errorKey(e))
}

async function save() {
  tried.value = true
  const b = body.value
  if (!b) return
  busy.value = true
  error.value = ''
  try {
    let id: string | null = null
    if (props.card) {
      const res = await api<{ entryId: string | null }>(`/messages/${props.card.messageId}/personal-entry`, { method: 'POST', body: { n: props.card.n, entry: b } })
      id = res.entryId
    } else if (props.entryId) {
      // An unchanged repeat is left out: moving one day of it moves every one (and their weekdays) as much.
      const sameRepeat = JSON.stringify(personalRepeatBody(form.value.repeat)) === JSON.stringify(entry.value?.repeat ?? null)
      const patch: Record<string, unknown> = { ...b, scope: scope.value }
      if (sameRepeat || scope.value === 'this') delete patch.repeat
      if (repeating.value && props.occurrence) patch.occurrence = props.occurrence.date
      id = (await api<PersonalEntry>(`/me/calendar-entries/${props.entryId}`, { method: 'PATCH', body: patch })).id
    } else {
      id = (await api<PersonalEntry>('/me/calendar-entries', { method: 'POST', body: b })).id
    }
    open.value = false
    emit('saved', id)
  } catch (e) {
    error.value = errorText(e)
  } finally {
    busy.value = false
  }
}

async function remove() {
  if (!props.entryId) return
  busy.value = true
  error.value = ''
  try {
    const query: Record<string, string> = { scope: repeating.value ? scope.value : 'all' }
    if (repeating.value && props.occurrence) query.occurrence = props.occurrence.date
    await api(`/me/calendar-entries/${props.entryId}`, { method: 'DELETE', query })
    confirmDelete.value = false
    open.value = false
    emit('deleted')
  } catch (e) {
    error.value = errorText(e)
  } finally {
    busy.value = false
  }
}

async function loadHistory() {
  historyOpen.value = !historyOpen.value
  if (!historyOpen.value || history.value || !props.entryId) return
  history.value = await api<PersonalLogEntry[]>('/me/calendar-entries/log', { query: { entryId: props.entryId } }).catch(() => [])
}

const conflictLine = (c: MeetingConflict) => `${c.away ? t('calendar.away') : (c.title ?? t('meetings.busy'))} ${timeRange({ start: c.meetingAt, end: c.endsAt, allDay: false })}`
const changedFields = (l: PersonalLogEntry) => Object.keys(l.changes).map(k => t(`personal.field.${k}`)).join(', ')
</script>

<template>
  <AppDialog v-model="open" :title="dialogTitle" size="editor" :busy="busy || loading" :dirty="dirty" data-testid="personal-dialog">
    <p class="text-caption text-medium-emphasis mb-3 d-flex align-center ga-1" data-testid="personal-privacy">
      <v-icon icon="mdi-lock-outline" size="14" aria-hidden="true" />{{ t('personal.privacyNote') }}
    </p>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="personal-error">{{ error }}</v-alert>
    <div class="pe-form">
    <v-text-field
      v-model="form.title"
      :label="t('personal.titleLabel')"
      maxlength="200"
      autofocus
      :error-messages="tried && !form.title.trim() ? [t('personal.titleMissing')] : []"
      data-testid="personal-title"
    />
    <v-switch v-model="form.allDay" color="primary" inset hide-details :label="t('calendar.allDay')" class="mb-2" data-testid="personal-all-day" />
    <div class="pe-when" :class="{ 'pe-when--day': form.allDay }">
      <v-text-field v-model="form.day" type="date" :label="form.allDay ? t('personal.firstDay') : t('meetings.day')" data-testid="personal-day" />
      <template v-if="form.allDay">
        <v-text-field v-model="form.endDay" type="date" :min="form.day" :label="t('personal.lastDay')" :error-messages="tried && !times ? [t('personal.timeInvalid')] : []" data-testid="personal-end-day" />
      </template>
      <template v-else>
        <v-text-field v-model="form.start" type="time" :label="t('meetings.start')" data-testid="personal-start" />
        <v-text-field v-model="form.end" type="time" :label="t('meetings.end')" :error-messages="tried && !times ? [t('personal.timeInvalid')] : []" data-testid="personal-end" />
      </template>
    </div>
    <v-radio-group v-if="editing && repeating && !card" v-model="scope" inline hide-details class="mb-3" :label="t('personal.scope.label')" data-testid="personal-scope">
      <v-radio value="this" :label="t('personal.scope.this')" />
      <v-radio value="following" :label="t('personal.scope.following')" />
      <v-radio value="all" :label="t('personal.scope.all')" data-testid="personal-scope-all" />
    </v-radio-group>
    <v-alert v-if="conflicts.length" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="personal-conflicts">
      <div class="font-weight-medium">{{ t('personal.clashes') }}</div>
      <ul class="pe-list">
        <li v-for="(c, i) in conflicts" :key="i">{{ conflictLine(c) }}</li>
      </ul>
    </v-alert>
    <div class="pe-two">
      <v-text-field v-model="form.location" :label="t('meetings.location')" maxlength="200" prepend-inner-icon="mdi-map-marker-outline" data-testid="personal-location" />
      <v-text-field
        v-model="form.onlineUrl"
        :label="t('meetings.onlineUrl')"
        maxlength="1000"
        placeholder="https://"
        prepend-inner-icon="mdi-video-outline"
        :error-messages="urlValid ? [] : [t('meetings.urlInvalid')]"
        data-testid="personal-url"
      />
    </div>
    <v-textarea v-model="form.notes" :label="t('personal.notes')" :hint="t('personal.notesHint')" persistent-hint rows="2" auto-grow maxlength="4000" class="mb-3" data-testid="personal-notes" />
    <div v-if="showRepeat" class="pe-repeat" data-testid="personal-repeat">
      <v-select v-model="form.repeat.freq" :items="freqItems" :label="t('personal.repeat.label')" prepend-inner-icon="mdi-repeat" data-testid="personal-repeat-freq" />
      <template v-if="form.repeat.freq !== 'none'">
        <v-text-field v-model.number="form.repeat.interval" type="number" min="1" max="12" :label="t(`personal.repeat.every.${form.repeat.freq}`)" data-testid="personal-repeat-interval" />
        <v-select v-model="form.repeat.end" :items="endItems" :label="t('meetings.repeat.endLabel')" data-testid="personal-repeat-end" />
        <v-text-field v-if="form.repeat.end === 'until'" v-model="form.repeat.until" type="date" :label="t('meetings.repeat.until')" :error-messages="tried && body === null && form.repeat.end === 'until' ? [t('personal.repeat.endMissing')] : []" data-testid="personal-repeat-until" />
        <v-text-field v-else-if="form.repeat.end === 'count'" v-model.number="form.repeat.count" type="number" min="1" max="366" :label="t('meetings.repeat.count')" data-testid="personal-repeat-count" />
      </template>
    </div>
    <v-chip-group v-if="showRepeat && form.repeat.freq === 'weekly'" v-model="form.repeat.weekdays" multiple column selected-class="text-primary" :aria-label="t('meetings.repeat.weekdays')" data-testid="personal-repeat-days">
      <v-chip v-for="w in weekdayItems" :key="w.value" :value="w.value" filter size="small" variant="outlined">{{ w.title }}</v-chip>
    </v-chip-group>
    <v-select v-model="form.reminders" :items="reminderItems" :label="t('personal.reminders')" :hint="t('personal.remindersHint')" persistent-hint multiple chips :max="3" class="mb-3" data-testid="personal-reminders" />
    <div class="pe-two">
      <v-checkbox v-model="form.busy" density="compact" :label="t('personal.busy')" :hint="t('personal.busyHint')" persistent-hint data-testid="personal-busy" />
      <v-checkbox v-model="form.visible" density="compact" :label="t('personal.visible')" :hint="t('personal.visibleHint')" persistent-hint data-testid="personal-visible" />
    </div>

    </div>

    <div v-if="editing && !card" class="mt-3">
      <v-btn variant="text" size="small" :prepend-icon="historyOpen ? 'mdi-chevron-up' : 'mdi-history'" data-testid="personal-history-toggle" @click="loadHistory">{{ t('personal.history.title') }}</v-btn>
      <ul v-if="historyOpen && history" class="pe-list pe-history" data-testid="personal-history">
        <li v-if="!history.length" class="text-medium-emphasis">{{ t('personal.history.none') }}</li>
        <li v-for="l in history" :key="l.id">
          <span class="tabular-nums">{{ dateTime(l.at) }}</span> · {{ t(`personal.history.${l.action}`) }}<template v-if="l.occurrence"> ({{ l.occurrence }})</template>
          <template v-if="Object.keys(l.changes).length">: {{ changedFields(l) }}</template> · {{ t(`personal.history.via.${l.via}`) }}
        </li>
      </ul>
    </div>

    <template #actions>
      <v-btn v-if="editing && !card" color="error" variant="text" prepend-icon="mdi-delete-outline" :disabled="busy" class="me-auto" data-testid="personal-delete" @click="confirmDelete = true">{{ t('personal.delete') }}</v-btn>
      <v-btn variant="text" :disabled="busy" @click="open = false">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" :loading="busy" :disabled="loading" data-testid="personal-save" @click="save">{{ card ? t('personal.card.confirm') : t('common.save') }}</v-btn>
    </template>

    <AppDialog v-model="confirmDelete" :title="t('personal.deleteTitle')" size="confirm" :busy="busy" data-testid="personal-delete-dialog">
      <p class="mb-2">{{ t('personal.deleteText', { title: form.title }) }}</p>
      <v-radio-group v-if="repeating" v-model="scope" hide-details data-testid="personal-delete-scope">
        <v-radio value="this" :label="t('personal.scope.this')" />
        <v-radio value="following" :label="t('personal.scope.following')" />
        <v-radio value="all" :label="t('personal.scope.all')" />
      </v-radio-group>
      <p v-if="repeating && scope === 'all'" class="text-caption text-medium-emphasis mt-2 mb-0" data-testid="personal-delete-all-hint">{{ t('personal.deleteAllHint') }}</p>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="confirmDelete = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="error" :loading="busy" data-testid="personal-delete-confirm" @click="remove">{{ t('personal.delete') }}</v-btn>
      </template>
    </AppDialog>
  </AppDialog>
</template>

<style scoped>
.pe-form { display: flex; flex-direction: column; gap: 14px; }
.pe-form > * { margin-bottom: 0 !important; }
.pe-when { display: grid; grid-template-columns: 2fr 1fr 1fr; gap: 14px 12px; }
.pe-when--day { grid-template-columns: 1fr 1fr; }
.pe-two { display: grid; grid-template-columns: 1fr 1fr; gap: 14px 12px; }
.pe-repeat { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 14px 12px; }
.pe-list { margin: 4px 0; padding-left: 18px; }
.pe-history { font-size: .85rem; }
@media (max-width: 599px) {
  .pe-when { grid-template-columns: 1fr 1fr; }
  .pe-when > :first-child { grid-column: 1 / -1; }
  .pe-when--day > :first-child { grid-column: auto; }
  .pe-two { grid-template-columns: 1fr; }
}
</style>
