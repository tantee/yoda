<script setup lang="ts">
import type { ActionCard, Agenda } from '@yoda/shared'
import { timeRange } from '~/utils/meetings'

/**
 * A meeting the assistant prepared (1.68.0, §4.10): nothing is booked or sent until I tap นัดเลย (it invites other
 * people). แก้ไข opens the meeting dialog with the card's details; saving there books it as edited. Once booked, the
 * card links to the meeting.
 */
const props = defineProps<{ card: Extract<ActionCard, { type: 'meeting_proposal' }>; messageId: string }>()
const { t } = useI18n()
const api = useApi()
const { date } = useDateFormat()

const booked = ref<string | null>(props.card.agendaId)
const busy = ref(false)
const error = ref('')
const editOpen = ref(false)
const d = computed(() => props.card.draft)
const when = computed(() => `${date(d.value.meetingAt)} ${timeRange({ start: d.value.meetingAt, end: d.value.endsAt, allDay: false })}`)
const people = computed(() => d.value.attendees.map(a => (a.optional ? `${a.name} (${t('meetings.role.optional')})` : a.name)).join(', '))
const draftForDialog = computed(() => ({ messageId: props.messageId, draft: d.value }))

async function book() {
  busy.value = true
  error.value = ''
  try {
    const a = await api<Agenda>(`/messages/${props.messageId}/meeting`, { method: 'POST', body: {} })
    booked.value = a.id
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
const onSaved = (a: Agenda) => { booked.value = a.id }
</script>

<template>
  <div data-testid="meeting-proposal">
    <div class="mpc__row">
      <span class="mpc__icon" :class="booked ? 'mpc__icon--success' : 'mpc__icon--info'"><v-icon :icon="booked ? 'mdi-calendar-check-outline' : 'mdi-calendar-clock-outline'" size="18" aria-hidden="true" /></span>
      <div class="mpc__main">
        <div class="mpc__kind">{{ booked ? t('meetings.card.booked') : t('meetings.card.prepared') }}</div>
        <div class="mpc__title">{{ d.title }}</div>
      </div>
    </div>
    <ul class="mpc__lines text-body-2">
      <li><v-icon icon="mdi-clock-outline" size="14" aria-hidden="true" /> {{ when }}</li>
      <li v-if="d.location || d.onlineUrl"><v-icon icon="mdi-map-marker-outline" size="14" aria-hidden="true" /> {{ [d.location, d.onlineUrl ? t('meetings.online') : ''].filter(Boolean).join(' · ') }}</li>
      <li v-if="d.projectName"><v-icon icon="mdi-folder-outline" size="14" aria-hidden="true" /> {{ d.projectName }}</li>
      <li v-if="people"><v-icon icon="mdi-account-group-outline" size="14" aria-hidden="true" /> {{ people }}</li>
      <li v-for="tp in d.topics" :key="tp.id"><v-icon icon="mdi-forum-outline" size="14" aria-hidden="true" /> {{ tp.question }}</li>
    </ul>
    <v-alert v-if="d.conflicts.length && !booked" type="warning" variant="tonal" density="compact" class="mt-2" data-testid="meeting-proposal-conflicts">
      <div class="font-weight-medium">{{ t('meetings.conflicts') }}</div>
      <div v-for="(c, i) in d.conflicts" :key="i" class="text-caption">{{ c }}</div>
    </v-alert>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-2">{{ error }}</v-alert>
    <div class="d-flex flex-wrap ga-2 mt-2">
      <template v-if="!booked">
        <v-btn v-if="messageId" color="primary" size="small" prepend-icon="mdi-calendar-check" :loading="busy" data-testid="meeting-proposal-book" @click="book">{{ t('meetings.card.book') }}</v-btn>
        <v-btn v-if="messageId" size="small" variant="outlined" prepend-icon="mdi-pencil-outline" :disabled="busy" data-testid="meeting-proposal-edit" @click="editOpen = true">{{ t('meetings.card.edit') }}</v-btn>
      </template>
      <v-btn v-else size="small" variant="tonal" color="primary" :to="`/agendas/${booked}`" data-testid="meeting-proposal-open">{{ t('chat.card.open') }}</v-btn>
    </div>
    <MeetingsMeetingDialog v-if="!booked && messageId" v-model="editOpen" :draft="draftForDialog" @saved="onSaved" />
  </div>
</template>

<style scoped>
.mpc__row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.mpc__icon { flex: none; width: 32px; height: 32px; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; }
.mpc__icon--success { background: rgb(var(--v-theme-success-soft)); color: rgb(var(--v-theme-success)); }
.mpc__icon--info { background: rgb(var(--v-theme-info-soft)); color: rgb(var(--v-theme-info)); }
.mpc__main { flex: 1 1 160px; min-width: 0; }
.mpc__kind { font-size: .75rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.mpc__title { font-weight: 600; overflow-wrap: anywhere; }
.mpc__lines { list-style: none; margin: 8px 0 0; padding: 0; display: grid; gap: 2px; }
.mpc__lines li { overflow-wrap: anywhere; }
</style>
