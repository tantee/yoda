<script setup lang="ts">
import { DESIGN_REVIEW_FEW_LEFT, designAgreements, type DesignReviewResponse } from '@yoda/shared'
import { computed, useDateFormat, useI18n } from '#imports'
import MarkdownView from '../MarkdownView.vue'
import TaskDesignQuestion from './DesignQuestion.vue'
import TaskDesignRunner from './DesignRunner.vue'

/**
 * The deep AI review of a design under approval (docs/design/design-review-qa.md): its findings, the questions the team
 * answers until none is open, and the conclusions that go to development. It never decides.
 */
const props = defineProps<{ help: DesignReviewResponse; busy?: boolean; error?: string; projectId?: string }>()
const emit = defineEmits<{ redo: []; stop: []; answer: [id: string, text: string]; settle: [id: string, text: string]; runnerSend: [note: string]; runnerStop: []; runnerAdd: [] }>()
const { t, locale } = useI18n()
const { relative, dateTime } = useDateFormat()

const review = computed(() => props.help.review)
const total = computed(() => props.help.questions.length)
const settled = computed(() => total.value - props.help.openCount)
const pending = computed(() => props.help.state === 'pending')
const working = computed(() => pending.value || props.help.questions.some(q => q.state === 'checking'))
const runnerLive = computed(() => props.help.runner.state === 'queued' || props.help.runner.state === 'running')
/** Another AI review may be asked for, but for the day's limit. Without a deep model there is none to ask for. */
const mayRedo = computed(() => props.help.canAnswer && props.help.checks && !working.value && !runnerLive.value)
const canRedo = computed(() => mayRedo.value && props.help.runsLeft > 0)
const canSend = computed(() => props.help.canAnswer && !pending.value && props.help.gaps.length < 2)
/** Why answers cannot go to the AI at all, so that a person writes each conclusion. */
const manual = computed(() => (!props.help.canAnswer ? undefined : !props.help.checks ? 'noCheck' : !props.help.answersLeft ? 'answersUsed' : undefined))
/** Open questions first, as the AI ranked them; the settled ones after. */
const questions = computed(() => [...props.help.questions].sort((a, b) => Number(a.state === 'resolved') - Number(b.state === 'resolved') || a.n - b.n))
const agreements = computed(() => (review.value ? designAgreements({ decisions: review.value.decisions, questions: props.help.questions }, locale.value === 'en' ? 'en' : 'th') : ''))
</script>

