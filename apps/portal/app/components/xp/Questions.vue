<script setup lang="ts">
import type { XpQuestionPanels, XpQuestionView } from '@yoda/shared'
import { errorParams } from '~/utils/errors'

/**
 * Questions between projects (work across projects phase C, 1.112.0, §7.1): on a project's requests tab. Incoming:
 * questions from other projects to this one (open ones first); any member answers (and may keep the answer as knowledge
 * shared with related projects) or turns it into a request in this project's inbox. Outgoing: what this project asked,
 * the answers, and withdraw while open. A question is not a request: no work and no deadline.
 */
const props = defineProps<{ projectId: string }>()
const emit = defineEmits<{ counts: [{ open: number }] }>()
const { t } = useI18n()
const { date } = useDateFormat()
const api = useApi()

const panels = ref<XpQuestionPanels | null>(null)
const loadError = ref<unknown>(null)
async function load() {
  try {
    panels.value = await api<XpQuestionPanels>(`/projects/${props.projectId}/xp-questions`)
    loadError.value = null
    emit('counts', { open: panels.value.incoming.filter((q) => q.state === 'open').length })
  } catch (e) {
    loadError.value = e
  }
}
onMounted(load)
useLiveEvents(() => load(), () => load())
defineExpose({ load })

const busy = ref(false)
const error = ref('')
const answering = ref<XpQuestionView | null>(null)
const answer = reactive({ text: '', save: false, title: '' })
const converting = ref<XpQuestionView | null>(null)
const convert = reactive({ title: '', note: '' })
const withdrawing = ref<XpQuestionView | null>(null)

function openAnswer(q: XpQuestionView) {
  answering.value = q
  answer.text = ''
  answer.save = false
  // Never the asking project's text (review B1/M1 of PR #222): the answerer names the entry.
  answer.title = ''
  error.value = ''
}
function openConvert(q: XpQuestionView) {
  converting.value = q
  convert.title = q.question.replace(/\s+/g, ' ').slice(0, 120)
  convert.note = ''
  error.value = ''
}
async function act(fn: () => Promise<unknown>, done: () => void) {
  busy.value = true
  error.value = ''
  try {
    await fn()
    done()
    await load()
  } catch (e) {
    error.value = t(errorKey(e), errorParams(e, t))
  } finally {
    busy.value = false
  }
}
const sendAnswer = () =>
  act(
    () => api(`/xp-questions/${answering.value!.id}/answer`, { method: 'POST', body: { answer: answer.text.trim(), saveAsKnowledge: answer.save, ...(answer.save && answer.title.trim() ? { knowledgeTitle: answer.title.trim() } : {}) } }),
    () => (answering.value = null),
  )
const sendConvert = () =>
  act(
    () => api(`/xp-questions/${converting.value!.id}/convert`, { method: 'POST', body: { title: convert.title.trim(), note: convert.note.trim() } }),
    () => (converting.value = null),
  )
const sendWithdraw = () => act(() => api(`/xp-questions/${withdrawing.value!.id}/withdraw`, { method: 'POST' }), () => (withdrawing.value = null))

const STATE_COLOR: Record<string, string> = { open: 'warning', answered: 'success', converted: 'primary', withdrawn: 'default' }
</script>

