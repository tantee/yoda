<script setup lang="ts">
import type { ChatAgentSettings, DepartmentAiSettings, DepartmentAiSettingsPatch, DepartmentCoordinator, ProjectChatAgent, ProjectCoordinator, ProjectStepAgent, StepAgentSettingsInput } from '@yoda/shared'

/**
 * The department AI budget and the fun-mode switch (proposal §5.2: moved here from the AI budget page, which keeps
 * usage and project budgets). Both still live in `department_settings` (§5.5).
 */
const { t } = useI18n()
const api = useApi()
const settings = ref<DepartmentAiSettings | null>(null)
const failure = ref<unknown>(null)
const budget = ref('')
const budgetError = ref('')
const saved = ref(false)
const busy = ref(false)
const funBusy = ref(false)
const funError = ref('')
const funSaved = ref(false)
const { set: setFunMode } = useFunMode()
const minutes = ref('')
const minutesError = ref('')
const minutesSaved = ref(false)
const minutesBusy = ref(false)
const minutesDirty = computed(() => minutes.value !== (settings.value?.runnerMinutesBudget == null ? '' : String(settings.value.runnerMinutesBudget)))
const dirty = computed(() => budget.value !== (settings.value?.aiBudgetUsd == null ? '' : String(settings.value.aiBudgetUsd)))

async function load() {
  try {
    const s = await api<DepartmentAiSettings>('/admin/ai-settings')
    settings.value = s
    budget.value = s.aiBudgetUsd == null ? '' : String(s.aiBudgetUsd)
    minutes.value = s.runnerMinutesBudget == null ? '' : String(s.runnerMinutesBudget)
    failure.value = null
  } catch (e) {
    failure.value = e
  }
}

