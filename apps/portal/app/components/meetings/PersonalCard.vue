<script setup lang="ts">
import type { ActionCard, PersonalEntryDraft } from '@yoda/shared'
import { bangkokParts, timeRange } from '~/utils/meetings'
import { personalRepeatText } from '~/utils/personal'

/**
 * นัดหมายส่วนตัว (1.71.0): an entry the assistant prepared in my own chat: add, move or cancel. Nothing changes until I
 * tap ยืนยัน (one tap); แก้ไขก่อน opens the entry dialog with the card's details (add and move only), and saving there
 * confirms it as edited. A card is applied once.
 */
const props = defineProps<{ card: Extract<ActionCard, { type: 'personal_entry' }>; messageId: string; n: number }>()
const emit = defineEmits<{ done: [] }>()
const { t } = useI18n()
const api = useApi()
const { date } = useDateFormat()

const done = ref(props.card.done)
const busy = ref(false)
const error = ref('')
const editOpen = ref(false)
const d = computed(() => props.card.draft)
const action = computed(() => props.card.action)

function when(x: PersonalEntryDraft): string {
  if (!x.allDay) return `${date(x.startsAt)} ${timeRange({ start: x.startsAt, end: x.endsAt, allDay: false })}`
  const first = bangkokParts(x.startsAt).date
  const last = bangkokParts(new Date(Date.parse(x.endsAt) - 1).toISOString()).date
  return last === first ? `${date(x.startsAt)} · ${t('calendar.allDay')}` : `${date(x.startsAt)} – ${date(`${last}T12:00:00+07:00`)} · ${t('calendar.allDay')}`
}
const before = computed(() => (props.card.before && action.value === 'update' ? when(props.card.before) : ''))
const repeat = computed(() => (d.value.repeat ? personalRepeatText(d.value.repeat, bangkokParts(d.value.startsAt).date, t) : ''))
const scopeText = computed(() => (props.card.occurrence && props.card.action !== 'create' ? t(`personal.scope.${props.card.scope}`) : ''))
const kindText = computed(() => t(`personal.card.${done.value ? 'done' : 'ready'}.${action.value}`))
const icon = computed(() => (action.value === 'delete' ? 'mdi-calendar-remove-outline' : action.value === 'update' ? 'mdi-calendar-arrow-right' : 'mdi-calendar-plus-outline'))
const editCard = computed(() => ({ messageId: props.messageId, n: props.n, card: props.card }))

async function confirm() {
  busy.value = true
  error.value = ''
  try {
    await api(`/messages/${props.messageId}/personal-entry`, { method: 'POST', body: { n: props.n } })
    done.value = true
    emit('done')
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
function onSaved() {
  done.value = true
  emit('done')
}
</script>

<template>
  <div data-testid="personal-card">
    <div class="pc__row">
      <span class="pc__icon" :class="done ? 'pc__icon--success' : 'pc__icon--personal'"><v-icon :icon="done ? 'mdi-calendar-check-outline' : icon" size="18" aria-hidden="true" /></span>
      <div class="pc__main">
        <div class="pc__kind" data-testid="personal-card-kind">{{ kindText }}</div>
        <div class="pc__title" :class="{ 'pc__title--gone': action === 'delete' && done }">{{ d.title }}</div>
      </div>
      <v-chip size="x-small" variant="tonal" prepend-icon="mdi-lock-outline">{{ t('personal.private') }}</v-chip>
    </div>
    <ul class="pc__lines text-body-2">
      <li v-if="before" class="text-medium-emphasis" data-testid="personal-card-before"><v-icon icon="mdi-clock-outline" size="14" aria-hidden="true" /> <s>{{ before }}</s></li>
      <li data-testid="personal-card-when"><v-icon :icon="before ? 'mdi-arrow-right' : 'mdi-clock-outline'" size="14" aria-hidden="true" /> {{ when(d) }}</li>
      <li v-if="scopeText"><v-icon icon="mdi-repeat" size="14" aria-hidden="true" /> {{ scopeText }}</li>
      <li v-else-if="repeat"><v-icon icon="mdi-repeat" size="14" aria-hidden="true" /> {{ repeat }}</li>
      <li v-if="d.location || d.onlineUrl"><v-icon icon="mdi-map-marker-outline" size="14" aria-hidden="true" /> {{ [d.location, d.onlineUrl ? t('meetings.online') : ''].filter(Boolean).join(' · ') }}</li>
      <li v-if="action === 'delete' && (card.removes?.length ?? 0) > 1" class="text-error" data-testid="personal-card-removes"><v-icon icon="mdi-delete-sweep-outline" size="14" aria-hidden="true" /> {{ t('personal.card.removes', { n: card.removes!.length }) }}</li>
      <li v-if="d.reminderMinutes.length"><v-icon icon="mdi-bell-outline" size="14" aria-hidden="true" /> {{ t('personal.card.reminders', { n: d.reminderMinutes.length }) }}</li>
    </ul>
    <v-alert v-if="card.conflicts.length && !done" type="warning" variant="tonal" density="compact" class="mt-2" data-testid="personal-card-conflicts">
      <div class="font-weight-medium">{{ t('personal.clashes') }}</div>
      <div v-for="(c, i) in card.conflicts" :key="i" class="text-caption">{{ c }}</div>
    </v-alert>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-2">{{ error }}</v-alert>
    <div class="d-flex flex-wrap ga-2 mt-2">
      <template v-if="!done && messageId">
        <v-btn :color="action === 'delete' ? 'error' : 'primary'" size="small" prepend-icon="mdi-check" :loading="busy" data-testid="personal-card-confirm" @click="confirm">{{ t(`personal.card.confirmAction.${action}`) }}</v-btn>
        <v-btn v-if="action !== 'delete'" size="small" variant="outlined" prepend-icon="mdi-pencil-outline" :disabled="busy" data-testid="personal-card-edit" @click="editOpen = true">{{ t('personal.card.edit') }}</v-btn>
      </template>
      <v-btn v-else-if="done && action !== 'delete'" size="small" variant="tonal" color="primary" :to="`/calendar?date=${bangkokParts(d.startsAt).date}`" data-testid="personal-card-open">{{ t('personal.card.open') }}</v-btn>
    </div>
    <MeetingsPersonalEntryDialog v-if="!done && messageId && action !== 'delete'" v-model="editOpen" :card="editCard" @saved="onSaved" />
  </div>
</template>

<style scoped>
.pc__row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.pc__icon { flex: none; width: 32px; height: 32px; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; }
.pc__icon--success { background: rgb(var(--v-theme-success-soft)); color: rgb(var(--v-theme-success)); }
.pc__icon--personal { background: rgba(var(--v-theme-secondary), .1); color: rgb(var(--v-theme-secondary)); }
.pc__main { flex: 1 1 160px; min-width: 0; }
.pc__kind { font-size: .75rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.pc__title { font-weight: 600; overflow-wrap: anywhere; }
.pc__title--gone { text-decoration: line-through; }
.pc__lines { list-style: none; margin: 8px 0 0; padding: 0; display: grid; gap: 2px; }
.pc__lines li { overflow-wrap: anywhere; }
</style>
