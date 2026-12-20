<script setup lang="ts">
import type { AwayKind, AwayPart, AwayPeriod } from '@yoda/shared'
import { addDays } from '~/utils/timesheet'
import { bangkokToday } from '~/utils/status'

/**
 * ไม่อยู่ (1.69.0, §4.7): the person's own away days, a planning marker (not a leave request: nobody approves it).
 * Others see only "ไม่อยู่" on calendars; free time and conflicts count it; no timesheet reminder on a day away.
 */
const props = defineProps<{ modelValue: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; changed: [] }>()
const { t } = useI18n()
const api = useApi()
const { date: fmtDate } = useDateFormat()
const open = computed({ get: () => props.modelValue, set: v => emit('update:modelValue', v) })

const list = ref<AwayPeriod[]>([])
const startDate = ref('')
const endDate = ref('')
const part = ref<AwayPart>('full')
const kind = ref<AwayKind>('leave')
const note = ref('')
const busy = ref(false)
const error = ref('')
const tried = ref(false)
const kinds: AwayKind[] = ['leave', 'training', 'offsite', 'other']
const parts: AwayPart[] = ['full', 'am', 'pm']
const kindItems = computed(() => kinds.map(k => ({ value: k, title: t(`calendar.awayKind.${k}`) })))
const partItems = computed(() => parts.map(p => ({ value: p, title: t(`calendar.awayPart.${p}`) })))
const oneDay = computed(() => !endDate.value || endDate.value === startDate.value)
const valid = computed(() => /^\d{4}-\d{2}-\d{2}$/.test(startDate.value) && (!endDate.value || endDate.value >= startDate.value) && (part.value === 'full' || oneDay.value))

watch(oneDay, (v) => { if (!v) part.value = 'full' })

async function load() {
  const from = bangkokToday()
  try {
    list.value = await api<AwayPeriod[]>('/me/away', { query: { from: addDays(from, -30), to: addDays(from, 365) } })
  } catch (e) {
    error.value = t(errorKey(e))
  }
}

watch(open, (v) => {
  if (!v) return
  startDate.value = bangkokToday()
  endDate.value = ''
  part.value = 'full'
  kind.value = 'leave'
  note.value = ''
  error.value = ''
  tried.value = false
  load()
}, { immediate: true })

async function add() {
  tried.value = true
  if (!valid.value) return
  busy.value = true
  error.value = ''
  try {
    await api('/me/away', { method: 'POST', body: { startDate: startDate.value, endDate: endDate.value || startDate.value, part: part.value, kind: kind.value, note: note.value.trim() } })
    note.value = ''
    tried.value = false
    await load()
    emit('changed')
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}

async function remove(a: AwayPeriod) {
  busy.value = true
  error.value = ''
  try {
    await api(`/me/away/${a.id}`, { method: 'DELETE' })
    await load()
    emit('changed')
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}

const span = (a: AwayPeriod) => (a.startDate === a.endDate ? fmtDate(a.startDate) : `${fmtDate(a.startDate)} – ${fmtDate(a.endDate)}`)
</script>

<template>
  <AppDialog v-model="open" :title="t('calendar.awayTitle')" size="form" :busy="busy" data-testid="away-dialog">
    <p class="text-caption text-medium-emphasis mb-3">{{ t('calendar.awayHint') }}</p>
    <div class="away-form">
      <v-text-field v-model="startDate" type="date" :label="t('calendar.awayFrom')" density="compact" :error-messages="tried && !valid ? [t('calendar.awayInvalid')] : []" data-testid="away-start" />
      <v-text-field v-model="endDate" type="date" :label="t('calendar.awayTo')" :min="startDate" density="compact" data-testid="away-end" />
      <v-select v-model="part" :items="partItems" :label="t('calendar.awayPartLabel')" :disabled="!oneDay" density="compact" data-testid="away-part" />
      <v-select v-model="kind" :items="kindItems" :label="t('calendar.awayKindLabel')" density="compact" data-testid="away-kind" />
    </div>
    <v-text-field v-model="note" :label="t('calendar.awayNote')" :hint="t('calendar.awayNoteHint')" persistent-hint maxlength="300" density="compact" class="mb-2" data-testid="away-note" />
    <v-btn color="primary" variant="tonal" prepend-icon="mdi-plus" :loading="busy" class="mb-3" data-testid="away-add" @click="add">{{ t('calendar.awayAdd') }}</v-btn>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-2">{{ error }}</v-alert>
    <p v-if="!list.length" class="text-body-2 text-medium-emphasis mb-0" data-testid="away-none">{{ t('calendar.awayNone') }}</p>
    <ul v-else class="away-list" data-testid="away-list">
      <li v-for="a in list" :key="a.id" class="away-row" data-testid="away-row">
        <v-icon icon="mdi-account-off-outline" size="18" aria-hidden="true" />
        <div class="away-row__main">
          <div>{{ span(a) }}<template v-if="a.part !== 'full'"> · {{ t(`calendar.awayPart.${a.part}`) }}</template></div>
          <div class="text-caption text-medium-emphasis">{{ t(`calendar.awayKind.${a.kind}`) }}<template v-if="a.note"> · {{ a.note }}</template></div>
        </div>
        <v-btn icon="mdi-delete-outline" variant="text" size="small" :disabled="busy" :aria-label="t('calendar.awayRemove', { when: span(a) })" data-testid="away-remove" @click="remove(a)" />
      </li>
    </ul>
    <template #actions>
      <v-btn variant="text" @click="open = false">{{ t('common.close') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.away-form { display: grid; grid-template-columns: 1fr 1fr; gap: var(--field-gap) 12px; }
.away-list { list-style: none; margin: 0; padding: 0; }
.away-row { display: flex; align-items: center; gap: 10px; padding: 6px 0; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.away-row__main { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
@media (max-width: 599px) {
  .away-form { grid-template-columns: 1fr; }
}
</style>
