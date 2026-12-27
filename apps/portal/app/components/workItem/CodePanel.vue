<script setup lang="ts">
import type { Repo, WorkItemCode } from '@yoda/shared'
import { useMrChecked } from '~/composables/useMrChecked'
import { closesHint, syncStatusKey } from '~/utils/gitlab'
import { formatDate } from '~/utils/dates'

/** Staff only: the work item page is a staff path; requesters never load /work-items/:id/code. */
/** `canUpdateBranch`: a DEV, the PM or the item's stream lead may merge the target into the branch (D4). */
/** `canImport` (1.47.0): a DEV or PM of the project, or an admin, may import a branch or merge request, or unlink it. */
const props = defineProps<{ workItemId: string; projectId: string; canManage: boolean; active: boolean; canUpdateBranch?: boolean; canImport?: boolean }>()
/** Review comments were sent to the AI: the page reloads (the code task has a new attempt). */
const emit = defineEmits<{ changed: [] }>()

const { t, te, locale } = useI18n()
const api = useApi()
const code = ref<WorkItemCode | null>(null)
const projectRepos = ref<Repo[]>([])
const picked = ref<string[]>([])
const error = ref('')
const busy = ref(false)
/** The repo picker opens from "จัดการ" (or straight away while no repo is picked). */
const managing = ref(false)

/** Repos can be added at any time; a repo whose issue exists can't be removed (the server answers 409). */
const canPick = computed(() => props.canManage && props.active)
/** GitLab writes merge requests `!7`, GitHub pull requests `#7`. */
const changeRef = (mr: { repoId: string; mrIid: number }) => `${code.value?.repos.find(r => r.id === mr.repoId)?.connection?.type === 'github' ? '#' : '!'}${mr.mrIid}`
const withIssue = computed(() => new Set(code.value?.issues.filter(i => i.issueIid !== null).map(i => i.repoId) ?? []))
const repoItemProps = (r: Repo) => (withIssue.value.has(r.id) ? { disabled: true, subtitle: t('gitlab.code.hasIssue') } : {})
const repoPath = (repoId: string) => code.value?.repos.find(r => r.id === repoId)?.pathWithNamespace ?? ''
const hints = computed(() => (code.value?.issues ?? []).map(i => closesHint(i.issueIid)).filter((h): h is string => !!h))
const reasonText = (r: string | null) => (r && te(`events.reason.${r}`) ? t(`events.reason.${r}`) : (r ?? ''))

let seq = 0
async function load() {
  const mine = ++seq
  try {
    const c = await api<WorkItemCode>(`/work-items/${props.workItemId}/code`)
    if (mine !== seq) return
    code.value = c
    picked.value = c.repos.map(r => r.id)
    error.value = ''
  } catch (e) {
    if (mine === seq) error.value = t(errorKey(e))
  }
}

// The project (and so PM rights) loads after the item: fetch the choices once picking becomes possible.
watch(canPick, async (v) => {
  if (!v || projectRepos.value.length) return
  try {
    projectRepos.value = await api<Repo[]>(`/projects/${props.projectId}/repos`)
  } catch (e) {
    error.value = t(errorKey(e))
  }
}, { immediate: true })

const dirty = computed(() => {
  const now = new Set(code.value?.repos.map(r => r.id) ?? [])
  return picked.value.length !== now.size || picked.value.some(id => !now.has(id))
})

async function save() {
  error.value = ''
  busy.value = true
  try {
    seq++
    const repoIds = [...new Set([...picked.value, ...withIssue.value])]
    code.value = await api<WorkItemCode>(`/work-items/${props.workItemId}/repos`, { method: 'PUT', body: { repoIds } })
    picked.value = code.value.repos.map(r => r.id)
    managing.value = false
  } catch (e) {
    const c = (e as { data?: { error?: string } })?.data?.error
    error.value = c === 'invalid_state' ? t('gitlab.code.locked') : t(errorKey(e))
    await load()
  } finally {
    busy.value = false
  }
}

/* 1.47.0: a branch or merge request made outside Yoda, imported into the item. */
const importOpen = ref(false)
const unlinkOpen = ref(false)
const unlinking = ref(false)
const imported = computed(() => code.value?.imported ?? null)
function onImported(c: WorkItemCode) {
  seq++
  code.value = c
  picked.value = c.repos.map(r => r.id)
  emit('changed')
}
async function unlink() {
  unlinking.value = true
  error.value = ''
  try {
    seq++
    code.value = await api<WorkItemCode>(`/work-items/${props.workItemId}/branch-import`, { method: 'DELETE' })
    unlinkOpen.value = false
    emit('changed')
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    unlinking.value = false
  }
}

const reviewComments = ref<{ reload: () => Promise<void> } | null>(null)
async function reloadAll() {
  await Promise.all([load(), reviewComments.value?.reload()])
}

