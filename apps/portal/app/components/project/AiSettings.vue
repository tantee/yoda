<script setup lang="ts">
import { AI_MODEL_SPEC_RE } from '@yoda/shared'
import type { AgentTaskList, ChatAgentSettings, ProjectAiUsage, ProjectChatAgent, ProjectDetail, ProjectStepAgent, StepAgentSettings, StepAgentSettingsInput } from '@yoda/shared'

/** `canManage`: admins (budgets, noAi); `canTune`: the PM too (the secretary's limits, 1.41.0). */
const props = defineProps<{ project: ProjectDetail; canManage: boolean; canTune?: boolean }>()
const emit = defineEmits<{ changed: [] }>()

const { t } = useI18n()
const { month } = useDateFormat()
const api = useApi()
const usage = ref<ProjectAiUsage | null>(null)
const budget = ref('')
const error = ref('')
/** Runner minutes this month against the project's budget (D10). */
const minutes = ref<{ used: number; budget: number | null } | null>(null)
const minutesBudget = ref('')
watch(() => props.project.runnerMinutesBudget, (v) => { minutesBudget.value = v == null ? '' : String(v) }, { immediate: true })

async function loadMinutes() {
  try {
    const l = await api<AgentTaskList>(`/projects/${props.project.id}/agent-tasks`, { query: { preset: 'refresh' } })
    minutes.value = { used: l.monthMinutes, budget: l.monthBudget }
  } catch {
    minutes.value = null
  }
}

async function saveMinutes() {
  const raw = minutesBudget.value.trim()
  const n = raw === '' ? null : Number(raw)
  if (n !== null && (!Number.isInteger(n) || n < 0 || n > 45000)) {
    error.value = t('ai.runnerMinutes.invalid')
    return
  }
  await patch({ runnerMinutesBudget: n })
  await loadMinutes()
}

/** The secretary's limits for the project (1.41.0): within the department's. */
const deptAgent = ref<ChatAgentSettings | null>(null)
const agentSaved = ref(false)
async function loadDeptAgent() {
  try {
    deptAgent.value = await api<ChatAgentSettings>('/chat-agent/department')
  } catch {
    deptAgent.value = null
  }
}
async function saveAgent(value: ChatAgentSettings | ProjectChatAgent) {
  agentSaved.value = false
  await patch({ chatAgent: value as ProjectChatAgent })
  agentSaved.value = !error.value
}

/** Agentic steps for the project (1.63.0): off or lower than the department's. */
const deptSteps = ref<StepAgentSettings | null>(null)
const stepSaved = ref(false)
async function loadDeptSteps() {
  try {
    deptSteps.value = await api<StepAgentSettings>('/step-agent/department')
  } catch {
    deptSteps.value = null
  }
}
async function saveSteps(value: StepAgentSettingsInput | ProjectStepAgent) {
  stepSaved.value = false
  await patch({ stepAgent: value as ProjectStepAgent })
  stepSaved.value = !error.value
}

const percent = computed(() => usagePercent(usage.value))
const barColor = computed(() => usageColor(percent.value))

let seq = 0
async function loadUsage() {
  const mine = ++seq
  try {
    const u = await api<ProjectAiUsage>(`/projects/${props.project.id}/ai-usage`)
    if (mine === seq) usage.value = u
  } catch (e) {
    if (mine === seq) error.value = t(errorKey(e))
  }
}

/** The project's own deep model (1.91.0): `provider:model`; empty = the department's. Admins only. */
const deepModel = ref('')
const deepWarning = ref('')
watch(() => props.project.aiModelDeep, (v) => { deepModel.value = v ?? '' }, { immediate: true })
function saveDeepModel() {
  const v = deepModel.value.trim()
  if (v && !AI_MODEL_SPEC_RE.test(v)) {
    error.value = t('ai.deepModel.invalid')
    return
  }
  return patch({ aiModelDeep: v || null })
}

watch(() => props.project.aiBudgetUsd, (v) => {
  budget.value = v == null ? '' : String(v)
}, { immediate: true })

async function patch(body: { noAi?: boolean; aiBudgetUsd?: number | null; aiModelDeep?: string | null; runnerMinutesBudget?: number | null; infraAiDetail?: 'full' | 'summary'; chatAgent?: ProjectChatAgent; stepAgent?: ProjectStepAgent }) {
  error.value = ''
  deepWarning.value = ''
  try {
    const res = await api<{ warnings?: { key: string; code: string }[] }>(`/projects/${props.project.id}`, { method: 'PATCH', body })
    // A deep model without a price is saved with a warning (1.91.0).
    if (res?.warnings?.some(w => w.key === 'aiModelDeep' && w.code === 'unpriced_model')) deepWarning.value = t('ai.deepModel.unpriced')
  } catch (e) {
    error.value = t(errorKey(e))
  }
  emit('changed')
  await loadUsage()
}

