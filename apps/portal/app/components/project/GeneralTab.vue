<script setup lang="ts">
import { aiIntakeOn, type ProjectDetail } from '@yoda/shared'

/**
 * Settings › General: how the project takes and hands out work (autonomy as two radio cards, intake, triage), its
 * language and release branches, its aliases, presets and workflows. The language stays here and not with the AI's
 * settings: it is also what people read and the commit messages. PMs and admins edit; everyone else reads.
 */
const props = defineProps<{ project: ProjectDetail; canManage: boolean }>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const api = useApi()

const autonomyError = ref('')
async function setAutonomy(v: unknown) {
  autonomyError.value = ''
  try {
    await api(`/projects/${props.project.id}`, { method: 'PATCH', body: { autonomy: v === 'auto-assign' ? 'auto-assign' : 'propose' } })
  } catch (e) {
    autonomyError.value = t(errorKey(e))
  }
  emit('changed') // the page reloads the project (and resets the radio to the server value on failure)
}

// "Allow AI to complete intake": null follows the default (on for auto-assign); propose projects never skip intake.
const aiIntake = computed(() => aiIntakeOn(props.project))
const autoProject = computed(() => props.project.autonomy === 'auto-assign')
const aiIntakeError = ref('')
async function setAiIntake(v: boolean | null) {
  aiIntakeError.value = ''
  try {
    await api(`/projects/${props.project.id}`, { method: 'PATCH', body: { aiIntake: !!v } })
  } catch (e) {
    aiIntakeError.value = t(errorKey(e))
  }
  emit('changed')
}

// Request triage (docs/design/request-triage.md): on by default; off keeps the old direct paths.
const triage = computed(() => props.project.triage?.enabled !== false)
const triageError = ref('')
async function setTriage(v: boolean | null) {
  triageError.value = ''
  try {
    await api(`/projects/${props.project.id}`, { method: 'PATCH', body: { triage: { enabled: !!v } } })
  } catch (e) {
    triageError.value = t(errorKey(e))
  }
  emit('changed')
}

// Aliases (chat project resolution): other names people use for the system, edited by the PM or an admin.
const aliases = ref<string[]>([])
const aliasesError = ref('')
// By content: every save on the page reloads the project, and that must not drop what is typed here.
watch(() => JSON.stringify(props.project.aliases ?? []), () => { aliases.value = [...(props.project.aliases ?? [])] }, { immediate: true })
const aliasesDirty = computed(() => aliases.value.join('\n') !== (props.project.aliases ?? []).join('\n'))
async function saveAliases() {
  aliasesError.value = ''
  const clean = aliases.value.map(a => a.trim()).filter(Boolean).slice(0, 20)
  try {
    await api(`/projects/${props.project.id}`, { method: 'PATCH', body: { aliases: clean } })
  } catch (e) {
    const data = (e as { data?: { error?: string; alias?: string } }).data
    aliasesError.value = data?.error === 'alias_taken' ? t('projects.aliases.taken', { alias: data.alias ?? '' }) : t(errorKey(e))
    return
  }
  emit('changed')
}

// Large projects D6: whether a freeze cuts a `release/x.y` branch (off by default: trunk-based). The shared space has no releases.
const branches = ref(false)
watch(() => props.project.releaseBranches, (v) => { branches.value = !!v }, { immediate: true })
const branchesError = ref('')
async function setBranches(v: boolean | null) {
  branchesError.value = ''
  try {
    await api(`/projects/${props.project.id}`, { method: 'PATCH', body: { releaseBranches: !!v } })
    emit('changed')
  } catch (e) {
    branches.value = !v
    branchesError.value = t(errorKey(e))
  }
}
</script>

