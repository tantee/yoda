<script setup lang="ts">
import type { PhaseBranchMode, PhaseInput, PhasePlanView, PhaseView } from '@yoda/shared'
import { FEATURE_FLAG } from '@yoda/shared'
import { useMrChecked } from '~/composables/useMrChecked'
import { localized } from '~/utils/localized'
import { moveRow, removeRow, splitRow } from '~/utils/phases'

/**
 * Development phases (เฟสการพัฒนา, 1.53.0): the item's phase plan and its line of development. A timeline of the
 * phases (เฟส 1/3 …), each with its state, its own work item, merge requests and checks; PMs, SAs and stream leads ask
 * the AI for a plan, confirm or change it (add, split, reorder, cancel, with a reason once confirmed) or run the step as
 * one. Hidden when the workflow has no step that repeats per phase.
 */
const props = defineProps<{ workItemId: string; active: boolean; projectId?: string; itemTitle?: string }>()
const emit = defineEmits<{ changed: [] }>()

const { t, locale } = useI18n()
const api = useApi()
const view = ref<PhasePlanView | null>(null)
const error = ref('')
const busy = ref(false)

let seq = 0
async function load() {
  const mine = ++seq
  try {
    const v = await api<PhasePlanView>(`/work-items/${props.workItemId}/phases`)
    if (mine !== seq) return
    view.value = v
    error.value = ''
  } catch (e) {
    if (mine === seq) error.value = t(errorKey(e))
  }
}
defineExpose({ reload: load })
onMounted(load)
const { notice: mrNotice, checked } = useMrChecked(load, () => emit('changed'))

const plan = computed(() => view.value?.plan ?? null)
const live = computed(() => (view.value?.phases ?? []).filter(p => p.state !== 'cancelled'))
const shown = computed(() => !!view.value?.stepKey && (!!plan.value || view.value.canPlan))
const done = computed(() => live.value.filter(p => p.state === 'done').length)
const canPlan = computed(() => !!view.value?.canPlan && props.active)
// Work across projects (1.109.0): a phase that waits on another project, and asking one for this phase.
const xpFor = ref<{ id: string; title: string } | null>(null)
const xpKey = ref(0)
const started = computed(() => (view.value?.phases ?? []).some(p => !!p.child))
const confirmed = computed(() => plan.value?.state === 'confirmed')
const numberOf = (p: PhaseView) => live.value.indexOf(p) + 1
const titleOf = (id: string) => view.value?.phases.find(p => p.id === id)?.title ?? ''

async function act(fn: () => Promise<PhasePlanView>): Promise<boolean> {
  busy.value = true
  error.value = ''
  try {
    view.value = await fn()
    emit('changed')
    return true
  } catch (e) {
    error.value = t(errorKey(e), errorParams(e, t))
    return false
  } finally {
    busy.value = false
  }
}
/** Replacing a confirmed plan with a new AI plan needs a reason (recorded); otherwise the AI is asked at once. */
function propose() {
  if (confirmed.value) return askReason({ kind: 'replan' })
  return act(() => api<PhasePlanView>(`/work-items/${props.workItemId}/phases/propose`, { method: 'POST' }))
}

// --- Run as one / cancel a phase (a reason) -----------------------------------------------------------------
const reasonOpen = ref(false)
const reasonFor = ref<{ kind: 'single' } | { kind: 'replan' } | { kind: 'cancel'; phase: PhaseView } | null>(null)
const reason = ref('')
function askReason(r: NonNullable<typeof reasonFor.value>) {
  reasonFor.value = r
  reason.value = ''
  reasonOpen.value = true
}
const reasonNeeded = computed(() => reasonFor.value?.kind === 'cancel' || confirmed.value)
async function submitReason() {
  const r = reasonFor.value
  if (!r || (reasonNeeded.value && !reason.value.trim())) return
  const body = { reason: reason.value.trim() }
  const ok = await act(() =>
    r.kind === 'single'
      ? api<PhasePlanView>(`/work-items/${props.workItemId}/phases/single`, { method: 'POST', body })
      : r.kind === 'replan'
        ? api<PhasePlanView>(`/work-items/${props.workItemId}/phases/propose`, { method: 'POST', body })
        : api<PhasePlanView>(`/work-items/${props.workItemId}/phases/${r.phase.id}/cancel`, { method: 'POST', body }),
  )
  if (ok) reasonOpen.value = false
}

