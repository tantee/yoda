<script setup lang="ts">
import { computed, onMounted, ref, useApi, useI18n } from '#imports'
import { CODE_REVIEW_CHECKS, safeUrl, type CodeReviewComment, type CodeReviewData, type MergeRequest, type PhaseItemReviews, type WorkItemCode } from '@yoda/shared'

/**
 * ตรวจโค้ด (task views §4.6, phase C): the item's merge requests with their pipeline and the files they change, the
 * reviewer's checklist, and the comments to send to the AI: each tied to a file and line. "ส่งความเห็นให้ AI แก้" (the
 * page's request-changes button) sends them as the change request, so the AI implementer gets them as feedback.
 */
const props = defineProps<{ modelValue: CodeReviewData; workItemId: string; disabled?: boolean; /** The implementer is a person: comments go back to the developer, not the AI. */ toPerson?: boolean; /** Mockups: the code as given. */ code?: WorkItemCode | null; /** Mockups: the independent review as given. */ reviews?: PhaseItemReviews | null }>()
const emit = defineEmits<{ 'update:modelValue': [CodeReviewData] }>()
const { t } = useI18n()
const api = useApi()

const loaded = ref<WorkItemCode | null>(props.code ?? null)
const failed = ref(false)
/** Coordinator phase C: the independent review of a phase item (another AI's findings). Never the person's review. */
const reviews = ref<PhaseItemReviews | null>(props.reviews ?? null)
onMounted(async () => {
  if (props.reviews === undefined) {
    api<PhaseItemReviews>(`/work-items/${props.workItemId}/independent-review`).then((r) => (reviews.value = r)).catch(() => (reviews.value = null))
  }
  if (props.code !== undefined) return
  try {
    loaded.value = await api<WorkItemCode>(`/work-items/${props.workItemId}/code`)
  } catch {
    failed.value = true
  }
})
const latestReview = computed(() => reviews.value?.rounds[0] ?? null)
const mrs = computed<MergeRequest[]>(() => (loaded.value?.mergeRequests ?? []).filter(m => m.state !== 'closed'))
const files = computed(() => [...new Set(mrs.value.flatMap(m => m.changedFiles ?? []))].sort())
const showAll = ref(false)
const shownFiles = computed(() => (showAll.value ? files.value : files.value.slice(0, 30)))
const pipelineColor = (p: string) => (p === 'success' ? 'success' : p === 'failed' ? 'error' : p === 'running' || p === 'pending' ? 'info' : 'default')

const set = (patch: Partial<CodeReviewData>) => emit('update:modelValue', { ...props.modelValue, ...patch })
function toggleCheck(k: (typeof CODE_REVIEW_CHECKS)[number], on: boolean) {
  set({ checks: on ? [...new Set([...props.modelValue.checks, k])] : props.modelValue.checks.filter(c => c !== k) })
}
const setComment = (i: number, patch: Partial<CodeReviewComment>) => set({ comments: props.modelValue.comments.map((c, n) => (n === i ? { ...c, ...patch } : c)) })
const addComment = (file = '') => set({ comments: [...props.modelValue.comments, { file, line: null, text: '' }] })
const removeComment = (i: number) => set({ comments: props.modelValue.comments.filter((_, n) => n !== i) })
function setLine(i: number, v: string) {
  const n = Math.round(Number(v))
  setComment(i, { line: v.trim() && Number.isFinite(n) && n >= 1 ? Math.min(n, 1_000_000) : null })
}
</script>

