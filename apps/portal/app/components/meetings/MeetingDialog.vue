<script setup lang="ts">
import { MEETING_REMINDER_CHOICES, type Agenda, type Holiday, type MeetingConflict, type MeetingDraft, type Person, type ProjectDetail, type ProjectListItem, type SeriesScope } from '@yoda/shared'
import { bangkokParts, isoWeekdayOf, meetingRange, plusMinutes, recurrenceBody, REPEAT_NONE, timeRange, type RepeatForm } from '~/utils/meetings'
import { bangkokToday } from '~/utils/status'

/**
 * นัดประชุม / แก้ไขการประชุม (1.68.0, §4.3): title, day, start and end (Bangkok time), people (required and optional,
 * with "ทีมโครงการ" to add a project's members), project, place and online link, who sees it, reminders and a short
 * description. Conflicts show while picking (warn, never block). From the chat's meeting card (`draft`), saving books
 * that card's meeting. 1.69.0: a new meeting may repeat (ประชุมประจำ); a meeting of a series is changed alone or with
 * the ones after it; หาเวลาว่าง picks a time everyone is free; a public holiday on the day is pointed out.
 */
const props = defineProps<{
  modelValue: boolean
  /** The meeting to change; null books a new one. */
  agenda?: Agenda | null
  /** A new meeting's day and start (`YYYY-MM-DD`, `HH:MM`). */
  day?: string | null
  start?: string | null
  /** A new meeting's end (`HH:MM`) and required people (from หาเวลาว่าง on the calendar). */
  end?: string | null
  peopleIds?: string[] | null
  projectId?: string | null
  /** The chat's meeting card to book as edited. */
  draft?: { messageId: string; draft: MeetingDraft } | null
}>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; saved: [Agenda] }>()
const { t } = useI18n()
const api = useApi()
const { me } = useMe()
const open = computed({ get: () => props.modelValue, set: v => emit('update:modelValue', v) })

const title = ref('')
const day = ref('')
const start = ref('09:00')
const end = ref('10:00')
const required = ref<string[]>([])
const optional = ref<string[]>([])
const projectId = ref<string | null>(null)
const location = ref('')
const onlineUrl = ref('')
const isPrivate = ref(false)
const reminders = ref<number[]>([15])
const description = ref('')
const tried = ref(false)
const busy = ref(false)
const error = ref('')
const conflicts = ref<MeetingConflict[]>([])
const repeat = ref<RepeatForm>({ ...REPEAT_NONE })
const scope = ref<SeriesScope>('this')
const freeOpen = ref(false)
const holiday = ref<Holiday | null>(null)

const people = ref<Person[]>([])
const projects = ref<ProjectListItem[]>([])
const peopleItems = computed(() => people.value.filter(p => p.isStaff).map(p => ({ value: p.id, title: p.displayName })))
const projectItems = computed(() => [{ value: null, title: t('meetings.department') }, ...projects.value.map(p => ({ value: p.id, title: p.name }))])
const reminderItems = computed(() => MEETING_REMINDER_CHOICES.map(m => ({ value: m, title: m >= 60 ? t('meetings.reminderHours', { n: m / 60 }) : t('meetings.reminderMinutes', { n: m }) })))
const range = computed(() => meetingRange(day.value, start.value, end.value))
const urlValid = computed(() => !onlineUrl.value.trim() || /^https:\/\/\S+$/i.test(onlineUrl.value.trim()))
const recurrence = computed(() => recurrenceBody(repeat.value))
const valid = computed(() => !!title.value.trim() && !!range.value && urlValid.value && recurrence.value !== undefined)
const weekdayItems = computed(() => [1, 2, 3, 4, 5, 6, 7].map(n => ({ value: n, title: t(`meetings.weekday.${n}`) })))
const repeatItems = computed(() => (['none', 'daily', 'weekly', 'biweekly', 'monthly'] as const).map(v => ({ value: v, title: t(`meetings.repeat.freq.${v}`) })))
const endItems = computed(() => (['never', 'until', 'count'] as const).map(v => ({ value: v, title: t(`meetings.repeat.end.${v}`) })))
const minutes = computed(() => {
  const r = range.value
  return r ? Math.round((Date.parse(r.endsAt) - Date.parse(r.meetingAt)) / 60_000) : 60
})
const dirty = computed(() => !!title.value.trim() || required.value.length > 0)
const editing = computed(() => !!props.agenda)

