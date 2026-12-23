<script setup lang="ts">
import { TimeCategory, type ProjectListItem, type TimeEntry, type TimesheetSuggestion, type WorkItem } from '@yoda/shared'
import { categoryLabel, hoursText, parseHours, timesheetError } from '~/utils/timesheet'

/**
 * Add or change one row of my timesheet (บันทึกงาน, 1.66.0): the day, the hours, what it was for (a project and
 * optionally one of its items; a task or meeting link from a suggestion or the chat is kept and shown), a type,
 * what I did, and a private note only I can read.
 */
const props = defineProps<{
  modelValue: boolean
  /** The row to change; null adds a row. */
  entry: TimeEntry | null
  /** A suggestion to start from (adding only). */
  suggestion?: TimesheetSuggestion | null
  date: string
  editableFrom: string
  today: string
}>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; saved: [TimeEntry] }>()
const { t, locale } = useI18n()
const api = useApi()

const day = ref('')
const hours = ref('')
const category = ref<TimeCategory>('dev')
const projectId = ref<string | null>(null)
const workItemId = ref<string | null>(null)
/** Links the form cannot pick but keeps (a task, a meeting), with what they are called. */
const taskId = ref<string | null>(null)
const taskLabel = ref<string | null>(null)
const agendaId = ref<string | null>(null)
const agendaTitle = ref<string | null>(null)
const description = ref('')
const privateNote = ref('')
const tried = ref(false)
const busy = ref(false)
const error = ref('')

const projects = ref<ProjectListItem[]>([])
const items = ref<WorkItem[]>([])
const itemsLoading = ref(false)

const minutes = computed(() => parseHours(hours.value))
const categories = computed(() => TimeCategory.options.map(c => ({ value: c, title: categoryLabel(c, locale.value) })))
const dayValid = computed(() => /^\d{4}-\d{2}-\d{2}$/.test(day.value) && day.value >= props.editableFrom && day.value <= props.today)
const valid = computed(() => dayValid.value && minutes.value !== null && !!description.value.trim())
const dirty = computed(() => !!description.value.trim() || !!hours.value)

function reset() {
  const e = props.entry
  const s = props.suggestion
  day.value = e?.date ?? s?.date ?? props.date
  hours.value = e ? hoursText(e.minutes) : s?.minutes ? hoursText(s.minutes) : ''
  category.value = e?.category ?? s?.category ?? 'dev'
  projectId.value = e?.projectId ?? s?.projectId ?? null
  workItemId.value = e?.workItemId ?? s?.workItemId ?? null
  taskId.value = e?.taskId ?? s?.taskId ?? null
  taskLabel.value = e?.taskLabel ?? s?.taskLabel ?? null
  agendaId.value = e?.agendaId ?? s?.agendaId ?? null
  agendaTitle.value = e?.agendaTitle ?? (s?.kind === 'meeting' ? s.description : null)
  description.value = e?.description ?? s?.description ?? ''
  privateNote.value = e?.privateNote ?? ''
  tried.value = false
  error.value = ''
}

watch(() => props.modelValue, (open) => {
  if (!open) return
  reset()
  if (!projects.value.length) api<ProjectListItem[]>('/projects').then((l) => { projects.value = l.filter(p => p.status === 'active') }).catch(() => { projects.value = [] })
}, { immediate: true })

let itemsSeq = 0
watch(projectId, async (id, old) => {
  // A different project drops the item and the task picked under the old one.
  if (old !== undefined && old !== null && id !== old) {
    workItemId.value = null
    taskId.value = null
    taskLabel.value = null
  }
  items.value = []
  if (!id) return
  const mine = ++itemsSeq
  itemsLoading.value = true
  try {
    const list = await api<WorkItem[]>(`/projects/${id}/work-items`)
    if (mine === itemsSeq) items.value = list
  } catch {
    if (mine === itemsSeq) items.value = []
  } finally {
    if (mine === itemsSeq) itemsLoading.value = false
  }
}, { immediate: true })
watch(workItemId, (id, old) => {
  if (old !== undefined && id !== old) {
    taskId.value = null
    taskLabel.value = null
  }
})

const projectOptions = computed(() => projects.value.map(p => ({ value: p.id, title: p.name })))
// The item the row already points at stays listed even when the project list has not loaded it (closed, moved).
const itemOptions = computed(() => {
  const list = items.value.map(i => ({ value: i.id, title: i.title }))
  const e = props.entry ?? props.suggestion
  if (workItemId.value && !list.some(i => i.value === workItemId.value) && e?.workItemId === workItemId.value && e.workItemTitle) {
    list.unshift({ value: e.workItemId, title: e.workItemTitle })
  }
  return list
})