function saveBudget() {
  const n = parseBudgetInput(budget.value)
  if (n === undefined) {
    error.value = t('ai.invalidBudget')
    return
  }
  return patch({ aiBudgetUsd: n })
}

const money = (n: number) => `$${n.toFixed(2)}`

onMounted(() => {
  loadUsage()
  loadMinutes()
  loadDeptAgent()
  loadDeptSteps()
})
</script>

<template>
  <div data-testid="ai-settings">
    <v-alert v-if="error" type="error" variant="tonal" class="mb-4" data-testid="ai-error">{{ error }}</v-alert>
    <v-card class="mb-4">
      <div class="card-head">
        <h2>{{ t('ai.budgetSection') }}</h2>
        <span v-if="!canManage" class="text-caption text-medium-emphasis" data-testid="ai-readonly">{{ t('ai.readOnly') }}</span>
      </div>
      <div class="card-body">
        <div class="ai-grid">
          <div class="text-body-2 font-weight-medium">{{ t('ai.title') }}</div>
          <div>
            <v-switch
              :model-value="project.noAi"
              :label="t('ai.noAi')"
              :disabled="!canManage"
              color="warning"
              hide-details
              inset
              data-testid="no-ai-switch"
              @update:model-value="(v) => patch({ noAi: !!v })"
            />
            <p class="text-caption text-medium-emphasis mb-2">{{ t('ai.noAiHelp') }}</p>
            <v-alert type="warning" variant="tonal" density="compact" data-testid="no-ai-warning">{{ t('ai.noAiWarning') }}</v-alert>
          </div>

          <div class="text-body-2 font-weight-medium">{{ t('ai.infraDetail.label') }}</div>
          <div data-testid="infra-ai-detail">
            <v-btn-toggle
              :model-value="project.infraAiDetail"
              mandatory
              density="compact"
              variant="outlined"
              divided
              color="primary"
              :disabled="!canManage || project.noAi"
              @update:model-value="(v: 'full' | 'summary') => v !== project.infraAiDetail && patch({ infraAiDetail: v })"
            >
              <v-btn value="full" size="small">{{ t('ai.infraDetail.full') }}</v-btn>
              <v-btn value="summary" size="small" data-testid="infra-ai-summary">{{ t('ai.infraDetail.summary') }}</v-btn>
            </v-btn-toggle>
            <p class="text-caption text-medium-emphasis mt-2 mb-0">{{ t('ai.infraDetail.help') }}</p>
          </div>

          <div class="text-body-2 font-weight-medium">{{ t('ai.budget') }}</div>
          <div class="d-flex flex-wrap ga-3 align-start">
            <v-text-field
              v-model="budget"
              :label="t('ai.budget')"
              :hint="t('ai.budgetHint')"
              persistent-hint
              type="number"
              min="0"
              step="0.01"
              prefix="$"
              :disabled="!canManage"
              class="ai-budget-field"
              data-testid="budget-input"
              @keyup.enter="saveBudget"
            />
            <v-btn v-if="canManage" color="primary" class="mt-1" data-testid="save-budget" @click="saveBudget">{{ t('ai.saveBudget') }}</v-btn>
          </div>

          <div class="text-body-2 font-weight-medium">{{ t('ai.deepModel.label') }}</div>
          <div class="d-flex flex-wrap ga-3 align-start" data-testid="deep-model">
            <v-text-field
              v-model="deepModel"
              :label="t('ai.deepModel.label')"
              :hint="t('ai.deepModel.hint')"
              :placeholder="t('ai.deepModel.placeholder')"
              persistent-hint
              :disabled="!canManage"
              class="ai-model-field"
              data-testid="deep-model-input"
              @keyup.enter="saveDeepModel"
            />
            <v-btn v-if="canManage" color="primary" class="mt-1" data-testid="save-deep-model" @click="saveDeepModel">{{ t('ai.deepModel.save') }}</v-btn>
          </div>
          <v-alert v-if="deepWarning" type="warning" variant="tonal" density="compact" data-testid="deep-model-warning">{{ deepWarning }}</v-alert>

          <div class="text-body-2 font-weight-medium">{{ t('ai.runnerMinutes.label') }}</div>
          <div data-testid="runner-minutes">
            <div class="d-flex flex-wrap ga-3 align-start">
              <v-text-field
                v-model="minutesBudget"
                :label="t('ai.runnerMinutes.label')"
                :hint="t('ai.runnerMinutes.hint')"
                persistent-hint
                type="number"
                min="0"
                step="1"
                :suffix="t('ai.runnerMinutes.unit')"
                :disabled="!canManage"
                class="ai-budget-field"
                data-testid="minutes-input"
                @keyup.enter="saveMinutes"
              />
              <v-btn v-if="canManage" color="primary" class="mt-1" data-testid="save-minutes" @click="saveMinutes">{{ t('ai.saveBudget') }}</v-btn>
            </div>
            <p v-if="minutes" class="text-caption text-medium-emphasis mt-2 mb-0 tabular-nums" data-testid="minutes-used">
              {{ minutes.budget == null ? t('ai.runnerMinutes.usedNoLimit', { n: minutes.used }) : t('ai.runnerMinutes.used', { n: minutes.used, budget: minutes.budget }) }}
            </p>
          </div>
        </div>
      </div>
    </v-card>

    <SettingsChatAgentCard
      v-if="deptAgent"
      mode="project"
      :value="project.chatAgent"
      :ceiling="deptAgent"
      :editable="canTune ?? canManage"
      :saved="agentSaved"
      class="mb-4"
      @save="saveAgent"
    />

    <SettingsStepAgentCard
      v-if="deptSteps"
      mode="project"
      :value="project.stepAgent"
      :ceiling="deptSteps"
      :editable="canTune ?? canManage"
      :saved="stepSaved"
      class="mb-4"
      @save="saveSteps"
    />

    <v-card>
      <div class="card-head">
        <h2>{{ t('ai.usage') }}</h2>
        <span v-if="usage" class="text-body-2 text-medium-emphasis">{{ month(usage.month) }}</span>
      </div>
      <div class="card-body">
        <SkeletonList v-if="!usage && !error" :rows="1" :two-line="false" quiet />
        <div v-if="usage" class="ai-usage" data-testid="ai-usage">
          <div class="d-flex flex-wrap align-baseline ga-2">
            <strong class="text-h5 tabular-nums" data-testid="ai-spend">{{ money(usage.costUsd) }}</strong>
            <span class="text-body-2 text-medium-emphasis">
              {{ usage.budgetUsd == null ? t('status.kpi.noBudget') : t('status.kpi.ofBudget', { budget: money(usage.budgetUsd) }) }}
            </span>
            <v-spacer />
            <span class="text-body-2 text-medium-emphasis">{{ t('ai.calls') }}: <span class="tabular-nums" data-testid="ai-calls">{{ usage.calls }}</span></span>
          </div>
          <v-progress-linear
            v-if="usage.budgetUsd != null"
            :model-value="percent"
            :color="barColor"
            bg-color="neutral-soft"
            bg-opacity="1"
            height="10"
            rounded
            class="mt-3"
            :aria-label="t('ai.usage')"
            data-testid="ai-bar"
            :data-color="barColor"
          />
          <div v-if="usage.budgetUsd != null" class="text-caption text-medium-emphasis mt-1 tabular-nums">{{ Math.round(percent) }}%</div>
          <ul v-if="usage.jobs?.length" class="ai-usage__features" data-testid="ai-usage-jobs">
            <li v-for="j in usage.jobs" :key="j.job" :data-job="j.job">
              <span>{{ t(`ai.job.${j.job}`) }}</span>
              <span class="tabular-nums text-medium-emphasis">{{ t('ai.featureLine', { calls: j.calls, cost: money(j.costUsd) }) }}</span>
            </li>
          </ul>
          <ul v-if="usage.features?.length" class="ai-usage__features" data-testid="ai-usage-features">
            <li v-for="f in usage.features" :key="f.feature" :data-feature="f.feature">
              <span>{{ t(`ai.feature.${f.feature}`) }}</span>
              <span class="tabular-nums text-medium-emphasis">{{ t('ai.featureLine', { calls: f.calls, cost: money(f.costUsd) }) }}</span>
            </li>
          </ul>
        </div>
      </div>
    </v-card>
  </div>
</template>

<style scoped>
.ai-usage__features { list-style: none; margin: 12px 0 0; padding: 8px 0 0; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); display: grid; gap: 4px; font-size: .875rem; }
.ai-usage__features li { display: flex; justify-content: space-between; gap: 12px; }
.ai-grid { display: grid; grid-template-columns: 200px minmax(0, 680px); gap: 16px 24px; align-items: start; }
@media (max-width: 767px) { .ai-grid { grid-template-columns: minmax(0, 1fr); gap: 8px; } }
.ai-budget-field { flex: 1 1 200px; max-width: 280px; }
.ai-model-field { flex: 1 1 260px; max-width: 420px; }
</style>