function reset() {
  const a = props.agenda
  const d = props.draft?.draft
  error.value = ''
  tried.value = false
  conflicts.value = []
  repeat.value = { ...REPEAT_NONE }
  scope.value = 'this'
  if (a) {
    const s = bangkokParts(a.meetingAt)
    title.value = a.title
    day.value = s.date
    start.value = s.time
    end.value = a.endsAt ? bangkokParts(a.endsAt).time : plusMinutes(s.time, 60)
    required.value = a.attendees.filter(x => x.role === 'required').map(x => x.id)
    optional.value = a.attendees.filter(x => x.role === 'optional').map(x => x.id)
    projectId.value = a.projectId
    location.value = a.location
    onlineUrl.value = a.onlineUrl ?? ''
    isPrivate.value = a.visibility === 'private'
    reminders.value = [...a.reminderMinutes]
    description.value = a.description
  } else if (d) {
    const s = bangkokParts(d.meetingAt)
    title.value = d.title
    day.value = s.date
    start.value = s.time
    end.value = bangkokParts(d.endsAt).time
    required.value = d.attendees.filter(x => !x.optional).map(x => x.id).filter(id => id !== me.value?.id)
    optional.value = d.attendees.filter(x => x.optional).map(x => x.id)
    projectId.value = d.projectId
    location.value = d.location
    onlineUrl.value = d.onlineUrl ?? ''
    isPrivate.value = false
    reminders.value = [15]
    description.value = d.description
  } else {
    title.value = ''
    day.value = props.day ?? bangkokToday()
    start.value = props.start ?? '09:00'
    end.value = props.end ?? plusMinutes(start.value, 60)
    required.value = (props.peopleIds ?? []).filter(id => id !== me.value?.id)
    optional.value = []
    projectId.value = props.projectId ?? null
    location.value = ''
    onlineUrl.value = ''
    isPrivate.value = false
    reminders.value = [15]
    description.value = ''
  }
}

watch(open, (v) => {
  if (!v) return
  reset()
  if (!people.value.length) api<Person[]>('/people').then((l) => { people.value = l }).catch(() => { people.value = [] })
  if (!projects.value.length) api<ProjectListItem[]>('/projects').then((l) => { projects.value = l.filter(p => p.status === 'active') }).catch(() => { projects.value = [] })
}, { immediate: true })

// A new start keeps the length.
watch(start, (s, old) => {
  if (!old || !/^\d{2}:\d{2}$/.test(s) || !/^\d{2}:\d{2}$/.test(old) || !/^\d{2}:\d{2}$/.test(end.value)) return
  const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3))
  const len = mins(end.value) - mins(old)
  if (len > 0) end.value = plusMinutes(s, len)
})