async function save() {
  tried.value = true
  if (!valid.value) return
  busy.value = true
  error.value = ''
  const body = {
    date: day.value,
    minutes: minutes.value!,
    category: category.value,
    description: description.value.trim(),
    projectId: projectId.value,
    workItemId: workItemId.value,
    taskId: taskId.value,
    agendaId: agendaId.value,
    // Only the person themself has a private note; an admin's change never sends one.
    ...(props.entry && props.entry.privateNote === null ? {} : { privateNote: privateNote.value }),
  }
  try {
    const saved = props.entry
      ? await api<TimeEntry>(`/timesheet/entries/${props.entry.id}`, { method: 'PATCH', body })
      : await api<TimeEntry>('/timesheet/entries', { method: 'POST', body: { ...body, source: props.suggestion ? 'suggestion' : 'manual' } })
    emit('saved', saved)
    emit('update:modelValue', false)
  } catch (e) {
    error.value = timesheetError(e, t)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog
    :model-value="modelValue"
    :title="entry ? t('timesheet.dialog.editTitle') : t('timesheet.dialog.addTitle')"
    :busy="busy"
    :dirty="dirty"
    data-testid="timesheet-dialog"
    @update:model-value="v => emit('update:modelValue', v)"
  >
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="timesheet-dialog-error">{{ error }}</v-alert>
    <div class="ts-form">
      <v-text-field
        v-model="day"
        type="date"
        :label="t('timesheet.dialog.date')"
        :min="editableFrom"
        :max="today"
        :error-messages="tried && !dayValid ? t('timesheet.dialog.dateInvalid') : ''"
        data-testid="timesheet-date"
      />
      <v-text-field
        v-model="hours"
        :label="t('timesheet.dialog.hours')"
        :hint="minutes ? t('timesheet.dialog.hoursIs', { h: hoursText(minutes) }) : t('timesheet.dialog.hoursHint')"
        persistent-hint
        inputmode="decimal"
        autofocus
        :error-messages="tried && minutes === null ? t('timesheet.dialog.hoursInvalid') : ''"
        data-testid="timesheet-hours"
      />
    </div>
    <v-autocomplete
      v-model="projectId"
      :items="projectOptions"
      :label="t('timesheet.dialog.project')"
      :placeholder="t('timesheet.notLinked')"
      clearable
      data-testid="timesheet-project"
    />
    <v-autocomplete
      v-if="projectId"
      v-model="workItemId"
      :items="itemOptions"
      :loading="itemsLoading"
      :label="t('timesheet.dialog.workItem')"
      :placeholder="t('timesheet.dialog.workItemNone')"
      clearable
      data-testid="timesheet-item"
    />
    <div v-if="taskId || agendaId" class="d-flex flex-wrap ga-2 mb-4" data-testid="timesheet-kept-links">
      <v-chip v-if="taskId" size="small" closable prepend-icon="mdi-checkbox-marked-circle-outline" @click:close="taskId = null; taskLabel = null">
        {{ t('timesheet.dialog.task', { name: taskLabel ?? '' }) }}
      </v-chip>
      <v-chip v-if="agendaId" size="small" closable prepend-icon="mdi-calendar-text-outline" @click:close="agendaId = null; agendaTitle = null">
        {{ t('timesheet.dialog.meeting', { name: agendaTitle ?? '' }) }}
      </v-chip>
    </div>
    <v-select v-model="category" :items="categories" :label="t('timesheet.dialog.category')" data-testid="timesheet-category" />
    <v-textarea
      v-model="description"
      :label="t('timesheet.dialog.description')"
      rows="2"
      auto-grow
      counter="500"
      :error-messages="tried && !description.trim() ? t('timesheet.dialog.descriptionRequired') : ''"
      data-testid="timesheet-description"
    />
    <v-textarea
      v-if="!entry || entry.privateNote !== null"
      v-model="privateNote"
      :label="t('timesheet.dialog.privateNote')"
      :hint="t('timesheet.dialog.privateNoteHint')"
      persistent-hint
      prepend-inner-icon="mdi-lock-outline"
      rows="1"
      auto-grow
      counter="2000"
      data-testid="timesheet-private"
    />
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('timesheet.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" data-testid="timesheet-save" @click="save">{{ t('timesheet.save') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.ts-form { display: grid; grid-template-columns: 1fr 1fr; gap: var(--field-gap) 12px; }
@media (max-width: 480px) { .ts-form { grid-template-columns: 1fr; } }
</style>
