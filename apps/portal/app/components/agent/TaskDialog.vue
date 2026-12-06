<script setup lang="ts">
import { AGENT_MAX_TIMEOUT_MINUTES, FILE_INPUT_AGENT_PRESETS, MEETING_AGENT_PRESETS, fillGoalTemplate, type Agenda, type AgentPresetView, type AgentTask, type ArtifactFormat, type Attachment, type ProjectDetail, type Repo } from '@yoda/shared'
import { canGrantAgentWrite } from '~/utils/agentTasks'
import { localized } from '~/utils/localized'
import { agentErrorText } from '~/utils/agentTasks'

/**
 * "ให้ runner ช่วย": pick a preset (built-in, the department's, the project's) or write a free-form goal; a preset's
 * form fills its goal template. Then the repos to read (default: the work item's, else the project's), whether
 * commands may run, and the time limit. On a work item, or (from the chat) on a project: `projects` lets the person
 * pick it, `conversationId` posts the card there. The server checks the rest (no-AI, active work item, repos linked
 * to the project, who may start the preset, the project policy). Phase 4: a preset that hands back a file offers its
 * formats; the person may give input files of the project (required for translate and review), and a meeting
 * (required for agenda and minutes; `agendaId` preselects it, from the agenda page). Phase 5: a write preset (Write
 * tests) changes one repository the project lets agent tasks write; when the person is not a DEV or PM of the project
 * the dialog says a DEV or PM must approve the code change first.
 */
const props = defineProps<{
  modelValue: boolean
  workItemId?: string | null
  projectId?: string | null
  taskId?: string | null
  conversationId?: string | null
  /** From the personal chat: the projects to choose from. */
  projects?: { id: string; name: string }[]
  /** From the agenda page: the meeting, preselected (with the agenda preset). */
  agendaId?: string | null
  /** A built-in preset to preselect (the design step's "ให้ runner ออกแบบหน้าจอ": `ui-mockup`). */
  initialPreset?: string | null
}>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean]; created: [task: AgentTask] }>()

const { t, te, locale } = useI18n()
const api = useApi()
const { me } = useMe()
const detail = ref<ProjectDetail | null>(null)
const writeRepoId = ref<string | null>(null)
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
const files = ref<Attachment[]>([])
const meetings = ref<Agenda[]>([])
const format = ref<ArtifactFormat | null>(null)
const inputIds = ref<string[]>([])
const meeting = ref<string | null>(null)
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
const isMeeting = computed(() => !!preset.value && !preset.value.id && (MEETING_AGENT_PRESETS as readonly string[]).includes(preset.value.key))
const needsFiles = computed(() => !!preset.value && !preset.value.id && (FILE_INPUT_AGENT_PRESETS as readonly string[]).includes(preset.value.key))
/** A UI mockup hands back all its formats (screenshots, zip, note, video): no format to choose. */
const isMockup = computed(() => !!preset.value && !preset.value.id && preset.value.key === 'ui-mockup')
const formatItems = computed(() => (isMockup.value ? [] : (preset.value?.formats ?? [])).map(f => ({ value: f, title: t(`agentTasks.format.${f}`) })))
const fileItems = computed(() => files.value.filter(f => !f.noAi).map(f => ({ value: f.id, title: f.fileName })))
const meetingItems = computed(() => meetings.value.map(a => ({ value: a.id, title: `${a.title} · ${new Date(a.meetingAt).toLocaleDateString(locale.value === 'th' ? 'th-TH' : 'en-GB')}` })))
const inputsOk = computed(() => (!needsFiles.value || inputIds.value.length > 0) && (!isMeeting.value || !!meeting.value))
watch(preset, (p) => {
  format.value = p?.formats[0] ?? null
})
// Repo write (phase 5): one repository the project lets agent tasks write; a DEV or PM grants it by starting the task.
const writes = computed(() => !!preset.value?.outputs.includes('merge_request'))
const writableRepos = computed(() => repos.value.filter(r => detail.value?.agentWriteRepoIds.includes(r.id)))
const canGrant = computed(() => canGrantAgentWrite(detail.value, me.value))
const writeOk = computed(() => !writes.value || !!writeRepoId.value)
watch(writableRepos, (rs) => {
  if (!rs.some(r => r.id === writeRepoId.value)) writeRepoId.value = rs.length === 1 ? rs[0]!.id : null
})
const fieldsOk = computed(() => (preset.value?.fields ?? []).every(f => !f.required || (fieldValues.value[f.key] ?? '').trim()))

