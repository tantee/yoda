<script setup lang="ts">
import { AGENT_MAX_TIMEOUT_MINUTES, fillGoalTemplate, type AgentPresetView, type AgentTask, type Repo } from '@yoda/shared'
import { localized } from '~/utils/localized'
import { agentErrorText } from '~/utils/agentTasks'

/**
 * "ให้ runner ช่วย": pick a preset (built-in, the department's, the project's) or write a free-form goal; a preset's
 * form fills its goal template. Then the repos to read (default: the work item's, else the project's), whether
 * commands may run, and the time limit. On a work item, or (from the chat) on a project: `projects` lets the person
 * pick it, `conversationId` posts the card there. The server checks the rest (no-AI, active work item, repos linked
 * to the project, who may start the preset, the project policy).
 */
const props = defineProps<{
  modelValue: boolean
  workItemId?: string | null
  projectId?: string | null
  taskId?: string | null
  conversationId?: string | null
  /** From the personal chat: the projects to choose from. */
  projects?: { id: string; name: string }[]
}>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean]; created: [task: AgentTask] }>()

const { t, te, locale } = useI18n()
const api = useApi()
const presets = ref<AgentPresetView[]>([])
const repos = ref<Repo[]>([])
/** A built-in preset by its key, a department or project preset by its id. */
const presetKey = ref('explore')
const goal = ref('')
const fieldValues = ref<Record<string, string>>({})
const chosenProject = ref<string | null>(null)
const project = computed(() => props.projectId ?? chosenProject.value)
const repoIds = ref<string[]>([])
const exec = ref(false)
const web = ref(true)
const timeout = ref(20)
const busy = ref(false)
const tried = ref(false)
const error = ref('')

const choiceOf = (p: AgentPresetView) => p.id ?? p.key
const preset = computed(() => presets.value.find(p => choiceOf(p) === presetKey.value) ?? null)
const presetItems = computed(() =>
  presets.value.map(p => ({
    value: choiceOf(p),
    title: localized(p.title, locale.value),
    subtitle: [p.scope !== 'built-in' ? t(`agentTasks.dialog.scope.${p.scope}`) : '', localized(p.description, locale.value)].filter(Boolean).join(' · '),
  })),
)
// A preset's form answers fill its goal template (the person may still edit the goal).
watch(fieldValues, (v) => {
  if (preset.value?.goalTemplate) goal.value = fillGoalTemplate(preset.value.goalTemplate, v)
}, { deep: true })
const TIMEOUTS = [10, 20, 30, 45, 60, 90, AGENT_MAX_TIMEOUT_MINUTES]
const timeoutItems = computed(() => [...new Set([...TIMEOUTS, timeout.value])].sort((a, b) => a - b).map(n => ({ value: n, title: t('agentTasks.dialog.minutes', { n }) })))
const goalOk = computed(() => goal.value.trim().length >= 3)
const dirty = computed(() => goal.value.trim().length > 0)

// A preset brings its own defaults (commands, time limit); the person may still change them.
watch(preset, (p) => {
  if (!p) return
  exec.value = p.exec
  web.value = p.web
  timeout.value = p.timeoutMinutes
  fieldValues.value = Object.fromEntries(p.fields.map(f => [f.key, '']))
})
const fieldsOk = computed(() => (preset.value?.fields ?? []).every(f => !f.required || (fieldValues.value[f.key] ?? '').trim()))

async function prepare() {
  error.value = ''
  tried.value = false
  goal.value = ''
  repoIds.value = []
  web.value = true
  fieldValues.value = {}
  if (!project.value) {
    presets.value = []
    repos.value = []
    return
  }
  try {
    const [ps, rs] = await Promise.all([
      api<AgentPresetView[]>(`/agent-presets?projectId=${project.value}`),
      api<Repo[]>(`/projects/${project.value}/repos`).catch(() => [] as Repo[]),
    ])
    presets.value = ps
    repos.value = rs
    presetKey.value = ps.some(p => p.key === 'explore' && !p.id) ? 'explore' : (ps[0] ? choiceOf(ps[0]) : 'custom')
    const p = ps.find(x => choiceOf(x) === presetKey.value)
    if (p) {
      exec.value = p.exec
      web.value = p.web
      timeout.value = p.timeoutMinutes
    }
  } catch (e) {
    error.value = t(errorKey(e))
  }
}
watch(() => props.modelValue, (open) => {
  if (!open) return
  chosenProject.value = props.projects?.length === 1 ? props.projects[0]!.id : null
  void prepare()
}, { immediate: true })
watch(chosenProject, () => {
  if (props.modelValue) void prepare()
})