// A public holiday on the day (1.69.0): pointed out, never blocking.
watch(day, async (d) => {
  holiday.value = null
  if (!open.value || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return
  const list = await api<Holiday[]>('/holidays', { query: { from: d, to: d } }).catch(() => [] as Holiday[])
  if (d === day.value) holiday.value = list[0] ?? null
}, { immediate: true })

// Weekly repeats start on the meeting's own weekday.
watch(() => repeat.value.freq, (f) => {
  if ((f === 'weekly' || f === 'biweekly') && !repeat.value.weekdays.length && day.value) repeat.value.weekdays = [isoWeekdayOf(day.value)]
})

function pickSlot(slot: { start: string; end: string }) {
  const s = bangkokParts(slot.start)
  day.value = s.date
  start.value = s.time
  // After the start watcher has kept the old length.
  nextTick(() => { end.value = bangkokParts(slot.end).time })
}

async function addTeam() {
  if (!projectId.value) return
  try {
    const p = await api<ProjectDetail>(`/projects/${projectId.value}`)
    const staff = new Set(people.value.filter(x => x.isStaff).map(x => x.id))
    const ids = p.members.map(m => m.personId).filter(id => staff.has(id) && id !== me.value?.id && !optional.value.includes(id))
    required.value = [...new Set([...required.value, ...ids])]
  } catch (e) {
    error.value = t(errorKey(e))
  }
}

// Conflicts: everyone invited and me, a moment after the people or the time change.
let timer: ReturnType<typeof setTimeout> | null = null
let seq = 0
watch([required, optional, range], () => {
  if (timer) clearTimeout(timer)
  if (!open.value) return
  timer = setTimeout(async () => {
    const r = range.value
    const ids = [...new Set([...(me.value ? [me.value.id] : []), ...required.value, ...optional.value])]
    if (!r || !ids.length) {
      conflicts.value = []
      return
    }
    const mine = ++seq
    const list = await api<MeetingConflict[]>('/meetings/conflicts', { method: 'POST', body: { personIds: ids, ...r, excludeId: props.agenda?.id } }).catch(() => [] as MeetingConflict[])
    if (mine === seq) conflicts.value = list
  }, 300)
}, { deep: true })
onBeforeUnmount(() => {
  if (timer) clearTimeout(timer)
})

function body() {
  const extra = props.agenda ? (props.agenda.series ? { scope: scope.value } : {}) : recurrence.value ? { recurrence: recurrence.value } : {}
  return {
    ...extra,
    title: title.value.trim(),
    ...range.value!,
    projectId: projectId.value,
    location: location.value.trim(),
    onlineUrl: onlineUrl.value.trim() || null,
    description: description.value.trim(),
    visibility: isPrivate.value ? 'private' : 'staff',
    reminderMinutes: reminders.value,
    attendeeIds: required.value,
    optionalIds: optional.value.filter(id => !required.value.includes(id)),
  }
}

async function save() {
  tried.value = true
  if (!valid.value) return
  busy.value = true
  error.value = ''
  try {
    const saved = props.agenda
      ? await api<Agenda>(`/agendas/${props.agenda.id}`, { method: 'PATCH', body: body() })
      : props.draft
        ? await api<Agenda>(`/messages/${props.draft.messageId}/meeting`, { method: 'POST', body: { meeting: body() } })
        : await api<Agenda>('/agendas', { method: 'POST', body: body() })
    open.value = false
    emit('saved', saved)
  } catch (e) {
    const reason = (e as { data?: { reason?: string } }).data?.reason
    error.value = reason && ['time_range', 'time_past', 'invalid_project', 'cancelled', 'chair_not_staff'].includes(reason) ? t(`meetings.errors.${reason}`) : t(errorKey(e))
  } finally {
    busy.value = false
  }
}

const conflictLine = (c: MeetingConflict) => (c.away ? `${c.name}: ${t('calendar.away')}` : `${c.name}: ${c.title ?? t('meetings.busy')} ${timeRange({ start: c.meetingAt, end: c.endsAt, allDay: false })}`)
</script>

<template>
  <AppDialog v-model="open" :title="editing ? t('meetings.edit') : t('meetings.new')" size="editor" :busy="busy" :dirty="dirty" data-testid="meeting-dialog">
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="meeting-error">{{ error }}</v-alert>
    <v-text-field
      v-model="title"
      :label="t('meetings.titleRequired')"
      maxlength="200"
      autofocus
      :error-messages="tried && !title.trim() ? [t('meetings.titleMissing')] : []"
      data-testid="meeting-title"
    />
    <div class="mtg-when">
      <v-text-field v-model="day" type="date" :label="t('meetings.day')" data-testid="meeting-day" />
      <v-text-field v-model="start" type="time" :label="t('meetings.start')" data-testid="meeting-start" />
      <v-text-field v-model="end" type="time" :label="t('meetings.end')" :error-messages="tried && !range ? [t('meetings.timeInvalid')] : []" data-testid="meeting-end" />
    </div>
    <div class="d-flex flex-wrap align-center ga-2 mt-1 mb-3">
      <span class="text-caption text-medium-emphasis flex-grow-1">{{ t('meetings.timeHint') }}</span>
      <v-btn size="small" variant="tonal" prepend-icon="mdi-calendar-search" data-testid="meeting-find-time" @click="freeOpen = true">{{ t('meetings.freeTime.find') }}</v-btn>
    </div>
    <v-alert v-if="holiday" type="info" variant="tonal" density="compact" class="mb-3" data-testid="meeting-holiday">{{ t('meetings.onHoliday', { name: holiday.nameTh }) }}</v-alert>
    <v-radio-group v-if="agenda?.series" v-model="scope" inline hide-details class="mb-3" :label="t('meetings.scope.label')" data-testid="meeting-scope">
      <v-radio value="this" :label="t('meetings.scope.this')" />
      <v-radio value="following" :label="t('meetings.scope.following')" data-testid="meeting-scope-following" />
    </v-radio-group>
    <div v-if="!editing" class="mtg-repeat" data-testid="meeting-repeat">
      <v-select v-model="repeat.freq" :items="repeatItems" :label="t('meetings.repeat.label.title')" prepend-inner-icon="mdi-repeat" data-testid="meeting-repeat-freq" />
      <template v-if="repeat.freq !== 'none'">
        <v-select v-model="repeat.end" :items="endItems" :label="t('meetings.repeat.endLabel')" data-testid="meeting-repeat-end" />
        <v-text-field v-if="repeat.end === 'until'" v-model="repeat.until" type="date" :label="t('meetings.repeat.until')" :error-messages="tried && recurrence === undefined ? [t('meetings.repeat.endMissing')] : []" data-testid="meeting-repeat-until" />
        <v-text-field v-else-if="repeat.end === 'count'" v-model.number="repeat.count" type="number" min="1" max="200" :label="t('meetings.repeat.count')" :error-messages="tried && recurrence === undefined ? [t('meetings.repeat.endMissing')] : []" data-testid="meeting-repeat-count" />
      </template>
    </div>
    <template v-if="!editing && repeat.freq !== 'none'">
      <v-chip-group v-if="repeat.freq === 'weekly' || repeat.freq === 'biweekly'" v-model="repeat.weekdays" multiple column selected-class="text-primary" :aria-label="t('meetings.repeat.weekdays')" data-testid="meeting-repeat-days">
        <v-chip v-for="w in weekdayItems" :key="w.value" :value="w.value" filter size="small" variant="outlined">{{ w.title }}</v-chip>
      </v-chip-group>
      <v-checkbox v-model="repeat.skipHolidays" :label="t('meetings.repeat.skipHolidays')" density="compact" hide-details class="mb-3" data-testid="meeting-repeat-holidays" />
    </template>
    <v-select v-model="projectId" :items="projectItems" :label="t('meetings.project')" data-testid="meeting-project" />
    <div class="mtg-people">
      <v-autocomplete v-model="required" :items="peopleItems" :label="t('meetings.attendees')" multiple chips closable-chips data-testid="meeting-attendees" />
      <v-btn v-if="projectId" variant="tonal" size="small" prepend-icon="mdi-account-multiple-plus-outline" class="mtg-team" data-testid="meeting-team" @click="addTeam">{{ t('meetings.addTeam') }}</v-btn>
    </div>
    <v-autocomplete v-model="optional" :items="peopleItems" :label="t('meetings.optional')" multiple chips closable-chips data-testid="meeting-optional" />
    <v-alert v-if="conflicts.length" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="meeting-conflicts">
      <div class="font-weight-medium">{{ t('meetings.conflicts') }}</div>
      <ul class="mtg-conflicts">
        <li v-for="(c, i) in conflicts" :key="i">{{ conflictLine(c) }}</li>
      </ul>
      <div class="text-caption">{{ t('meetings.conflictsHint') }}</div>
    </v-alert>
    <div class="mtg-place">
      <v-text-field v-model="location" :label="t('meetings.location')" maxlength="200" prepend-inner-icon="mdi-map-marker-outline" data-testid="meeting-location" />
      <v-text-field
        v-model="onlineUrl"
        :label="t('meetings.onlineUrl')"
        maxlength="1000"
        placeholder="https://"
        prepend-inner-icon="mdi-video-outline"
        :error-messages="urlValid ? [] : [t('meetings.urlInvalid')]"
        data-testid="meeting-url"
      />
    </div>
    <v-textarea v-model="description" :label="t('meetings.description')" rows="2" auto-grow maxlength="4000" data-testid="meeting-description" />
    <div class="mtg-opts">
      <v-select v-model="reminders" :items="reminderItems" :label="t('meetings.reminders')" multiple chips :max="3" data-testid="meeting-reminders" />
      <v-switch v-model="isPrivate" color="primary" inset :label="t('meetings.private')" :hint="t('meetings.privateHint')" persistent-hint data-testid="meeting-private" />
    </div>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="open = false">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" :loading="busy" data-testid="meeting-save" @click="save">{{ editing ? t('common.save') : t('meetings.book') }}</v-btn>
    </template>
    <MeetingsFreeTimeDialog v-model="freeOpen" :people-ids="required" :optional-ids="optional" :minutes="minutes" :from="day" :exclude-id="agenda?.id ?? null" @pick="pickSlot" />
  </AppDialog>
</template>

<style scoped>
.mtg-when { display: grid; grid-template-columns: 2fr 1fr 1fr; gap: var(--field-gap) 12px; }
.mtg-place, .mtg-opts { display: grid; grid-template-columns: 1fr 1fr; gap: var(--field-gap) 12px; }
.mtg-people { display: flex; align-items: flex-start; gap: 8px; }
.mtg-people > .v-input { flex: 1 1 auto; }
.mtg-team { margin-top: 12px; }
.mtg-conflicts { margin: 4px 0; padding-left: 18px; }
.mtg-repeat { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: var(--field-gap) 12px; }
@media (max-width: 599px) {
  .mtg-when { grid-template-columns: 1fr 1fr; }
  .mtg-when > :first-child { grid-column: 1 / -1; }
  .mtg-place, .mtg-opts, .mtg-repeat { grid-template-columns: 1fr; }
  .mtg-people { flex-direction: column; align-items: stretch; }
  .mtg-team { margin-top: -8px; margin-bottom: 12px; }
}
</style>