<template>
  <div data-testid="general-tab">
    <v-card>
      <div class="card-head"><h2>{{ t('projects.settings') }}</h2></div>
      <div class="card-body">
        <div class="settings-grid">
          <div class="text-body-2 font-weight-medium">{{ t('projects.autonomy') }}</div>
          <div>
            <v-radio-group
              v-if="canManage"
              :model-value="project.autonomy"
              hide-details
              class="autonomy-options"
              data-testid="autonomy-switch"
              @update:model-value="setAutonomy"
            >
              <label v-for="opt in (['propose', 'auto-assign'] as const)" :key="opt" class="autonomy-card" :class="{ 'autonomy-card--on': project.autonomy === opt }">
                <v-radio :value="opt" color="primary" :data-testid="`autonomy-${opt}`">
                  <template #label>
                    <span>
                      <span class="d-block font-weight-medium">{{ t(opt === 'auto-assign' ? 'projects.autoAssign' : 'projects.propose') }}</span>
                      <span class="d-block text-caption text-medium-emphasis">{{ t(opt === 'auto-assign' ? 'projects.autonomyHelp.autoAssign' : 'projects.autonomyHelp.propose') }}</span>
                    </span>
                  </template>
                </v-radio>
              </label>
            </v-radio-group>
            <p v-else class="mb-0 text-body-2" data-testid="autonomy-label">
              {{ t('projects.autonomy') }}: {{ t(project.autonomy === 'auto-assign' ? 'projects.autoAssign' : 'projects.propose') }}
              <span class="d-block text-caption text-medium-emphasis">{{ t(project.autonomy === 'auto-assign' ? 'projects.autonomyHelp.autoAssign' : 'projects.autonomyHelp.propose') }}</span>
            </p>
            <v-alert v-if="autonomyError" type="error" variant="tonal" density="compact" class="mt-2" data-testid="autonomy-error">{{ autonomyError }}</v-alert>
          </div>
          <div class="text-body-2 font-weight-medium">{{ t('projects.aiIntake.label') }}</div>
          <div data-testid="ai-intake-setting">
            <v-switch
              v-if="canManage"
              :model-value="aiIntake"
              :disabled="!autoProject"
              :label="t('projects.aiIntake.switch')"
              color="primary"
              density="compact"
              hide-details
              inset
              data-testid="ai-intake-switch"
              @update:model-value="setAiIntake"
            />
            <p v-else class="mb-0 text-body-2" data-testid="ai-intake-label">{{ t('projects.aiIntake.switch') }}: {{ aiIntake ? t('projects.aiIntake.on') : t('projects.aiIntake.off') }}</p>
            <span class="d-block text-caption text-medium-emphasis">{{ autoProject ? t('projects.aiIntake.help') : t('projects.aiIntake.proposeOnly') }}</span>
            <v-alert v-if="aiIntakeError" type="error" variant="tonal" density="compact" class="mt-2">{{ aiIntakeError }}</v-alert>
          </div>
          <div class="text-body-2 font-weight-medium">{{ t('inbox.setting.label') }}</div>
          <div data-testid="triage-setting">
            <v-switch
              v-if="canManage"
              :model-value="triage"
              :label="t('inbox.setting.switch')"
              color="primary"
              density="compact"
              hide-details
              inset
              data-testid="triage-switch"
              @update:model-value="setTriage"
            />
            <p v-else class="mb-0 text-body-2" data-testid="triage-label">{{ t('inbox.setting.switch') }}: {{ triage ? t('projects.aiIntake.on') : t('projects.aiIntake.off') }}</p>
            <span class="d-block text-caption text-medium-emphasis">{{ t('inbox.setting.help') }}</span>
            <v-alert v-if="triageError" type="error" variant="tonal" density="compact" class="mt-2">{{ triageError }}</v-alert>
          </div>
          <template v-if="triage">
            <div class="text-body-2 font-weight-medium">{{ t('triage.settings.label') }}</div>
            <TriageSettings :project-id="project.id" :triage="project.triage" :can-manage="canManage" :auto-assign="autoProject" @changed="emit('changed')" />
          </template>
          <div class="text-body-2 font-weight-medium">{{ t('projects.language.label') }}</div>
          <ProjectLanguageSetting :project="project" :can-manage="canManage" @changed="emit('changed')" />
          <template v-if="project.kind !== 'shared'">
            <div class="text-body-2 font-weight-medium">{{ t('releases.branchesLabel') }}</div>
            <div data-testid="release-branches-setting">
              <v-switch
                v-if="canManage"
                v-model="branches"
                :label="t('releases.branchesSetting')"
                color="primary"
                density="compact"
                hide-details
                inset
                data-testid="release-branches-toggle"
                @update:model-value="setBranches"
              />
              <p v-else class="mb-0 text-body-2" data-testid="release-branches-label">{{ t('releases.branchesSetting') }}: {{ branches ? t('projects.web.on') : t('projects.web.off') }}</p>
              <span class="d-block text-caption text-medium-emphasis">{{ t('releases.branchesHint') }}</span>
              <v-alert v-if="branchesError" type="error" variant="tonal" density="compact" class="mt-2" data-testid="release-branches-error">{{ branchesError }}</v-alert>
            </div>
          </template>
        </div>
      </div>
    </v-card>
    <v-card class="mt-4" data-testid="aliases-card">
      <div class="card-head">
        <h2>{{ t('projects.aliases.title') }}</h2>
      </div>
      <div class="card-body">
        <p class="text-body-2 text-medium-emphasis mb-3">{{ t('projects.aliases.hint') }}</p>
        <v-combobox
          v-model="aliases"
          :label="t('projects.aliases.label')"
          :readonly="!canManage"
          multiple
          chips
          closable-chips
          :hide-no-data="true"
          :delimiters="[',']"
          :counter="20"
          :hint="t('projects.aliases.enter')"
          persistent-hint
          data-testid="aliases-input"
        />
        <v-alert v-if="aliasesError" type="error" variant="tonal" density="compact" class="mt-2">{{ aliasesError }}</v-alert>
        <div v-if="canManage" class="d-flex justify-end mt-2">
          <v-btn color="primary" variant="flat" size="small" :disabled="!aliasesDirty || aliases.length > 20" data-testid="aliases-save" @click="saveAliases">{{ t('common.save') }}</v-btn>
        </div>
      </div>
    </v-card>

    <AgentPresetEditor v-if="canManage && !project.noAi" :project-id="project.id" class="mt-4" />
    <AgentFileTemplates v-if="!project.noAi" :project-id="project.id" class="mt-4" />

    <ProjectWorkflowSettings :project="project" :can-manage="canManage" class="mt-4" @changed="emit('changed')" />
  </div>
</template>

<style scoped>
.settings-grid { display: grid; grid-template-columns: 200px minmax(0, 680px); gap: 8px 24px; align-items: start; }
@media (max-width: 767px) { .settings-grid { grid-template-columns: minmax(0, 1fr); } }
.autonomy-options :deep(.v-selection-control-group) { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
@media (max-width: 767px) { .autonomy-options :deep(.v-selection-control-group) { grid-template-columns: minmax(0, 1fr); } }
.autonomy-card { display: block; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; padding: 8px 12px 8px 4px; cursor: pointer; }
.autonomy-card--on { border-color: rgb(var(--v-theme-primary)); background: rgb(var(--v-theme-primary-soft)); }
.autonomy-card :deep(.v-selection-control) { align-items: flex-start; }
.autonomy-card :deep(.v-label) { opacity: 1; white-space: normal; }
</style>
