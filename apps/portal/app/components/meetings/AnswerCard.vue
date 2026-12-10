<script setup lang="ts">
import type { ActionCard } from '@yoda/shared'
import { timeRange } from '~/utils/meetings'

/**
 * My answer to an invitation, prepared by the assistant (1.68.0, review L6): saved only when I tap ยืนยัน, so text in a
 * meeting title cannot answer for me. The chair hears when I decline.
 */
const props = defineProps<{ card: Extract<ActionCard, { type: 'meeting_response' }>; messageId: string }>()
const { t } = useI18n()
const api = useApi()
const { date } = useDateFormat()

const done = ref(props.card.done)
const busy = ref(false)
const error = ref('')
const when = computed(() => `${date(props.card.meetingAt)} ${timeRange({ start: props.card.meetingAt, end: props.card.endsAt, allDay: false })}`)

async function confirm() {
  busy.value = true
  error.value = ''
  try {
    await api(`/messages/${props.messageId}/meeting-response`, { method: 'POST', body: { agendaId: props.card.agendaId } })
    done.value = true
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div data-testid="meeting-answer">
    <div class="mac__row">
      <span class="mac__icon" :class="done ? 'mac__icon--success' : 'mac__icon--info'"><v-icon :icon="done ? 'mdi-check' : 'mdi-reply-outline'" size="18" aria-hidden="true" /></span>
      <div class="mac__main">
        <div class="mac__kind">{{ done ? t('meetings.card.answered') : t('meetings.card.answerPrepared') }}</div>
        <div class="mac__title">{{ t(`meetings.answer.${card.response}`) }} · {{ card.title }}</div>
        <div class="text-caption text-medium-emphasis">{{ when }}<template v-if="card.comment"> · {{ card.comment }}</template></div>
      </div>
    </div>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-2">{{ error }}</v-alert>
    <div class="d-flex flex-wrap ga-2 mt-2">
      <v-btn v-if="!done && messageId" color="primary" size="small" prepend-icon="mdi-send" :loading="busy" data-testid="meeting-answer-confirm" @click="confirm">{{ t('meetings.card.confirmAnswer') }}</v-btn>
      <v-btn size="small" variant="tonal" color="primary" :to="`/agendas/${card.agendaId}`" data-testid="meeting-answer-open">{{ t('chat.card.open') }}</v-btn>
    </div>
  </div>
</template>

<style scoped>
.mac__row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.mac__icon { flex: none; width: 32px; height: 32px; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; }
.mac__icon--success { background: rgb(var(--v-theme-success-soft)); color: rgb(var(--v-theme-success)); }
.mac__icon--info { background: rgb(var(--v-theme-info-soft)); color: rgb(var(--v-theme-info)); }
.mac__main { flex: 1 1 160px; min-width: 0; }
.mac__kind { font-size: .75rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.mac__title { font-weight: 600; overflow-wrap: anywhere; }
</style>