defineExpose({ reload: reloadAll })
// 1.128.5: also on a finished item (a phase whose merge the next one waits for).
const { notice: mrNotice, checked } = useMrChecked(load, () => emit('changed'))
onMounted(load)
</script>

<template>
  <v-card class="mb-4" data-testid="code-panel">
    <div class="code-head">
      <h2 class="text-subtitle-2 d-flex align-center ga-2"><v-icon icon="mdi-source-branch" size="18" aria-hidden="true" />{{ t('gitlab.code.title') }}</h2>
      <v-btn
        v-if="canPick && code && code.repos.length"
        size="small"
        variant="text"
        color="primary"
        :aria-expanded="managing"
        data-testid="code-manage"
        @click="managing = !managing"
      >{{ managing ? t('common.close') : t('gitlab.code.manage') }}</v-btn>
    </div>
    <div class="code-body">
      <v-alert v-if="code && !code.connected" type="info" variant="tonal" density="compact" class="mb-3" data-testid="code-not-connected">{{ t('gitlab.notConnected') }}</v-alert>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="code-error">{{ error }}</v-alert>
      <template v-if="code">
        <div v-if="canPick && (managing || !code.repos.length)" class="d-flex flex-column ga-2 mb-3">
          <v-select
            v-model="picked"
            :items="projectRepos"
            item-title="pathWithNamespace"
            item-value="id"
            :item-props="repoItemProps"
            multiple
            chips
            closable-chips
            :label="t('gitlab.code.repos')"
            :hint="t('gitlab.code.pickHint')"
            persistent-hint
            data-testid="code-repo-picker"
          />
          <div class="d-flex justify-end">
            <v-btn color="primary" variant="flat" size="small" :disabled="!dirty" :loading="busy" data-testid="code-repo-save" @click="save">{{ t('gitlab.code.save') }}</v-btn>
          </div>
        </div>
        <p v-else-if="!code.repos.length" class="text-body-2 text-medium-emphasis mb-2" data-testid="code-no-repos">{{ t('gitlab.code.noRepos') }}</p>

        <template v-if="code.issues.length">
          <h3 class="code-label">Repository</h3>
          <div v-for="i in code.issues" :key="i.repoId" class="code-row" data-testid="code-issue">
            <span class="code-repo">{{ i.pathWithNamespace }}</span>
            <span class="code-row__end">
              <a v-if="i.issueIid !== null && i.issueUrl" :href="i.issueUrl" target="_blank" rel="noopener noreferrer" class="text-body-2" data-testid="code-issue-link">#{{ i.issueIid }}</a>
              <span v-else class="text-medium-emphasis text-caption">{{ t('gitlab.code.noIssue') }}</span>
              <StatusChip kind="sync" :value="i.status" size="x-small" :label="t(syncStatusKey(i.status), { reason: reasonText(i.error) })" data-testid="code-sync" :data-status="i.status" />
            </span>
          </div>
          <div v-if="hints.length" class="text-caption text-medium-emphasis mt-1" data-testid="code-closes-hint">
            <i18n-t keypath="gitlab.code.closesHint" tag="span">
              <template #hint><template v-for="(h, n) in hints" :key="h"><template v-if="n"> / </template><code>{{ h }}</code></template></template>
            </i18n-t>
          </div>
        </template>

        <div v-if="imported" class="code-import mt-3" data-testid="code-imported">
          <h3 class="code-label">{{ t('branchImport.card.title') }}</h3>
          <div class="code-row">
            <code class="code-repo">{{ imported.branch }}</code>
            <span class="code-row__end">
              <v-chip v-if="imported.writable" size="x-small" color="success" variant="tonal" data-testid="code-imported-writable">{{ t('branchImport.card.aiWrites') }}</v-chip>
              <v-chip v-else size="x-small" variant="tonal" data-testid="code-imported-readonly">{{ t('branchImport.card.peopleWrite') }}</v-chip>
            </span>
          </div>
          <div class="text-caption text-medium-emphasis">
            {{ imported.pathWithNamespace }} · {{ t('branchImport.card.author', { author: imported.author ?? '—' }) }} · {{ t('branchImport.card.by', { name: imported.importedByName ?? '—', date: formatDate(imported.importedAt, locale) }) }}
          </div>
          <div class="text-caption mt-1" data-testid="code-imported-writers">
            {{ t('branchImport.card.writers') }}:
            <template v-if="imported.authors.people.length">{{ imported.authors.people.map(p => p.name).join(', ') }}</template>
            <span v-else class="text-medium-emphasis">—</span>
            <v-chip v-if="imported.authors.unknown.length" size="x-small" color="warning" variant="tonal" class="ml-1" data-testid="code-imported-unknown" :title="imported.authors.unknown.join(', ')">
              {{ t('branchImport.card.unknownWriters', { n: imported.authors.unknown.length }) }}
            </v-chip>
            <v-chip v-if="!imported.authors.complete" size="x-small" color="warning" variant="tonal" class="ml-1" data-testid="code-imported-incomplete">{{ t('branchImport.card.writersIncomplete') }}</v-chip>
          </div>
          <div class="text-caption mt-1">
            <NuxtLink v-if="imported.summaryEntryId" :to="`/projects/${projectId}/knowledge/${imported.summaryEntryId}`" data-testid="code-imported-summary">{{ t('branchImport.card.summary') }}</NuxtLink>
            <span v-else class="text-medium-emphasis">{{ t('branchImport.card.summaryPending') }}</span>
          </div>
          <div v-if="canImport && active" class="d-flex justify-end">
            <v-btn size="small" variant="text" color="error" data-testid="code-imported-unlink" @click="unlinkOpen = true">{{ t('branchImport.card.unlink') }}</v-btn>
          </div>
        </div>
        <div v-else-if="canImport && active && code.connected" class="d-flex justify-end mt-2">
          <v-btn size="small" variant="tonal" color="primary" prepend-icon="mdi-source-pull" data-testid="code-import" @click="importOpen = true">{{ t('branchImport.open') }}</v-btn>
        </div>

        <h3 class="code-label mt-3">{{ t('gitlab.code.mergeRequests') }}</h3>
        <v-alert v-if="mrNotice" type="info" variant="tonal" density="compact" class="mb-3" closable data-testid="mr-check-notice" @click:close="mrNotice = ''">{{ mrNotice }}</v-alert>
        <p v-if="!code.mergeRequests.length" class="text-medium-emphasis text-caption mb-0" data-testid="code-no-mrs">{{ t('gitlab.code.noMrs') }}</p>
        <div v-for="mr in code.mergeRequests" :key="mr.id" class="code-mr" data-testid="code-mr">
          <div class="code-row">
            <a :href="mr.url" target="_blank" rel="noopener noreferrer" class="code-mr__title">{{ changeRef(mr) }} {{ mr.title }}</a>
            <span class="code-row__end">
              <StatusChip v-if="mr.pipeline !== 'none'" kind="pipeline" :value="mr.pipeline" size="x-small" :label="t(`gitlab.pipeline.${mr.pipeline}`)" data-testid="code-mr-pipeline" />
            </span>
          </div>
          <div class="text-caption text-medium-emphasis d-flex align-center flex-wrap ga-2">
            {{ repoPath(mr.repoId) }}
            <StatusChip kind="mr" :value="mr.state" size="x-small" data-testid="code-mr-state" :data-state="mr.state" />
            <WorkItemMrCheck v-if="canUpdateBranch && mr.state === 'opened'" :merge-request-id="mr.id" :iid="mr.mrIid" @checked="checked" />
          </div>
          <WorkItemMrHealth v-if="mr.health" :merge-request-id="mr.id" :health="mr.health" :open="mr.state === 'opened'" :can-update="canUpdateBranch && active" @updated="load" />
        </div>
        <WorkItemReviewComments v-if="code.mergeRequests.length" ref="reviewComments" :work-item-id="workItemId" @sent="emit('changed')" />
      </template>
    </div>
    <WorkItemImportBranchDialog v-if="canImport" v-model="importOpen" :project-id="projectId" :work-item-id="workItemId" @imported="onImported" />
    <ConfirmDialog
      v-model="unlinkOpen"
      :title="t('branchImport.card.unlinkTitle')"
      :text="t('branchImport.card.unlinkText', { branch: imported?.branch ?? '' })"
      :confirm-label="t('branchImport.card.unlink')"
      :busy="unlinking"
      :error="error"
      destructive
      confirm-testid="code-imported-unlink-confirm"
      @confirm="unlink"
    />
  </v-card>
</template>

<style scoped>
.code-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 48px; padding: 8px 16px;
  border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
}
.code-head h2 { margin: 0; font-weight: 600; }
.code-body { padding: 16px; min-width: 0; }
.code-label { font-size: .75rem; font-weight: 500; margin: 0 0 4px; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.code-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 4px 8px; padding: 4px 0; }
.code-row__end { display: inline-flex; align-items: center; gap: 6px; }
.code-repo { font-size: .875rem; min-width: 0; overflow-wrap: anywhere; }
.code-mr { padding: 6px 0; }
.code-mr + .code-mr { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.code-mr__title { font-size: .875rem; min-width: 0; overflow-wrap: anywhere; }
.code-import { padding: 8px 12px; border-radius: 8px; background: rgba(var(--v-theme-primary), .06); }
</style>
