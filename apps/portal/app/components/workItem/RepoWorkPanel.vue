<script setup lang="ts">
import type { RepoScope, RepoWorkStatus, WorkItemRepoView, WorkItemReposView } from '@yoda/shared'

/**
 * Work across repositories (1.67.0): one row per repository the work item links: its role, whether the change
 * needs it (and why not, visibly), its phases and merge requests. Shown when the item links two or more
 * repositories. A PM, SA or DEV may mark a repository as needing no change (with the reason) or as needing it.
 */
const props = defineProps<{ workItemId: string; active: boolean }>()
const emit = defineEmits<{ changed: [] }>()

const { t } = useI18n()
const api = useApi()
const view = ref<WorkItemReposView | null>(null)
const error = ref('')
const busy = ref<string | null>(null)

const STATUS_COLOR: Record<RepoWorkStatus, string> = { undecided: 'default', pending: 'warning', in_review: 'info', merged: 'success', no_change: 'default' }
const STATUS_ICON: Record<RepoWorkStatus, string> = {
  undecided: 'mdi-circle-outline',
  pending: 'mdi-progress-clock',
  in_review: 'mdi-source-pull',
  merged: 'mdi-source-merge',
  no_change: 'mdi-minus-circle-outline',
}

let seq = 0
async function load() {
  const mine = ++seq
  try {
    const v = await api<WorkItemReposView>(`/work-items/${props.workItemId}/repos`)
    if (mine !== seq) return
    view.value = v
    error.value = ''
  } catch (e) {
    if (mine === seq) error.value = t(errorKey(e))
  }
}

const shown = computed(() => (view.value?.repos.length ?? 0) >= 2)
const canEdit = computed(() => !!view.value?.canEdit && props.active)
/* 1.70.0: adding follows the same rule as the API (`code_step_passed`): at or before the code step only. */
const canAdd = computed(() => canEdit.value && !!view.value?.canAdd)

/* Adding a repository to the plan saves straight away; taking one out asks for the reason (optional for a person). */
const plannedPaths = computed(() => view.value?.repos.filter(r => r.scope === 'change').map(r => r.path) ?? [])
const askFor = ref<WorkItemRepoView | null>(null)
const reason = ref('')
const askOpen = computed({ get: () => !!askFor.value, set: (v) => { if (!v) askFor.value = null } })

async function setScope(repo: WorkItemRepoView, scope: RepoScope | null, why = '') {
  busy.value = repo.repoId
  error.value = ''
  try {
    seq++
    view.value = await api<WorkItemReposView>(`/work-items/${props.workItemId}/repos/${repo.repoId}/scope`, { method: 'PUT', body: { scope, reason: why } })
    askFor.value = null
    emit('changed')
  } catch (e) {
    error.value = t(errorKey(e), errorParams(e, t))
  } finally {
    busy.value = null
  }
}

function askNoChange(repo: WorkItemRepoView) {
  reason.value = ''
  askFor.value = repo
}

defineExpose({ reload: load })
onMounted(load)
watch(() => props.workItemId, load)
</script>

