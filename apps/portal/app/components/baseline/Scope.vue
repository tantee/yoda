<script setup lang="ts">
import type { BaselineItem, BaselineManifest, BaselineScopeView } from '@yoda/shared'
import { RECOMMENDED_BASELINE, screenText } from '@yoda/shared'
import { bytes, KIND_ICON, pluginParts, sourceLabel, toggledParts } from '~/utils/agent-baseline'

/**
 * 1.83.0: one scope of the agent baseline (docs/design/runner-agent-baseline.md, 2.1): the organisation's (admin) or a
 * project's (PM). Edits are drafts until เผยแพร่ publishes a revision; the next claimed run gets it.
 */
const props = defineProps<{ projectId: string | null; canEdit: boolean; isAdmin: boolean }>()
const { t } = useI18n()
const api = useApi()
const org = computed(() => props.projectId === null)
const q = computed(() => (props.projectId ? `?projectId=${props.projectId}` : ''))

const view = ref<BaselineScopeView | null>(null)
const orgView = ref<BaselineScopeView | null>(null)
const loadFailure = ref<unknown>(null)
const tab = ref('instructions')
const error = ref('')
const notice = ref('')
const busy = ref(false)
/** Fetching code from GitHub, re-pinning, the recommended set and keeping language servers need a recent sign-in. */
const reauth = ref(false)

async function load() {
  try {
    view.value = await api<BaselineScopeView>(`/agent-baseline${q.value}`)
    if (!org.value) orgView.value = await api<BaselineScopeView>('/agent-baseline')
    loadFailure.value = null
  } catch (e) {
    loadFailure.value = e
  }
}
onMounted(load)

async function act(fn: () => Promise<unknown>, done?: string) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await fn()
    if (done) notice.value = done
    await load()
  } catch (e) {
    const body = (e as { data?: { error?: string; reason?: string } }).data
    if (body?.error === 'reauth_required') {
      reauth.value = true
      return
    }
    error.value = body?.reason ? `${t(errorKey(e))} (${body.reason})` : t(errorKey(e))
  } finally {
    busy.value = false
  }
}

const byKind = (k: BaselineItem['kind']) => view.value?.items.filter((i) => i.kind === k) ?? []
const instructions = computed(() => byKind('instructions'))
const others = computed(() => view.value?.items.filter((i) => i.kind !== 'instructions') ?? [])

// ---- text items: instructions, a one-file skill or agent ----
const editor = ref<{ item: BaselineItem | null; kind: BaselineItem['kind']; name: string; description: string; text: string } | null>(null)
async function openEditor(item: BaselineItem | null, kind: BaselineItem['kind'] = 'instructions') {
  if (item) {
    const r = await api<{ text: string | null }>(`/agent-baseline/items/${item.id}`)
    editor.value = { item, kind: item.kind, name: item.name, description: item.description, text: r.text ?? '' }
  } else editor.value = { item: null, kind, name: '', description: '', text: '' }
}
function saveEditor() {
  const e = editor.value
  if (!e) return
  return act(async () => {
    if (e.item) await api(`/agent-baseline/items/${e.item.id}`, { method: 'PATCH', body: { text: e.text, description: e.description, version: e.item.version } })
    else await api('/agent-baseline/items', { method: 'POST', body: { projectId: props.projectId, kind: e.kind, name: e.name, description: e.description, text: e.text } })
    editor.value = null
  }, t('baseline.saved'))
}

const patchEnabled = (i: BaselineItem, enabled: boolean) => act(() => api(`/agent-baseline/items/${i.id}`, { method: 'PATCH', body: { enabled, version: i.version } }))
/** An item imported from a runner's machine is read before it is switched on (it lands off). */
const review = ref<{ item: BaselineItem; files: { path: string; size: number; text: string | null; flags: string[] }[] } | null>(null)
async function setEnabled(i: BaselineItem, enabled: boolean) {
  if (!enabled || i.source.type !== 'runner') return patchEnabled(i, enabled)
  try {
    const r = await api<{ files: { path: string; size: number; text: string | null }[] }>(`/agent-baseline/items/${i.id}`)
    review.value = {
      item: i,
      files: r.files.map((f) => {
        const s = f.text === null ? null : screenText(f.text)
        return { ...f, flags: s ? [...s.blocked, ...s.flagged].map((b) => `${b.label} (${t('baseline.line', { n: b.line })})`) : [] }
      }),
    }
  } catch (e) {
    error.value = t(errorKey(e))
  }
}
const doEnableReviewed = () => review.value && act(async () => { await api(`/agent-baseline/items/${review.value!.item.id}`, { method: 'PATCH', body: { enabled: true, version: review.value!.item.version } }); review.value = null })
const setPart = (i: BaselineItem, part: string, on: boolean) => act(() => api(`/agent-baseline/items/${i.id}`, { method: 'PATCH', body: { disabledParts: toggledParts(i.disabledParts, part, on), version: i.version } }))
const setLsp = (i: BaselineItem, keepLsp: boolean) => act(() => api(`/agent-baseline/items/${i.id}`, { method: 'PATCH', body: { keepLsp, version: i.version } }))
const remove = ref<BaselineItem | null>(null)
const doRemove = () => remove.value && act(async () => { await api(`/agent-baseline/items/${remove.value!.id}`, { method: 'DELETE' }); remove.value = null }, t('baseline.removed'))
const expanded = ref<string | null>(null)

