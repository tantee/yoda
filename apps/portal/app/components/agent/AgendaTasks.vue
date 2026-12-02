<script setup lang="ts">
import type { AgentTask } from '@yoda/shared'
import { agentErrorText, canDecideAgentTask } from '~/utils/agentTasks'

/**
 * Staff only, on an agenda: the agent tasks about this meeting (agenda, minutes, a deck), newest first, with "ให้ runner
 * ช่วย" (the agenda preset and this meeting preselected; the person picks a project of the agenda's discussions).
 * Keeping minutes turns the decisions they found into proposals on their discussions (D14).
 */
const props = defineProps<{ agendaId: string; projects: { id: string; name: string }[] }>()

const { t, te } = useI18n()
const { me } = useMe()
const api = useApi()
const tasks = ref<AgentTask[] | null>(null)
const error = ref('')
const busyId = ref<string | null>(null)
const dialogOpen = ref(false)

let seq = 0
async function load() {
  const mine = ++seq
  try {
    const l = await api<AgentTask[]>(`/agendas/${props.agendaId}/agent-tasks`)
    if (mine !== seq) return
    tasks.value = l
    error.value = ''
  } catch (e) {
    if (mine === seq) error.value = t(errorKey(e))
  }
}

async function act(x: AgentTask, what: 'cancel' | 'accept' | 'discard' | 'gateway') {
  busyId.value = x.id
  error.value = ''
  try {
    await api(`/agent-tasks/${x.id}/${what}`, { method: 'POST', body: {} })
  } catch (e) {
    error.value = agentErrorText(e, t, te)
  } finally {
    busyId.value = null
    await load()
  }
}

useLiveEvents((e) => {
  if (e.type.startsWith('agent_task.')) void load()
}, load)
onMounted(load)
defineExpose({ reload: load })
</script>

<template>
  <section v-if="tasks" class="mb-6" aria-labelledby="agenda-agent-title" data-testid="agenda-agent-panel">
    <div class="d-flex align-center justify-space-between ga-2 mb-2">
      <h2 id="agenda-agent-title" class="text-subtitle-1 mb-0">{{ t('agentTasks.agenda.title') }}</h2>
      <v-btn v-if="projects.length" variant="outlined" color="primary" size="small" prepend-icon="mdi-robot-outline" data-testid="agenda-agent-ask" @click="dialogOpen = true">
        {{ t('agentTasks.ask') }}
      </v-btn>
    </div>
    <v-card>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="ma-3" closable @click:close="error = ''">{{ error }}</v-alert>
      <p v-if="!tasks.length" class="text-body-2 text-medium-emphasis pa-4 ma-0">{{ t(projects.length ? 'agentTasks.agenda.empty' : 'agentTasks.agenda.noProject') }}</p>
      <AgentTaskCard
        v-for="x in tasks"
        :key="x.id"
        :task="x"
        :can-decide="canDecideAgentTask(x, me, false)"
        :busy="busyId === x.id"
        @cancel="act(x, 'cancel')"
        @accept="act(x, 'accept')"
        @discard="act(x, 'discard')"
        @gateway="act(x, 'gateway')"
      />
    </v-card>
    <AgentTaskDialog v-model="dialogOpen" :projects="projects" :agenda-id="agendaId" @created="load" />
  </section>
</template>
