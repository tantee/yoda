<script setup lang="ts">
import { computed, ref, useI18n } from '#imports'
import { openQuestions, shown, type AskPreviewQuestion, type WorkspaceAskPreview, type WorkspaceModel, type WorkspaceView } from '@yoda/shared'

/**
 * Open questions (§8.2), linked to the requester's questions task: its answers the model lacks come in as a version
 * (one click). `full` lists the answered ones too (the คำถาม tab). 1.94.0: without a questions task (the BA step as one
 * workspace), the BA sends the requester's open questions from here and sees whether they were answered. The send
 * dialog shows each question exactly as the requester will read it (its text and what it blocks, from core), and the BA
 * ticks each one to send (security review of PR #182, M2).
 */
const props = defineProps<{
  model: WorkspaceModel
  questionsTask: WorkspaceView['questionsTask']
  asking?: WorkspaceView['asking']
  canEdit: boolean
  full?: boolean
  busy?: boolean
  /** Loads the preview (`GET /workspaces/:id/asks/preview`). */
  loadAskPreview?: () => Promise<WorkspaceAskPreview>
}>()
const emit = defineEmits<{ open: [id: string]; add: []; importAnswers: []; ask: [body: { questionIds: string[]; baseN: number; note?: string }] }>()
const { t } = useI18n()
const open = computed(() => openQuestions(props.model))
/** The requester's open questions not yet waiting in an open ask. */
const toSend = computed(() => {
  const waiting = props.asking?.ask?.state === 'open' ? new Set(props.asking.ask.questionIds) : new Set<string>()
  return open.value.filter((q) => q.to === 'requester' && !waiting.has(q.id))
})
const askOpen = ref(false)
const note = ref('')
const preview = ref<AskPreviewQuestion[] | null>(null)
/** The head the preview was read at: the send names it, and core refuses it if the head moved (re-review N1). */
const baseN = ref(0)
const previewError = ref(false)
const ticked = ref<string[]>([])
async function startAsk() {
  askOpen.value = true
  preview.value = null
  previewError.value = false
  ticked.value = []
  try {
    const ids = new Set(toSend.value.map((q) => q.id))
    const p = props.loadAskPreview ? await props.loadAskPreview() : { headN: 0, questions: [] }
    baseN.value = p.headN
    preview.value = p.questions.filter((q) => ids.has(q.id))
  } catch {
    previewError.value = true
  }
}
function send() {
  if (!ticked.value.length) return
  const n = note.value.trim()
  const body = { questionIds: [...ticked.value], baseN: baseN.value }
  emit('ask', n ? { ...body, note: n } : body)
  askOpen.value = false
  note.value = ''
}
const answered = computed(() => props.model.questions.filter((q) => shown(q.answer).trim()))
</script>