// --- The plan editor ----------------------------------------------------------------------------------------
type Row = PhaseInput & { key: string; locked: boolean }
const editOpen = ref(false)
const rows = ref<Row[]>([])
const branchMode = ref<PhaseBranchMode>('after-merge')
const editReason = ref('')
let keySeq = 0
const newKey = () => `n${++keySeq}`

function openEditor() {
  const list = live.value
  rows.value = list.map(p => ({
    key: p.id,
    id: p.id,
    title: p.title,
    scope: p.scope,
    acceptance: p.acceptance,
    testCases: p.testCases,
    dependsOn: p.dependsOn.map(d => list.findIndex(x => x.id === d)).filter(i => i >= 0),
    shipsSeparately: p.shipsSeparately,
    featureFlag: p.featureFlag,
    branchMode: p.branchMode,
    repoIds: p.repos.map(r => r.id),
    locked: !!p.child,
  }))
  if (rows.value.length < 2) {
    while (rows.value.length < 2) rows.value.push(blank(rows.value.length))
  }
  branchMode.value = plan.value?.branchMode ?? 'after-merge'
  editReason.value = ''
  error.value = ''
  editOpen.value = true
}
function blank(at: number, from?: Row): Row {
  return { key: newKey(), title: '', scope: '', acceptance: '', testCases: '', dependsOn: at > 0 ? [at - 1] : [], shipsSeparately: false, featureFlag: null, branchMode: null, repoIds: [], locked: false, ...(from?.id ? { splitFrom: from.id } : {}) }
}
function move(i: number, by: -1 | 1) {
  rows.value = moveRow(rows.value, i, by)
}
function remove(i: number) {
  rows.value = removeRow(rows.value, i)
}
function add() {
  rows.value = [...rows.value, blank(rows.value.length)]
}
function split(i: number) {
  rows.value = splitRow(rows.value, i, blank(i + 1, rows.value[i]))
}
/* 1.67.0: work across repositories: each phase picks the one repository it works. */
/* The picker shows with two or more linked repositories; a phase must pick one when two or more are planned (or picked). */
const planRepos = computed(() => (view.value?.repos ?? []).filter(r => r.scope !== 'no_change'))
const multiRepo = computed(() => planRepos.value.length >= 2)
const repoItems = computed(() => planRepos.value.map(r => ({ value: r.id, title: r.path, subtitle: r.role ?? undefined })))
const repoRequired = computed(() => (view.value?.repos ?? []).filter(r => r.scope === 'change').length >= 2 || new Set(rows.value.flatMap(x => x.repoIds)).size >= 2)
const repoOk = (r: Row) => !repoRequired.value || r.repoIds.length === 1
const depItems = (i: number) => rows.value.slice(0, i).map((r, k) => ({ value: k, title: `${t('phases.phaseN', { n: k + 1 })} ${r.title}` }))
const flagOk = (r: Row) => !r.shipsSeparately || (!!r.featureFlag && FEATURE_FLAG.test(r.featureFlag))
const editValid = computed(
  () => rows.value.length >= 2 && rows.value.every(r => r.title.trim() && flagOk(r) && repoOk(r)) && (!confirmed.value || !!editReason.value.trim()),
)
async function save() {
  if (!editValid.value) return
  const phases = rows.value.map(({ key: _k, locked: _l, ...r }) => ({ ...r, featureFlag: r.shipsSeparately ? r.featureFlag : null }))
  const ok = await act(() =>
    api<PhasePlanView>(`/work-items/${props.workItemId}/phases`, { method: 'PUT', body: { phases, branchMode: branchMode.value, reason: editReason.value.trim() } }),
  )
  if (ok) editOpen.value = false
}
/** Confirm the AI's proposal as it is. */
async function confirmAsIs() {
  openEditor()
  editOpen.value = false
  await save()
}
const branchItems = computed(() => [
  { value: 'after-merge', title: t('phases.branch.after-merge') },
  { value: 'stacked', title: t('phases.branch.stacked') },
])
const phaseBranchItems = computed(() => [{ value: null, title: t('phases.branch.plan') }, ...branchItems.value])
</script>

