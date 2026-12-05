<script setup lang="ts">
import type { BranchImportPreview, ImportStartSteps, LocalizedText, Repo, WorkItemCode, WorkItemDetail } from '@yoda/shared'
import { localized } from '~/utils/localized'

/**
 * 1.47.0: import a branch or merge request made outside Yoda. With `workItemId` it goes into that item (the item's
 * Code card); without, it makes a new work item (the project's Repositories tab). The person pastes a merge/pull
 * request URL or picks one of the project's repos and a branch, sees what Yoda found (and what blocks it), picks the
 * step to start from, and confirms. Yoda only reads the code host here.
 */
const props = defineProps<{ modelValue: boolean; projectId: string; workItemId?: string }>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; imported: [WorkItemCode]; created: [WorkItemDetail] }>()

const { t, locale } = useI18n()
const api = useApi()

const mode = ref<'url' | 'branch'>('url')
const url = ref('')
const repoId = ref<string | null>(null)
const branch = ref<string | null>(null)
const repos = ref<Repo[]>([])
const branches = ref<string[]>([])
const branchSearch = ref('')
const preview = ref<BranchImportPreview | null>(null)
const steps = ref<ImportStartSteps | null>(null)
const startStep = ref<string | null>(null)
const waiveReason = ref('')
const templates = ref<{ key: string; name: LocalizedText }[]>([])
const templateKey = ref<string | null>(null)
const title = ref('')
const busy = ref(false)
const looking = ref(false)
const error = ref('')

const isNew = computed(() => !props.workItemId)
const source = computed(() => (mode.value === 'url' ? { url: url.value.trim() } : { repoId: repoId.value ?? undefined, branch: (branch.value ?? '').trim() }))
const canLook = computed(() => (mode.value === 'url' ? /^https?:\/\/\S+$/.test(url.value.trim()) : !!repoId.value && !!(branch.value ?? '').trim()))
const blocked = computed(() => !!preview.value?.problems.length)
// The required reviews and approvals the chosen start step passes: only a PM or an admin may waive them, with a reason.
const waives = computed(() => steps.value?.steps.find(s => s.key === startStep.value)?.waives ?? [])
const reasonOk = computed(() => !waives.value.length || waiveReason.value.trim().length >= 5)
const canSubmit = computed(() => !!preview.value && !blocked.value && reasonOk.value && (!isNew.value || (!!templateKey.value && !!startStep.value)))
const stepItems = computed(() => (steps.value?.steps ?? []).map(s => ({
  value: s.key,
  title: localized(s.name, locale.value)
    + (s.key === steps.value?.current ? ` (${t('branchImport.currentStep')})` : '')
    + (s.waives.length && !steps.value?.canWaive ? ` (${t('branchImport.needsPm')})` : ''),
  props: { disabled: !!s.waives.length && !steps.value?.canWaive },
})))
/** The furthest step that passes no required approval (the server's default for a new item). */
const furthestFree = (list: ImportStartSteps['steps']) => [...list].reverse().find(s => !s.waives.length)?.key ?? null
const templateItems = computed(() => templates.value.map(o => ({ value: o.key, title: localized(o.name, locale.value) })))
const shortSha = (s: string | null) => (s ? s.slice(0, 10) : '—')

watch(() => props.modelValue, async (open) => {
  if (!open) return
  mode.value = 'url'
  url.value = ''
  branch.value = null
  preview.value = null
  error.value = ''
  title.value = ''
  startStep.value = null
  waiveReason.value = ''
  try {
    repos.value = await api<Repo[]>(`/projects/${props.projectId}/repos`)
    repoId.value = repos.value[0]?.id ?? null
    if (props.workItemId) {
      steps.value = await api<ImportStartSteps>(`/work-items/${props.workItemId}/branch-import/steps`)
      startStep.value = steps.value.current && steps.value.steps.some(s => s.key === steps.value!.current) ? steps.value.current : null
    } else {
      templates.value = await api<{ key: string; name: LocalizedText }[]>(`/projects/${props.projectId}/workflow-templates`)
      templateKey.value = null
      steps.value = null
    }
  } catch (e) {
    error.value = t(errorKey(e))
  }
})