<template>
  <v-card v-if="help.state !== 'none'" tag="section" class="design-review" :aria-label="t('taskView.designReview.title')" data-testid="design-review">
    <header class="design-review__head">
      <div>
        <h2 class="text-subtitle-1">{{ t('taskView.designReview.title') }}</h2>
        <p v-if="help.updatedAt" class="text-caption text-medium-emphasis" :title="dateTime(help.updatedAt)">
          {{ help.designN ? t('taskView.designReview.madeFrom', { n: help.designN, time: relative(help.updatedAt) }) : t('taskView.designReview.made', { time: relative(help.updatedAt) }) }}
        </p>
      </div>
      <v-btn v-if="working && help.canAnswer" size="small" variant="outlined" prepend-icon="mdi-stop" :disabled="busy" data-testid="design-review-stop" @click="emit('stop')">{{ t('taskView.designReview.stop') }}</v-btn>
      <v-btn v-else-if="canRedo" size="small" :variant="review ? 'text' : 'flat'" color="primary" :disabled="busy" data-testid="design-review-redo" @click="emit('redo')">
        {{ review ? t('taskView.designReview.redo') : t('taskView.designReview.start') }}
      </v-btn>
    </header>

    <div class="design-review__body">
      <p v-if="pending" class="design-review__line" role="status" data-testid="design-review-pending">
        <v-progress-circular indeterminate size="16" width="2" color="primary" aria-hidden="true" />{{ t('taskView.designReview.pending') }}
      </p>
      <p v-else-if="help.reason" class="design-review__line" data-testid="design-review-reason">
        <v-icon icon="mdi-information-outline" size="18" color="primary" aria-hidden="true" />{{ t(`taskView.designReview.reason.${help.reason}`) }}
      </p>
      <p v-else-if="help.state === 'stopped'" class="design-review__line">{{ t('taskView.designReview.stopped') }}</p>
      <p v-for="g in help.gaps" :key="g" class="design-review__line" data-testid="design-review-gap">
        <v-icon icon="mdi-file-alert-outline" size="18" color="primary" aria-hidden="true" />{{ t(`taskView.designReview.gap.${g}`) }}
      </p>
      <v-alert v-if="help.stale" type="info" variant="tonal" density="compact" data-testid="design-review-stale">
        {{ t('taskView.designReview.stale') }}
        <template v-if="canRedo" #append>
          <v-btn size="small" variant="outlined" :disabled="busy" data-testid="design-review-stale-redo" @click="emit('redo')">{{ t('taskView.designReview.redoNow') }}</v-btn>
        </template>
      </v-alert>
      <p v-if="mayRedo && help.runsLeft <= DESIGN_REVIEW_FEW_LEFT" class="text-body-2 text-medium-emphasis" data-testid="design-review-few">
        {{ help.runsLeft ? t('taskView.designReview.runsFew', { n: help.runsLeft }) : t('taskView.designReview.runsUsed') }}
      </p>
      <p v-if="error" class="text-body-2 text-error" role="alert" data-testid="design-review-error">{{ t(error) }}</p>

      <template v-if="review">
        <p class="text-body-1 design-review__summary" data-testid="design-review-summary">{{ review.summary }}</p>
        <p v-if="review.confidence === 'low'" class="text-body-2 text-medium-emphasis">{{ t('taskView.designReview.lowConfidence') }}</p>

        <details v-if="review.risks.length" class="design-review__more" data-testid="design-review-risks">
          <summary>{{ t('taskView.designReview.risks', { n: review.risks.length }) }}</summary>
          <ul>
            <li v-for="r in review.risks" :key="r.title" class="text-body-2">
              <strong>{{ r.title }}</strong> <span class="text-medium-emphasis">({{ t(`taskView.designReview.severity.${r.severity}`) }}, {{ t(`taskView.designReview.area.${r.area}`) }}<template v-if="r.byRunner">, {{ t('taskView.designReview.runner.from') }}</template>)</span><br>
              {{ r.detail }} <span v-if="r.source" class="text-medium-emphasis">{{ t('taskView.designReview.source', { source: r.source }) }}</span>
            </li>
          </ul>
        </details>
        <details v-if="review.clear.length" class="design-review__more">
          <summary>{{ t('taskView.designReview.clear', { n: review.clear.length }) }}</summary>
          <ul><li v-for="c in review.clear" :key="c" class="text-body-2">{{ c }}</li></ul>
        </details>
        <details v-if="review.missing.length" class="design-review__more">
          <summary>{{ t('taskView.designReview.missing', { n: review.missing.length }) }}</summary>
          <ul><li v-for="m in review.missing" :key="m" class="text-body-2">{{ m }}</li></ul>
        </details>

      </template>

      <TaskDesignRunner
        :look="help.runner"
        :project-id="projectId"
        :can-send="canSend"
        :can-answer="help.canAnswer"
        :first="!review"
        :summary="help.runner.summary && help.runner.summary !== review?.summary ? help.runner.summary : ''"
        :busy="busy"
        @send="(note: string) => emit('runnerSend', note)"
        @stop="emit('runnerStop')"
        @add="emit('runnerAdd')"
      />

      <template v-if="review">
        <div class="design-review__progress" role="status" data-testid="design-review-progress">
          <h3 class="text-subtitle-2">
            <template v-if="help.openCount">{{ t('taskView.designReview.left', { n: help.openCount, total }) }}</template>
            <template v-else>{{ t('taskView.designReview.allSettled') }}</template>
          </h3>
          <v-progress-linear v-if="total" :model-value="(settled / total) * 100" color="primary" height="6" rounded aria-hidden="true" />
        </div>
        <p v-if="help.openCount && help.canAnswer" class="text-body-2 text-medium-emphasis">{{ t(manual ? `taskView.designReview.manual.${manual}` : 'taskView.designReview.howTo') }}</p>
        <p v-if="help.openCount && !manual && help.canAnswer && help.answersLeft <= DESIGN_REVIEW_FEW_LEFT" class="text-body-2 text-medium-emphasis" data-testid="design-answers-few">{{ t('taskView.designReview.answersFew', { n: help.answersLeft }) }}</p>
        <ol v-if="total" class="design-review__questions">
          <TaskDesignQuestion
            v-for="q in questions"
            :key="q.id"
            :question="q"
            :can-answer="help.canAnswer && !pending"
            :manual="!!manual"
            :busy="busy"
            @answer="(text: string) => emit('answer', q.id, text)"
            @settle="(text: string) => emit('settle', q.id, text)"
          />
        </ol>

        <details v-if="agreements" class="design-review__more" :open="!help.openCount" data-testid="design-review-agreements">
          <summary>{{ t('taskView.designReview.agreements') }}</summary>
          <p class="text-body-2 text-medium-emphasis">{{ t('taskView.designReview.agreementsHint') }}</p>
          <MarkdownView :source="agreements" />
        </details>
      </template>
    </div>
  </v-card>
</template>

<style scoped>
.design-review__head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; min-height: 48px; padding: 8px 16px; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.design-review__head h2 { margin: 0; font-weight: 600; }
.design-review p { margin: 0; }
.design-review__body { display: flex; flex-direction: column; gap: 12px; padding: 16px; min-width: 0; overflow-wrap: anywhere; }
.design-review__line { display: flex; align-items: center; gap: 8px; font-size: .875rem; }
.design-review__line > :first-child { flex: none; }
.design-review__summary { white-space: pre-wrap; }
.design-review__more { border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 6px; padding: 8px 12px; }
.design-review__more summary { cursor: pointer; font-size: .875rem; font-weight: 600; }
.design-review__more ul { margin: 8px 0 0; padding-left: 1.25rem; display: flex; flex-direction: column; gap: 6px; }
.design-review__progress { display: flex; flex-direction: column; gap: 6px; }
.design-review__progress h3 { margin: 0; font-weight: 600; }
.design-review__questions { list-style: none; margin: 0; padding: 0; }
</style>
