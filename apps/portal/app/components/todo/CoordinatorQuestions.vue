<script setup lang="ts">
import { onMounted, ref, useApi, useI18n } from '#imports'
import { errorKey } from '~/utils/errors'
import type { CoordinatorAnswerResult, CoordinatorChoice, MyCoordinatorAsk } from '@yoda/shared'

/**
 * To-do: the AI coordinator's questions waiting for me (phase B), one per work item at a time. Answered here or on the
 * work item. Renders nothing when there are none.
 */
const { t } = useI18n()
const api = useApi()
const asks = ref<MyCoordinatorAsk[]>([])
const busy = ref(false)
const error = ref('')
const notice = ref('')

async function load() {
  try {
    asks.value = await api<MyCoordinatorAsk[]>('/me/coordinator-questions')
  } catch {
    asks.value = []
  }
}
onMounted(load)

async function run(fn: () => Promise<unknown>) {
  busy.value = true
  error.value = ''
  try {
    await fn()
    await load()
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
const answer = (id: string, choice: CoordinatorChoice, note: string, assignTo: string | null = null) =>
  run(async () => {
    notice.value = ''
    const r = await api<CoordinatorAnswerResult>(`/coordinator/questions/${id}/answer`, { method: 'POST', body: { choice, note, assignTo } })
    if (r?.outcome === 'withdrawn') notice.value = t('coordinator.ask.withdrawnNotice')
  })
const forward = (id: string) => run(() => api(`/coordinator/questions/${id}/forward`, { method: 'POST', body: {} }))
</script>

<template>
  <section v-if="asks.length || notice" aria-labelledby="todo-coordinator-title" data-testid="todo-coordinator">
    <div class="todo-section-title">
      <h2 id="todo-coordinator-title" class="text-subtitle-1">{{ t('coordinator.todoTitle') }}</h2>
      <span class="todo-count">{{ asks.length }}</span>
    </div>
    <v-alert v-if="notice" type="info" variant="tonal" density="compact" class="mb-3" closable data-testid="todo-coordinator-notice" @click:close="notice = ''">{{ notice }}</v-alert>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" closable @click:close="error = ''">{{ error }}</v-alert>
    <div class="todo-coord">
      <WorkItemCoordinatorAsk v-for="a in asks" :key="a.id" :ask="a" :busy="busy" :item-title="a.workItemTitle" :project-name="a.projectName" @answer="answer" @forward="forward" />
    </div>
  </section>
</template>

<style scoped>
.todo-section-title { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
.todo-section-title h2 { margin: 0; font-weight: 600; }
.todo-count {
  display: inline-flex; align-items: center; justify-content: center; min-width: 20px; height: 20px; padding: 0 6px;
  border-radius: 10px; font-size: .75rem; font-weight: 600; font-variant-numeric: tabular-nums;
  background: rgb(var(--v-theme-background)); color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity));
}
.todo-coord { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 12px; }
@media (max-width: 599px) { .todo-coord { grid-template-columns: 1fr; } }
</style>
