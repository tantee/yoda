<script setup lang="ts">
import type { XpQuestionView } from '@yoda/shared'

/**
 * Another project answered this person's question (work across projects phase C, 1.112.0, §7.1 step 3): read live, with
 * the answer, who answered, and whether they kept it as shared knowledge; or that it became a request in their inbox.
 */
const props = defineProps<{ questionId: string }>()
const { t } = useI18n()
const api = useApi()
const q = ref<XpQuestionView | null>(null)
const loadError = ref<unknown>(null)
async function load() {
  try {
    q.value = await api<XpQuestionView>(`/xp-questions/${props.questionId}`)
    loadError.value = null
  } catch (e) {
    loadError.value = e
  }
}
onMounted(load)
</script>

<template>
  <div class="xp-answer" data-testid="xp-answer-card">
    <ErrorState v-if="loadError && !q" :error="loadError" compact @retry="load" />
    <template v-else-if="q">
      <div class="d-flex align-center ga-2">
        <v-icon icon="mdi-comment-check-outline" color="success" size="18" aria-hidden="true" />
        <span class="font-weight-medium">{{ t('xp.answerCard.title', { name: q.toProject.name }) }}</span>
      </div>
      <div class="xp-answer__q text-body-2 text-medium-emphasis">{{ q.question }}</div>
      <div v-if="q.answer" class="xp-answer__a text-body-2" data-testid="xp-answer-text">{{ q.answer }}</div>
      <div class="text-caption text-medium-emphasis">
        <span v-if="q.answeredBy">{{ t('xp.questions.answeredBy', { name: q.answeredBy.name }) }}</span>
        <span v-if="q.savedEntryId"> · {{ t('xp.questions.saved') }}</span>
        <span v-if="q.convertedRequest">{{ t('xp.questions.convertedTo', { number: `R-${q.convertedRequest.number}` }) }}</span>
      </div>
      <div class="d-flex ga-2 flex-wrap">
        <v-btn size="small" variant="tonal" color="primary" :to="`/directory/${q.toProject.id}`">{{ t('xp.surfacePage.open') }}</v-btn>
        <v-btn size="small" variant="text" :to="`/projects/${q.fromProject.id}?tab=requests&xp=questions`">{{ t('xp.answerCard.all') }}</v-btn>
      </div>
    </template>
  </div>
</template>

<style scoped>
.xp-answer { display: flex; flex-direction: column; gap: 6px; }
.xp-answer__q { border-left: 3px solid rgba(var(--v-border-color), var(--v-border-opacity)); padding-left: 8px; white-space: pre-wrap; overflow-wrap: anywhere; }
.xp-answer__a { white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
