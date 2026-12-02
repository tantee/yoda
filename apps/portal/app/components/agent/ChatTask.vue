<script setup lang="ts">
import type { AgentTask } from '@yoda/shared'
import { agentErrorText, canDecideAgentTask, isLiveAgentTask } from '~/utils/agentTasks'

/**
 * An agent task's card in the chat (staff only): one the person started with "ให้ runner ช่วย", or one the secretary
 * proposed (D12: confirm or decline). Polls while it waits or runs; the server checks every action.
 */
const props = defineProps<{ id: string }>()
const { t, te } = useI18n()
const { me } = useMe()
const api = useApi()
const task = ref<AgentTask | null>(null)
const error = ref('')
const busy = ref(false)
const editOpen = ref(false)
let timer: ReturnType<typeof setInterval> | null = null

async function load() {
  try {
    task.value = await api<AgentTask>(`/agent-tasks/${props.id}`)
    error.value = ''
  } catch (e) {
    error.value = agentErrorText(e, t, te)
  }
}

async function act(what: 'cancel' | 'accept' | 'discard' | 'confirm' | 'decline' | 'gateway', body?: Record<string, unknown>) {
  busy.value = true
  error.value = ''
  try {
    task.value = await api<AgentTask>(`/agent-tasks/${props.id}/${what}`, { method: 'POST', body: body ?? {} })
  } catch (e) {
    error.value = agentErrorText(e, t, te)
    await load()
  } finally {
    busy.value = false
  }
}

function confirmEdited(body: Record<string, unknown>) {
  editOpen.value = false
  void act('confirm', body)
}

onMounted(() => {
  void load()
  timer = setInterval(() => {
    if (task.value && isLiveAgentTask(task.value) && !document.hidden) void load()
  }, 15_000)
})
onBeforeUnmount(() => {
  if (timer) clearInterval(timer)
})
</script>

<template>
  <div class="agent-chat-task" data-testid="agent-chat-task">
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-2">{{ error }}</v-alert>
    <AgentTaskCard
      v-if="task"
      :task="task"
      :can-decide="canDecideAgentTask(task, me, false)"
      :busy="busy"
      @cancel="act('cancel')"
      @accept="act('accept')"
      @discard="act('discard')"
      @confirm="act('confirm')"
      @edit="editOpen = true"
      @decline="act('decline')"
      @gateway="act('gateway')"
    />
    <AgentConfirmDialog v-if="task" v-model="editOpen" :task="task" @confirm="confirmEdited" />
  </div>
</template>

<style scoped>
.agent-chat-task { border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; overflow: hidden; }
</style>
