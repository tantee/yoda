<script setup lang="ts">
import { AGENT_PRESETS, type AgentTask, type AgentTaskList } from '@yoda/shared'
import { agentErrorText, canDecideAgentTask } from '~/utils/agentTasks'

/**
 * The knowledge refresh runs of a project (agent tasks D7, preset ทบทวนความรู้): a runner agent reviews knowledge
 * due for review on a schedule and proposes new versions, which show in the knowledge list for people to confirm.
 * Shown only once a refresh has run; PMs and admins may cancel a run or keep / discard its report.
 */
const props = defineProps<{ projectId: string; canManage: boolean }>()
const emit = defineEmits<{ changed: [] }>()

const { t, te } = useI18n()
const { me } = useMe()
const api = useApi()
const list = ref<AgentTaskList | null>(null)
const error = ref('')
const busyId = ref<string | null>(null)
const showAll = ref(false)

const shown = computed(() => (showAll.value ? list.value?.tasks ?? [] : (list.value?.tasks ?? []).slice(0, 3)))

async function load() {
  try {
    list.value = await api<AgentTaskList>(`/projects/${props.projectId}/agent-tasks`, { query: { preset: 'refresh' } })
    error.value = ''
  } catch (e) {
    error.value = t(errorKey(e))
  }
}

async function act(x: AgentTask, what: 'cancel' | 'accept' | 'discard') {
  busyId.value = x.id
  error.value = ''
  try {
    await api(`/agent-tasks/${x.id}/${what}`, { method: 'POST' })
  } catch (e) {
    error.value = agentErrorText(e, t, te)
  } finally {
    busyId.value = null
    await load()
    emit('changed')
  }
}

defineExpose({ reload: load })
onMounted(load)
</script>

<template>
  <v-card v-if="list && list.tasks.length" data-testid="knowledge-refresh">
    <div class="card-head">
      <h2 class="d-flex align-center ga-2"><v-icon icon="mdi-robot-outline" size="18" aria-hidden="true" />{{ t('knowledge.refresh.title') }}</h2>
      <span class="text-caption text-medium-emphasis tabular-nums">
        {{ list.monthBudget == null ? t('agentTasks.monthMinutes', { n: list.monthMinutes }) : t('agentTasks.monthMinutesOf', { n: list.monthMinutes, budget: list.monthBudget }) }}
      </span>
    </div>
    <p class="card-body text-body-2 text-medium-emphasis mb-0 pb-0">{{ t('knowledge.refresh.intro') }}</p>
    <RunnerMinutesNote v-if="list.minutes" :project-id="list.minutes.projectId" :minutes="list.minutes" class="px-4 pt-3" />
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="ma-3" data-testid="refresh-error">{{ error }}</v-alert>
    <AgentTaskCard
      v-for="x in shown"
      :key="x.id"
      :task="x"
      :preset-title="AGENT_PRESETS.refresh.title"
      :can-decide="canDecideAgentTask(x, me, canManage)"
      :busy="busyId === x.id"
      @cancel="act(x, 'cancel')"
      @accept="act(x, 'accept')"
      @discard="act(x, 'discard')"
    />
    <div v-if="list.tasks.length > 3" class="px-4 pb-2">
      <v-btn variant="text" size="small" color="primary" @click="showAll = !showAll">{{ showAll ? t('status.showLess') : t('status.showAll') }}</v-btn>
    </div>
  </v-card>
</template>