<template>
  <section class="ws-card" data-testid="ws-questions">
    <header class="ws-card__head">
      <v-icon icon="mdi-help-circle-outline" size="18" color="warning-dot" aria-hidden="true" />
      <h2 class="text-subtitle-2">{{ t('workspace.questions.title', { n: open.length }) }}</h2>
      <v-btn v-if="canEdit" size="small" variant="text" color="primary" prepend-icon="mdi-plus" class="ml-auto" @click="emit('add')">{{ t('workspace.questions.add') }}</v-btn>
    </header>
    <div class="ws-card__body">
      <div v-if="questionsTask" class="ws-qtask text-body-2" data-testid="ws-questions-task">
        <v-icon icon="mdi-account-question-outline" size="16" aria-hidden="true" />
        <NuxtLink :to="`/todo/${questionsTask.id}`">{{ t('workspace.questions.task') }}</NuxtLink>
        <span class="text-medium-emphasis">· {{ t(`workspace.questions.taskState.${questionsTask.state === 'accepted' ? 'answered' : 'waiting'}`) }}</span>
        <v-btn
          v-if="canEdit && questionsTask.newAnswers"
          size="x-small"
          variant="tonal"
          color="primary"
          class="ml-auto"
          :loading="busy"
          data-testid="ws-import-answers"
          @click="emit('importAnswers')"
        >{{ t('workspace.questions.import', { n: questionsTask.newAnswers }) }}</v-btn>
      </div>
      <div v-if="!questionsTask && asking" class="ws-qtask text-body-2" data-testid="ws-ask">
        <v-icon icon="mdi-account-question-outline" size="16" aria-hidden="true" />
        <span v-if="asking.ask?.state === 'open'">{{ t('workspace.ask.waiting', { name: asking.requesterName ?? '', ids: asking.ask.questionIds.join(', ') }) }}</span>
        <span v-else-if="asking.ask?.state === 'answered'">{{ asking.ask.answeredN ? t('workspace.ask.answered', { n: asking.ask.answeredN }) : t('workspace.ask.answeredNothing') }}</span>
        <span v-else-if="asking.requesterName" class="text-medium-emphasis">{{ t('workspace.ask.who', { name: asking.requesterName }) }}</span>
        <span v-else class="text-medium-emphasis">{{ t('workspace.ask.noRequester') }}</span>
        <v-btn
          v-if="asking.canAsk && toSend.length"
          size="x-small"
          variant="tonal"
          color="primary"
          class="ml-auto"
          :loading="busy"
          data-testid="ws-ask-btn"
          @click="startAsk"
        >{{ t('workspace.ask.send', { n: toSend.length }) }}</v-btn>
      </div>
      <p v-if="!open.length" class="text-body-2 text-medium-emphasis mb-0">{{ t('workspace.questions.none') }}</p>
      <ul class="ws-qlist">
        <li v-for="q in open" :key="q.id">
          <button type="button" class="ws-q" data-testid="ws-question" @click="emit('open', q.id)">
            <span class="ws-q__id">{{ q.id }}</span>
            <span class="text-body-2">{{ shown(q.title) }}</span>
            <span class="text-caption text-medium-emphasis">
              {{ t(`workspace.questions.to.${q.to}`) }}<template v-if="q.blocks.length"> · {{ t('workspace.questions.blocks', { ids: q.blocks.join(', ') }) }}</template>
            </span>
          </button>
        </li>
      </ul>
      <template v-if="full && answered.length">
        <h3 class="text-body-2 font-weight-medium mt-4 mb-2">{{ t('workspace.questions.answered', { n: answered.length }) }}</h3>
        <ul class="ws-qlist">
          <li v-for="q in answered" :key="q.id">
            <button type="button" class="ws-q ws-q--done" @click="emit('open', q.id)">
              <span class="ws-q__id">{{ q.id }}</span>
              <span class="text-body-2">{{ shown(q.title) }}</span>
              <span class="text-body-2 ws-q__answer">{{ shown(q.answer) }}</span>
            </button>
          </li>
        </ul>
      </template>
    </div>
    <AppDialog v-model="askOpen" :title="t('workspace.ask.title', { name: asking?.requesterName ?? '' })" size="form" data-testid="ws-ask-dialog">
      <p class="text-body-2 text-medium-emphasis mb-3">{{ t('workspace.ask.hint') }}</p>
      <v-alert v-if="previewError" type="error" variant="tonal" density="compact" class="mb-3">{{ t('workspace.ask.previewError') }}</v-alert>
      <v-skeleton-loader v-else-if="!preview" type="list-item-three-line" />
      <ul v-else class="ws-asklist mb-3">
        <li v-for="q in preview" :key="q.id" class="ws-askq" data-testid="ws-ask-preview">
          <v-checkbox v-model="ticked" :value="q.id" density="compact" hide-details :aria-label="t('workspace.ask.tick', { id: q.id })" data-testid="ws-ask-tick" />
          <div class="ws-askq__body">
            <p class="text-body-2 font-weight-medium mb-1"><span class="ws-q__id">{{ q.id }}</span> {{ q.question }}</p>
            <div v-for="b in q.blocks" :key="b.id" class="ws-askq__el">
              <span class="text-caption text-medium-emphasis">{{ b.id }}</span> <span class="text-body-2">{{ b.title }}</span>
              <ul v-if="b.lines.length" class="ws-askq__lines text-caption"><li v-for="(l, i) in b.lines" :key="i">{{ l }}</li></ul>
            </div>
          </div>
        </li>
      </ul>
      <v-textarea v-model="note" :label="t('workspace.ask.note')" rows="2" auto-grow maxlength="1000" counter data-testid="ws-ask-note" />
      <template #actions>
        <v-btn variant="text" @click="askOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!ticked.length" data-testid="ws-ask-send" @click="send">{{ t('workspace.ask.sendTicked', { n: ticked.length }) }}</v-btn>
      </template>
    </AppDialog>
  </section>
</template>

<style scoped>
.ws-qtask { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; padding: 8px 10px; margin-bottom: 10px; border-radius: 6px; background: rgb(var(--v-theme-surface-light)); }
.ws-qlist { list-style: none; padding: 0; margin: 0; display: grid; gap: 6px; }
.ws-q { width: 100%; text-align: left; display: grid; gap: 2px; background: none; border: 0; border-left: 3px solid #B07800; padding: 4px 10px; cursor: pointer; border-radius: 0 6px 6px 0; }
.ws-q:hover, .ws-q:focus-visible { background: rgb(var(--v-theme-surface-light)); }
.ws-q--done { border-left-color: #2F8A4F; }
.ws-q__id { font-family: ui-monospace, monospace; font-size: 11px; color: rgb(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.ws-q__answer { color: rgb(var(--v-theme-success)); }
.ws-asklist { list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; }
.ws-askq { display: flex; gap: 6px; align-items: flex-start; padding: 8px; border: 1px solid rgb(var(--v-theme-on-surface), 0.12); border-radius: 6px; }
.ws-askq__body { flex: 1 1 auto; min-width: 0; padding-top: 6px; }
.ws-askq__el { margin-top: 4px; padding-left: 8px; border-left: 2px solid rgb(var(--v-theme-on-surface), 0.15); }
.ws-askq__lines { list-style: none; margin: 2px 0 0; padding-left: 8px; color: rgb(var(--v-theme-on-surface), 0.7); }
</style>