// A new item: the steps come from the workflow chosen; without a code step the workflow cannot take an import.
watch(templateKey, async (key) => {
  if (!key || props.workItemId) return
  try {
    steps.value = await api<ImportStartSteps>(`/projects/${props.projectId}/branch-imports/steps?templateKey=${encodeURIComponent(key)}`)
    startStep.value = furthestFree(steps.value.steps)
  } catch (e) {
    error.value = t(errorKey(e))
  }
})

let branchSeq = 0
watch([repoId, branchSearch], async ([r, q]) => {
  if (!r || mode.value !== 'branch') return
  const mine = ++branchSeq
  try {
    const list = await api<string[]>(`/projects/${props.projectId}/repos/${r}/branches?q=${encodeURIComponent(q ?? '')}`)
    if (mine === branchSeq) branches.value = list
  } catch {
    if (mine === branchSeq) branches.value = []
  }
})
watch(mode, () => {
  preview.value = null
  if (mode.value === 'branch') branchSearch.value = ''
})
watch(source, () => {
  preview.value = null
})

async function look() {
  if (!canLook.value) return
  looking.value = true
  error.value = ''
  try {
    preview.value = await api<BranchImportPreview>(`/projects/${props.projectId}/branch-imports/preview`, {
      method: 'POST',
      body: { source: source.value, ...(props.workItemId ? { workItemId: props.workItemId } : {}) },
    })
    if (isNew.value && !title.value) title.value = preview.value.mergeRequest?.title ?? preview.value.branch
  } catch (e) {
    preview.value = null
    error.value = t(errorKey(e))
  } finally {
    looking.value = false
  }
}

