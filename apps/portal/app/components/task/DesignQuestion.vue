<script setup lang="ts">
import { DESIGN_REVIEW_ANSWER_MAX, DESIGN_REVIEW_FEW_LEFT, DESIGN_REVIEW_RESOLUTION_MAX, type DesignReviewQuestion } from '@yoda/shared'
import { computed, ref, useDateFormat, useI18n, watch } from '#imports'

/**
 * One question of the design review: what is asked and why, what was said so far, and the box to answer it, or to write
 * the conclusion without the AI. A settled one folds to its conclusion.
 */
const props = defineProps<{ question: DesignReviewQuestion; canAnswer?: boolean; manual?: boolean; busy?: boolean }>()
const emit = defineEmits<{ answer: [text: string]; settle: [text: string] }>()
const { t } = useI18n()
const { relative, dateTime } = useDateFormat()

const text = ref('')
const conclusion = ref('')
const concluding = ref(false)
const open = ref(props.question.state !== 'resolved')
const settled = computed(() => props.question.state === 'resolved')
const last = computed(() => props.question.turns.at(-1) ?? null)
/** The AI may still check an answer; past its rounds, or when it cannot check any (`manual`), a person concludes. */
const askable = computed(() => props.canAnswer && props.question.state === 'open' && !props.manual && props.question.roundsLeft > 0)
const mustConclude = computed(() => props.canAnswer && props.question.state === 'open' && (props.manual || props.question.roundsLeft === 0))
const writing = computed(() => concluding.value || mustConclude.value)

watch(() => props.question.state, (now) => {
  // The words were taken: the box starts empty for the next round.
  if (now !== 'open') {
    text.value = ''
    concluding.value = false
  }
  open.value = now !== 'resolved'
})

function pick(option: string) {
  const box = writing.value ? conclusion : text
  box.value = box.value.trim() ? `${box.value.trim()}\n${option}` : option
}
function conclude() {
  conclusion.value = props.question.resolution ?? text.value
  concluding.value = true
  open.value = true
}
function send() {
  if (text.value.trim()) emit('answer', text.value.trim())
}
function sendConclusion() {
  if (!conclusion.value.trim()) return
  emit('settle', conclusion.value.trim())
  // A corrected conclusion keeps its state, so nothing else closes the box.
  if (settled.value) concluding.value = false
}
</script>