<template>
  <v-card v-if="shown && view" class="mb-4" data-testid="repo-work-panel">
    <div class="rw-head">
      <h2 class="text-subtitle-2 d-flex align-center ga-2"><v-icon icon="mdi-source-repository-multiple" size="18" aria-hidden="true" />{{ t('repoWork.title') }}</h2>
      <v-chip v-if="view.pending" size="x-small" color="warning" variant="tonal" data-testid="repo-work-pending">{{ t('repoWork.pending', { n: view.pending }) }}</v-chip>
      <v-chip v-else-if="view.planned >= 2" size="x-small" color="success" variant="tonal" data-testid="repo-work-done">{{ t('repoWork.allDone') }}</v-chip>
    </div>
    <div class="rw-body">
      <p v-if="plannedPaths.length" class="text-body-2 mb-1" data-testid="repo-work-planned">{{ t('repoWork.planned', { n: plannedPaths.length, repos: plannedPaths.join(', ') }) }}</p>
      <p v-else class="text-body-2 mb-1" data-testid="repo-work-unplanned" :data-state="view.unplanned ?? 'before_code'">{{ t(`repoWork.unplanned.${view.unplanned ?? 'before_code'}`) }}</p>
      <p v-if="canEdit && !canAdd && view.unplanned !== 'past_code'" class="text-caption text-medium-emphasis mb-1" data-testid="repo-work-past-code">{{ t('repoWork.pastCode') }}</p>
      <p class="text-caption text-medium-emphasis mb-2">{{ t('repoWork.hint') }}</p>
      <v-alert v-if="view.decision" :type="view.decision.state === 'deciding' ? 'info' : 'warning'" variant="tonal" density="compact" class="mb-3" data-testid="repo-work-decision">{{ view.decision.state === 'failed' ? t(`repoWork.decision.failed.${view.decision.reason ?? 'failed'}`) : t(`repoWork.decision.${view.decision.state}`) }}</v-alert>
      <v-alert v-if="view.runnerUpgrade" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="repo-work-runner-upgrade">{{ t('repoWork.runnerUpgrade') }}</v-alert>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="repo-work-error">{{ error }}</v-alert>
      <div v-for="r in view.repos" :key="r.repoId" class="rw-repo" data-testid="repo-work-row" :data-path="r.path" :data-status="r.status">
        <div class="rw-row">
          <span class="rw-path">
            <v-chip v-if="r.order" size="x-small" variant="outlined" class="mr-1">{{ t('repoWork.order', { n: r.order }) }}</v-chip>
            <a :href="r.webUrl" target="_blank" rel="noopener noreferrer">{{ r.path }}</a>
          </span>
          <v-chip size="x-small" :color="STATUS_COLOR[r.status]" variant="tonal" :prepend-icon="STATUS_ICON[r.status]" data-testid="repo-work-status">{{ t(`repoWork.status.${r.status}`) }}</v-chip>
        </div>
        <div v-if="r.role" class="text-caption text-medium-emphasis">{{ r.role }}</div>
        <div v-if="r.reason" class="rw-reason text-body-2" :class="{ 'rw-reason--none': r.scope !== 'change' }" data-testid="repo-work-reason">
          <span class="text-caption text-medium-emphasis">{{ r.scope === 'change' ? t('repoWork.changeWhat') : t('repoWork.noChangeWhy') }}:</span>
          {{ r.reason }}
          <span v-if="r.decidedBy" class="text-caption text-medium-emphasis">
            · {{ r.decidedBy.kind === 'ai' ? t('repoWork.decidedBy.ai') : t('repoWork.decidedBy.person', { name: r.decidedBy.name ?? '—' }) }}
          </span>
        </div>
        <div v-if="r.phases.length" class="d-flex flex-wrap ga-1 mt-1">
          <span v-for="p in r.phases" :key="p.number" class="d-inline-flex align-center ga-1 text-caption" data-testid="repo-work-phase">
            {{ t('repoWork.phase', { n: p.number, title: p.title }) }}
            <StatusChip kind="phase" :value="p.state" size="x-small" />
          </span>
        </div>
        <div v-for="mr in r.mrs" :key="mr.id" class="rw-row text-body-2" data-testid="repo-work-mr">
          <a :href="mr.url" target="_blank" rel="noopener noreferrer">!{{ mr.mrIid }} <code class="text-caption">{{ mr.sourceBranch }}</code></a>
          <span class="d-inline-flex align-center ga-1">
            <span v-if="mr.phaseNumber" class="text-caption text-medium-emphasis">{{ t('repoWork.phaseMr', { n: mr.phaseNumber }) }}</span>
            <StatusChip kind="mr" :value="mr.state" size="x-small" />
            <StatusChip v-if="mr.pipeline !== 'none'" kind="pipeline" :value="mr.pipeline" size="x-small" :label="t(`gitlab.pipeline.${mr.pipeline}`)" />
          </span>
        </div>
        <div v-if="canEdit && !r.mrs.length" class="d-flex justify-end flex-wrap ga-1 mt-1">
          <v-btn v-if="r.scope !== 'change' && canAdd" size="x-small" variant="text" color="primary" prepend-icon="mdi-plus" :loading="busy === r.repoId" data-testid="repo-work-change" @click="setScope(r, 'change')">{{ t('repoWork.markChange') }}</v-btn>
          <v-btn v-else-if="r.scope === 'change'" size="x-small" variant="text" prepend-icon="mdi-minus" :disabled="!!busy" data-testid="repo-work-no-change" @click="askNoChange(r)">{{ t('repoWork.markNoChange') }}</v-btn>
        </div>
      </div>
    </div>
    <AppDialog v-model="askOpen" :title="t('repoWork.noChangeTitle', { path: askFor?.path ?? '' })" size="form" :busy="!!busy" :dirty="!!reason.trim()">
      <p class="text-body-2 mb-3">{{ t('repoWork.noChangeHint') }}</p>
      <v-textarea v-model="reason" :label="t('repoWork.reasonLabel')" rows="3" auto-grow counter="2000" maxlength="2000" data-testid="repo-work-reason-input" />
      <template #actions>
        <v-btn variant="text" @click="askFor = null">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :disabled="reason.trim().length > 0 && reason.trim().length < 3" :loading="!!busy" data-testid="repo-work-reason-save" @click="askFor && setScope(askFor, reason.trim().length >= 3 ? 'no_change' : null, reason.trim())">{{ t('repoWork.save') }}</v-btn>
      </template>
    </AppDialog>
  </v-card>
</template>

<style scoped>
.rw-head {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; min-height: 48px; padding: 8px 16px;
  border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
}
.rw-head h2 { margin: 0; font-weight: 600; }
.rw-body { padding: 16px; min-width: 0; }
.rw-repo { padding: 8px 0; }
.rw-repo + .rw-repo { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.rw-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 4px 8px; padding: 2px 0; }
.rw-path { font-size: .875rem; min-width: 0; overflow-wrap: anywhere; }
.rw-reason { margin-top: 4px; overflow-wrap: anywhere; }
.rw-reason--none { padding: 4px 8px; border-radius: 6px; background: rgba(var(--v-theme-on-surface), .04); }
</style>