<template>
  <section v-if="shown || error" id="phases" class="mb-6" aria-labelledby="wi-phases-title" data-testid="phase-panel">
    <h2 id="wi-phases-title" class="text-subtitle-1 wi-section-title d-flex align-center ga-2 flex-wrap">
      {{ t('phases.title') }}
      <span v-if="live.length" class="ph-count tabular-nums">{{ t('phases.progress', { done, total: live.length }) }}</span>
      <StatusChip v-if="plan" kind="phasePlan" :value="plan.state" size="x-small" data-testid="phase-plan-state" />
    </h2>
    <v-card>
      <div class="ph-body">
        <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" closable data-testid="phase-error" @click:close="error = ''">{{ error }}</v-alert>

        <v-alert v-if="mrNotice" type="info" variant="tonal" density="compact" class="mb-3" closable data-testid="mr-check-notice" @click:close="mrNotice = ''">{{ mrNotice }}</v-alert>
        <template v-if="view">
          <!-- 1.64.0: how the AI plans the phases step by step (live while it works); whoever may plan may stop it. -->
          <AiWorkLog v-if="plan" :work-item-id="workItemId" :can-stop="canPlan" class="mb-3" @ended="load" />
          <p v-if="!plan" class="text-body-2 text-medium-emphasis mb-3" data-testid="phase-none">
            {{ t('phases.none', { step: view.stepName ? localized(view.stepName, locale) : '' }) }}
          </p>
          <p v-else-if="plan.state === 'planning'" class="text-body-2 mb-3" data-testid="phase-planning">{{ t('phases.planning') }}</p>
          <p v-else-if="plan.state === 'single'" class="text-body-2 text-medium-emphasis mb-3" data-testid="phase-single">{{ t('phases.single') }}</p>
          <v-alert
            v-else-if="plan.state === 'proposed'"
            color="warning-soft"
            variant="flat"
            density="compact"
            icon="mdi-creation-outline"
            class="mb-3"
            data-testid="phase-proposed"
          >
            <div class="font-weight-medium">{{ t('phases.proposed') }}</div>
            <div v-if="view.stepStarted" class="text-body-2">{{ t('phases.stepStarted') }}</div>
          </v-alert>
          <p v-if="plan?.reason && plan.state !== 'confirmed'" class="text-body-2 text-medium-emphasis mb-3" data-testid="phase-reason">
            <v-icon icon="mdi-creation-outline" size="16" aria-hidden="true" /> {{ localized(plan.reason, locale) }}
          </p>
          <p v-if="confirmed" class="text-caption text-medium-emphasis mb-3" data-testid="phase-confirmed">
            {{ plan!.confirmedByName ? t('phases.confirmedBy', { name: plan!.confirmedByName }) : t('phases.confirmedByAi') }}
            · {{ t(`phases.branch.${plan!.branchMode}`) }}
          </p>

          <ol v-if="view.phases.length" class="ph-line" data-testid="phase-timeline">
            <li v-for="p in view.phases" :key="p.id" class="ph-item" :class="`ph-item--${p.state}`" data-testid="phase-row" :data-state="p.state">
              <span class="ph-node" aria-hidden="true">{{ p.state === 'cancelled' ? '–' : numberOf(p) }}</span>
              <div class="ph-content">
                <div class="action-line">
                  <span class="ph-label">{{ p.state === 'cancelled' ? t('phases.cancelledLabel') : t('phases.label', { n: numberOf(p), total: live.length }) }}</span>
                  <span class="font-weight-medium">{{ p.title }}</span>
                  <StatusChip kind="phase" :value="p.state" size="x-small" />
                  <v-chip v-if="p.shipsSeparately" size="x-small" variant="tonal" color="info" prepend-icon="mdi-flag-outline" data-testid="phase-ships">
                    {{ t('phases.shipsAlone', { flag: p.featureFlag }) }}
                  </v-chip>
                  <v-chip v-for="r in p.repos" :key="r.id" size="x-small" variant="outlined" prepend-icon="mdi-source-repository" data-testid="phase-repo-chip">{{ r.path }}</v-chip>
                  <v-chip v-if="(p.branchMode ?? plan?.branchMode) === 'stacked' && p.dependsOn.length" size="x-small" variant="outlined" prepend-icon="mdi-source-branch">{{ t('phases.stackedChip') }}</v-chip>
                </div>
                <div v-if="p.wait" class="text-caption text-medium-emphasis mt-1" data-testid="phase-wait">
                  {{ t(`phases.wait.${p.wait}`, { phases: p.dependsOn.map(titleOf).join(', ') }) }}
                </div>
                <XpDependencies :key="`${p.id}:${xpKey}`" :work-item-id="workItemId" :phase-id="p.id" class="mt-1" @changed="load" />
                <div v-if="p.cancelReason" class="text-caption text-medium-emphasis mt-1">{{ t('phases.cancelReason', { reason: p.cancelReason === 'work_item_cancelled' ? t('phases.itemCancelled') : p.cancelReason }) }}</div>
                <div v-if="p.scope" class="text-body-2 text-medium-emphasis mt-1 ph-pre">{{ p.scope }}</div>

                <div v-if="p.child" class="ph-checks mt-2" data-testid="phase-checks">
                  <NuxtLink :to="`/work-items/${p.child.id}`" class="ph-link" data-testid="phase-child-link">
                    <v-icon icon="mdi-file-tree-outline" size="16" aria-hidden="true" />{{ t('phases.openItem') }}
                  </NuxtLink>
                  <span v-for="x in p.child.tasks" :key="x.key" class="d-inline-flex align-center ga-1">
                    <span class="text-caption">{{ localized(x.title, locale) }}</span>
                    <StatusChip kind="task" :value="x.state" size="x-small" />
                  </span>
                </div>
                <div v-for="m in p.mrs" :key="m.id" class="ph-mr mt-1" data-testid="phase-mr">
                  <a :href="m.url" target="_blank" rel="noopener noreferrer" class="ph-link">
                    <v-icon icon="mdi-source-pull" size="16" aria-hidden="true" />{{ m.repoPath }}!{{ m.mrIid }}
                  </a>
                  <StatusChip kind="mr" :value="m.state" size="x-small" />
                  <StatusChip v-if="m.pipeline !== 'none'" kind="pipeline" :value="m.pipeline" size="x-small" />
                  <code class="text-caption">{{ m.sourceBranch }}</code>
                  <WorkItemMrCheck v-if="canPlan && m.state === 'opened'" :merge-request-id="m.id" :iid="m.mrIid" @checked="checked" />
                </div>
              </div>
              <div v-if="canPlan && confirmed && p.state !== 'done' && p.state !== 'cancelled'" class="ph-actions">
                <v-btn size="small" variant="text" prepend-icon="mdi-transit-connection-variant" :disabled="busy" data-testid="phase-xp" @click="xpFor = { id: p.id, title: p.title }">{{ t('xp.send.open') }}</v-btn>
                <v-btn size="small" variant="text" color="error" :disabled="busy" data-testid="phase-cancel" @click="askReason({ kind: 'cancel', phase: p })">{{ t('phases.cancel') }}</v-btn>
              </div>
            </li>
          </ol>

          <div v-if="canPlan" class="d-flex flex-wrap ga-2 mt-3" data-testid="phase-actions">
            <v-btn v-if="plan?.state === 'proposed'" color="primary" variant="flat" :loading="busy" data-testid="phase-confirm" @click="confirmAsIs">{{ t('phases.confirm') }}</v-btn>
            <v-btn
              v-if="plan?.state === 'proposed' || confirmed || plan?.state === 'single' || !plan"
              :variant="plan?.state === 'proposed' ? 'outlined' : 'tonal'"
              prepend-icon="mdi-pencil-outline"
              :disabled="busy"
              data-testid="phase-edit"
              @click="openEditor"
            >{{ confirmed ? t('phases.change') : plan?.state === 'proposed' ? t('phases.editFirst') : t('phases.planByHand') }}</v-btn>
            <v-btn v-if="!started && plan?.state !== 'planning'" variant="text" prepend-icon="mdi-creation-outline" :loading="busy" data-testid="phase-propose" @click="propose">{{ t('phases.askAi') }}</v-btn>
            <v-btn v-if="!started && plan && plan.state !== 'single'" variant="text" :disabled="busy" data-testid="phase-single-btn" @click="askReason({ kind: 'single' })">{{ t('phases.runAsOne') }}</v-btn>
          </div>
        </template>
        <v-skeleton-loader v-else type="paragraph" />
      </div>
    </v-card>

    <AppDialog v-model="editOpen" :title="confirmed ? t('phases.changeTitle') : t('phases.planTitle')" size="editor" scrollable :busy="busy" data-testid="phase-editor">
      <p class="text-body-2 text-medium-emphasis mb-3">{{ t('phases.editorHint') }}</p>
      <v-select v-model="branchMode" :items="branchItems" :label="t('phases.branchMode')" :hint="t('phases.branchHint')" persistent-hint class="mb-4" data-testid="phase-branch-mode" />
      <div v-for="(r, i) in rows" :key="r.key" class="ph-edit-row" data-testid="phase-edit-row">
        <div class="d-flex align-center ga-2 mb-2">
          <span class="ph-node" aria-hidden="true">{{ i + 1 }}</span>
          <span class="font-weight-medium">{{ t('phases.phaseN', { n: i + 1 }) }}</span>
          <v-chip v-if="r.locked" size="x-small" variant="tonal">{{ t('phases.lockedChip') }}</v-chip>
          <v-chip v-if="r.splitFrom" size="x-small" variant="outlined">{{ t('phases.splitChip') }}</v-chip>
          <v-spacer />
          <v-btn icon="mdi-arrow-up" size="x-small" variant="text" :disabled="i === 0" :aria-label="t('phases.moveUp')" @click="move(i, -1)" />
          <v-btn icon="mdi-arrow-down" size="x-small" variant="text" :disabled="i === rows.length - 1" :aria-label="t('phases.moveDown')" @click="move(i, 1)" />
          <v-btn icon="mdi-call-split" size="x-small" variant="text" :disabled="r.locked" :aria-label="t('phases.split')" :title="t('phases.split')" data-testid="phase-split" @click="split(i)" />
          <v-btn icon="mdi-delete-outline" size="x-small" variant="text" :disabled="r.locked" :aria-label="t('phases.remove')" :title="t('phases.remove')" @click="remove(i)" />
        </div>
        <div class="ph-fields">
          <v-text-field v-model="r.title" :label="t('phases.fieldTitle')" :readonly="r.locked" maxlength="200" data-testid="phase-title" />
          <v-textarea v-model="r.scope" :label="t('phases.fieldScope')" :readonly="r.locked" rows="2" auto-grow />
          <div class="ph-two">
            <v-textarea v-model="r.acceptance" :label="t('phases.fieldAcceptance')" :readonly="r.locked" rows="2" auto-grow />
            <v-textarea v-model="r.testCases" :label="t('phases.fieldTests')" :readonly="r.locked" rows="2" auto-grow />
          </div>
          <v-select
            v-if="multiRepo"
            :model-value="r.repoIds[0] ?? null"
            :items="repoItems"
            :label="t('phases.fieldRepo')"
            :hint="t('phases.repoHint')"
            persistent-hint
            :readonly="r.locked"
            :error-messages="repoOk(r) ? [] : [t('errors.repos.phase_repo_required')]"
            class="mb-2"
            data-testid="phase-repo"
            @update:model-value="(v: string | null) => (r.repoIds = v ? [v] : [])"
          />
          <div class="ph-two">
            <v-select v-model="r.dependsOn" :items="depItems(i)" :label="t('phases.fieldDepends')" :hint="t('phases.dependsHint')" persistent-hint :readonly="r.locked" multiple chips />
            <v-select v-model="r.branchMode" :items="phaseBranchItems" :label="t('phases.fieldBranch')" :readonly="r.locked" />
          </div>
          <div class="ph-two align-center">
            <v-switch v-model="r.shipsSeparately" :label="t('phases.fieldShips')" :readonly="r.locked" color="primary" inset hide-details density="compact" />
            <v-text-field
              v-if="r.shipsSeparately"
              v-model="r.featureFlag"
              :label="t('phases.fieldFlag')"
              :readonly="r.locked"
              :error-messages="flagOk(r) ? [] : [t('phases.flagNeeded')]"
            />
          </div>
        </div>
      </div>
      <v-btn variant="tonal" prepend-icon="mdi-plus" class="mb-4" data-testid="phase-add" @click="add">{{ t('phases.add') }}</v-btn>
      <v-textarea v-if="confirmed" v-model="editReason" :label="t('phases.reason')" :hint="t('phases.reasonHint')" persistent-hint rows="2" auto-grow data-testid="phase-edit-reason" />
      <template #actions>
        <v-btn variant="text" @click="editOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :disabled="!editValid" :loading="busy" data-testid="phase-save" @click="save">{{ confirmed ? t('phases.saveChange') : t('phases.confirm') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog v-model="reasonOpen" :title="reasonFor?.kind === 'cancel' ? t('phases.cancelTitle', { title: reasonFor.phase.title }) : reasonFor?.kind === 'replan' ? t('phases.askAi') : t('phases.runAsOne')" size="form" :busy="busy">
      <p class="text-body-2 mb-3">{{ reasonFor?.kind === 'cancel' ? t('phases.cancelHint') : reasonFor?.kind === 'replan' ? t('phases.replanHint') : t('phases.singleHint') }}</p>
      <v-textarea v-model="reason" :label="reasonNeeded ? t('phases.reason') : t('phases.reasonOptional')" rows="2" auto-grow data-testid="phase-reason-input" />
      <template #actions>
        <v-btn variant="text" @click="reasonOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn :color="reasonFor?.kind === 'cancel' ? 'error' : 'primary'" variant="flat" :disabled="reasonNeeded && !reason.trim()" :loading="busy" data-testid="phase-reason-submit" @click="submitReason">
          {{ reasonFor?.kind === 'cancel' ? t('phases.cancel') : reasonFor?.kind === 'replan' ? t('phases.askAi') : t('phases.runAsOne') }}
        </v-btn>
      </template>
    </AppDialog>
    <XpRequestDialog
      v-if="projectId"
      :model-value="!!xpFor"
      :from-project-id="projectId"
      :blocks="xpFor ? { workItemId, phaseId: xpFor.id, title: itemTitle ?? '', phaseTitle: xpFor.title } : null"
      @update:model-value="v => { if (!v) xpFor = null }"
      @sent="xpKey++; load()"
    />
  </section>
