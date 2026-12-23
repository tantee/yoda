<script setup lang="ts">
import type { Person, Priority, ProjectMember, RequestFiled, WorkflowSuggestion, WorkflowTemplateSummary } from '@yoda/shared'
import { errorParams } from '~/utils/errors'
import { localized } from '~/utils/localized'

const props = defineProps<{
  modelValue: boolean
  projectId: string
  /** Fallback list; the dialog loads the workflows this project offers when it opens. */
  templates: WorkflowTemplateSummary[]
  members: ProjectMember[]
  defaultOwnerId?: string
  ownerRequired?: boolean
  /** Request triage (1.90.0, D2): a member who is not the PM files a request into the project's inbox instead. */
  asRequest?: boolean
  /** A PM or admin of a project with triage on: a request too, unless they choose to start the work now (1.117.2). */
  mayStart?: boolean
}>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; created: [string]; filed: [RequestFiled] }>()

const { t, locale } = useI18n()
const api = useApi()
const PRIORITIES: Priority[] = ['low', 'normal', 'high', 'urgent']

const title = ref('')
const description = ref('')
const templateKey = ref<string | null>(null)
const priority = ref<Priority>('normal')
const ownerId = ref<string | null>(null)
const requesterId = ref<string | null>(null)
const people = ref<Person[]>([])
const offered = ref<WorkflowTemplateSummary[] | null>(null)
/** "Start work now": the PM skips triage on purpose. */
const startNow = ref(false)
const request = computed(() => props.asRequest || (!!props.mayStart && !startNow.value))
const error = ref('')
const busy = ref(false)
const tried = ref(false)
const dirty = computed(() => !!title.value.trim() || !!description.value.trim())

/** The AI's suggestion for what is typed (D14): preselected until the person picks a workflow themselves. */
const suggestion = ref<WorkflowSuggestion | null>(null)
const suggesting = ref(false)
const picked = ref(false)
let suggestSeq = 0
let suggestTimer: ReturnType<typeof setTimeout> | undefined

const workflows = computed(() => offered.value ?? props.templates)
const nameOf = (key: string) => {
  const x = workflows.value.find(w => w.key === key)
  return x ? localized(x.name, locale.value) : key
}
const templateItems = computed(() => workflows.value.map(x => ({
  title: localized(x.name, locale.value),
  value: x.key,
  subtitle: x.description ? localized(x.description, locale.value) : x.steps.map(st => localized(st.name, locale.value)).join(' · '),
})))
const selected = computed(() => workflows.value.find(w => w.key === templateKey.value) ?? null)
const peopleItems = computed(() => people.value.map(p => ({ title: p.displayName, subtitle: p.username, value: p.id })))
const canSubmit = computed(() => !!title.value.trim() && !!templateKey.value && (request.value || !props.ownerRequired || !!ownerId.value))
const confidenceColor = (c: string) => (c === 'high' ? 'success' : c === 'medium' ? 'warning' : 'default')

watch(() => props.modelValue, (open) => {
  if (!open) {
    clearTimeout(suggestTimer)
    return
  }
  title.value = ''
  startNow.value = false
  description.value = ''
  templateKey.value = props.templates[0]?.key ?? null
  priority.value = 'normal'
  ownerId.value = props.defaultOwnerId ?? null
  requesterId.value = null
  error.value = ''
  tried.value = false
  suggestion.value = null
  picked.value = false
  offered.value = null
  api<WorkflowTemplateSummary[]>(`/projects/${props.projectId}/workflow-templates`)
    .then((list) => {
      offered.value = list
      if (!picked.value && !list.some(w => w.key === templateKey.value)) templateKey.value = list[0]?.key ?? null
    })
    .catch(() => { offered.value = null })
  if (!people.value.length) {
    api<Person[]>('/people').then((list) => { people.value = list }).catch(() => { people.value = [] })
  }
})

watch([title, description], () => {
  clearTimeout(suggestTimer)
  if (!props.modelValue || title.value.trim().length < 4) return
  suggestTimer = setTimeout(suggest, 900)
})

async function suggest() {
  const seq = ++suggestSeq
  suggesting.value = true
  try {
    const s = await api<WorkflowSuggestion>(`/projects/${props.projectId}/workflow-suggestion`, {
      method: 'POST',
      body: { title: title.value.trim(), description: description.value },
    })
    if (seq !== suggestSeq) return
    suggestion.value = s
    if (!picked.value) templateKey.value = s.key
  } catch {
    // No suggestion: the person picks from the list.
  } finally {
    if (seq === suggestSeq) suggesting.value = false
  }
}

function pick(key: string | null) {
  templateKey.value = key
  picked.value = true
}