async function submit() {
  tried.value = true
  if (!goalOk.value || !fieldsOk.value || !project.value) return
  busy.value = true
  error.value = ''
  const p = preset.value
  try {
    const url = props.workItemId ? `/work-items/${props.workItemId}/agent-tasks` : `/projects/${project.value}/agent-tasks`
    const created = await api<AgentTask>(url, {
      method: 'POST',
      body: {
        ...(p?.id ? { presetId: p.id } : { presetKey: presetKey.value }),
        goal: goal.value.trim(),
        ...(props.taskId && props.workItemId ? { taskId: props.taskId } : {}),
        ...(!props.workItemId && props.conversationId ? { conversationId: props.conversationId } : {}),
        ...(repoIds.value.length ? { repoIds: repoIds.value } : {}),
        exec: exec.value,
        web: web.value,
        timeoutMinutes: timeout.value,
      },
    })
    emit('created', created)
    emit('update:modelValue', false)
  } catch (e) {
    error.value = agentErrorText(e, t, te)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog
    :model-value="modelValue"
    size="form"
    :title="t('agentTasks.dialog.title')"
    :busy="busy"
    :dirty="dirty"
    scrollable
    data-testid="agent-dialog"
    @update:model-value="v => emit('update:modelValue', v)"
  >
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="agent-dialog-error">{{ error }}</v-alert>
    <v-select
      v-if="projects && !projectId"
      v-model="chosenProject"
      :items="projects"
      item-title="name"
      item-value="id"
      :label="t('agentTasks.dialog.project')"
      class="mb-3"
      data-testid="agent-project"
    />
    <v-select
      v-model="presetKey"
      :items="presetItems"
      :label="t('agentTasks.dialog.preset')"
      :hint="preset ? localized(preset.description, locale) : ''"
      persistent-hint
      class="mb-3"
      data-testid="agent-preset"
    >
      <template #item="{ props: itemProps, item }">
        <v-list-item v-bind="itemProps" :subtitle="item.raw.subtitle" lines="two" />
      </template>
    </v-select>
    <template v-if="preset?.fields.length">
      <div v-for="f in preset.fields" :key="f.key">
        <v-textarea
          v-if="f.multiline"
          v-model="fieldValues[f.key]"
          :label="localized(f.label, locale) + (f.required ? ' *' : '')"
          rows="3"
          auto-grow
          maxlength="2000"
          class="mb-2"
          :error-messages="tried && f.required && !(fieldValues[f.key] ?? '').trim() ? [t('agentTasks.dialog.fieldMissing')] : []"
          :data-testid="`agent-field-${f.key}`"
        />
        <v-text-field
          v-else
          v-model="fieldValues[f.key]"
          :label="localized(f.label, locale) + (f.required ? ' *' : '')"
          maxlength="2000"
          class="mb-2"
          :error-messages="tried && f.required && !(fieldValues[f.key] ?? '').trim() ? [t('agentTasks.dialog.fieldMissing')] : []"
          :data-testid="`agent-field-${f.key}`"
        />
      </div>
    </template>
    <v-textarea
      v-model="goal"
      :label="t('agentTasks.dialog.goal')"
      :hint="t('agentTasks.dialog.goalHint')"
      persistent-hint
      rows="4"
      auto-grow
      maxlength="4000"
      autofocus
      class="mb-3"
      :error-messages="tried && !goalOk ? [t('agentTasks.dialog.goalMissing')] : []"
      data-testid="agent-goal"
    />
    <v-select
      v-if="repos.length"
      v-model="repoIds"
      :items="repos"
      item-title="pathWithNamespace"
      item-value="id"
      multiple
      chips
      closable-chips
      :label="t('agentTasks.dialog.repos')"
      :hint="t('agentTasks.dialog.reposHint')"
      persistent-hint
      class="mb-3"
      data-testid="agent-repos"
    />
    <p v-else class="text-body-2 text-medium-emphasis mb-3" data-testid="agent-no-repos">{{ t('agentTasks.dialog.noRepos') }}</p>
    <v-select v-model="timeout" :items="timeoutItems" :label="t('agentTasks.dialog.timeout')" class="agent-timeout mb-1" data-testid="agent-timeout" />
    <v-checkbox v-model="exec" :disabled="!!preset && !preset.exec" :label="t('agentTasks.dialog.exec')" hide-details class="mb-2" data-testid="agent-exec" />
    <v-checkbox v-model="web" :disabled="!!preset && !preset.web" :label="t('agentTasks.dialog.web')" hide-details class="mb-2" data-testid="agent-web" />
    <p v-if="preset && !preset.repos" class="text-caption text-medium-emphasis mb-1">
      <v-icon icon="mdi-creation-outline" size="14" aria-hidden="true" /> {{ t('agentTasks.dialog.noCode') }}
    </p>
    <p class="text-caption text-medium-emphasis d-flex ga-1 mb-0">
      <v-icon icon="mdi-shield-lock-outline" size="16" aria-hidden="true" />{{ t('agentTasks.dialog.readOnly') }}
    </p>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" :disabled="!presets.length || !project" data-testid="agent-submit" @click="submit">{{ t('agentTasks.dialog.submit') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.agent-timeout { max-width: 220px; }
</style>
