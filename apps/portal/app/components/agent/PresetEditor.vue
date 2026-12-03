<script setup lang="ts">
import { AGENT_MAX_COST_USD, AGENT_MAX_TIMEOUT_MINUTES, AGENT_MIN_TIMEOUT_MINUTES, AgentPresetStarter, ArtifactFormat, type AgentPresetField, type AgentPresetView, type FileTemplateList } from '@yoda/shared'
import { localized } from '~/utils/localized'
import { agentErrorText } from '~/utils/agentTasks'

/**
 * Agent presets (agent tasks §3, D3) in a simple form: the department's (admins, `projectId` null) or a project's
 * (its PMs). A preset is a goal template with a few boxes, instructions for the agent, what it hands back and what it
 * may do; a preset may hand back a file in the formats it offers (the first is the default). The server refuses a project preset above the project policy (`above_project_policy`).
 */
const props = defineProps<{ projectId?: string | null }>()
const { t, te, locale } = useI18n()
const api = useApi()
const base = computed(() => (props.projectId ? `/projects/${props.projectId}/agent-presets` : '/admin/agent-presets'))
const presets = ref<AgentPresetView[]>([])
const error = ref('')
const loaded = ref(false)

type Form = {
  key: string
  titleTh: string
  titleEn: string
  descriptionTh: string
  descriptionEn: string
  goalTemplate: string
  instructions: string
  fields: AgentPresetField[]
  patch: boolean
  repos: boolean
  exec: boolean
  web: boolean
  timeoutMinutes: number
  maxCostUsd: number
  startableBy: AgentPresetStarter[]
  formats: ArtifactFormat[]
  /** A library template (key) the agent fills; null: none. */
  fileTemplate: string | null
}
const blank = (): Form => ({
  key: '',
  titleTh: '',
  titleEn: '',
  descriptionTh: '',
  descriptionEn: '',
  goalTemplate: '',
  instructions: '',
  fields: [],
  patch: false,
  repos: true,
  exec: false,
  web: true,
  timeoutMinutes: 30,
  maxCostUsd: 2,
  startableBy: ['staff', 'secretary', 'workflow'],
  formats: [],
  fileTemplate: null,
})
const open = ref(false)
const editingId = ref<string | null>(null)
const form = ref<Form>(blank())
const busy = ref(false)
const formError = ref('')
const starters = AgentPresetStarter.options
const formatItems = computed(() => ArtifactFormat.options.map(f => ({ value: f, title: t(`agentTasks.format.${f}`) })))

/** The library templates a preset may name (runner-step-files §3): the department's, and for a project its own too. */
const templates = ref<FileTemplateList['templates']>([])
const templateItems = computed(() => [
  { value: null, title: t('fileTemplates.none') },
  ...templates.value.map(x => ({ value: x.key, title: `${x.name} (${x.key}, ${x.format})` })),
])
async function loadTemplates() {
  try {
    templates.value = (await api<FileTemplateList>(props.projectId ? `/projects/${props.projectId}/file-templates` : '/admin/file-templates')).templates
  } catch {
    templates.value = []
  }
}
/** A template is handed back as the file: its format joins the formats. */
watch(() => form.value.fileTemplate, (key) => {
  const format = templates.value.find(x => x.key === key)?.format
  if (format && !form.value.formats.includes(format)) form.value.formats = [format, ...form.value.formats].slice(0, 5)
})

async function load() {
  void loadTemplates()
  try {
    presets.value = await api<AgentPresetView[]>(base.value)
    error.value = ''
  } catch (e) {
    error.value = agentErrorText(e, t, te)
  } finally {
    loaded.value = true
  }
}

function edit(p: AgentPresetView | null) {
  editingId.value = p?.id ?? null
  formError.value = ''
  form.value = p
    ? {
        key: p.key,
        titleTh: p.title.th,
        titleEn: p.title.en,
        descriptionTh: p.description.th,
        descriptionEn: p.description.en,
        goalTemplate: p.goalTemplate,
        instructions: p.instructions,
        fields: p.fields.map(f => ({ ...f, label: { ...f.label } })),
        patch: p.outputs.includes('patch'),
        repos: p.repos,
        exec: p.exec,
        web: p.web,
        timeoutMinutes: p.timeoutMinutes,
        maxCostUsd: p.maxCostUsd,
        startableBy: [...p.startableBy],
        formats: [...p.formats],
        fileTemplate: p.fileTemplate,
      }
    : blank()
  open.value = true
}

