<script setup lang="ts">
import type { KnowledgeCaptureView, KnowledgeEntry } from '@yoda/shared'

/**
 * ความรู้ที่จะบันทึก (knowledge capture, 1.48): what Yoda drafted for the project's knowledge from this work item's
 * stable points (scope signed off, design approved, code merged, tests passed, decisions). A draft that updates an
 * existing entry shows the change side by side; the step's people confirm it in one click, edit it first, or drop it.
 * With `taskId` (the task page) only that task's captures show. Hidden when there is nothing to show.
 */
const props = defineProps<{ workItemId: string; taskId?: string | null }>()

const { t, locale } = useI18n()
const api = useApi()
const notice = ref('')
const captures = ref<KnowledgeCaptureView[]>([])
const error = ref('')
const busyId = ref<string | null>(null)
const showDone = ref(false)
const editing = ref<KnowledgeCaptureView | null>(null)
const editTitle = ref('')
const editBody = ref('')

let seq = 0
async function load() {
  const mine = ++seq
  try {
    const rows = await api<KnowledgeCaptureView[]>(`/work-items/${props.workItemId}/knowledge-captures`)
    if (mine !== seq) return
    captures.value = rows
    error.value = ''
  } catch (e) {
    if (mine === seq) error.value = t(errorKey(e))
  }
}
let timer: ReturnType<typeof setTimeout> | undefined
const loadSoon = () => {
  clearTimeout(timer)
  timer = setTimeout(load, 400)
}

const mine = computed(() => captures.value.filter((c) => !props.taskId || c.taskId === props.taskId))
const pending = computed(() => mine.value.filter((c) => c.state === 'drafted' || c.state === 'queued'))
const done = computed(() => mine.value.filter((c) => c.state !== 'drafted' && c.state !== 'queued'))

const entryLink = (e: KnowledgeEntry | null) => (e?.projectId ? `/projects/${e.projectId}/knowledge/${e.id}` : null)
const when = (iso: string | null) => (iso ? formatDateTime(iso, locale.value) : '')

async function confirm(c: KnowledgeCaptureView, edits?: { title: string; body: string }) {
  busyId.value = c.id
  try {
    await api(`/knowledge-captures/${c.id}/confirm`, { method: 'POST', body: edits ?? {} })
    notice.value = t('capture.confirmed')
    editing.value = null
    await load()
  } catch (e) {
    const key = errorKey(e)
    // A blocked confirm (no-AI project, sensitive item) recorded the skip: show it moved, then say why.
    if (key === 'errors.captureNoAi' || key === 'errors.captureSensitive') {
      editing.value = null
      await load()
    }
    error.value = t(key)
  } finally {
    busyId.value = null
  }
}

async function drop(c: KnowledgeCaptureView) {
  busyId.value = c.id
  try {
    await api(`/knowledge-captures/${c.id}/drop`, { method: 'POST' })
    notice.value = t('capture.dropped')
    await load()
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busyId.value = null
  }
}

function edit(c: KnowledgeCaptureView) {
  editing.value = c
  editTitle.value = c.draft?.title ?? ''
  editBody.value = c.draft?.body ?? ''
}

defineExpose({ reload: load })
onMounted(load)
onBeforeUnmount(() => clearTimeout(timer))
useLiveEvents((e) => {
  if (e.workItemId === props.workItemId || e.type.startsWith('knowledge.')) loadSoon()
}, loadSoon)
</script>