<template>
  <li class="dq" :class="{ 'dq--settled': settled }" :data-testid="`design-question-${question.n}`">
    <div class="dq__head">
      <span class="dq__n" aria-hidden="true">
        <v-icon v-if="settled" icon="mdi-check" size="16" />
        <template v-else>{{ question.n }}</template>
      </span>
      <div class="dq__title">
        <h4 class="text-body-1 font-weight-medium"><span class="d-sr-only">{{ t('taskView.designReview.questionN', { n: question.n }) }} </span>{{ question.question }}</h4>
        <p v-if="settled" class="dq__resolution text-body-2" data-testid="design-resolution">
          <strong>{{ t('taskView.designReview.conclusion') }}</strong> {{ question.resolution }}
          <span v-if="question.settledByPerson" class="text-medium-emphasis">({{ t('taskView.designReview.byTeam', { name: last?.byName ?? '' }) }})</span>
        </p>
      </div>
      <v-btn v-if="settled" size="small" variant="text" :aria-expanded="open" data-testid="design-question-toggle" @click="open = !open">
        {{ t(open ? 'taskView.designReview.hideThread' : 'taskView.designReview.showThread') }}
      </v-btn>
    </div>

    <div v-if="open" class="dq__body">
      <p class="dq__meta text-body-2 text-medium-emphasis">
        <span class="dq__severity" :class="`dq__severity--${question.severity}`">{{ t(`taskView.designReview.severity.${question.severity}`) }}</span>
        <span>{{ t(`taskView.designReview.area.${question.area}`) }}</span>
        <span v-if="question.source">{{ t('taskView.designReview.source', { source: question.source }) }}</span>
        <span v-if="question.byRunner" data-testid="design-question-runner">{{ t('taskView.designReview.runner.from') }}</span>
      </p>
      <p v-if="question.why" class="text-body-2 mb-2"><strong>{{ t('taskView.designReview.why') }}</strong> {{ question.why }}</p>

      <ol v-if="question.turns.length" class="dq__thread">
        <li v-for="(turn, i) in question.turns" :key="turn.id" class="text-body-2">
          <p v-if="i > 0 && turn.ask !== question.turns[i - 1]!.ask" class="dq__ask">{{ turn.ask }}</p>
          <p class="dq__answer">{{ turn.text }}</p>
          <p class="text-caption text-medium-emphasis" :title="dateTime(turn.at)">
            {{ t(turn.kind === 'settle' ? 'taskView.designReview.concludedBy' : 'taskView.designReview.answeredBy', { name: turn.byName ?? t('taskView.designReview.someone'), time: relative(turn.at) }) }}
          </p>
          <p v-if="turn.failed" class="text-body-2 dq__failed" data-testid="design-answer-failed">{{ t(`taskView.designReview.answerFailed.${turn.failed}`) }}</p>
        </li>
      </ol>

      <p v-if="question.state === 'checking'" class="dq__checking text-body-2" role="status" data-testid="design-checking">
        <v-progress-circular indeterminate size="16" width="2" color="primary" aria-hidden="true" />{{ t('taskView.designReview.checking') }}
      </p>
      <p v-else-if="question.state === 'open' && question.ask !== question.question" class="dq__followup" data-testid="design-followup">
        <strong class="text-body-2">{{ t('taskView.designReview.followUp') }}</strong> {{ question.ask }}
      </p>
      <p v-if="mustConclude && question.roundsLeft === 0" class="text-body-2 mb-2" data-testid="design-rounds-used">{{ t('taskView.designReview.roundsUsed') }}</p>

      <template v-if="canAnswer && question.state !== 'checking'">
        <div v-if="question.state === 'open' && question.options.length" class="dq__options" role="group" :aria-label="t('taskView.designReview.options')">
          <v-btn v-for="o in question.options" :key="o" size="small" variant="outlined" class="dq__option" :disabled="busy" data-testid="design-option" @click="pick(o)">{{ o }}</v-btn>
        </div>
        <template v-if="writing">
          <v-textarea
            v-model="conclusion"
            :label="t('taskView.designReview.conclusionLabel', { n: question.n })"
            :maxlength="DESIGN_REVIEW_RESOLUTION_MAX"
            rows="2"
            auto-grow
            hide-details
            :disabled="busy"
            data-testid="design-conclusion-input"
          />
          <div class="dq__actions">
            <v-btn size="small" color="primary" variant="flat" :disabled="busy || !conclusion.trim()" data-testid="design-conclusion-save" @click="sendConclusion">{{ t('taskView.designReview.saveConclusion') }}</v-btn>
            <v-btn v-if="concluding" size="small" variant="text" :disabled="busy" data-testid="design-conclusion-cancel" @click="concluding = false">{{ t('common.cancel') }}</v-btn>
          </div>
        </template>
        <template v-else-if="askable">
          <v-textarea
            v-model="text"
            :label="t('taskView.designReview.answerLabel', { n: question.n })"
            :maxlength="DESIGN_REVIEW_ANSWER_MAX"
            rows="2"
            auto-grow
            hide-details
            :disabled="busy"
            data-testid="design-answer-input"
          />
          <p v-if="question.roundsLeft <= DESIGN_REVIEW_FEW_LEFT" class="text-caption text-medium-emphasis" data-testid="design-rounds-few">{{ t('taskView.designReview.roundsFew', { n: question.roundsLeft }) }}</p>
          <div class="dq__actions">
            <v-btn size="small" color="primary" variant="flat" prepend-icon="mdi-send-outline" :disabled="busy || !text.trim()" data-testid="design-answer-send" @click="send">{{ t('taskView.designReview.send') }}</v-btn>
            <v-btn v-if="last?.failed" size="small" variant="outlined" :disabled="busy" data-testid="design-answer-again" @click="emit('answer', last.text)">{{ t('taskView.designReview.checkAgain') }}</v-btn>
            <v-btn size="small" variant="text" :disabled="busy" data-testid="design-conclude" @click="conclude">{{ t('taskView.designReview.conclude') }}</v-btn>
          </div>
        </template>
        <div v-else class="dq__actions">
          <v-btn size="small" variant="text" :disabled="busy" data-testid="design-conclude" @click="conclude">{{ t('taskView.designReview.editConclusion') }}</v-btn>
        </div>
      </template>
    </div>
  </li>
</template>

<style scoped>
.dq { list-style: none; padding: 12px 0; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.dq__head { display: flex; align-items: flex-start; gap: 10px; }
.dq__n { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: 50%; font-size: .8125rem; font-weight: 600; color: rgb(var(--v-theme-on-primary)); background: rgb(var(--v-theme-primary)); }
.dq--settled .dq__n { color: rgb(var(--v-theme-primary)); background: rgb(var(--v-theme-info-soft)); }
.dq__title { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.dq__title h4, .dq p { margin: 0; }
.dq__resolution { margin-top: 4px !important; }
.dq__body { padding: 8px 0 0 34px; overflow-wrap: anywhere; }
.dq__meta { display: flex; flex-wrap: wrap; gap: 2px 12px; margin-bottom: 6px !important; }
.dq__severity { font-weight: 600; }
.dq__severity--blocker { color: rgb(var(--v-theme-primary)); }
.dq__body .mb-2 { margin-bottom: 8px !important; }
.dq__thread { list-style: none; margin: 0 0 8px; padding: 0 0 0 12px; border-left: 2px solid rgba(var(--v-border-color), var(--v-border-opacity)); display: flex; flex-direction: column; gap: 8px; }
.dq__ask { font-weight: 500; }
.dq__answer { white-space: pre-wrap; }
.dq__failed { color: rgb(var(--v-theme-error)); }
.dq__checking { display: flex; align-items: center; gap: 8px; }
.dq__followup { margin-bottom: 8px !important; padding: 8px 12px; border-radius: 6px; background: rgb(var(--v-theme-info-soft)); }
.dq__options { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
.dq__option { height: auto !important; min-height: 28px; max-width: 100%; padding-block: 4px; }
.dq__option :deep(.v-btn__content) { white-space: normal; text-align: start; }
.dq__actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
@media (max-width: 599px) { .dq__body { padding-left: 0; } }
</style>
