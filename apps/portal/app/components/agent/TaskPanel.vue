<script setup lang="ts">
import type { AgentPresetView, AgentTask, AgentTaskList } from '@yoda/shared'
import { agentErrorText, agentTasksFor, canDecideAgentTask } from '~/utils/agentTasks'

/**
 * Staff only: the agent tasks of a work item (or of one of its tasks, `taskId`), newest first, with the
 * "ให้ runner ช่วย" button. Reloads on the work item's live events; the page passes `reload` hooks through `ref`.
 */
const props = defineProps<{
  workItemId: string
  projectId: string
  /** Show only the agent tasks of this task, and start new ones for it. */
  taskId?: string | null
  /** Titles of the work item's tasks, to label an agent task started from one. */
  taskTitles?: Record<string, string>
  /** The work item is active (new tasks may start). */
  active: boolean
  noAi?: boolean
  /** May start an agent task: staff who can see the project (the page decides; the server checks again). */
  canAsk: boolean
  canManage: boolean
  /** The task designs screens (1.52, `TemplateTask.uiMockup`): offer "ให้ runner ออกแบบหน้าจอ". */
  uiMockup?: boolean
}>()

const emit = defineEmits<{ applied: [] }>()
const { t, te } = useI18n()
const { me } = useMe()
const api = useApi()
const list = ref<AgentTaskList | null>(null)
const presets = ref<AgentPresetView[]>([])
const error = ref('')
/** The list itself could not load (nothing to show yet): the panel says so instead of disappearing. */
const loadFailure = ref<unknown>(null)
const busyId = ref<string | null>(null)
const dialogOpen = ref(false)
/** The preset the dialog opens with (the design action preselects the UI mockup). */
const dialogPreset = ref<string | null>(null)
const offerMockup = computed(() => !!props.uiMockup && presets.value.some(p => !p.id && p.key === 'ui-mockup'))
function ask(preset: string | null) {
  dialogPreset.value = preset
  dialogOpen.value = true
}
const editing = ref<AgentTask | null>(null)
/** The result being applied to the work item ("ใช้ผลนี้กับงาน", 1.50.0). */
const applying = ref<AgentTask | null>(null)
const applyOpen = computed({ get: () => !!applying.value, set: (v: boolean) => { if (!v) applying.value = null } })
const editOpen = computed({ get: () => !!editing.value, set: (v: boolean) => { if (!v) editing.value = null } })

const tasks = computed(() => agentTasksFor(list.value?.tasks ?? [], props.taskId))
const presetTitle = (key: string) => presets.value.find(p => !p.id && p.key === key)?.title ?? null
const titleOf = (x: AgentTask) => (!props.taskId && x.taskId ? (props.taskTitles?.[x.taskId] ?? null) : null)
const showAsk = computed(() => props.canAsk && props.active && !props.noAi)
const waiting = computed(() => tasks.value.some(x => x.state === 'queued'))

let seq = 0
async function load() {
  const mine = ++seq
  try {
    const [l, ps] = await Promise.all([
      api<AgentTaskList>(`/work-items/${props.workItemId}/agent-tasks`),
      presets.value.length ? Promise.resolve(presets.value) : api<AgentPresetView[]>(`/agent-presets?projectId=${props.projectId}`).catch(() => [] as AgentPresetView[]),
    ])
    if (mine !== seq) return
    list.value = l
    presets.value = ps
    error.value = ''
    loadFailure.value = null
  } catch (e) {
    if (mine !== seq) return
    if (list.value) error.value = t(errorKey(e))
    else loadFailure.value = e
  }
}

async function act(x: AgentTask, what: 'cancel' | 'accept' | 'discard' | 'confirm' | 'decline' | 'gateway' | 'approve-write' | 'decline-write' | 'apply/cancel', body: Record<string, unknown> = {}) {
  busyId.value = x.id
  error.value = ''
  try {
    await api(`/agent-tasks/${x.id}/${what}`, { method: 'POST', body })
    await load()
  } catch (e) {
    error.value = agentErrorText(e, t, te)
    await load()
  } finally {
    busyId.value = null
  }
}

