<script setup lang="ts">
import { BUILTIN_REQUEST_TYPES, type ProjectDetail, type ProjectWorkflowSettings, type WorkflowTemplateSummary } from '@yoda/shared'
import { errorParams } from '~/utils/errors'
import { localized } from '~/utils/localized'

/**
 * The project's workflows (workflow library §6.1): which built-in workflows it uses, the default for each request
 * type, and (admins only) whether it is a clinical system, which puts the QC floor on every workflow that changes
 * code. PMs and admins edit; everyone else reads.
 */
const props = defineProps<{ project: ProjectDetail; canManage: boolean }>()
const emit = defineEmits<{ changed: [] }>()
const { t, locale } = useI18n()
const api = useApi()
const { me } = useMe()

const all = ref<WorkflowTemplateSummary[]>([])
const error = ref('')
const saved = ref(false)
const busy = ref(false)
const settings = computed<ProjectWorkflowSettings>(() => props.project.workflowSettings ?? { disabled: [], defaults: {} })
const enabled = computed(() => all.value.filter(w => !settings.value.disabled.includes(w.key)))

onMounted(async () => {
  try {
    all.value = await api<WorkflowTemplateSummary[]>('/workflow-templates')
  } catch (e) {
    error.value = t(errorKey(e))
  }
})

async function patch(body: Record<string, unknown>) {
  error.value = ''
  saved.value = false
  busy.value = true
  try {
    await api(`/projects/${props.project.id}`, { method: 'PATCH', body })
    saved.value = true
  } catch (e) {
    error.value = t(errorKey(e), errorParams(e, t))
  } finally {
    busy.value = false
    emit('changed')
  }
}

function toggle(key: string, on: boolean | null) {
  const disabled = on ? settings.value.disabled.filter(k => k !== key) : [...new Set([...settings.value.disabled, key])]
  // A default that is switched off goes back to the system's.
  const defaults = Object.fromEntries(Object.entries(settings.value.defaults).filter(([, k]) => !disabled.includes(k)))
  void patch({ workflowSettings: { disabled, defaults } })
}

function setDefault(type: string, key: string | null) {
  const defaults = { ...settings.value.defaults }
  if (key) defaults[type] = key
  else delete defaults[type]
  void patch({ workflowSettings: { disabled: settings.value.disabled, defaults } })
}

/** The workflow serving a request type when the project sets none: the built-in one listing the type. */
const builtinFor = (type: string) => all.value.find(w => w.requestTypes.includes(type))
const defaultItems = computed(() => enabled.value.map(w => ({ value: w.key, title: localized(w.name, locale.value) })))
</script>

<template>
  <v-card data-testid="workflow-settings">
    <div class="card-head"><h2>{{ t('workflow.settings') }}</h2></div>
    <div class="card-body">
      <p class="text-body-2 text-medium-emphasis mb-4">{{ t('workflow.settingsHint') }}</p>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4" data-testid="workflow-settings-error">{{ error }}</v-alert>

      <v-switch
        :model-value="project.clinical"
        :disabled="!me?.isAdmin || busy"
        color="primary"
        hide-details
        inset
        :label="t('workflow.clinical')"
        data-testid="workflow-clinical"
        @update:model-value="(v: boolean | null) => patch({ clinical: !!v })"
      />
      <p class="text-caption text-medium-emphasis mb-4">{{ t('workflow.clinicalHint') }}</p>

      <h3 class="text-body-1 font-weight-medium mb-2">{{ t('workflow.enabled') }}</h3>
      <div class="wf-list mb-4">
        <div v-for="w in all" :key="w.key" class="wf-row" :data-testid="`workflow-row-${w.key}`">
          <v-checkbox-btn
            :model-value="!settings.disabled.includes(w.key)"
            :disabled="!canManage || busy"
            :aria-label="localized(w.name, locale)"
            @update:model-value="(v: boolean | null) => toggle(w.key, v)"
          />
          <div class="wf-row__body">
            <div class="text-body-2 font-weight-medium">
              {{ localized(w.name, locale) }}
              <v-chip v-for="tag in w.policyTags" :key="tag" size="x-small" variant="tonal" class="ml-1">{{ t(`policyTag.${tag}`) }}</v-chip>
              <v-chip v-if="w.fastTrack" size="x-small" color="warning" variant="tonal" class="ml-1">{{ t('workflow.fastTrack') }}</v-chip>
            </div>
            <div v-if="w.description" class="text-caption text-medium-emphasis">{{ localized(w.description, locale) }}</div>
          </div>
        </div>
      </div>

      <h3 class="text-body-1 font-weight-medium mb-2">{{ t('workflow.defaults') }}</h3>
      <div class="wf-defaults">
        <template v-for="type in BUILTIN_REQUEST_TYPES" :key="type">
          <div class="text-body-2">{{ t(`requestType.${type}`) }}</div>
          <v-select
            :model-value="settings.defaults[type] ?? null"
            :items="defaultItems"
            :placeholder="builtinFor(type) ? `${t('workflow.defaultFor')}: ${localized(builtinFor(type)!.name, locale)}` : t('workflow.defaultFor')"
            :disabled="!canManage || busy"
            density="compact"
            hide-details
            clearable
            persistent-placeholder
            :data-testid="`workflow-default-${type}`"
            @update:model-value="(v: string | null) => setDefault(type, v)"
          />
        </template>
      </div>
      <p v-if="saved" class="text-caption text-success mt-2 mb-0">{{ t('workflow.saved') }}</p>
    </div>
  </v-card>
</template>

<style scoped>
.wf-list { display: grid; gap: 4px; }
.wf-row { display: flex; align-items: flex-start; gap: 4px; }
.wf-row__body { padding-top: 8px; min-width: 0; overflow-wrap: anywhere; }
.wf-defaults { display: grid; grid-template-columns: minmax(120px, 200px) minmax(0, 1fr); gap: 8px 12px; align-items: center; }
@media (max-width: 599px) { .wf-defaults { grid-template-columns: minmax(0, 1fr); } }
</style>