</template>

<style scoped>
.ph-body { padding: 16px; }
.ph-count { font-size: .8125rem; color: rgb(var(--v-theme-on-surface), .64); font-weight: 400; }
.ph-line { list-style: none; margin: 0; padding: 0; position: relative; }
.ph-item { position: relative; display: grid; grid-template-columns: 28px 1fr auto; gap: 12px; padding: 0 0 18px; }
.ph-item:not(:last-child)::before {
  content: '';
  position: absolute;
  left: 13px;
  top: 28px;
  bottom: 0;
  width: 2px;
  background: rgba(var(--v-theme-on-surface), .12);
}
.ph-item--done:not(:last-child)::before { background: rgb(var(--v-theme-success)); }
.ph-node {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  flex: 0 0 28px;
  border-radius: 50%;
  font-size: .8125rem;
  font-weight: 600;
  background: rgba(var(--v-theme-on-surface), .08);
  color: rgb(var(--v-theme-on-surface));
}
.ph-item--running .ph-node { background: rgb(var(--v-theme-info)); color: rgb(var(--v-theme-on-info)); }
.ph-item--done .ph-node { background: rgb(var(--v-theme-success)); color: rgb(var(--v-theme-on-success)); }
.ph-item--held .ph-node { background: rgb(var(--v-theme-warning)); color: rgb(var(--v-theme-on-warning)); }
.ph-item--cancelled { opacity: .6; }
.ph-content { min-width: 0; }
.ph-label { font-size: .75rem; font-weight: 600; letter-spacing: .02em; color: rgba(var(--v-theme-on-surface), .64); }
.ph-pre { white-space: pre-wrap; overflow-wrap: anywhere; }
.ph-checks, .ph-mr { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; }
.ph-link { display: inline-flex; align-items: center; gap: 4px; font-size: .8125rem; overflow-wrap: anywhere; }
.ph-mr code { overflow-wrap: anywhere; }
.ph-actions { align-self: start; }
.ph-edit-row { border: 1px solid rgba(var(--v-theme-on-surface), .12); border-radius: 8px; padding: 12px; margin-bottom: 12px; }
.ph-fields { display: grid; gap: 14px; padding-top: 6px; }
.ph-two { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; align-items: start; }
@media (max-width: 600px) {
  .ph-two { grid-template-columns: 1fr; gap: 14px; }
  .ph-item { grid-template-columns: 28px 1fr; }
  .ph-actions { grid-column: 2; }
}
</style>