function addField() {
  form.value.fields.push({ key: `field${form.value.fields.length + 1}`, label: { th: '', en: '' }, required: true, multiline: false })
}

async function save() {
  busy.value = true
  formError.value = ''
  const f = form.value
  const body = {
    key: f.key.trim(),
    title: { th: f.titleTh.trim(), en: f.titleEn.trim() || f.titleTh.trim() },
    description: { th: f.descriptionTh.trim(), en: f.descriptionEn.trim() },
    goalTemplate: f.goalTemplate.trim(),
    instructions: f.instructions.trim(),
    fields: f.fields.map(x => ({ ...x, label: { th: x.label.th.trim(), en: x.label.en.trim() || x.label.th.trim() } })),
    outputs: [...(f.patch && f.repos ? ['report', 'patch'] : ['report']), ...(f.formats.length ? ['artifact'] : [])],
    formats: f.formats,
    repos: f.repos,
    exec: f.exec,
    web: f.web,
    timeoutMinutes: Number(f.timeoutMinutes),
    maxCostUsd: Math.round(Number(f.maxCostUsd) * 100) / 100,
    startableBy: f.startableBy,
    fileTemplate: f.fileTemplate,
  }
  try {
    await api(editingId.value ? `${base.value}/${editingId.value}` : base.value, { method: editingId.value ? 'PUT' : 'POST', body })
    open.value = false
    await load()
  } catch (e) {
    formError.value = agentErrorText(e, t, te)
  } finally {
    busy.value = false
  }
}

async function archive(p: AgentPresetView) {
  error.value = ''
  try {
    await api(`${base.value}/${p.id}`, { method: 'DELETE' })
    await load()
  } catch (e) {
    error.value = agentErrorText(e, t, te)
  }
}

onMounted(load)
</script>