async function prepare() {
  error.value = ''
  tried.value = false
  goal.value = ''
  repoIds.value = []
  inputIds.value = []
  meeting.value = props.agendaId ?? null
  web.value = true
  fieldValues.value = {}
  writeRepoId.value = null
  if (!project.value) {
    presets.value = []
    repos.value = []
    files.value = []
    detail.value = null
    return
  }
  try {
    const [ps, rs, fs, ms, pd] = await Promise.all([
      api<AgentPresetView[]>(`/agent-presets?projectId=${project.value}`),
      api<Repo[]>(`/projects/${project.value}/repos`).catch(() => [] as Repo[]),
      api<Attachment[]>(`/projects/${project.value}/attachments`).catch(() => [] as Attachment[]),
      api<Agenda[]>('/agendas?upcoming=false').catch(() => [] as Agenda[]),
      api<ProjectDetail>(`/projects/${project.value}`).catch(() => null),
    ])
    detail.value = pd
    presets.value = ps
    repos.value = rs
    files.value = fs
    meetings.value = ms.slice(0, 30)
    const first = props.initialPreset && ps.some(p => p.key === props.initialPreset && !p.id) ? props.initialPreset : props.agendaId && ps.some(p => p.key === 'agenda' && !p.id) ? 'agenda' : 'explore'
    presetKey.value = ps.some(p => p.key === first && !p.id) ? first : (ps[0] ? choiceOf(ps[0]) : 'custom')
    const p = ps.find(x => choiceOf(x) === presetKey.value)
    if (p) {
      exec.value = p.exec
      web.value = p.web
      timeout.value = p.timeoutMinutes
      format.value = p.formats[0] ?? null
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
  if (!goalOk.value || !fieldsOk.value || !inputsOk.value || !writeOk.value || !project.value) return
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
        ...(format.value ? { artifactFormat: format.value } : {}),
        ...(inputIds.value.length ? { attachmentIds: inputIds.value } : {}),
        ...(meeting.value && (isMeeting.value || props.agendaId) ? { agendaId: meeting.value } : {}),
        ...(writes.value && writeRepoId.value ? { writeRepoId: writeRepoId.value } : {}),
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
    <v-alert v-if="isMockup" type="info" variant="tonal" density="compact" class="mb-3" data-testid="agent-mockup-note">{{ t('agentTasks.mockup.dialogNote') }}</v-alert>
    <v-select
      v-if="formatItems.length"
      v-model="format"
      :items="formatItems"
      :label="t('agentTasks.dialog.format')"
      :hint="t('agentTasks.dialog.formatHint')"
      persistent-hint
      class="mb-3"
      data-testid="agent-format"
    />
    <v-select
      v-if="isMeeting || agendaId"
      v-model="meeting"
      :items="meetingItems"
      :label="t('agentTasks.dialog.meeting') + (isMeeting ? ' *' : '')"
      :clearable="!isMeeting"
      :no-data-text="t('agentTasks.dialog.noMeetings')"
      class="mb-3"
      :error-messages="tried && isMeeting && !meeting ? [t('agentTasks.dialog.meetingMissing')] : []"
      data-testid="agent-meeting"
    />
    <v-select
      v-if="fileItems.length || needsFiles"
      v-model="inputIds"
      :items="fileItems"
      multiple
      chips
      closable-chips
      :label="t('agentTasks.dialog.inputs') + (needsFiles ? ' *' : '')"
      :hint="t('agentTasks.dialog.inputsHint')"
      persistent-hint
      :no-data-text="t('agentTasks.dialog.noFiles')"
      class="mb-3"
      :error-messages="tried && needsFiles && !inputIds.length ? [t('agentTasks.dialog.inputsMissing')] : []"
      data-testid="agent-inputs"
    />
    <template v-if="writes">
      <v-select
        v-if="writableRepos.length"
        v-model="writeRepoId"
        :items="writableRepos"
        item-title="pathWithNamespace"
        item-value="id"
        :label="t('agentTasks.dialog.writeRepo') + ' *'"
        :hint="t('agentTasks.dialog.writeRepoHint')"
        persistent-hint
        class="mb-3"
        :error-messages="tried && !writeRepoId ? [t('agentTasks.dialog.writeRepoMissing')] : []"
        data-testid="agent-write-repo"
      />
      <v-alert v-else type="warning" variant="tonal" density="compact" class="mb-3" data-testid="agent-no-write-repo">{{ t('agentTasks.dialog.noWriteRepo') }}</v-alert>
      <v-alert v-if="!canGrant && workItemId" type="info" variant="tonal" density="compact" class="mb-3" data-testid="agent-needs-approval">{{ t('agentTasks.dialog.needsApproval') }}</v-alert>
      <v-alert v-else-if="!canGrant" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="agent-needs-work-item">{{ t('agentTasks.reason.approval_needs_work_item') }}</v-alert>
    </template>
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
      <v-icon :icon="writes ? 'mdi-source-merge' : 'mdi-shield-lock-outline'" size="16" aria-hidden="true" />{{ writes ? t('agentTasks.dialog.writeNote') : t('agentTasks.dialog.readOnly') }}
    </p>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" :disabled="!presets.length || !project || (writes && (!writableRepos.length || (!canGrant && !workItemId)))" data-testid="agent-submit" @click="submit">{{ t('agentTasks.dialog.submit') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.agent-timeout { max-width: 220px; }
</style>
