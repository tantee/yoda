<script setup lang="ts">
import type { TopicAction } from '@yoda/shared'

/**
 * สิ่งที่ต้องทำจากการประชุม (1.58): my open actions from topics and meetings (to-dos, tasks), oldest due first, each
 * linked back to its topic and meeting. Nothing shows when there are none.
 */
const { t } = useI18n()
const api = useApi()
const { date } = useDateFormat()
const list = ref<TopicAction[]>([])
const busy = ref<string | null>(null)
const error = ref('')

async function load() {
  list.value = await api<TopicAction[]>('/me/actions').catch(() => list.value)
}
onMounted(load)
useLiveEvents((e) => {
  if (e.type === 'discussion.agenda_item') void load()
}, load)

async function done(a: TopicAction) {
  busy.value = a.id
  error.value = ''
  try {
    await api(`/actions/${a.id}/done`, { method: 'POST' })
    await load()
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = null
  }
}
</script>

<template>
  <v-card v-if="list.length" class="mb-6" data-testid="my-actions">
    <div class="card-head">
      <h2><v-icon icon="mdi-format-list-checks" size="20" class="mr-1" aria-hidden="true" />{{ t('topicActions.mine') }}</h2>
      <span class="todo-count">{{ list.length }}</span>
    </div>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mx-4 mt-2">{{ error }}</v-alert>
    <ul class="my-actions">
      <li v-for="a in list" :key="a.id" data-testid="my-action">
        <div class="my-actions__main">
          <span class="font-weight-medium">{{ a.title }}</span>
          <div class="text-caption text-medium-emphasis">
            <NuxtLink :to="`/discussions/${a.discussionId}`">{{ a.question }}</NuxtLink>
            <template v-if="a.agendaTitle"> · <NuxtLink :to="`/agendas/${a.agendaId}`">{{ a.agendaTitle }}</NuxtLink></template>
            <template v-if="a.workItemId"> · <NuxtLink :to="`/work-items/${a.workItemId}`">{{ a.workItemTitle }}</NuxtLink></template>
          </div>
        </div>
        <span class="text-no-wrap text-caption" :class="a.overdue ? 'text-error font-weight-bold' : 'text-medium-emphasis'">{{ a.dueDate ? date(a.dueDate) : t('topicActions.noDue') }}</span>
        <v-btn size="small" variant="tonal" color="success" :loading="busy === a.id" data-testid="my-action-done" @click="done(a)">{{ t('topicActions.done') }}</v-btn>
      </li>
    </ul>
  </v-card>
</template>

<style scoped>
.my-actions { list-style: none; margin: 0; padding: 0; }
.my-actions li { display: flex; align-items: center; gap: 12px; padding: 10px 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.my-actions li:first-child { border-top: 0; }
.my-actions__main { flex: 1; min-width: 0; overflow-wrap: anywhere; }
</style>