// ---- GitHub (admin, org) ----
const gitOpen = ref(false)
const git = ref({ kind: 'skill' as 'skill' | 'agent' | 'plugin', repo: '', ref: 'HEAD', path: '', marketplace: false, keepLsp: false })
const doGit = () => act(async () => { await api('/agent-baseline/import-git', { method: 'POST', body: { ...git.value, disabledParts: [] } }); gitOpen.value = false }, t('baseline.imported'))
const repinFor = ref<BaselineItem | null>(null)
const repinRef = ref('HEAD')
/** Re-pinning is two steps: what the ref would change, then pinning exactly that commit and those files. */
const repinPreview = ref<{ commit: string; digest: string; hasScripts: boolean; added: string[]; removed: string[]; changed: string[] } | null>(null)
function openRepin(i: BaselineItem) {
  repinFor.value = i
  repinRef.value = 'HEAD'
  repinPreview.value = null
}
const doRepinPreview = () => repinFor.value && act(async () => {
  repinPreview.value = await api<NonNullable<typeof repinPreview.value>>(`/agent-baseline/items/${repinFor.value!.id}/repin/preview`, { method: 'POST', body: { ref: repinRef.value } })
})
const doRepin = () => repinFor.value && repinPreview.value && act(async () => {
  await api(`/agent-baseline/items/${repinFor.value!.id}/repin`, { method: 'POST', body: { commit: repinPreview.value!.commit, digest: repinPreview.value!.digest } })
  repinFor.value = null
  repinPreview.value = null
}, t('baseline.repinned'))
const recommended = () => act(async () => {
  const r = await api<{ added: string[]; failed: { name: string; why: string }[] }>('/agent-baseline/recommended', { method: 'POST' })
  notice.value = t('baseline.recommendedDone', { added: r.added.length, failed: r.failed.length })
  if (r.failed.length) error.value = r.failed.map((f) => `${f.name}: ${f.why}`).join('; ')
})

// ---- project: org items on or off ----
const orgItems = computed(() => orgView.value?.items.filter((i) => i.enabled) ?? [])
const orgOff = computed(() => new Set(view.value?.disabledOrgItems ?? []))
const setOrgItem = (i: BaselineItem, enabled: boolean) => act(() => api(`/agent-baseline/projects/${props.projectId}/org-items`, { method: 'POST', body: { itemId: i.id, enabled } }))

// ---- hooks (org) ----
const setHook = (hook: string, on: boolean) => act(() => api('/agent-baseline/hooks', { method: 'PATCH', body: { [hook]: on } }))

// ---- publish and history ----
const publishOpen = ref(false)
const note = ref('')
const doPublish = () => act(async () => { await api('/agent-baseline/publish', { method: 'POST', body: { projectId: props.projectId, note: note.value } }); publishOpen.value = false; note.value = '' }, t('baseline.published'))
const republish = (id: string) => act(() => api(`/agent-baseline/revisions/${id}/republish`, { method: 'POST', body: props.projectId ? { projectId: props.projectId } : {} }), t('baseline.published'))

// ---- preview: what a run gets now ----
const preview = ref<{ revision: string | null; manifest: BaselineManifest | null; instructions: string; overrides?: string[] } | null>(null)
watch(tab, async (v) => {
  if (v === 'preview') preview.value = await api<NonNullable<typeof preview.value>>(`/agent-baseline/effective${q.value}`).catch(() => null)
})
</script>