<template>
  <div class="xq" data-testid="xp-questions">
    <ErrorState v-if="loadError && !panels" :error="loadError" @retry="load" />
    <v-card v-else-if="!panels"><SkeletonList :rows="3" quiet /></v-card>
    <template v-else>
      <v-alert v-if="error && !answering && !converting && !withdrawing" type="error" variant="tonal" density="compact" class="mb-2">{{ error }}</v-alert>
      <h3 class="text-subtitle-2 mb-1">{{ t('xp.questions.incoming') }}</h3>
      <p class="text-body-2 text-medium-emphasis mb-3">{{ t('xp.questions.incomingHint') }}</p>
      <EmptyState v-if="!panels.incoming.length" icon="mdi-comment-question-outline" :title="t('xp.questions.incomingEmpty')" class="mb-4" />
      <div v-else class="xq-list mb-5">
        <v-card v-for="q in panels.incoming" :key="q.id" class="xq-card" :class="{ 'xq-card--open': q.state === 'open' }" data-testid="xq-incoming">
          <div class="xq-head">
            <div class="xq-main">
              <div class="text-caption text-medium-emphasis">
                {{ t('xp.questions.from', { name: q.fromProject.name }) }}<span v-if="q.askedBy"> · {{ q.askedBy.name }}</span> · {{ date(q.createdAt) }}
                <span v-if="q.workItem"> · {{ t('xp.questions.about', { title: q.workItem.title }) }}</span>
              </div>
              <div class="xq-text">{{ q.question }}</div>
            </div>
            <v-chip size="x-small" label variant="tonal" :color="STATE_COLOR[q.state]">{{ t(`xp.questions.state.${q.state}`) }}</v-chip>
          </div>
          <div v-if="q.answer" class="xq-answer text-body-2">
            <div class="text-caption text-medium-emphasis">{{ t('xp.questions.answeredBy', { name: q.answeredBy?.name ?? '' }) }}<span v-if="q.savedEntryId"> · {{ t('xp.questions.saved') }}</span></div>
            {{ q.answer }}
          </div>
          <div v-if="q.convertedRequest" class="text-caption">{{ t('xp.questions.convertedTo', { number: `R-${q.convertedRequest.number}` }) }}</div>
          <div v-if="q.canAnswer" class="xq-actions">
            <v-btn size="small" color="primary" variant="flat" prepend-icon="mdi-reply-outline" data-testid="xq-answer" @click="openAnswer(q)">{{ t('xp.questions.answer') }}</v-btn>
            <v-btn size="small" variant="text" prepend-icon="mdi-inbox-arrow-down-outline" data-testid="xq-convert" @click="openConvert(q)">{{ t('xp.questions.convert') }}</v-btn>
          </div>
        </v-card>
      </div>
      <h3 class="text-subtitle-2 mb-1">{{ t('xp.questions.outgoing') }}</h3>
      <p class="text-body-2 text-medium-emphasis mb-3">{{ t('xp.questions.outgoingHint') }}</p>
      <EmptyState v-if="!panels.outgoing.length" icon="mdi-comment-arrow-right-outline" :title="t('xp.questions.outgoingEmpty')" />
      <div v-else class="xq-list">
        <v-card v-for="q in panels.outgoing" :key="q.id" class="xq-card" data-testid="xq-outgoing">
          <div class="xq-head">
            <div class="xq-main">
              <div class="text-caption text-medium-emphasis">
                {{ t('xp.questions.to', { name: q.toProject.name }) }}<span v-if="q.askedBy"> · {{ q.askedBy.name }}</span> · {{ date(q.createdAt) }}
                <span v-if="q.workItem"> · <NuxtLink :to="`/work-items/${q.workItem.id}`">{{ q.workItem.title }}</NuxtLink></span>
              </div>
              <div class="xq-text">{{ q.question }}</div>
            </div>
            <v-chip size="x-small" label variant="tonal" :color="STATE_COLOR[q.state]">{{ t(`xp.questions.state.${q.state}`) }}</v-chip>
          </div>
          <div v-if="q.answer" class="xq-answer text-body-2" data-testid="xq-outgoing-answer">
            <div class="text-caption text-medium-emphasis">{{ t('xp.questions.answeredBy', { name: q.answeredBy?.name ?? '' }) }}</div>
            {{ q.answer }}
          </div>
          <div v-if="q.convertedRequest" class="text-caption">{{ t('xp.questions.convertedTo', { number: `R-${q.convertedRequest.number}` }) }}</div>
          <div v-if="q.canWithdraw" class="xq-actions">
            <v-btn size="small" variant="text" prepend-icon="mdi-undo" data-testid="xq-withdraw" @click="withdrawing = q; error = ''">{{ t('xp.questions.withdraw') }}</v-btn>
          </div>
        </v-card>
      </div>
    </template>

    <AppDialog :model-value="!!answering" :title="answering ? t('xp.questions.answerTitle', { name: answering.fromProject.name }) : ''" :busy="busy" :dirty="!!answer.text" data-testid="xq-answer-dialog" @update:model-value="v => { if (!v) answering = null }">
      <div class="d-flex flex-column ga-3">
        <v-alert v-if="error" type="error" variant="tonal" density="compact">{{ error }}</v-alert>
        <div v-if="answering" class="xq-quote text-body-2">{{ answering.question }}</div>
        <v-textarea v-model="answer.text" :label="t('xp.questions.answerLabel')" rows="4" auto-grow autofocus maxlength="8000" data-testid="xq-answer-text" />
        <v-checkbox v-model="answer.save" :label="t(answering?.canShareAnswer ? 'xp.questions.saveShared' : 'xp.questions.saveOnly')" hide-details density="compact" data-testid="xq-answer-save" />
        <p class="text-caption text-medium-emphasis ms-10 mb-2">{{ t(answering?.canShareAnswer ? 'xp.questions.saveSharedHint' : 'xp.questions.saveOnlyHint') }}</p>
        <v-text-field v-if="answer.save" class="mt-4" v-model="answer.title" :label="t('xp.questions.savedTitle')" maxlength="300" data-testid="xq-answer-title" />
      </div>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="answering = null">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!answer.text.trim()" data-testid="xq-answer-submit" @click="sendAnswer">{{ t('xp.questions.answer') }}</v-btn>
      </template>
    </AppDialog>
    <AppDialog :model-value="!!converting" :title="t('xp.questions.convertTitle')" :busy="busy" data-testid="xq-convert-dialog" @update:model-value="v => { if (!v) converting = null }">
      <div class="d-flex flex-column ga-3">
        <v-alert v-if="error" type="error" variant="tonal" density="compact">{{ error }}</v-alert>
        <p class="text-body-2">{{ t('xp.questions.convertText', { name: converting?.fromProject.name ?? '' }) }}</p>
        <v-text-field v-model="convert.title" :label="t('xp.questions.convertName')" maxlength="200" data-testid="xq-convert-title" />
        <v-textarea v-model="convert.note" :label="t('xp.questions.convertNote')" rows="2" auto-grow maxlength="2000" />
      </div>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="converting = null">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!convert.title.trim()" data-testid="xq-convert-submit" @click="sendConvert">{{ t('xp.questions.convert') }}</v-btn>
      </template>
    </AppDialog>
    <ConfirmDialog
      :model-value="!!withdrawing"
      :title="t('xp.questions.withdrawTitle')"
      :text="t('xp.questions.withdrawText', { name: withdrawing?.toProject.name ?? '' })"
      :confirm-label="t('xp.questions.withdraw')"
      destructive
      :busy="busy"
      :error="error"
      @update:model-value="v => { if (!v) withdrawing = null }"
      @confirm="sendWithdraw"
    />
  </div>
</template>

<style scoped>
.xq-list { display: flex; flex-direction: column; gap: 8px; }
.xq-card { padding: 12px 16px; display: flex; flex-direction: column; gap: 8px; }
.xq-card--open { box-shadow: inset 3px 0 0 rgb(var(--v-theme-warning)); }
.xq-head { display: flex; align-items: flex-start; gap: 8px; }
.xq-main { flex: 1 1 auto; min-width: 0; }
.xq-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.xq-answer { background: rgb(var(--v-theme-background)); border-radius: 6px; padding: 8px 10px; white-space: pre-wrap; overflow-wrap: anywhere; }
.xq-quote { border-left: 3px solid rgb(var(--v-theme-warning-dot)); padding-left: 8px; white-space: pre-wrap; }
.xq-actions { display: flex; gap: 8px; flex-wrap: wrap; }
</style>