<template>
  <div class="vf" data-testid="code-review-form">
    <section data-testid="code-review-mrs">
      <h3 class="vf__h">{{ t('taskView.codeReview.changes') }}</h3>
      <p v-if="failed" class="vf__hint">{{ t('taskView.codeReview.loadFailed') }}</p>
      <p v-else-if="loaded && !mrs.length" class="vf__hint">{{ t('taskView.codeReview.noMrs') }}</p>
      <div v-for="m in mrs" :key="m.id" class="cr__mr" data-testid="code-review-mr">
        <v-icon icon="mdi-source-merge" size="18" aria-hidden="true" />
        <a v-if="safeUrl(m.url)" :href="safeUrl(m.url)!" target="_blank" rel="noopener noreferrer" class="cr__mr-title">!{{ m.mrIid }} {{ m.title }}</a>
        <span v-else class="cr__mr-title">!{{ m.mrIid }} {{ m.title }}</span>
        <v-chip size="x-small" :color="pipelineColor(m.pipeline)" variant="tonal" data-testid="code-review-pipeline">{{ t('taskView.codeReview.pipeline', { status: t(`taskView.codeReview.pipelineStatus.${m.pipeline}`) }) }}</v-chip>
      </div>
      <template v-if="files.length">
        <div class="cr__sub">{{ t('taskView.codeReview.files', { n: files.length }) }}</div>
        <ul class="cr__files">
          <li v-for="f in shownFiles" :key="f" data-testid="code-review-file">
            <code>{{ f }}</code>
            <v-btn size="x-small" variant="text" color="primary" prepend-icon="mdi-comment-plus-outline" :disabled="disabled" :aria-label="t('taskView.codeReview.commentOn', { file: f })" @click="addComment(f)">{{ t('taskView.codeReview.comment') }}</v-btn>
          </li>
        </ul>
        <v-btn v-if="files.length > 30 && !showAll" size="small" variant="text" @click="showAll = true">{{ t('taskView.codeReview.allFiles', { n: files.length }) }}</v-btn>
      </template>
      <p v-else-if="mrs.length" class="vf__hint">{{ t('taskView.codeReview.noFiles') }}</p>
    </section>

    <section v-if="reviews?.phase && (latestReview || reviews.off || reviews.gate)" class="mt-6" data-testid="code-review-independent">
      <WorkItemCoordinatorReview :review="latestReview" :off="reviews.off" :gate="reviews.gate" />
    </section>

    <section class="mt-6" data-testid="code-review-checks">
      <h3 class="vf__h">{{ t('taskView.codeReview.checklist') }}</h3>
      <v-checkbox
        v-for="k in CODE_REVIEW_CHECKS"
        :key="k"
        :model-value="modelValue.checks.includes(k)"
        :label="t(`taskView.codeReview.check.${k}`)"
        :disabled="disabled"
        color="success"
        density="compact"
        hide-details
        :data-testid="`code-review-check-${k}`"
        @update:model-value="(v: boolean | null) => toggleCheck(k, !!v)"
      />
    </section>

    <section class="mt-6" data-testid="code-review-comments">
      <h3 class="vf__h">{{ t(toPerson ? 'taskView.codeReview.commentsDev' : 'taskView.codeReview.comments') }}</h3>
      <p class="vf__hint">{{ t(toPerson ? 'taskView.codeReview.commentsHintDev' : 'taskView.codeReview.commentsHint') }}</p>
      <div v-for="(c, i) in modelValue.comments" :key="i" class="cr__comment" data-testid="code-review-comment">
        <div class="cr__where">
          <v-combobox :model-value="c.file" :items="files" :label="t('taskView.codeReview.file')" :disabled="disabled" hide-details density="compact" maxlength="500" @update:model-value="(v: string | null) => setComment(i, { file: (v ?? '').slice(0, 500) })" />
          <v-text-field :model-value="c.line ?? ''" :label="t('taskView.codeReview.line')" type="number" min="1" :disabled="disabled" hide-details density="compact" class="cr__line" @update:model-value="(v: string) => setLine(i, String(v))" />
          <v-btn icon="mdi-close" size="small" variant="text" :disabled="disabled" :aria-label="t('taskView.remove')" @click="removeComment(i)" />
        </div>
        <v-textarea :model-value="c.text" :label="t('taskView.codeReview.commentText')" rows="2" auto-grow maxlength="2000" :disabled="disabled" hide-details density="compact" data-testid="code-review-comment-text" @update:model-value="(v: string) => setComment(i, { text: v })" />
      </div>
      <v-btn variant="text" size="small" color="primary" prepend-icon="mdi-plus" :disabled="disabled || modelValue.comments.length >= 50" data-testid="code-review-comment-add" @click="addComment()">{{ t('taskView.codeReview.addComment') }}</v-btn>
    </section>
  </div>
</template>

<style scoped>
.cr__mr { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 8px 10px; margin-bottom: 6px; border-radius: 8px; background: rgb(var(--v-theme-surface-light)); font-size: .875rem; }
.cr__mr-title { flex: 1; min-width: 0; font-weight: 500; overflow-wrap: anywhere; color: inherit; }
.cr__sub { font-size: .8125rem; font-weight: 600; margin: 10px 0 4px; }
.cr__files { list-style: none; margin: 0; padding: 0; }
.cr__files li { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 2px 0; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.cr__files code { font-size: .75rem; overflow-wrap: anywhere; min-width: 0; }
.cr__comment { border-left: 3px solid rgb(var(--v-theme-warning)); padding: 4px 0 8px 10px; margin-bottom: 10px; }
.cr__where { display: grid; grid-template-columns: minmax(0, 1fr) 96px auto; gap: var(--field-gap) 8px; align-items: center; margin-bottom: var(--field-gap); }
</style>
