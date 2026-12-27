<script setup lang="ts">
import type { RepoReadiness, RepoScope, RepoWorkStatus, WorkItemRepoView, WorkItemReposView } from '@yoda/shared'
import { useMrChecked } from '~/composables/useMrChecked'

/**
 * Work across repositories (1.67.0): one row per repository the work item links: its role, whether the change
 * needs it (and why not, visibly), its phases and merge requests. Shown when the item links two or more
 * repositories. A PM, SA or DEV may mark a repository as needing no change (with the reason) or as needing it.
 * 1.79.0: each planned repository shows whether it is ready for the ones after it (merge request open, no conflict,
 * pipeline green) and which it waits for; work that waits says why, and a PM may let it go on with a reason.
 * 1.79.2: each open merge request shows its head's pipeline, or that Yoda is still checking it with the host.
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

const READY_COLOR: Record<RepoReadiness, string> = {
  ready: 'success', merged: 'success', no_mr: 'default', draft: 'warning', conflict: 'error',
  pipeline_failed: 'error', pipeline_running: 'info', pipeline_waiting: 'info', pipeline_checking: 'info',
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

const { notice: mrNotice, checked } = useMrChecked(load, () => emit('changed'))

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

/* 1.79.0: which planned repositories a repository waits for (null: the ones before it; []: none). */
const pathOf = (id: string) => view.value?.repos.find(r => r.repoId === id)?.path ?? '—'
function afterText(r: WorkItemRepoView): string | null {
  if (r.scope !== 'change' || !r.order) return null
  if (r.after === null) return r.order > 1 ? t('repoWork.afterEarlier') : null
  if (!r.after.length) return t('repoWork.parallel')
  const text = t('repoWork.after', { repos: r.after.map(pathOf).join(', ') })
  return r.decidedBy?.kind === 'ai' ? `${text} · ${t('repoWork.afterByAi')}` : text
}