async function save() {
  budgetError.value = ''
  saved.value = false
  const n = parseBudgetInput(budget.value)
  if (n === undefined) {
    budgetError.value = t('ai.invalidBudget')
    return
  }
  busy.value = true
  try {
    const body: DepartmentAiSettingsPatch = { aiBudgetUsd: n }
    const s = await api<DepartmentAiSettings>('/admin/ai-settings', { method: 'PATCH', body })
    settings.value = s
    budget.value = s.aiBudgetUsd == null ? '' : String(s.aiBudgetUsd)
    saved.value = true
  } catch (e) {
    budgetError.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}

/** The department's monthly runner minutes for agent tasks (D10); empty = no limit. */
async function saveMinutes() {
  minutesError.value = ''
  minutesSaved.value = false
  const raw = minutes.value.trim()
  const n = raw === '' ? null : Number(raw)
  if (n !== null && (!Number.isInteger(n) || n < 0 || n > 45000)) {
    minutesError.value = t('ai.runnerMinutes.invalid')
    return
  }
  minutesBusy.value = true
  try {
    const body: DepartmentAiSettingsPatch = { runnerMinutesBudget: n }
    const s = await api<DepartmentAiSettings>('/admin/ai-settings', { method: 'PATCH', body })
    settings.value = s
    minutes.value = s.runnerMinutesBudget == null ? '' : String(s.runnerMinutesBudget)
    minutesSaved.value = true
  } catch (e) {
    minutesError.value = t(errorKey(e))
  } finally {
    minutesBusy.value = false
  }
}

/** The fun-mode switch saves at once and updates the shell (mark, lines, easter egg) without a reload. */
async function saveFun(on: boolean | null) {
  if (!settings.value || on === null) return
  funBusy.value = true
  funError.value = ''
  funSaved.value = false
  try {
    const body: DepartmentAiSettingsPatch = { funMode: !!on }
    const s = await api<DepartmentAiSettings>('/admin/ai-settings', { method: 'PATCH', body })
    settings.value = { ...settings.value, funMode: s.funMode }
    setFunMode(s.funMode)
    funSaved.value = true
  } catch (e) {
    funError.value = t(errorKey(e))
  } finally {
    funBusy.value = false
  }
}

/** Badges and streaks on each person's own progress page (task views D10): off by default, saved at once. */
const badgesBusy = ref(false)
const badgesError = ref('')
const badgesSaved = ref(false)
async function saveBadges(on: boolean | null) {
  if (!settings.value || on === null) return
  badgesBusy.value = true
  badgesError.value = ''
  badgesSaved.value = false
  try {
    const body: DepartmentAiSettingsPatch = { badges: !!on }
    const s = await api<DepartmentAiSettings>('/admin/ai-settings', { method: 'PATCH', body })
    settings.value = { ...settings.value, badges: s.badges }
    badgesSaved.value = true
  } catch (e) {
    badgesError.value = t(errorKey(e))
  } finally {
    badgesBusy.value = false
  }
}

/** The secretary's working limits per reply (1.41.0). */
const agentBusy = ref(false)
const agentSaved = ref(false)
const agentError = ref('')
async function saveAgent(value: ChatAgentSettings | ProjectChatAgent) {
  agentBusy.value = true
  agentSaved.value = false
  agentError.value = ''
  try {
    const body: DepartmentAiSettingsPatch = { chatAgent: value as ChatAgentSettings }
    const s = await api<DepartmentAiSettings>('/admin/ai-settings', { method: 'PATCH', body })
    if (settings.value) settings.value = { ...settings.value, chatAgent: s.chatAgent }
    agentSaved.value = true
  } catch (e) {
    agentError.value = t(errorKey(e))
  } finally {
    agentBusy.value = false
  }
}

/** Agentic steps (1.63.0): how drafts and briefs are prepared step by step. */
const stepBusy = ref(false)
const stepSaved = ref(false)
const stepError = ref('')
async function saveSteps(value: StepAgentSettingsInput | ProjectStepAgent) {
  stepBusy.value = true
  stepSaved.value = false
  stepError.value = ''
  try {
    const body: DepartmentAiSettingsPatch = { stepAgent: value as StepAgentSettingsInput }
    const s = await api<DepartmentAiSettings>('/admin/ai-settings', { method: 'PATCH', body })
    if (settings.value) settings.value = { ...settings.value, stepAgent: s.stepAgent }
    stepSaved.value = true
  } catch (e) {
    stepError.value = t(errorKey(e))
  } finally {
    stepBusy.value = false
  }
}

/** The phase coordinator's kill switch and default caps per item (admins, audited). */
const coordinator = ref<DepartmentCoordinator | null>(null)
const coordinatorBusy = ref(false)
const coordinatorSaved = ref(false)
const coordinatorError = ref('')
async function loadCoordinator() {
  try {
    coordinator.value = await api<DepartmentCoordinator>('/admin/coordinator')
  } catch (e) {
    coordinatorError.value = t(errorKey(e))
  }
}
async function saveCoordinator(value: DepartmentCoordinator | ProjectCoordinator) {
  coordinatorBusy.value = true
  coordinatorSaved.value = false
  coordinatorError.value = ''
  try {
    coordinator.value = await api<DepartmentCoordinator>('/admin/coordinator', { method: 'PUT', body: value })
    coordinatorSaved.value = true
  } catch (e) {
    coordinatorError.value = t(errorKey(e))
  } finally {
    coordinatorBusy.value = false
  }
}

onMounted(() => {
  load()
  loadCoordinator()
})
</script>

<template>
  <ErrorState v-if="failure && !settings" :error="failure" class="mt-4" @retry="load" />
  <SkeletonList v-else-if="!settings" :rows="2" quiet class="mt-4" />
  <template v-else>
    <v-card class="mt-4" data-testid="budget-card">
      <div class="card-head">
        <h2>{{ t('ai.budgetCard') }}</h2>
        <span class="apply-live text-caption text-medium-emphasis"><v-icon icon="mdi-flash-outline" size="14" aria-hidden="true" />{{ t('settings.apply.live') }}</span>
      </div>
      <div class="card-body">
        <label for="dept-budget" class="setting-label">{{ t('ai.budget') }}</label>
        <div class="d-flex flex-wrap ga-3 align-start">
          <v-text-field
            id="dept-budget"
            v-model="budget"
            :error-messages="budgetError ? [budgetError] : []"
            type="number"
            min="0"
            step="0.01"
            prefix="$"
            hide-details="auto"
            class="dept-budget"
            data-testid="budget-input"
            @keyup.enter="save"
          />
          <v-btn color="primary" class="mt-1" :loading="busy" :disabled="!dirty" data-testid="save-budget" @click="save">{{ t('ai.saveBudget') }}</v-btn>
        </div>
        <p class="setting-meta">{{ t('ai.deptHint') }}</p>
        <p v-if="saved" class="text-caption text-success d-flex align-center ga-1 mt-1 mb-0" data-testid="ai-saved"><v-icon icon="mdi-check" size="14" aria-hidden="true" />{{ t('ai.saved') }}</p>
        <p class="setting-meta"><NuxtLink to="/admin/ai" class="text-primary">{{ t('settings.ai.usageLink') }}</NuxtLink></p>
      </div>
    </v-card>

    <SettingsCoordinatorCard v-if="coordinator" mode="department" :value="coordinator" editable :busy="coordinatorBusy" :saved="coordinatorSaved" :error="coordinatorError" @save="saveCoordinator" />

    <SettingsChatAgentCard mode="department" :value="settings.chatAgent" editable :busy="agentBusy" :saved="agentSaved" :error="agentError" @save="saveAgent" />

    <SettingsStepAgentCard mode="department" :value="settings.stepAgent" editable :busy="stepBusy" :saved="stepSaved" :error="stepError" @save="saveSteps" />

    <v-card class="mt-4" data-testid="runner-minutes-card">
      <div class="card-head">
        <h2>{{ t('ai.runnerMinutes.deptCard') }}</h2>
        <span class="apply-live text-caption text-medium-emphasis"><v-icon icon="mdi-flash-outline" size="14" aria-hidden="true" />{{ t('settings.apply.live') }}</span>
      </div>
      <div class="card-body">
        <label for="dept-minutes" class="setting-label">{{ t('ai.runnerMinutes.label') }}</label>
        <div class="d-flex flex-wrap ga-3 align-start">
          <v-text-field
            id="dept-minutes"
            v-model="minutes"
            :error-messages="minutesError ? [minutesError] : []"
            type="number"
            min="0"
            step="1"
            :suffix="t('ai.runnerMinutes.unit')"
            hide-details="auto"
            class="dept-budget"
            data-testid="dept-minutes-input"
            @keyup.enter="saveMinutes"
          />
          <v-btn color="primary" class="mt-1" :loading="minutesBusy" :disabled="!minutesDirty" data-testid="save-dept-minutes" @click="saveMinutes">{{ t('ai.saveBudget') }}</v-btn>
        </div>
        <p class="setting-meta">{{ t('ai.runnerMinutes.deptHint') }}</p>
        <p class="setting-meta tabular-nums" data-testid="dept-minutes-used">
          {{ settings.runnerMinutesBudget == null ? t('ai.runnerMinutes.usedNoLimit', { n: settings.runnerMinutes }) : t('ai.runnerMinutes.used', { n: settings.runnerMinutes, budget: settings.runnerMinutesBudget }) }}
        </p>
        <p v-if="minutesSaved" class="text-caption text-success d-flex align-center ga-1 mt-1 mb-0"><v-icon icon="mdi-check" size="14" aria-hidden="true" />{{ t('ai.saved') }}</p>
      </div>
    </v-card>

    <v-card class="mt-4" data-testid="fun-card">
      <div class="card-head"><h2>{{ t('ai.funCard') }}</h2></div>
      <div class="card-body">
        <div class="d-flex align-center ga-4">
          <v-switch
            :model-value="settings.funMode"
            :label="t('ai.funMode')"
            :loading="funBusy"
            :disabled="funBusy"
            color="primary"
            inset
            hide-details
            data-testid="fun-switch"
            @update:model-value="saveFun"
          />
          <AppMark :size="32" :fun="settings.funMode" />
        </div>
        <p class="setting-meta">{{ t('ai.funHint') }}</p>
        <p v-if="funSaved" class="text-caption text-success d-flex align-center ga-1 mt-1 mb-0" role="status" data-testid="fun-saved"><v-icon icon="mdi-check" size="14" aria-hidden="true" />{{ settings.funMode ? t('ai.funOn') : t('ai.funOff') }}</p>
        <p v-if="funError" class="text-caption text-error mt-1 mb-0" role="alert" data-testid="fun-error">{{ funError }}</p>
        <v-divider class="my-4" />
        <v-switch
          :model-value="settings.badges"
          :label="t('ai.badges.label')"
          :loading="badgesBusy"
          :disabled="badgesBusy"
          color="primary"
          inset
          hide-details
          data-testid="badges-switch"
          @update:model-value="saveBadges"
        />
        <p class="setting-meta">{{ t('ai.badges.hint') }}</p>
        <p v-if="badgesSaved" class="text-caption text-success d-flex align-center ga-1 mt-1 mb-0" role="status" data-testid="badges-saved"><v-icon icon="mdi-check" size="14" aria-hidden="true" />{{ settings.badges ? t('ai.badges.on') : t('ai.badges.off') }}</p>
        <p v-if="badgesError" class="text-caption text-error mt-1 mb-0" role="alert">{{ badgesError }}</p>
      </div>
    </v-card>
  </template>
</template>

<style scoped>
.dept-budget { flex: 1 1 200px; max-width: 280px; }
.apply-live { display: inline-flex; align-items: center; gap: 4px; }
</style>