async function submit() {
  tried.value = true
  if (!canSubmit.value) return
  error.value = ''
  busy.value = true
  try {
    const body: Record<string, unknown> = {
      title: title.value.trim(),
      description: description.value,
      templateKey: templateKey.value,
      priority: priority.value,
    }
    if (request.value) {
      const filed = await api<RequestFiled>(`/projects/${props.projectId}/requests`, {
        method: 'POST',
        body: { title: body.title, summary: body.description, templateKey: body.templateKey, priority: body.priority, ...(requesterId.value ? { requesterId: requesterId.value } : {}) },
      })
      emit('update:modelValue', false)
      emit('filed', filed)
      return
    }
    if (ownerId.value) body.ownerId = ownerId.value
    if (requesterId.value) body.requesterId = requesterId.value
    if (suggestion.value?.suggestionId) body.suggestionId = suggestion.value.suggestionId
    const created = await api<{ id: string }>(`/projects/${props.projectId}/work-items`, { method: 'POST', body })
    emit('update:modelValue', false)
    emit('created', created.id)
  } catch (e) {
    error.value = t(errorKey(e), errorParams(e, t))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog
    :model-value="modelValue"
    :title="request ? t('inbox.newRequest') : t('workItems.new')"
    :busy="busy"
    :dirty="dirty"
    scrollable
    data-testid="create-dialog"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="wi-form">
      <v-alert v-if="error" type="error" variant="tonal" density="compact" data-testid="create-error">{{ error }}</v-alert>
      <v-alert v-if="request" type="info" variant="tonal" density="compact" icon="mdi-inbox-arrow-down-outline" data-testid="create-as-request">{{ t('inbox.createAsRequest') }}</v-alert>
      <v-switch v-if="mayStart" v-model="startNow" :label="t('inbox.startNow')" :hint="t('inbox.startNowHelp')" persistent-hint color="primary" density="compact" inset data-testid="wi-start-now" />
      <v-text-field
        v-model="title"
        :label="t('workItems.titleRequired')"
        maxlength="200"
        autofocus
        :error-messages="tried && !title.trim() ? [t('workItems.titleMissing')] : []"
        data-testid="wi-title"
      />
      <v-textarea v-model="description" :label="t('workItems.description')" rows="3" auto-grow data-testid="wi-description" />
      <div class="wi-workflow">
        <v-select
          :model-value="templateKey"
          :items="templateItems"
          :label="t('workflow.label')"
          item-props
          data-testid="wi-template"
          @update:model-value="pick"
        >
          <template #append-inner>
            <v-progress-circular v-if="suggesting" indeterminate size="16" width="2" :aria-label="t('workflow.thinking')" />
          </template>
        </v-select>
        <v-sheet v-if="suggestion" class="wi-suggestion" rounded="lg" border data-testid="wi-suggestion">
          <div class="d-flex align-center flex-wrap ga-2">
            <v-icon size="18" color="primary" :icon="suggestion.source === 'ai' ? 'mdi-creation-outline' : 'mdi-cog-outline'" />
            <span class="text-body-2 font-weight-medium">{{ suggestion.source === 'ai' ? t('workflow.suggested') : t('workflow.default') }}: {{ nameOf(suggestion.key) }}</span>
            <v-chip v-if="suggestion.source === 'ai'" size="x-small" :color="confidenceColor(suggestion.confidence)" variant="tonal" data-testid="wi-suggestion-confidence">
              {{ t(`workflow.confidence.${suggestion.confidence}`) }}
            </v-chip>
            <v-spacer />
            <v-btn v-if="templateKey !== suggestion.key" size="small" variant="text" color="primary" data-testid="wi-use-suggestion" @click="pick(suggestion.key)">
              {{ t('workflow.useSuggestion') }}
            </v-btn>
          </div>
          <div class="text-body-2 text-medium-emphasis mt-1">{{ localized(suggestion.reason, locale) }}</div>
          <div v-if="suggestion.requiredTags.length" class="text-caption mt-1" data-testid="wi-required-tags">
            <v-icon size="14" icon="mdi-shield-check-outline" />
            {{ t('workflow.needs', { tags: suggestion.requiredTags.map(x => t(`policyTag.${x}`)).join(', ') }) }}
          </div>
          <div v-if="suggestion.alternatives.length" class="d-flex align-center flex-wrap ga-1 mt-1">
            <span class="text-caption text-medium-emphasis">{{ t('workflow.alternatives') }}:</span>
            <v-chip v-for="alt in suggestion.alternatives" :key="alt" size="x-small" variant="outlined" @click="pick(alt)">{{ nameOf(alt) }}</v-chip>
          </div>
        </v-sheet>
        <div v-else-if="selected" class="text-caption text-medium-emphasis">{{ selected.steps.map(st => localized(st.name, locale)).join(' · ') }}</div>
      </div>
      <div class="wi-pair" :class="{ 'wi-pair--one': request }">
        <v-select
          v-model="priority"
          :items="PRIORITIES.map(p => ({ title: t(`priority.${p}`), value: p }))"
          :label="t('workItems.priority')"
          data-testid="wi-priority"
        />
        <v-select
          v-if="!request"
          v-model="ownerId"
          :items="members"
          item-title="displayName"
          item-value="personId"
          :label="ownerRequired ? t('workItems.ownerRequired') : t('workItems.owner')"
          :clearable="!ownerRequired"
          :error-messages="tried && ownerRequired && !ownerId ? [t('workItems.ownerMissing')] : []"
          data-testid="wi-owner"
        />
      </div>
      <v-autocomplete
        v-model="requesterId"
        :items="peopleItems"
        :label="t('workItems.requester')"
        :hint="t('workItems.requesterHint')"
        persistent-hint
        clearable
        data-testid="wi-requester"
      />
    </div>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" data-testid="wi-submit" @click="submit">{{ request ? t('inbox.file') : t('workItems.create') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.wi-form { display: flex; flex-direction: column; gap: 16px; }
.wi-workflow { display: flex; flex-direction: column; gap: 8px; }
.wi-suggestion { padding: 10px 12px; background: rgb(var(--v-theme-primary-soft)); overflow-wrap: anywhere; }
.wi-pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
@media (max-width: 599px) { .wi-pair { grid-template-columns: minmax(0, 1fr); } }
.wi-pair--one { grid-template-columns: minmax(0, 1fr); }
</style>