<template>
  <section v-if="mine.length || error" class="kc mb-6" aria-labelledby="kc-title" data-testid="capture-panel">
    <h2 id="kc-title" class="text-subtitle-1 kc__title">
      <v-icon icon="mdi-book-plus-outline" size="20" aria-hidden="true" />
      {{ t('capture.title') }}
      <span v-if="pending.length" class="kc__count tabular-nums" data-testid="capture-count">{{ pending.length }}</span>
    </h2>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="capture-error">{{ error }}</v-alert>
    <p v-if="!pending.length && !error" class="text-body-2 text-medium-emphasis mb-2" data-testid="capture-none">{{ t('capture.nonePending') }}</p>

    <v-card v-for="c in pending" :key="c.id" class="kc__card mb-3" data-testid="capture-card" :data-state="c.state">
      <div class="kc__head">
        <v-chip size="small" variant="tonal" color="primary" label data-testid="capture-kind">{{ t(`capture.kind.${c.kind}`) }}</v-chip>
        <span v-if="c.taskTitle" class="text-body-2 text-medium-emphasis">{{ localized(c.taskTitle, locale) }}</span>
        <v-spacer />
        <v-chip v-if="c.state === 'queued'" size="small" variant="outlined" prepend-icon="mdi-creation-outline" data-testid="capture-queued">{{ t('capture.queued') }}</v-chip>
        <template v-else>
          <v-chip size="small" variant="tonal" color="warning" label>{{ t('capture.awaitingReview') }}</v-chip>
          <v-chip v-if="c.confidence" size="small" variant="outlined" data-testid="capture-confidence">{{ t(`capture.confidence.${c.confidence}`) }}</v-chip>
        </template>
      </div>

      <div v-if="c.state === 'drafted' && c.draft" class="kc__body">
        <p class="text-body-2 mb-2">
          <template v-if="c.target">
            {{ t('capture.updates') }}
            <NuxtLink :to="entryLink(c.target) ?? ''" data-testid="capture-target">{{ c.target.title }}</NuxtLink>
          </template>
          <template v-else>{{ t('capture.newEntry') }}</template>
        </p>
        <KnowledgeVersionDiff
          v-if="c.target"
          :old-title="c.target.title"
          :old-body="c.target.body"
          :new-title="c.draft.title"
          :new-body="c.draft.body"
          :new-label="t('capture.draft')"
        />
        <div v-else class="kc__preview" data-testid="capture-preview">
          <div class="font-weight-medium mb-1">{{ c.draft.title }}</div>
          <MarkdownView :source="c.draft.body" />
        </div>
        <div class="kc__actions">
          <v-btn v-if="c.canDecide" color="primary" variant="flat" size="small" prepend-icon="mdi-check" :loading="busyId === c.id" data-testid="capture-confirm" @click="confirm(c)">{{ t('capture.confirm') }}</v-btn>
          <v-btn v-if="c.canDecide" variant="outlined" size="small" prepend-icon="mdi-pencil-outline" :disabled="busyId === c.id" data-testid="capture-edit" @click="edit(c)">{{ t('capture.edit') }}</v-btn>
          <v-btn v-if="c.canDecide" variant="text" size="small" :disabled="busyId === c.id" data-testid="capture-drop" @click="drop(c)">{{ t('capture.drop') }}</v-btn>
          <v-spacer />
          <v-btn :to="entryLink(c.draft) ?? undefined" variant="text" size="small" append-icon="mdi-arrow-top-right">{{ t('capture.openEntry') }}</v-btn>
        </div>
        <p v-if="!c.canDecide" class="text-caption text-medium-emphasis mt-1 mb-0" data-testid="capture-who">{{ t('capture.whoDecides') }}</p>
      </div>
    </v-card>

    <template v-if="done.length">
      <v-btn variant="text" size="small" :prepend-icon="showDone ? 'mdi-chevron-down' : 'mdi-chevron-right'" data-testid="capture-history-toggle" @click="showDone = !showDone">
        {{ t('capture.history', { n: done.length }) }}
      </v-btn>
      <ul v-if="showDone" class="kc__history" data-testid="capture-history">
        <li v-for="c in done" :key="c.id" class="text-body-2">
          <strong>{{ t(`capture.kind.${c.kind}`) }}</strong>
          · {{ t(`capture.state.${c.state}`) }}
          <template v-if="c.state === 'skipped' && c.reason"> ({{ t(`capture.reason.${c.reason}`) }})</template>
          <template v-if="c.decidedByName"> · {{ c.decidedByName }} {{ when(c.decidedAt) }}</template>
          <NuxtLink v-if="c.draft && (c.state === 'confirmed' || c.state === 'auto_confirmed')" :to="entryLink(c.draft) ?? ''" class="ml-1">{{ c.draft.title }}</NuxtLink>
        </li>
      </ul>
    </template>

    <v-snackbar :model-value="!!notice" :timeout="3000" location="top" data-testid="capture-notice" @update:model-value="(v: boolean) => { if (!v) notice = '' }">{{ notice }}</v-snackbar>
    <AppDialog :model-value="!!editing" :title="t('capture.editTitle')" size="editor" :busy="!!busyId" @update:model-value="(v: boolean) => { if (!v) editing = null }">
      <v-text-field v-model="editTitle" :label="t('knowledge.entryTitle')" density="comfortable" class="mb-2" data-testid="capture-edit-title" />
      <v-textarea v-model="editBody" :label="t('knowledge.body')" rows="14" auto-grow data-testid="capture-edit-body" />
      <template #actions>
        <v-btn variant="text" @click="editing = null">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :disabled="!editTitle.trim()" :loading="busyId === editing?.id" data-testid="capture-edit-save" @click="editing && confirm(editing, { title: editTitle.trim(), body: editBody })">{{ t('capture.confirm') }}</v-btn>
      </template>
    </AppDialog>
  </section>
</template>

<style scoped>
.kc__title { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
.kc__count { font-size: .75rem; padding: 0 8px; border-radius: 10px; background: rgba(var(--v-theme-warning), .18); }
.kc__head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 10px 14px; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.kc__body { padding: 12px 14px; }
.kc__preview { max-height: 320px; overflow: auto; padding: 8px 12px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 6px; }
.kc__actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 12px; }
.kc__history { margin: 4px 0 0 20px; padding: 0; display: flex; flex-direction: column; gap: 4px; }
</style>