/* A PM lets the work after a repository go on although it is not ready (the reason is kept), or takes that back. */
const proceedFor = ref<{ repoId: string; path: string; mrId: string | null; headSha: string | null; open: { mrId: string; headSha: string | null }[] } | null>(null)
const proceedReason = ref('')
const proceedOpen = computed({ get: () => !!proceedFor.value, set: (v) => { if (!v) proceedFor.value = null } })
function askProceed(repo: { repoId: string; path: string; mrId: string | null; headSha: string | null; open: { mrId: string; headSha: string | null }[] }) {
  proceedReason.value = ''
  proceedFor.value = repo
}
/* Given for the merge request and head commit shown (core refuses with 409 when they changed meanwhile). */
async function proceed(repoId: string, reasonText: string | null, seen?: { mrId: string | null; headSha: string | null; open: { mrId: string; headSha: string | null }[] }) {
  busy.value = repoId
  error.value = ''
  try {
    seq++
    view.value = await api<WorkItemReposView>(`/work-items/${props.workItemId}/repos/${repoId}/proceed`, reasonText === null ? { method: 'DELETE' } : { method: 'POST', body: { reason: reasonText, mrId: seen?.mrId ?? null, headSha: seen?.headSha ?? null, open: seen?.open ?? [] } })
    proceedFor.value = null
    emit('changed')
  } catch (e) {
    error.value = t(errorKey(e), errorParams(e, t))
    // The merge request changed since it was shown: show what it is now.
    if (errorKey(e) === 'errors.repos.repo_changed') {
      proceedFor.value = null
      await load()
    }
  } finally {
    busy.value = null
  }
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
      <v-alert v-if="view.waiting" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="repo-work-waiting">
        <div>{{ t('repoWork.waiting', { path: view.waiting.path }) }}</div>
        <div v-for="w in view.waiting.on" :key="w.repoId" class="rw-row text-body-2" data-testid="repo-work-waiting-on" :data-path="w.path" :data-readiness="w.readiness">
          <span>
            <a v-if="w.mrUrl" :href="w.mrUrl" target="_blank" rel="noopener noreferrer">{{ w.path }}</a><template v-else>{{ w.path }}</template>:
            {{ t(`repoWork.readiness.${w.readiness}`) }}
          </span>
          <v-btn v-if="view.canProceed && active" size="x-small" variant="text" prepend-icon="mdi-debug-step-over" :disabled="!!busy" data-testid="repo-work-proceed" @click="askProceed(w)">{{ t('repoWork.proceed') }}</v-btn>
        </div>
        <div class="text-caption mt-1">{{ t('repoWork.waitingHint') }}</div>
      </v-alert>
      <v-alert v-for="x in view.fixesExhausted" :key="x.mrId" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="repo-work-fixes-exhausted">{{ t('repoWork.fixesExhausted', { path: x.path, mr: x.mrIid, n: x.attempts }) }}</v-alert>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="repo-work-error">{{ error }}</v-alert>
      <v-alert v-if="mrNotice" type="info" variant="tonal" density="compact" class="mb-3" closable data-testid="mr-check-notice" @click:close="mrNotice = ''">{{ mrNotice }}</v-alert>
      <div v-for="r in view.repos" :key="r.repoId" class="rw-repo" data-testid="repo-work-row" :data-path="r.path" :data-status="r.status">
        <div class="rw-row">
          <span class="rw-path">
            <v-chip v-if="r.order" size="x-small" variant="outlined" class="mr-1">{{ t('repoWork.order', { n: r.order }) }}</v-chip>
            <a :href="r.webUrl" target="_blank" rel="noopener noreferrer">{{ r.path }}</a>
          </span>
          <span class="d-inline-flex align-center ga-1">
            <v-chip v-if="r.readiness && r.status === 'in_review'" size="x-small" :color="READY_COLOR[r.readiness]" variant="outlined" data-testid="repo-work-readiness" :data-readiness="r.readiness">{{ t(`repoWork.readiness.${r.readiness}`) }}</v-chip>
            <v-chip size="x-small" :color="STATUS_COLOR[r.status]" variant="tonal" :prepend-icon="STATUS_ICON[r.status]" data-testid="repo-work-status">{{ t(`repoWork.status.${r.status}`) }}</v-chip>
          </span>
        </div>
        <div v-if="afterText(r)" class="text-caption text-medium-emphasis" data-testid="repo-work-after">{{ afterText(r) }}</div>
        <div v-if="r.proceeded" class="rw-reason rw-reason--none text-body-2" data-testid="repo-work-proceeded">
          {{ t('repoWork.proceeded', { name: r.proceeded.by ?? '—', reason: r.proceeded.reason }) }}
          <span v-if="r.proceeded.expired" class="text-caption text-medium-emphasis" data-testid="repo-work-proceeded-expired">{{ t('repoWork.proceededExpired') }}</span>
          <v-btn v-if="view.canProceed && active" size="x-small" variant="text" :loading="busy === r.repoId" data-testid="repo-work-proceed-undo" @click="proceed(r.repoId, null)">{{ t('repoWork.proceedUndo') }}</v-btn>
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
            <StatusChip v-if="mr.state === 'opened' && !mr.pipelineKnown" kind="pipeline" value="pending" size="x-small" :label="t('repoWork.mrPipelineChecking')" data-testid="repo-work-mr-pipeline" data-pipeline="checking" />
            <StatusChip v-else-if="mr.pipeline !== 'none' || mr.state === 'opened'" kind="pipeline" :value="mr.pipeline" size="x-small" :label="t(`gitlab.pipeline.${mr.pipeline}`)" data-testid="repo-work-mr-pipeline" :data-pipeline="mr.pipeline" />
          </span>
          <WorkItemMrCheck v-if="view.canEdit && mr.state === 'opened'" :merge-request-id="mr.id" :iid="mr.mrIid" @checked="checked" />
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
    <AppDialog v-model="proceedOpen" :title="t('repoWork.proceedTitle', { path: proceedFor?.path ?? '' })" size="form" :busy="!!busy" :dirty="!!proceedReason.trim()">
      <p class="text-body-2 mb-3">{{ t('repoWork.proceedHint') }}</p>
      <v-textarea v-model="proceedReason" :label="t('repoWork.reasonLabel')" rows="3" auto-grow counter="500" maxlength="500" data-testid="repo-work-proceed-reason" />
      <template #actions>
        <v-btn variant="text" @click="proceedFor = null">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :disabled="proceedReason.trim().length < 3" :loading="!!busy" data-testid="repo-work-proceed-save" @click="proceedFor && proceed(proceedFor.repoId, proceedReason.trim(), proceedFor)">{{ t('repoWork.proceed') }}</v-btn>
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
