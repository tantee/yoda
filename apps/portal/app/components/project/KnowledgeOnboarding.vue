<script setup lang="ts">
import { AGENT_PRESETS, type AgentTask, type AgentTaskList } from '@yoda/shared'
import AgentTaskCard from '~/components/agent/TaskCard.vue'
import { agentErrorText, canDecideAgentTask, isLiveAgentTask } from '~/utils/agentTasks'

/**
 * Knowledge onboarding from code (1.117.13, preset เริ่มความรู้จากโค้ด): when a repository is linked a read-only
 * runner agent reads the project's repositories and drafts knowledge for people to confirm. The card shows its
 * runs (queued, running, the submitted result and drafts awaiting review), and staff who see the project may
 * queue a fresh run from code ("สร้างความรู้จากโค้ด", e.g. after a failure or a big change). A live run is never
 * duplicated: the server returns it as it is.
 */
const props = defineProps<{ projectId: string; canStart: boolean; canManage: boolean }>()
const emit = defineEmits<{ changed: [] }>()

const { t, te } = useI18n()
const { me } = useMe()
const api = useApi()
const list = ref<AgentTaskList | null>(null)
const error = ref('')
const notice = ref('')
const busy = ref(false)
const busyId = ref<string | null>(null)
const showAll = ref(false)

const tasks = computed(() => list.value?.tasks ?? [])
const shown = computed(() => (showAll.value ? tasks.value : tasks.value.slice(0, 3)))
const live = computed(() => tasks.value.some(isLiveAgentTask))
const ready = computed(() => tasks.value.some((x) => x.state === 'submitted'))
const hasHistory = computed(() => tasks.value.some((x) => x.state === 'submitted' || x.state === 'accepted'))

async function load() {
  try {
    list.value = await api<AgentTaskList>(`/projects/${props.projectId}/agent-tasks`, { query: { preset: 'codebase-onboarding' } })
    error.value = ''
  } catch (e) {
    error.value = t(errorKey(e))
  }
}

let poll: ReturnType<typeof setInterval> | null = null
function syncPoll() {
  if (typeof window === 'undefined') return
  if (live.value && !poll) {
    poll = setInterval(() => {
      if (!document.hidden) void load()
    }, 5000)
  } else if (!live.value && poll) {
    clearInterval(poll)
    poll = null
  }
}
watch(live, syncPoll)
onBeforeUnmount(() => {
  if (poll) clearInterval(poll)
})

async function start() {
  if (busy.value || live.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await api<AgentTask>(`/projects/${props.projectId}/knowledge/onboarding`, { method: 'POST', body: {} })
    notice.value = t('knowledge.onboarding.queued')
    await load()
    emit('changed')
  } catch (e) {
    error.value = agentErrorText(e, t, te)
  } finally {
    busy.value = false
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
  <v-card v-if="canStart || tasks.length" class="mb-4" data-testid="knowledge-onboarding">
    <div class="card-head">
      <h2 class="d-flex align-center ga-2">
        <v-icon icon="mdi-book-plus-outline" size="18" aria-hidden="true" />{{ t('knowledge.onboarding.title') }}
      </h2>
      <span v-if="list" class="text-caption text-medium-emphasis tabular-nums">
        {{ list.monthBudget == null ? t('agentTasks.monthMinutes', { n: list.monthMinutes }) : t('agentTasks.monthMinutesOf', { n: list.monthMinutes, budget: list.monthBudget }) }}
      </span>
    </div>
    <div class="card-body">
      <p class="text-body-2 text-medium-emphasis mb-3">{{ t('knowledge.onboarding.intro') }}</p>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="onboarding-error">{{ error }}</v-alert>
      <v-alert v-if="notice" type="info" variant="tonal" density="compact" class="mb-3" data-testid="onboarding-notice">{{ notice }}</v-alert>
      <v-alert v-if="ready" type="info" variant="tonal" density="compact" class="mb-3" data-testid="onboarding-ready">{{ t('knowledge.onboarding.readyHint') }}</v-alert>
      <v-alert v-else-if="hasHistory && !live" type="success" variant="tonal" density="compact" class="mb-3" data-testid="onboarding-done">{{ t('knowledge.onboarding.doneHint') }}</v-alert>
      <v-btn v-if="canStart" color="primary" variant="flat" prepend-icon="mdi-robot-outline" :loading="busy" :disabled="live" data-testid="knowledge-onboard" @click="start">
        {{ live ? t('knowledge.onboarding.running') : hasHistory ? t('knowledge.onboarding.rerun') : t('knowledge.onboarding.start') }}
      </v-btn>
    </div>
    <AgentTaskCard
      v-for="x in shown"
      :key="x.id"
      :task="x"
      :preset-title="AGENT_PRESETS['codebase-onboarding'].title"
      :can-decide="canDecideAgentTask(x, me, canManage)"
      :busy="busyId === x.id"
      @cancel="act(x, 'cancel')"
      @accept="act(x, 'accept')"
      @discard="act(x, 'discard')"
    />
    <div v-if="tasks.length > 3" class="px-4 pb-2">
      <v-btn variant="text" size="small" color="primary" data-testid="onboarding-show-all" @click="showAll = !showAll">{{ showAll ? t('status.showLess') : t('status.showAll') }}</v-btn>
    </div>
  </v-card>
</template>
