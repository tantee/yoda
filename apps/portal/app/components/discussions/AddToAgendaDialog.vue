<script setup lang="ts">
import { AGENDA_MINUTES_DEFAULT, AGENDA_MINUTES_MAX, AGENDA_MINUTES_MIN, type Agenda, type AgendaItem, type Discussion, type DiscussionResponse, type Person } from '@yoda/shared'

/**
 * เพิ่มเป็นวาระประชุม (1.58): puts the topic on an upcoming meeting, or a new one with its attendees (the topic's
 * people are suggested first), with the time to allow, and asks for its deck.
 */
const props = defineProps<{ modelValue: boolean; discussion: Discussion }>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; added: [AgendaItem] }>()

const { t } = useI18n()
const api = useApi()
const { dateTime: fmt } = useDateFormat()
const open = computed({ get: () => props.modelValue, set: v => emit('update:modelValue', v) })
const mode = ref<'existing' | 'new'>('existing')
const agendas = ref<Agenda[]>([])
const people = ref<Person[]>([])
const agendaId = ref<string | null>(null)
const title = ref('')
const when = ref('')
const attendees = ref<string[]>([])
const minutes = ref(AGENDA_MINUTES_DEFAULT)
const makeDeck = ref(true)
const busy = ref(false)
const error = ref('')
const tried = ref(false)

const onThem = computed(() => new Set(agendas.value.filter(a => a.items.some(i => i.discussionId === props.discussion.id)).map(a => a.id)))
const agendaItems = computed(() => agendas.value.map(a => ({ value: a.id, title: a.title, subtitle: fmt(a.meetingAt), props: { disabled: onThem.value.has(a.id) } })))
const peopleItems = computed(() => people.value.map(p => ({ value: p.id, title: p.displayName })))
const valid = computed(() => (mode.value === 'existing' ? !!agendaId.value : !!title.value.trim() && !!when.value) && minutes.value >= AGENDA_MINUTES_MIN && minutes.value <= AGENDA_MINUTES_MAX)

watch(open, async (v) => {
  if (!v) return
  error.value = ''
  tried.value = false
  agendaId.value = null
  title.value = ''
  when.value = ''
  minutes.value = AGENDA_MINUTES_DEFAULT
  makeDeck.value = true
  const [list, ppl, said] = await Promise.all([
    api<Agenda[]>('/agendas', { query: { upcoming: 'true' } }).catch(() => [] as Agenda[]),
    api<Person[]>('/people').catch(() => [] as Person[]),
    api<DiscussionResponse[]>(`/discussions/${props.discussion.id}/responses`).catch(() => [] as DiscussionResponse[]),
  ])
  // Only meetings I edit take topics (their organiser, chair, the project's PMs, admins).
  agendas.value = list.filter(a => a.canEdit && a.state !== 'cancelled')
  mode.value = agendas.value.length ? 'existing' : 'new'
  // The topic's people first: its raiser and everyone who answered.
  const topicPeople = new Set([props.discussion.raisedById, ...said.map(r => r.authorId)])
  people.value = [...ppl.filter(p => p.isStaff)].sort((a, b) => Number(topicPeople.has(b.id)) - Number(topicPeople.has(a.id)) || a.displayName.localeCompare(b.displayName, 'th'))
  attendees.value = [...topicPeople].filter(id => ppl.some(p => p.id === id))
})

async function submit() {
  tried.value = true
  if (!valid.value) return
  busy.value = true
  error.value = ''
  try {
    const body = mode.value === 'existing'
      ? { agendaId: agendaId.value, minutesAllowed: minutes.value, makeDeck: makeDeck.value }
      : { newAgenda: { title: title.value.trim(), meetingAt: new Date(when.value).toISOString(), attendeeIds: attendees.value }, minutesAllowed: minutes.value, makeDeck: makeDeck.value }
    const item = await api<AgendaItem>(`/discussions/${props.discussion.id}/agenda-items`, { method: 'POST', body })
    open.value = false
    emit('added', item)
  } catch (e) {
    const reason = (e as { data?: { reason?: string } }).data?.reason
    error.value = reason === 'already_on_agenda' ? t('topicAgenda.already') : t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog v-model="open" :title="t('topicAgenda.add')" size="form" :busy="busy" data-testid="add-agenda-dialog">
    <p class="text-body-2 text-medium-emphasis mb-3">{{ t('topicAgenda.addText') }}</p>
    <v-btn-toggle v-model="mode" mandatory density="comfortable" color="primary" variant="outlined" class="mb-4" data-testid="agenda-mode">
      <v-btn value="existing" :disabled="!agendas.length">{{ t('topicAgenda.existing') }}</v-btn>
      <v-btn value="new">{{ t('topicAgenda.newMeeting') }}</v-btn>
    </v-btn-toggle>
    <v-autocomplete
      v-if="mode === 'existing'"
      v-model="agendaId"
      :items="agendaItems"
      :label="t('topicAgenda.meeting')"
      :error-messages="tried && !agendaId ? [t('topicAgenda.pickMeeting')] : []"
      data-testid="agenda-pick"
    />
    <template v-else>
      <v-text-field v-model="title" :label="t('topicAgenda.meetingTitle')" maxlength="200" :error-messages="tried && !title.trim() ? [t('topicAgenda.titleMissing')] : []" data-testid="agenda-title" />
      <v-text-field v-model="when" type="datetime-local" :label="t('topicAgenda.when')" :error-messages="tried && !when ? [t('topicAgenda.whenMissing')] : []" data-testid="agenda-when-input" />
      <v-autocomplete v-model="attendees" :items="peopleItems" :label="t('topicAgenda.attendees')" :hint="t('topicAgenda.attendeesHint')" persistent-hint multiple chips closable-chips data-testid="agenda-attendees" />
    </template>
    <v-text-field v-model.number="minutes" type="number" :min="AGENDA_MINUTES_MIN" :max="AGENDA_MINUTES_MAX" :label="t('topicAgenda.minutes')" :suffix="t('topicAgenda.minutesUnit')" class="mt-3" data-testid="agenda-minutes" />
    <v-checkbox v-model="makeDeck" :label="t('topicAgenda.makeDeck')" :hint="t('topicAgenda.makeDeckHint')" persistent-hint density="compact" data-testid="agenda-make-deck" />
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-3">{{ error }}</v-alert>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="open = false">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" :loading="busy" data-testid="agenda-add-submit" @click="submit">{{ t('topicAgenda.submit') }}</v-btn>
    </template>
  </AppDialog>
</template>
