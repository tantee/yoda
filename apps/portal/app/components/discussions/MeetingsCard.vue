<script setup lang="ts">
import type { AgendaItem, AgendaItemOutcome } from '@yoda/shared'

/**
 * The meetings a topic is on (1.58), newest first: each with its time, outcome, minutes (บันทึกการประชุม) and deck.
 * Editors write the minutes and set the outcome; minutes written flow back here and to the topic's actions.
 */
defineProps<{ items: AgendaItem[]; canEdit: boolean }>()
const emit = defineEmits<{ changed: [] }>()

const { t } = useI18n()
const api = useApi()
const { dateTime: fmt } = useDateFormat()
const editing = ref<string | null>(null)
const notes = ref('')
const outcome = ref<AgendaItemOutcome | null>(null)
const busy = ref(false)
const error = ref('')
const outcomes: AgendaItemOutcome[] = ['decided', 'continued', 'deferred', 'dropped']
const outcomeColor: Record<AgendaItemOutcome, string> = { decided: 'success', continued: 'primary', deferred: 'warning', dropped: 'grey' }
const upcoming = (i: AgendaItem) => new Date(i.meetingAt).getTime() > Date.now()

function startEdit(i: AgendaItem) {
  editing.value = i.id
  notes.value = i.notes
  outcome.value = i.outcome
  error.value = ''
}
async function save(i: AgendaItem) {
  busy.value = true
  error.value = ''
  try {
    await api(`/agenda-items/${i.id}`, { method: 'PATCH', body: { notes: notes.value, ...(outcome.value !== i.outcome ? { outcome: outcome.value } : {}) } })
    editing.value = null
    emit('changed')
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <v-card data-testid="topic-meetings">
    <div class="card-head"><h2><v-icon icon="mdi-calendar-account-outline" size="20" class="mr-1" aria-hidden="true" />{{ t('topicAgenda.meetings') }}</h2></div>
    <p v-if="!items.length" class="card-body text-body-2 text-medium-emphasis mb-0">{{ t('topicAgenda.noMeetings') }}</p>
    <ul v-else class="mtg-list">
      <li v-for="i in items" :key="i.id" class="mtg field-stack" data-testid="topic-meeting">
        <div class="mtg__head">
          <div class="mtg__title">
            <NuxtLink :to="`/agendas/${i.agendaId}`" class="font-weight-medium">{{ i.agendaTitle }}</NuxtLink>
            <div class="text-caption text-medium-emphasis">{{ fmt(i.meetingAt) }} · {{ t('topicAgenda.minutesShort', { n: i.minutesAllowed }) }}</div>
          </div>
          <v-chip v-if="i.outcome" size="x-small" :color="outcomeColor[i.outcome]" variant="tonal" data-testid="meeting-outcome">{{ t(`topicAgenda.outcome.${i.outcome}`) }}</v-chip>
          <v-chip v-else-if="upcoming(i)" size="x-small" color="primary" variant="outlined">{{ t('topicAgenda.upcoming') }}</v-chip>
        </div>
        <div class="mtg__actions">
          <v-btn size="small" variant="tonal" color="primary" prepend-icon="mdi-presentation" :to="`/agenda-items/${i.id}/deck`" data-testid="meeting-deck">
            {{ i.deckState === 'pending' ? t('deck.preparing') : t('deck.open') }}
          </v-btn>
          <v-btn size="small" variant="text" prepend-icon="mdi-play" :to="`/agenda-items/${i.id}/present`" :disabled="i.deckVersion === null && i.deckState !== 'ready'">{{ t('deck.present') }}</v-btn>
          <v-btn v-if="canEdit && editing !== i.id" size="small" variant="text" prepend-icon="mdi-pencil-outline" data-testid="meeting-minutes-edit" @click="startEdit(i)">{{ t('topicAgenda.writeMinutes') }}</v-btn>
        </div>
        <template v-if="editing === i.id">
          <v-textarea v-model="notes" :label="t('topicAgenda.minutesLabel')" :hint="t('topicAgenda.minutesHint')" persistent-hint rows="3" auto-grow class="mt-2" data-testid="meeting-minutes" />
          <v-select v-model="outcome" :items="[{ value: null, title: t('topicAgenda.outcome.none') }, ...outcomes.map(o => ({ value: o, title: t(`topicAgenda.outcome.${o}`) }))]" :label="t('topicAgenda.outcomeLabel')" density="compact" class="mt-2" data-testid="meeting-outcome-select" />
          <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-2">{{ error }}</v-alert>
          <div class="d-flex ga-2">
            <v-btn color="primary" size="small" :loading="busy" data-testid="meeting-minutes-save" @click="save(i)">{{ t('common.save') }}</v-btn>
            <v-btn size="small" variant="text" @click="editing = null">{{ t('common.cancel') }}</v-btn>
          </div>
        </template>
        <div v-else-if="i.notes" class="mtg__notes pre" data-testid="meeting-notes">{{ i.notes }}</div>
      </li>
    </ul>
  </v-card>
</template>

<style scoped>
.mtg-list { list-style: none; margin: 0; padding: 0; }
.mtg { padding: 12px 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.mtg:first-child { border-top: 0; }
.mtg__head { display: flex; align-items: flex-start; gap: 8px; }
.mtg__title { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.mtg__actions { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
.mtg__notes { margin-top: 8px; padding: 8px 10px; font-size: .875rem; background: rgba(var(--v-theme-on-surface), .03); border-left: 3px solid #1F5FA8; }
.pre { white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
