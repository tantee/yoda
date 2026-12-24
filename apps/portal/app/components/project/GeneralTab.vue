<script setup lang="ts">
import { aiIntakeOn, KNOWLEDGE_REVIEW_DAYS_MAX, KNOWLEDGE_REVIEW_DAYS_MIN, knowledgeRefreshOn, type ProjectDetail, type Repo } from '@yoda/shared'

/**
 * Settings › General (split from Members in the tab consolidation): how the project's AI works (autonomy as two radio
 * cards, intake, triage, web, language, knowledge refresh, runner switches), its aliases, presets and workflows. PMs and
 * admins edit; everyone else reads.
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

// Web lookup (D6): the PM turns the AI's web search and page reading off for the project, or limits its sites.
const webError = ref('')
const webBlocked = ref('')
const webAllowed = ref('')
const webDirty = computed(() => webBlocked.value !== props.project.webBlockedDomains.join(', ') || webAllowed.value !== props.project.webAllowedDomains.join(', '))
watch(() => [props.project.webBlockedDomains, props.project.webAllowedDomains], () => {
  webBlocked.value = props.project.webBlockedDomains.join(', ')
  webAllowed.value = props.project.webAllowedDomains.join(', ')
}, { immediate: true })
async function patchWeb(body: Record<string, unknown>) {
  webError.value = ''
  try {
    await api(`/projects/${props.project.id}`, { method: 'PATCH', body })
  } catch (e) {
    webError.value = t(errorKey(e))
  }
  emit('changed')
}
// Knowledge review (D7): refresh on a schedule (on in auto-assign projects unless turned off, opt-in in propose)
// and the review period.
const refreshOn = computed(() => knowledgeRefreshOn(props.project))
const reviewDays = ref('')
const reviewError = ref('')
watch(() => props.project.knowledgeReviewDays, (v) => { reviewDays.value = String(v) }, { immediate: true })
const reviewDirty = computed(() => reviewDays.value !== String(props.project.knowledgeReviewDays))
async function patchReview(body: Record<string, unknown>) {
  reviewError.value = ''
  try {
    await api(`/projects/${props.project.id}`, { method: 'PATCH', body })
  } catch (e) {
    reviewError.value = t(errorKey(e))
  }
  emit('changed')
}
function saveReviewDays() {
  const n = Number(reviewDays.value)
  if (!Number.isInteger(n) || n < KNOWLEDGE_REVIEW_DAYS_MIN || n > KNOWLEDGE_REVIEW_DAYS_MAX) {
    reviewError.value = t('projects.refresh.daysInvalid', { min: KNOWLEDGE_REVIEW_DAYS_MIN, max: KNOWLEDGE_REVIEW_DAYS_MAX })
    return
  }
  return patchReview({ knowledgeReviewDays: n })
}

// Repo write for agent tasks (phase 5): the PM picks the linked repositories agent tasks may change (none by default).
const repos = ref<Repo[]>([])
const writeIds = computed(() => props.project.agentWriteRepoIds ?? [])
const writeNames = computed(() => repos.value.filter(r => writeIds.value.includes(r.id)).map(r => r.pathWithNamespace))
async function loadRepos() {
  repos.value = await api<Repo[]>(`/projects/${props.project.id}/repos`).catch(() => [] as Repo[])
}
onMounted(loadRepos)
watch(() => props.project.id, loadRepos)

// Aliases (chat project resolution): other names people use for the system, edited by the PM or an admin.
const aliases = ref<string[]>([])
const aliasesError = ref('')
watch(() => props.project.aliases, (v) => { aliases.value = [...(v ?? [])] }, { immediate: true })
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

const domains = (s: string) => s.split(/[\s,]+/).filter(Boolean)
const saveWebDomains = () => patchWeb({ webBlockedDomains: domains(webBlocked.value), webAllowedDomains: domains(webAllowed.value) })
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
          <div class="text-body-2 font-weight-medium">{{ t('projects.web.label') }}</div>
          <div class="field-stack" data-testid="web-setting">
            <template v-if="canManage">
              <v-switch
                :model-value="project.webEnabled"
                :disabled="project.noAi"
                :label="t('projects.web.switch')"
                color="primary"
                density="compact"
                hide-details
                inset
                data-testid="web-switch"
                @update:model-value="(v: boolean | null) => patchWeb({ webEnabled: !!v })"
              />
              <template v-if="project.webEnabled && !project.noAi">
                <v-text-field v-model="webBlocked" :label="t('projects.web.blocked')" :hint="t('projects.web.domainsHint')" persistent-hint class="mt-2" data-testid="web-blocked" />
                <v-text-field v-model="webAllowed" :label="t('projects.web.allowed')" :hint="t('projects.web.allowedHint')" persistent-hint class="mt-2" data-testid="web-allowed" />
                <v-btn v-if="webDirty" size="small" color="primary" variant="tonal" class="mt-2" data-testid="web-save" @click="saveWebDomains">{{ t('common.save') }}</v-btn>
              </template>
            </template>
            <p v-else class="mb-0 text-body-2" data-testid="web-label">{{ t('projects.web.switch') }}: {{ project.webEnabled && !project.noAi ? t('projects.web.on') : t('projects.web.off') }}</p>
            <span class="d-block text-caption text-medium-emphasis">{{ project.noAi ? t('projects.web.noAi') : t('projects.web.help') }}</span>
            <v-alert v-if="webError" type="error" variant="tonal" density="compact" class="mt-2" data-testid="web-error">{{ webError }}</v-alert>
          </div>
          <div class="text-body-2 font-weight-medium">{{ t('projects.language.label') }}</div>
          <ProjectLanguageSetting :project="project" :can-manage="canManage" @changed="emit('changed')" />
          <div class="text-body-2 font-weight-medium">{{ t('projects.refresh.label') }}</div>
          <div data-testid="refresh-setting">
            <template v-if="canManage">
              <v-switch
                :model-value="refreshOn"
                :disabled="project.noAi"
                :label="t('projects.refresh.switch')"
                color="primary"
                density="compact"
                hide-details
                inset
                data-testid="refresh-switch"
                @update:model-value="(v: boolean | null) => patchReview({ knowledgeRefresh: !!v })"
              />
              <div class="d-flex flex-wrap align-start ga-2 mt-2">
                <v-text-field
                  v-model="reviewDays"
                  :label="t('projects.refresh.days')"
                  type="number"
                  :min="KNOWLEDGE_REVIEW_DAYS_MIN"
                  :max="KNOWLEDGE_REVIEW_DAYS_MAX"
                  hide-details
                  class="review-days"
                  data-testid="review-days"
                  @keyup.enter="saveReviewDays"
                />
                <v-btn v-if="reviewDirty" size="small" color="primary" variant="tonal" class="mt-1" data-testid="review-days-save" @click="saveReviewDays">{{ t('common.save') }}</v-btn>
              </div>
            </template>
            <p v-else class="mb-0 text-body-2" data-testid="refresh-label">
              {{ t('projects.refresh.switch') }}: {{ refreshOn ? t('projects.refresh.on') : t('projects.refresh.off') }} · {{ t('projects.refresh.daysValue', { n: project.knowledgeReviewDays }) }}
            </p>
            <span class="d-block text-caption text-medium-emphasis">{{ project.noAi ? t('projects.web.noAi') : t('projects.refresh.help') }}</span>
            <v-alert v-if="reviewError" type="error" variant="tonal" density="compact" class="mt-2" data-testid="refresh-error">{{ reviewError }}</v-alert>
          </div>
          <div class="text-body-2 font-weight-medium">{{ t('projects.agentExec.label') }}</div>
          <div data-testid="agent-exec-setting">
            <v-switch
              v-if="canManage"
              :model-value="project.agentExec"
              :disabled="project.noAi"
              :label="t('projects.agentExec.switch')"
              color="primary"
              density="compact"
              hide-details
              inset
              data-testid="agent-exec-switch"
              @update:model-value="(v: boolean | null) => patchWeb({ agentExec: !!v })"
            />
            <p v-else class="mb-0 text-body-2">{{ t('projects.agentExec.switch') }}: {{ project.agentExec ? t('projects.web.on') : t('projects.web.off') }}</p>
            <span class="d-block text-caption text-medium-emphasis">{{ t('projects.agentExec.help') }}</span>
          </div>
          <div class="text-body-2 font-weight-medium">{{ t('projects.runnerAutoMode.label') }}</div>
          <div data-testid="runner-auto-mode-setting">
            <v-switch
              v-if="canManage"
              :model-value="project.runnerAutoMode"
              :disabled="project.noAi"
              :label="t('projects.runnerAutoMode.switch')"
              color="primary"
              density="compact"
              hide-details
              inset
              data-testid="runner-auto-mode-switch"
              @update:model-value="(v: boolean | null) => patchWeb({ runnerAutoMode: !!v })"
            />
            <p v-else class="mb-0 text-body-2">{{ t('projects.runnerAutoMode.switch') }}: {{ project.runnerAutoMode ? t('projects.web.on') : t('projects.web.off') }}</p>
            <span class="d-block text-caption text-medium-emphasis">{{ t('projects.runnerAutoMode.help') }}</span>
          </div>
          <div class="text-body-2 font-weight-medium">{{ t('projects.agentWrite.label') }}</div>
          <div data-testid="agent-write-setting">
            <v-select
              v-if="canManage"
              :model-value="writeIds"
              :items="repos"
              item-title="pathWithNamespace"
              item-value="id"
              multiple
              chips
              closable-chips
              :disabled="project.noAi || !repos.length"
              :label="t('projects.agentWrite.select')"
              :placeholder="t('projects.agentWrite.none')"
              persistent-placeholder
              hide-details
              data-testid="agent-write-select"
              @update:model-value="(v: string[]) => patchWeb({ agentWriteRepoIds: v })"
            />
            <p v-else class="mb-0 text-body-2">{{ t('projects.agentWrite.select') }}: {{ writeNames.length ? writeNames.join(', ') : t('projects.agentWrite.none') }}</p>
            <span class="d-block text-caption text-medium-emphasis">{{ t('projects.agentWrite.help') }}</span>
            <v-alert v-if="canManage" type="warning" variant="tonal" density="compact" class="mt-2 text-body-2" data-testid="agent-write-protect">
              {{ t('projects.agentWrite.protect') }}
            </v-alert>
          </div>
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
.review-days { flex: 0 1 200px; max-width: 200px; }
.settings-grid { display: grid; grid-template-columns: 200px minmax(0, 680px); gap: 8px 24px; align-items: start; }
@media (max-width: 767px) { .settings-grid { grid-template-columns: minmax(0, 1fr); } }
.autonomy-options :deep(.v-selection-control-group) { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
@media (max-width: 767px) { .autonomy-options :deep(.v-selection-control-group) { grid-template-columns: minmax(0, 1fr); } }
.autonomy-card { display: block; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; padding: 8px 12px 8px 4px; cursor: pointer; }
.autonomy-card--on { border-color: rgb(var(--v-theme-primary)); background: rgb(var(--v-theme-primary-soft)); }
.autonomy-card :deep(.v-selection-control) { align-items: flex-start; }
.autonomy-card :deep(.v-label) { opacity: 1; white-space: normal; }
</style>