<template>
  <v-card data-testid="agent-presets">
    <div class="card-head">
      <h2>{{ projectId ? t('agentPresets.projectTitle') : t('agentPresets.departmentTitle') }}</h2>
      <v-btn variant="outlined" color="primary" size="small" prepend-icon="mdi-plus" data-testid="agent-preset-add" @click="edit(null)">{{ t('agentPresets.add') }}</v-btn>
    </div>
    <div class="card-body">
      <p class="text-body-2 text-medium-emphasis">{{ projectId ? t('agentPresets.projectHelp') : t('agentPresets.departmentHelp') }}</p>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-2">{{ error }}</v-alert>
      <p v-if="loaded && !presets.length" class="text-body-2 text-medium-emphasis mb-0" data-testid="agent-presets-empty">{{ t('agentPresets.empty') }}</p>
      <ul v-else class="preset-list">
        <li v-for="p in presets" :key="p.id!" class="preset-row" data-testid="agent-preset-row">
          <div class="preset-row__main">
            <div class="font-weight-medium">{{ localized(p.title, locale) }} <code class="text-caption">{{ p.key }}</code> <span class="text-caption text-medium-emphasis">v{{ p.version }}</span></div>
            <div class="text-caption text-medium-emphasis">
              {{ [p.repos ? t('agentPresets.reads') : t('agentPresets.noRepos'), p.exec ? t('agentTasks.card.execYes') : t('agentTasks.card.execNo'), p.web ? t('agentTasks.card.webYes') : t('agentTasks.card.webNo'), t('agentTasks.dialog.minutes', { n: p.timeoutMinutes }), `$${p.maxCostUsd.toFixed(2)}`].join(' · ') }}
            </div>
          </div>
          <v-btn variant="text" size="small" @click="edit(p)">{{ t('agentPresets.edit') }}</v-btn>
          <v-btn variant="text" size="small" color="error" @click="archive(p)">{{ t('agentPresets.archive') }}</v-btn>
        </li>
      </ul>
    </div>

    <AppDialog v-model="open" size="form" scrollable :busy="busy" :title="editingId ? t('agentPresets.editTitle') : t('agentPresets.addTitle')" data-testid="agent-preset-dialog">
      <v-alert v-if="formError" type="error" variant="tonal" density="compact" class="mb-3" data-testid="agent-preset-error">{{ formError }}</v-alert>
      <v-text-field v-model="form.key" :label="t('agentPresets.key')" :hint="t('agentPresets.keyHint')" persistent-hint maxlength="40" class="mb-2" data-testid="preset-key" />
      <div class="d-flex flex-wrap ga-2">
        <v-text-field v-model="form.titleTh" :label="t('agentPresets.titleTh')" maxlength="100" class="flex-1-1" data-testid="preset-title-th" />
        <v-text-field v-model="form.titleEn" :label="t('agentPresets.titleEn')" maxlength="100" class="flex-1-1" />
      </div>
      <v-text-field v-model="form.descriptionTh" :label="t('agentPresets.description')" maxlength="500" class="mb-2" />
      <v-textarea v-model="form.goalTemplate" :label="t('agentPresets.goalTemplate')" :hint="t('agentPresets.goalTemplateHint', { example: '{{area}}' })" persistent-hint rows="2" auto-grow maxlength="2000" class="mb-2" />
      <h3 class="text-subtitle-2 mt-2">{{ t('agentPresets.fields') }}</h3>
      <div v-for="(f, i) in form.fields" :key="i" class="d-flex flex-wrap align-center ga-2 mb-1">
        <v-text-field v-model="f.key" :label="t('agentPresets.fieldKey')" density="compact" hide-details class="field-key" />
        <v-text-field v-model="f.label.th" :label="t('agentPresets.fieldLabel')" density="compact" hide-details class="flex-1-1" />
        <v-checkbox v-model="f.required" :label="t('agentPresets.required')" density="compact" hide-details />
        <v-checkbox v-model="f.multiline" :label="t('agentPresets.multiline')" density="compact" hide-details />
        <v-btn icon="mdi-close" variant="text" size="small" :aria-label="t('agentPresets.removeField')" @click="form.fields.splice(i, 1)" />
      </div>
      <v-btn v-if="form.fields.length < 8" variant="text" size="small" prepend-icon="mdi-plus" class="mb-2" @click="addField">{{ t('agentPresets.addField') }}</v-btn>
      <v-textarea v-model="form.instructions" :label="t('agentPresets.instructions')" :hint="t('agentPresets.instructionsHint')" persistent-hint rows="4" auto-grow maxlength="8000" class="mb-2" data-testid="preset-instructions" />
      <h3 class="text-subtitle-2 mt-2">{{ t('agentPresets.permissions') }}</h3>
      <v-checkbox v-model="form.repos" :label="t('agentPresets.repos')" density="compact" hide-details />
      <v-checkbox v-model="form.patch" :disabled="!form.repos" :label="t('agentPresets.patch')" density="compact" hide-details />
      <v-select
        v-model="form.formats"
        :items="formatItems"
        multiple
        chips
        closable-chips
        :label="t('agentPresets.formats')"
        :hint="t('agentPresets.formatsHint')"
        persistent-hint
        class="mt-2 mb-2"
        data-testid="preset-formats"
      />
      <v-select
        v-model="form.fileTemplate"
        :items="templateItems"
        :label="t('fileTemplates.presetLabel')"
        :hint="templates.length ? t('fileTemplates.presetHint') : t('fileTemplates.presetNone')"
        persistent-hint
        class="mb-2"
        data-testid="preset-file-template"
      />
      <v-checkbox v-model="form.exec" :label="t('agentTasks.dialog.exec')" density="compact" hide-details />
      <v-checkbox v-model="form.web" :label="t('agentTasks.dialog.web')" density="compact" hide-details />
      <div class="d-flex flex-wrap ga-2 mt-2">
        <v-text-field v-model.number="form.timeoutMinutes" type="number" :min="AGENT_MIN_TIMEOUT_MINUTES" :max="AGENT_MAX_TIMEOUT_MINUTES" :label="t('agentTasks.dialog.timeout')" density="compact" class="num" />
        <v-text-field v-model.number="form.maxCostUsd" type="number" min="0.1" :max="AGENT_MAX_COST_USD" step="0.5" :label="t('agentPresets.maxCost')" density="compact" class="num" />
      </div>
      <v-select v-model="form.startableBy" :items="starters.map(s => ({ value: s, title: t(`agentPresets.starter.${s}`) }))" multiple chips :label="t('agentPresets.startableBy')" />
      <p class="text-caption text-medium-emphasis mb-0">{{ t('agentPresets.ceiling') }}</p>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="open = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" data-testid="agent-preset-save" @click="save">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>
  </v-card>
</template>

<style scoped>
.preset-list { list-style: none; padding: 0; margin: 0; }
.preset-row { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; padding: 8px 0; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.preset-row:first-child { border-top: 0; }
.preset-row__main { flex: 1 1 240px; min-width: 0; }
.field-key { max-width: 140px; }
.num { max-width: 180px; }
</style>