<template>
  <div data-testid="baseline-scope">
    <ErrorState v-if="loadFailure" :error="loadFailure" @retry="load" />
    <SkeletonList v-else-if="!view" quiet />
    <template v-else>
      <div class="d-flex flex-wrap align-center ga-2 mb-3">
        <v-chip v-if="view.revisions[0]" size="small" variant="tonal" prepend-icon="mdi-tag-outline" data-testid="baseline-revision">{{ t('baseline.revision', { n: view.revisions[0].n }) }}</v-chip>
        <v-chip v-else size="small" variant="tonal" data-testid="baseline-none">{{ t('baseline.noRevision') }}</v-chip>
        <v-chip v-if="view.unpublished" size="small" color="warning" variant="tonal" data-testid="baseline-unpublished">{{ t('baseline.unpublished') }}</v-chip>
        <v-spacer />
        <v-btn v-if="canEdit" color="primary" :disabled="!view.unpublished || busy" prepend-icon="mdi-publish" data-testid="baseline-publish" @click="publishOpen = true">{{ t('baseline.publish') }}</v-btn>
      </div>
      <v-alert v-if="notice" type="success" variant="tonal" density="compact" closable class="mb-3" data-testid="baseline-notice" @click:close="notice = ''">{{ notice }}</v-alert>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" closable class="mb-3" data-testid="baseline-error" @click:close="error = ''">{{ error }}</v-alert>

      <v-tabs v-model="tab" density="compact" color="primary" show-arrows class="mb-3">
        <v-tab value="instructions" data-testid="baseline-tab-instructions">{{ t('baseline.tabs.instructions') }}</v-tab>
        <v-tab value="items" data-testid="baseline-tab-items">{{ t('baseline.tabs.items') }}</v-tab>
        <v-tab v-if="!org" value="org" data-testid="baseline-tab-org">{{ t('baseline.tabs.org') }}</v-tab>
        <v-tab value="memory" data-testid="baseline-tab-memory">{{ t('baseline.tabs.memory') }}</v-tab>
        <v-tab v-if="org" value="hooks" data-testid="baseline-tab-hooks">{{ t('baseline.tabs.hooks') }}</v-tab>
        <v-tab value="history" data-testid="baseline-tab-history">{{ t('baseline.tabs.history') }}</v-tab>
        <v-tab value="preview" data-testid="baseline-tab-preview">{{ t('baseline.tabs.preview') }}</v-tab>
      </v-tabs>

      <v-window v-model="tab" :touch="false">
        <v-window-item value="instructions">
          <p class="text-body-2 text-medium-emphasis mb-3">{{ t(org ? 'baseline.instructionsIntroOrg' : 'baseline.instructionsIntroProject') }}</p>
          <v-card v-for="i in instructions" :key="i.id" class="mb-2" :data-testid="`baseline-instructions-${i.name}`">
            <v-card-item :title="i.name" :subtitle="i.description || sourceLabel(i, t)">
              <template #append>
                <v-switch v-if="canEdit" :model-value="i.enabled" hide-details inset density="compact" color="primary" :aria-label="t('baseline.enabled')" @update:model-value="(v) => setEnabled(i, !!v)" />
                <v-btn v-if="canEdit" icon="mdi-pencil-outline" variant="text" size="small" :aria-label="t('common.edit')" @click="openEditor(i)" />
                <v-btn v-if="canEdit" icon="mdi-delete-outline" variant="text" size="small" :aria-label="t('common.delete')" @click="remove = i" />
              </template>
            </v-card-item>
          </v-card>
          <EmptyState v-if="!instructions.length" :title="t('baseline.noInstructions')" icon="mdi-text-box-outline" />
          <v-btn v-if="canEdit" variant="tonal" prepend-icon="mdi-plus" class="mt-2" data-testid="baseline-add-instructions" @click="openEditor(null, 'instructions')">{{ t('baseline.addInstructions') }}</v-btn>
        </v-window-item>

        <v-window-item value="items">
          <div class="d-flex flex-wrap ga-2 mb-3">
            <v-btn v-if="canEdit" variant="tonal" prepend-icon="mdi-plus" data-testid="baseline-add-skill" @click="openEditor(null, 'skill')">{{ t('baseline.addSkill') }}</v-btn>
            <v-btn v-if="canEdit" variant="tonal" prepend-icon="mdi-plus" data-testid="baseline-add-agent" @click="openEditor(null, 'agent')">{{ t('baseline.addAgent') }}</v-btn>
            <v-btn v-if="org && isAdmin" variant="tonal" prepend-icon="mdi-github" data-testid="baseline-import-git" @click="gitOpen = true">{{ t('baseline.importGit') }}</v-btn>
            <v-btn v-if="org && isAdmin" variant="tonal" color="primary" prepend-icon="mdi-star-outline" :loading="busy" data-testid="baseline-recommended" @click="recommended">{{ t('baseline.recommended', { n: RECOMMENDED_BASELINE.length + 1 }) }}</v-btn>
          </div>
          <v-card v-for="i in others" :key="i.id" class="mb-2" :data-testid="`baseline-item-${i.kind}-${i.name}`">
            <v-card-item>
              <template #prepend><v-icon :icon="KIND_ICON[i.kind]" /></template>
              <v-card-title class="text-body-1">{{ i.name }} <span class="text-caption text-medium-emphasis">· {{ t(`baseline.kind.${i.kind}`) }}</span></v-card-title>
              <v-card-subtitle>{{ sourceLabel(i, t) }} · {{ t('baseline.files', { n: i.files.length }) }} · {{ bytes(i.files.reduce((n, f) => n + f.size, 0)) }}</v-card-subtitle>
              <template #append>
                <v-chip v-if="i.hasScripts" size="x-small" color="warning" variant="tonal" class="mr-2">{{ t('baseline.hasScripts') }}</v-chip>
                <v-chip v-if="i.source.type === 'runner' && !i.enabled" size="x-small" color="info" variant="tonal" class="mr-2" :data-testid="`baseline-to-review-${i.name}`">{{ t('baseline.toReview') }}</v-chip>
                <v-switch v-if="canEdit" :model-value="i.enabled" hide-details inset density="compact" color="primary" :aria-label="t('baseline.enabled')" @update:model-value="(v) => setEnabled(i, !!v)" />
                <v-btn v-if="i.kind === 'plugin'" :icon="expanded === i.id ? 'mdi-chevron-up' : 'mdi-chevron-down'" variant="text" size="small" :aria-label="t('baseline.parts')" @click="expanded = expanded === i.id ? null : i.id" />
                <v-btn v-if="canEdit && i.source.type === 'git' && isAdmin" icon="mdi-source-commit" variant="text" size="small" :aria-label="t('baseline.repin')" @click="openRepin(i)" />
                <v-btn v-if="canEdit && i.source.type !== 'git' && i.files.length === 1" icon="mdi-pencil-outline" variant="text" size="small" :aria-label="t('common.edit')" @click="openEditor(i)" />
                <v-btn v-if="canEdit" icon="mdi-delete-outline" variant="text" size="small" :aria-label="t('common.delete')" @click="remove = i" />
              </template>
            </v-card-item>
            <v-card-text v-if="i.description" class="pt-0 text-body-2">{{ i.description }}</v-card-text>
            <v-card-text v-if="expanded === i.id" class="pt-0">
              <v-switch v-if="isAdmin" :model-value="i.keepLsp" :label="t('baseline.keepLsp')" hide-details density="compact" color="primary" @update:model-value="(v) => setLsp(i, !!v)" />
              <div class="text-caption text-medium-emphasis mt-2 mb-1">{{ t('baseline.partsIntro') }}</div>
              <v-checkbox v-for="p in pluginParts(i)" :key="p.part" :model-value="!p.off" :label="p.part" hide-details density="compact" :disabled="!canEdit" @update:model-value="(v) => setPart(i, p.part, !!v)" />
            </v-card-text>
          </v-card>
          <EmptyState v-if="!others.length" :title="t('baseline.noItems')" icon="mdi-puzzle-outline" />
        </v-window-item>

        <v-window-item v-if="!org" value="org">
          <p class="text-body-2 text-medium-emphasis mb-3">{{ t('baseline.orgItemsIntro') }}</p>
          <v-list density="compact">
            <v-list-item v-for="i in orgItems" :key="i.id" :prepend-icon="KIND_ICON[i.kind]" :title="i.name" :subtitle="t(`baseline.kind.${i.kind}`)" :data-testid="`baseline-org-item-${i.name}`">
              <template #append>
                <v-switch :model-value="!orgOff.has(i.id)" :disabled="!canEdit" hide-details inset density="compact" color="primary" :aria-label="t('baseline.enabled')" @update:model-value="(v) => setOrgItem(i, !!v)" />
              </template>
            </v-list-item>
          </v-list>
          <EmptyState v-if="!orgItems.length" :title="t('baseline.noOrgItems')" icon="mdi-domain" />
        </v-window-item>

        <v-window-item value="memory">
          <BaselineMemory :project-id="projectId" :can-edit="canEdit" />
        </v-window-item>

        <v-window-item v-if="org" value="hooks">
          <p class="text-body-2 text-medium-emphasis mb-3">{{ t('baseline.hooksIntro') }}</p>
          <v-switch :model-value="view.hooks['token-saver'] !== false" :label="t('baseline.hook.tokenSaver')" :disabled="!canEdit" color="primary" inset data-testid="baseline-hook-token-saver" @update:model-value="(v) => setHook('token-saver', !!v)" />
        </v-window-item>

        <v-window-item value="history">
          <v-list density="compact">
            <v-list-item v-for="r in view.revisions" :key="r.id" :title="t('baseline.revision', { n: r.n })" :subtitle="`${new Date(r.publishedAt).toLocaleString()} · ${r.publishedByName ?? ''} · ${t('baseline.items', { n: r.items })}${r.note ? ` · ${r.note}` : ''}`" :data-testid="`baseline-rev-${r.n}`">
              <template #append>
                <v-btn v-if="canEdit && r.id !== view.revisions[0]?.id" variant="text" size="small" prepend-icon="mdi-history" @click="republish(r.id)">{{ t('baseline.rollback') }}</v-btn>
              </template>
            </v-list-item>
          </v-list>
          <EmptyState v-if="!view.revisions.length" :title="t('baseline.noRevision')" icon="mdi-history" />
        </v-window-item>

        <v-window-item value="preview">
          <p class="text-body-2 text-medium-emphasis mb-3">{{ t('baseline.previewIntro') }}</p>
          <template v-if="preview?.manifest">
            <div class="text-caption mb-2" data-testid="baseline-preview-revision">{{ preview.revision?.slice(0, 12) }} · {{ t('baseline.previewCounts', { entries: preview.manifest.entries.length, memory: preview.manifest.memory }) }}</div>
            <v-chip v-for="e in preview.manifest.entries" :key="`${e.kind}:${e.name}`" size="small" class="mr-1 mb-1" :prepend-icon="KIND_ICON[e.kind]">{{ e.name }}</v-chip>
            <v-alert v-if="preview.overrides?.length" type="info" variant="tonal" density="compact" class="mt-2" data-testid="baseline-preview-overrides">{{ t('baseline.overrides', { items: preview.overrides.join(', ') }) }}</v-alert>
            <pre class="preview mt-3" data-testid="baseline-preview-text">{{ preview.instructions }}</pre>
          </template>
          <EmptyState v-else :title="t('baseline.previewNone')" icon="mdi-eye-off-outline" />
        </v-window-item>
      </v-window>
    </template>

    <AppDialog :model-value="!!editor" :title="editor?.item ? t('baseline.edit', { name: editor.item.name }) : t(`baseline.add.${editor?.kind ?? 'instructions'}`)" size="editor" @update:model-value="(v) => !v && (editor = null)">
      <template v-if="editor">
        <v-text-field v-if="!editor.item" v-model="editor.name" :label="t('baseline.name')" :hint="t('baseline.nameHint')" persistent-hint class="mb-3" data-testid="baseline-editor-name" />
        <v-text-field v-model="editor.description" :label="t('baseline.description')" class="mb-3" />
        <v-textarea v-model="editor.text" :label="t(editor.kind === 'instructions' ? 'baseline.text' : 'baseline.markdown')" rows="14" auto-grow class="mono" data-testid="baseline-editor-text" />
        <p class="text-caption text-medium-emphasis">{{ t('baseline.filterNote') }}</p>
      </template>
      <template #actions>
        <v-btn variant="text" @click="editor = null">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" :loading="busy" data-testid="baseline-editor-save" @click="saveEditor">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog v-model="gitOpen" :title="t('baseline.importGit')" size="form">
      <v-select v-model="git.kind" :items="['skill', 'agent', 'plugin'].map((k) => ({ value: k, title: t(`baseline.kind.${k}`) }))" :label="t('baseline.kindLabel')" class="mb-2" />
      <v-text-field v-model="git.repo" :label="t('baseline.repo')" placeholder="owner/name" class="mb-2" data-testid="baseline-git-repo" />
      <v-text-field v-model="git.ref" :label="t('baseline.ref')" class="mb-2" />
      <v-checkbox v-if="git.kind === 'plugin'" v-model="git.marketplace" :label="t('baseline.marketplace')" hide-details density="compact" />
      <v-text-field v-model="git.path" :label="t(git.marketplace && git.kind === 'plugin' ? 'baseline.pluginName' : 'baseline.path')" class="mb-2" data-testid="baseline-git-path" />
      <v-checkbox v-if="git.kind === 'plugin'" v-model="git.keepLsp" :label="t('baseline.keepLsp')" hide-details density="compact" />
      <p class="text-caption text-medium-emphasis mt-2">{{ t('baseline.gitNote') }}</p>
      <template #actions>
        <v-btn variant="text" @click="gitOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" :loading="busy" :disabled="!git.repo" data-testid="baseline-git-ok" @click="doGit">{{ t('baseline.fetchPin') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog :model-value="!!repinFor" :title="t('baseline.repin')" size="confirm" @update:model-value="(v) => !v && (repinFor = null)">
      <p class="text-body-2 mb-3">{{ repinFor ? sourceLabel(repinFor, t) : '' }}</p>
      <v-text-field v-model="repinRef" :label="t('baseline.ref')" :disabled="!!repinPreview" />
      <template v-if="repinPreview">
        <p class="text-body-2" data-testid="baseline-repin-commit">{{ t('baseline.repinCommit', { commit: repinPreview.commit.slice(0, 12) }) }}</p>
        <v-alert v-if="repinPreview.hasScripts" type="warning" variant="tonal" density="compact" class="my-2" data-testid="baseline-repin-scripts">{{ t('baseline.repinScripts') }}</v-alert>
        <div v-for="k in (['added', 'changed', 'removed'] as const)" :key="k" class="text-caption">
          <strong>{{ t(`baseline.repinFiles.${k}`) }}:</strong> {{ repinPreview[k].length ? repinPreview[k].join(', ') : '—' }}
        </div>
      </template>
      <template #actions>
        <v-btn variant="text" @click="repinFor = null">{{ t('common.cancel') }}</v-btn>
        <v-btn v-if="!repinPreview" color="primary" :loading="busy" data-testid="baseline-repin-preview" @click="doRepinPreview">{{ t('baseline.repinCheck') }}</v-btn>
        <v-btn v-else color="primary" :loading="busy" data-testid="baseline-repin-ok" @click="doRepin">{{ t('baseline.fetchPin') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog :model-value="!!review" :title="t('baseline.reviewTitle', { name: review?.item.name ?? '' })" size="editor" @update:model-value="(v) => !v && (review = null)">
      <template v-if="review">
        <p class="text-body-2 mb-3">{{ t('baseline.reviewText') }}</p>
        <div v-for="f in review.files" :key="f.path" class="mb-3" :data-testid="`baseline-review-file-${f.path}`">
          <div class="text-caption font-weight-medium">{{ f.path }} · {{ bytes(f.size) }}</div>
          <v-alert v-for="fl in f.flags" :key="fl" type="warning" variant="tonal" density="compact" class="my-1">{{ fl }}</v-alert>
          <pre v-if="f.text !== null" class="preview">{{ f.text }}</pre>
          <p v-else class="text-caption text-medium-emphasis">{{ t('baseline.reviewNoText') }}</p>
        </div>
      </template>
      <template #actions>
        <v-btn variant="text" @click="review = null">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" :loading="busy" data-testid="baseline-review-enable" @click="doEnableReviewed">{{ t('baseline.reviewEnable') }}</v-btn>
      </template>
    </AppDialog>

    <SettingsReauthDialog v-model="reauth" :stash="null" />

    <AppDialog v-model="publishOpen" :title="t('baseline.publish')" size="form">
      <p class="text-body-2 mb-3">{{ t('baseline.publishText') }}</p>
      <v-text-field v-model="note" :label="t('baseline.note')" data-testid="baseline-publish-note" />
      <template #actions>
        <v-btn variant="text" @click="publishOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" :loading="busy" data-testid="baseline-publish-ok" @click="doPublish">{{ t('baseline.publish') }}</v-btn>
      </template>
    </AppDialog>

    <ConfirmDialog
      :model-value="!!remove"
      :title="t('baseline.removeTitle', { name: remove?.name ?? '' })"
      :text="t('baseline.removeText')"
      :confirm-label="t('common.delete')"
      destructive
      :busy="busy"
      @update:model-value="(v) => !v && (remove = null)"
      @confirm="doRemove"
    />
  </div>
</template>

<style scoped>
.preview { white-space: pre-wrap; font-size: 0.8rem; background: rgb(var(--v-theme-surface-variant), 0.4); padding: 12px; border-radius: 8px; max-height: 480px; overflow: auto; }
.mono :deep(textarea) { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.85rem; }
</style>