async function submit() {
  if (!canSubmit.value || !preview.value) return
  busy.value = true
  error.value = ''
  try {
    if (props.workItemId) {
      const code = await api<WorkItemCode>(`/work-items/${props.workItemId}/branch-import`, {
        method: 'POST',
        body: {
          source: source.value,
          headSha: preview.value.headSha,
          ...(startStep.value && startStep.value !== steps.value?.current ? { startStep: startStep.value } : {}),
          ...(waives.value.length ? { waiveReason: waiveReason.value.trim() } : {}),
        },
      })
      emit('update:modelValue', false)
      emit('imported', code)
    } else {
      const item = await api<WorkItemDetail>(`/projects/${props.projectId}/branch-imports`, {
        method: 'POST',
        body: {
          source: source.value,
          headSha: preview.value.headSha,
          templateKey: templateKey.value,
          title: title.value.trim() || undefined,
          startStep: startStep.value ?? undefined,
          ...(waives.value.length ? { waiveReason: waiveReason.value.trim() } : {}),
        },
      })
      emit('update:modelValue', false)
      emit('created', item)
    }
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog
    :model-value="modelValue"
    :title="isNew ? t('branchImport.newTitle') : t('branchImport.title')"
    size="editor"
    :busy="busy"
    :dirty="!!preview"
    data-testid="branch-import-dialog"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <p class="text-body-2 mb-4">{{ t('branchImport.hint') }}</p>
    <v-btn-toggle v-model="mode" mandatory density="compact" color="primary" variant="outlined" class="mb-4" data-testid="branch-import-mode">
      <v-btn value="url">{{ t('branchImport.byUrl') }}</v-btn>
      <v-btn value="branch">{{ t('branchImport.byBranch') }}</v-btn>
    </v-btn-toggle>

    <div class="d-flex flex-wrap align-start ga-2 mb-2">
      <v-text-field
        v-if="mode === 'url'"
        v-model="url"
        :label="t('branchImport.url')"
        :placeholder="t('branchImport.urlPlaceholder')"
        inputmode="url"
        class="bi-grow"
        autofocus
        data-testid="branch-import-url"
        @keydown.enter="look"
      />
      <template v-else>
        <v-select v-model="repoId" :items="repos" item-title="pathWithNamespace" item-value="id" :label="t('branchImport.repo')" class="bi-repo" data-testid="branch-import-repo" />
        <v-combobox
          v-model="branch"
          v-model:search="branchSearch"
          :items="branches"
          :label="t('branchImport.branch')"
          class="bi-grow"
          data-testid="branch-import-branch"
        />
      </template>
      <v-btn color="primary" variant="tonal" class="mt-2" :disabled="!canLook" :loading="looking" data-testid="branch-import-look" @click="look">{{ t('branchImport.look') }}</v-btn>
    </div>

    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="branch-import-error">{{ error }}</v-alert>

    <template v-if="preview">
      <v-sheet border rounded class="pa-3 mb-3" data-testid="branch-import-preview">
        <div class="d-flex align-center flex-wrap ga-2 mb-1">
          <v-icon icon="mdi-source-branch" size="18" aria-hidden="true" />
          <code class="bi-branch">{{ preview.branch }}</code>
          <span class="text-caption text-medium-emphasis">{{ preview.pathWithNamespace }} · {{ t('branchImport.head') }} {{ shortSha(preview.headSha) }}<template v-if="preview.baseBranch"> · {{ t('branchImport.base') }} {{ preview.baseBranch }}</template></span>
        </div>
        <div v-if="preview.mergeRequest" class="text-body-2 mb-1" data-testid="branch-import-mr">
          <a :href="preview.mergeRequest.url" target="_blank" rel="noopener noreferrer">{{ preview.hostType === 'github' ? '#' : '!' }}{{ preview.mergeRequest.number }} {{ preview.mergeRequest.title }}</a>
          <StatusChip kind="mr" :value="preview.mergeRequest.state" size="x-small" class="ml-2" />
          <v-chip v-if="preview.mergeRequest.draft" size="x-small" class="ml-1">Draft</v-chip>
        </div>
        <div v-else class="text-caption text-medium-emphasis mb-1">{{ t('branchImport.noMr') }}</div>
        <div class="text-caption" data-testid="branch-import-author">{{ t('branchImport.author') }}: {{ preview.author ?? '—' }}</div>
        <div class="text-caption">{{ t('branchImport.counts', { commits: preview.commits.length + (preview.commitsTruncated ? '+' : ''), files: preview.files.length + (preview.filesTruncated ? '+' : '') }) }}</div>
        <ul v-if="preview.commits.length" class="bi-commits mt-2" data-testid="branch-import-commits">
          <li v-for="c in preview.commits.slice(0, 8)" :key="c.sha"><code>{{ c.sha.slice(0, 8) }}</code> {{ c.title }}<span v-if="c.author" class="text-medium-emphasis"> — {{ c.author }}</span></li>
        </ul>
      </v-sheet>
      <v-alert v-for="p in preview.problems" :key="p" type="warning" variant="tonal" density="compact" class="mb-2" data-testid="branch-import-problem" :data-problem="p">{{ t(`branchImport.problem.${p}`) }}</v-alert>
      <v-alert v-if="!blocked && !preview.writable" type="info" variant="tonal" density="compact" class="mb-3" data-testid="branch-import-readonly">{{ t('branchImport.notWritable') }}</v-alert>

      <template v-if="!blocked">
        <template v-if="isNew">
          <v-select v-model="templateKey" :items="templateItems" :label="t('branchImport.workflow')" data-testid="branch-import-template" />
          <v-text-field v-model="title" :label="t('branchImport.itemTitle')" maxlength="200" data-testid="branch-import-title" />
        </template>
        <v-select
          v-if="steps"
          v-model="startStep"
          :items="stepItems"
          :label="t('branchImport.startStep')"
          :hint="steps.steps.length ? t('branchImport.startStepHint') : t('branchImport.noCodeStep')"
          persistent-hint
          :disabled="!steps.steps.length"
          data-testid="branch-import-step"
        />
        <template v-if="waives.length">
          <v-alert type="warning" variant="tonal" density="compact" class="mt-3 mb-2" data-testid="branch-import-waives">
            <div>{{ t('branchImport.waives') }}</div>
            <ul class="bi-commits mt-1">
              <li v-for="w in waives" :key="w.key">{{ localized(w.title, locale) }}</li>
            </ul>
          </v-alert>
          <v-textarea
            v-model="waiveReason"
            :label="t('branchImport.waiveReason')"
            :hint="t('branchImport.waiveReasonHint')"
            persistent-hint
            rows="2"
            auto-grow
            maxlength="500"
            counter
            data-testid="branch-import-waive-reason"
          />
        </template>
      </template>
    </template>

    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :disabled="!canSubmit" :loading="busy" data-testid="branch-import-confirm" @click="submit">{{ isNew ? t('branchImport.create') : t('branchImport.import') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.bi-grow { flex: 1 1 260px; min-width: 0; }
.bi-repo { flex: 0 1 240px; min-width: 0; }
.bi-branch { overflow-wrap: anywhere; }
.bi-commits { margin: 0; padding-left: 18px; font-size: .8125rem; }
.bi-commits li { overflow-wrap: anywhere; }
</style>
