<script setup lang="ts">
import type { InboxWaiting } from '@yoda/shared'
import { inboxAge } from '~/utils/inbox'

/**
 * คำขอรอคัดแยก (request triage phase A): for the people who triage, how many requests wait in each project's inbox
 * and how long the oldest has waited, each linked to the project's Requests tab. Nothing shows when none wait.
 */
const props = defineProps<{ unit?: string | null }>()
const { t } = useI18n()
const api = useApi()
const list = ref<InboxWaiting>([])

async function load() {
  // An older core without the route shows nothing. 1.108.0: the to-do page's unit filter (sub-units included).
  list.value = await api<InboxWaiting>('/me/inbox-waiting', { query: props.unit ? { unit: props.unit } : {} }).catch(() => list.value)
}
onMounted(load)
watch(() => props.unit, load)
useLiveEvents((e) => {
  if (e.type.startsWith('request.')) void load()
}, load)
const total = computed(() => list.value.reduce((n, p) => n + p.waiting, 0))
</script>

<template>
  <v-card v-if="list.length" class="mb-6" data-testid="todo-inbox">
    <div class="card-head">
      <h2><v-icon icon="mdi-inbox-arrow-down-outline" size="20" class="mr-1" aria-hidden="true" />{{ t('inbox.todo.title') }}</h2>
      <span class="todo-count">{{ total }}</span>
    </div>
    <ul class="todo-inbox">
      <li v-for="p in list" :key="p.projectId" data-testid="todo-inbox-row">
        <NuxtLink :to="`/projects/${p.projectId}?tab=requests`" class="todo-inbox__name">{{ p.projectName }}</NuxtLink>
        <span class="text-caption text-medium-emphasis tabular-nums">{{ t('inbox.todo.oldest', { age: inboxAge(p.oldest, t) }) }}</span>
        <span class="todo-count">{{ t('inbox.todo.row', { n: p.waiting }) }}</span>
      </li>
    </ul>
  </v-card>
</template>

<style scoped>
.todo-inbox { list-style: none; margin: 0; padding: 0; }
.todo-inbox li { display: flex; align-items: center; gap: 12px; padding: 10px 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.todo-inbox li:first-child { border-top: 0; }
.todo-inbox__name { flex: 1; min-width: 0; font-weight: 500; overflow-wrap: anywhere; }
</style>