function created(x: AgentTask) {
  if (list.value) list.value = { ...list.value, tasks: [x, ...list.value.tasks.filter(y => y.id !== x.id)] }
  void load()
}

defineExpose({ reload: load })
onMounted(load)
watch(() => props.workItemId, load)
</script>

<template>
  <ErrorState v-if="!list && loadFailure" :error="loadFailure" :title="t('agentTasks.loadError')" compact class="mb-6" data-testid="agent-load-error" @retry="load" />
  <section v-else-if="list && (tasks.length || showAsk)" class="mb-6" aria-labelledby="agent-panel-title" data-testid="agent-panel">
    <div class="agent-panel__head">
      <h2 id="agent-panel-title" class="text-subtitle-1 mb-0">
        {{ t('agentTasks.title') }} <span v-if="tasks.length" class="agent-panel__count tabular-nums">{{ tasks.length }}</span>
      </h2>
      <div v-if="showAsk" class="d-flex flex-wrap ga-2">
        <v-btn v-if="offerMockup" variant="outlined" color="primary" size="small" prepend-icon="mdi-monitor-cellphone" data-testid="agent-ask-mockup" @click="ask('ui-mockup')">
          {{ t('agentTasks.mockup.ask') }}
        </v-btn>
        <v-btn variant="outlined" color="primary" size="small" prepend-icon="mdi-robot-outline" data-testid="agent-ask" @click="ask(null)">
          {{ t('agentTasks.ask') }}
        </v-btn>
      </div>
    </div>
    <v-card>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="ma-3" closable data-testid="agent-error" @click:close="error = ''">{{ error }}</v-alert>
      <v-alert v-if="waiting && !list.runnersOnline" type="info" variant="tonal" density="compact" class="ma-3" data-testid="agent-no-runner">{{ t('agentTasks.noRunner') }}</v-alert>
      <p v-if="!tasks.length" class="text-body-2 text-medium-emphasis pa-4 ma-0" data-testid="agent-empty">{{ t('agentTasks.empty') }}</p>
      <AgentTaskCard
        v-for="x in tasks"
        :key="x.id"
        :task="x"
        :preset-title="presetTitle(x.presetKey)"
        :task-title="titleOf(x)"
        :can-decide="canDecideAgentTask(x, me, canManage)"
        :busy="busyId === x.id"
        @cancel="act(x, 'cancel')"
        @accept="act(x, 'accept')"
        @discard="act(x, 'discard')"
        @confirm="act(x, 'confirm')"
        @decline="act(x, 'decline')"
        @gateway="act(x, 'gateway')"
        @approve-write="act(x, 'approve-write')"
        @decline-write="act(x, 'decline-write')"
        :can-grant-write="list.canGrantWrite"
        @edit="editing = x"
        :can-apply="active && !noAi"
        @apply="applying = x"
        @cancel-apply="act(x, 'apply/cancel')"
        @changed="load"
        :no-runner="!list.runnersOnline"
      />
      <RunnerMinutesNote v-if="list.minutes" :project-id="list.minutes.projectId" :minutes="list.minutes" class="px-4 pt-3" />
      <p class="text-caption text-medium-emphasis px-4 pb-3 mb-0" data-testid="agent-month">
        {{ t('agentTasks.intro') }} {{ list.monthBudget == null ? t('agentTasks.monthMinutes', { n: list.monthMinutes }) : t('agentTasks.monthMinutesOf', { n: list.monthMinutes, budget: list.monthBudget }) }}
      </p>
    </v-card>
 <AgentConfirmDialog v-if="editing" v-model="editOpen" :task="editing" @confirm="(b) => { const x = editing!; editing = null; void act(x, 'confirm', b) }" />
    <AgentApplyDialog v-if="applying" v-model="applyOpen" :task="applying" @applied="() => { void load(); emit('applied') }" />
    <AgentTaskDialog v-model="dialogOpen" :work-item-id="workItemId" :project-id="projectId" :task-id="taskId" :initial-preset="dialogPreset" @created="created" />
  </section>
</template>

<style scoped>
.agent-panel__head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
.agent-panel__count { margin-left: 4px; font-size: .875rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
</style>
