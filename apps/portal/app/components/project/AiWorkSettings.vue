<script setup lang="ts">
import { KNOWLEDGE_REVIEW_DAYS_MAX, KNOWLEDGE_REVIEW_DAYS_MIN, knowledgeRefreshOn, type ProjectDetail, type Repo } from '@yoda/shared'

/**
 * Settings › AI & budget, "what the AI may do" (moved from General): web lookup, knowledge refresh and the runner's
 * commands, auto mode and code changes. PMs and admins edit; everyone else reads. The budget beside it is the admins'.
 */
const props = defineProps<{ project: ProjectDetail; canManage: boolean }>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const api = useApi()

// Web lookup (D6): the PM turns the AI's web search and page reading off for the project, or limits its sites.
const webError = ref('')
const webBlocked = ref('')
const webAllowed = ref('')
const webDirty = computed(() => webBlocked.value !== props.project.webBlockedDomains.join(', ') || webAllowed.value !== props.project.webAllowedDomains.join(', '))
// By content: every save on the page reloads the project, and that must not drop what is typed here.
watch(() => JSON.stringify([props.project.webBlockedDomains, props.project.webAllowedDomains]), () => {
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
const domains = (s: string) => s.split(/[\s,]+/).filter(Boolean)
const saveWebDomains = () => patchWeb({ webBlockedDomains: domains(webBlocked.value), webAllowedDomains: domains(webAllowed.value) })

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

// The runner switches: commands, Claude Code's auto mode and the repositories agent tasks may change.
const runnerError = ref('')
async function patchRunner(body: Record<string, unknown>) {
  runnerError.value = ''
  try {
    await api(`/projects/${props.project.id}`, { method: 'PATCH', body })
  } catch (e) {
    runnerError.value = t(errorKey(e))
  }
  emit('changed')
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
</script>

<template>
  <v-card data-testid="ai-work-settings">
    <div class="card-head"><h2>{{ t('projects.aiWork') }}</h2></div>
    <div class="card-body">
      <div class="settings-grid">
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
          <span class="d-block mt-1 text-caption text-medium-emphasis">{{ project.noAi ? t('projects.web.noAi') : t('projects.web.help') }}</span>
          <v-alert v-if="webError" type="error" variant="tonal" density="compact" class="mt-2" data-testid="web-error">{{ webError }}</v-alert>
        </div>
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
              <v-btn v-if="reviewDirty" color="primary" variant="tonal" data-testid="review-days-save" @click="saveReviewDays">{{ t('common.save') }}</v-btn>
            </div>
          </template>
          <p v-else class="mb-0 text-body-2" data-testid="refresh-label">
            {{ t('projects.refresh.switch') }}: {{ refreshOn ? t('projects.refresh.on') : t('projects.refresh.off') }} · {{ t('projects.refresh.daysValue', { n: project.knowledgeReviewDays }) }}
          </p>
          <span class="d-block mt-1 text-caption text-medium-emphasis">{{ project.noAi ? t('projects.web.noAi') : t('projects.refresh.help') }}</span>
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
            @update:model-value="(v: boolean | null) => patchRunner({ agentExec: !!v })"
          />
          <p v-else class="mb-0 text-body-2">{{ t('projects.agentExec.switch') }}: {{ project.agentExec ? t('projects.web.on') : t('projects.web.off') }}</p>
          <span class="d-block mt-1 text-caption text-medium-emphasis">{{ t('projects.agentExec.help') }}</span>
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
            @update:model-value="(v: boolean | null) => patchRunner({ runnerAutoMode: !!v })"
          />
          <p v-else class="mb-0 text-body-2">{{ t('projects.runnerAutoMode.switch') }}: {{ project.runnerAutoMode ? t('projects.web.on') : t('projects.web.off') }}</p>
          <span class="d-block mt-1 text-caption text-medium-emphasis">{{ t('projects.runnerAutoMode.help') }}</span>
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
            @update:model-value="(v: string[]) => patchRunner({ agentWriteRepoIds: v })"
          />
          <p v-else class="mb-0 text-body-2">{{ t('projects.agentWrite.select') }}: {{ writeNames.length ? writeNames.join(', ') : t('projects.agentWrite.none') }}</p>
          <span class="d-block mt-1 text-caption text-medium-emphasis">{{ t('projects.agentWrite.help') }}</span>
          <v-alert v-if="runnerError" type="error" variant="tonal" density="compact" class="mt-2" data-testid="runner-settings-error">{{ runnerError }}</v-alert>
          <v-alert v-if="canManage" type="warning" variant="tonal" density="compact" class="mt-2 text-body-2" data-testid="agent-write-protect">
            {{ t('projects.agentWrite.protect') }}
          </v-alert>
        </div>
      </div>
    </div>
  </v-card>
</template>

<style scoped>
.review-days { flex: 0 1 200px; max-width: 200px; }
.settings-grid { display: grid; grid-template-columns: 200px minmax(0, 680px); gap: 8px 24px; align-items: start; }
@media (max-width: 767px) { .settings-grid { grid-template-columns: minmax(0, 1fr); } }
</style>
