<script setup lang="ts">
import type { TopicAction } from '@yoda/shared'

/**
 * A meeting's follow-through (1.58): ติดตามจากครั้งก่อน (actions from earlier meetings still open, or done since the
 * last one) and the actions this meeting's topics led to.
 */
const props = defineProps<{ agendaId: string }>()
const { t } = useI18n()
const api = useApi()
const { date } = useDateFormat()
const data = ref<{ actions: TopicAction[]; followUps: TopicAction[] } | null>(null)

async function load() {
  data.value = await api<{ actions: TopicAction[]; followUps: TopicAction[] }>(`/agendas/${props.agendaId}/actions`).catch(() => data.value)
}
onMounted(load)
defineExpose({ load })
const stateLabel = (a: TopicAction) => (a.overdue ? t('topicActions.overdueChip') : t(`topicActions.state.${a.state}`))
const stateColor = (a: TopicAction) => (a.overdue ? 'error' : a.state === 'done' ? 'success' : a.state === 'proposed' ? 'ai' : 'primary')
</script>

<template>
  <div v-if="data" class="mtg-actions">
    <v-card class="mb-4" data-testid="meeting-followups">
      <div class="card-head"><h2><v-icon icon="mdi-history" size="20" class="mr-1" aria-hidden="true" />{{ t('topicActions.followUps') }}</h2></div>
      <p v-if="!data.followUps.length" class="card-body text-body-2 text-medium-emphasis mb-0">{{ t('topicActions.noFollowUps') }}</p>
      <ul v-else class="mtg-actions__list">
        <li v-for="a in data.followUps" :key="a.id">
          <v-chip size="x-small" :color="stateColor(a)" variant="tonal" class="mr-2">{{ stateLabel(a) }}</v-chip>
          <span class="font-weight-medium">{{ a.title }}</span>
          <span class="text-caption text-medium-emphasis"> · {{ a.ownerName ?? '—' }}<template v-if="a.dueDate"> · {{ date(a.dueDate) }}</template> · <NuxtLink :to="`/discussions/${a.discussionId}`">{{ a.question }}</NuxtLink><template v-if="a.agendaTitle"> ({{ a.agendaTitle }})</template></span>
        </li>
      </ul>
    </v-card>
    <v-card data-testid="meeting-actions">
      <div class="card-head"><h2><v-icon icon="mdi-arrow-right-bold-box-outline" size="20" class="mr-1" aria-hidden="true" />{{ t('topicActions.fromMeeting') }}</h2></div>
      <p v-if="!data.actions.length" class="card-body text-body-2 text-medium-emphasis mb-0">{{ t('topicActions.noneFromMeeting') }}</p>
      <ul v-else class="mtg-actions__list">
        <li v-for="a in data.actions" :key="a.id">
          <v-chip size="x-small" :color="stateColor(a)" variant="tonal" class="mr-2">{{ stateLabel(a) }}</v-chip>
          <span class="font-weight-medium">{{ a.title }}</span>
          <span class="text-caption text-medium-emphasis"> · {{ t(`topicActions.kind.${a.kind}`) }} · {{ a.ownerName ?? '—' }}<template v-if="a.dueDate"> · {{ date(a.dueDate) }}</template> · <NuxtLink :to="`/discussions/${a.discussionId}`">{{ a.question }}</NuxtLink></span>
        </li>
      </ul>
    </v-card>
  </div>
</template>

<style scoped>
.mtg-actions__list { list-style: none; margin: 0; padding: 8px 16px 12px; display: grid; gap: 8px; font-size: .875rem; overflow-wrap: anywhere; }
</style>
