<script setup lang="ts">
import { AGENT_MAX_TIMEOUT_MINUTES, type AgentPresetKey, type AgentPresetView, type AgentTask, type Repo } from '@yoda/shared'
import { localized } from '~/utils/localized'
import { agentErrorText } from '~/utils/agentTasks'

/**
 * "ให้ runner ช่วย" (agent tasks, phase 1): pick a preset or write a free-form goal, the repos to read (default: the
 * work item's, else the project's), whether commands may run, and the time limit. Read-only; the server checks
 * the rest (no-AI, active work item, repos linked to the project).
 */
const props = defineProps<{ modelValue: boolean; workItemId: string; projectId: string; taskId?: string | null }>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean]; created: [task: AgentTask] }>()

const { t, te, locale } = useI18n()
const api = useApi()
const presets = ref<AgentPresetView[]>([])
const repos = ref<Repo[]>([])
const presetKey = ref<AgentPresetKey>('explore')
const goal = ref('')
const repoIds = ref<string[]>([])
const exec = ref(false)
const web = ref(true)
const timeout = ref(20)
const busy = ref(false)
const tried = ref(false)
const error = ref('')

const preset = computed(() => presets.value.find(p => p.key === presetKey.value) ?? null)
const presetItems = computed(() => presets.value.map(p => ({ value: p.key, title: localized(p.title, locale.value), subtitle: localized(p.description, locale.value) })))
const TIMEOUTS = [10, 20, 30, 45, 60, 90, AGENT_MAX_TIMEOUT_MINUTES]
const timeoutItems = computed(() => [...new Set([...TIMEOUTS, timeout.value])].sort((a, b) => a - b).map(n => ({ value: n, title: t('agentTasks.dialog.minutes', { n }) })))
const goalOk = computed(() => goal.value.trim().length >= 3)
const dirty = computed(() => goal.value.trim().length > 0)

// A preset brings its own defaults (commands, time limit); the person may still change them.
watch(preset, (p) => {
  if (!p) return
  exec.value = p.exec
  timeout.value = p.timeoutMinutes
})

async function prepare() {
  error.value = ''
  tried.value = false
  goal.value = ''
  repoIds.value = []
  web.value = true
  try {
    const [ps, rs] = await Promise.all([
      presets.value.length ? Promise.resolve(presets.value) : api<AgentPresetView[]>('/agent-presets'),
      api<Repo[]>(`/projects/${props.projectId}/repos`).catch(() => [] as Repo[]),
    ])
    presets.value = ps
    repos.value = rs
    presetKey.value = ps.some(p => p.key === 'explore') ? 'explore' : (ps[0]?.key ?? 'custom')
    const p = ps.find(x => x.key === presetKey.value)
    if (p) {
      exec.value = p.exec
      timeout.value = p.timeoutMinutes
    }
  } catch (e) {
    error.value = t(errorKey(e))
  }
}
watch(() => props.modelValue, (open) => {
  if (open) void prepare()
}, { immediate: true })

async function submit() {
  tried.value = true
  if (!goalOk.value) return
  busy.value = true
  error.value = ''
  try {
    const created = await api<AgentTask>(`/work-items/${props.workItemId}/agent-tasks`, {
      method: 'POST',
      body: {
        presetKey: presetKey.value,
        goal: goal.value.trim(),
        ...(props.taskId ? { taskId: props.taskId } : {}),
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
    <v-checkbox v-model="exec" :label="t('agentTasks.dialog.exec')" hide-details class="mb-2" data-testid="agent-exec" />
    <v-checkbox v-model="web" :label="t('agentTasks.dialog.web')" hide-details class="mb-2" data-testid="agent-web" />
    <p class="text-caption text-medium-emphasis d-flex ga-1 mb-0">
      <v-icon icon="mdi-shield-lock-outline" size="16" aria-hidden="true" />{{ t('agentTasks.dialog.readOnly') }}
    </p>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" :disabled="!presets.length" data-testid="agent-submit" @click="submit">{{ t('agentTasks.dialog.submit') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.agent-timeout { max-width: 220px; }
</style>
