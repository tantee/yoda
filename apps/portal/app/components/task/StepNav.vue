<script setup lang="ts">
import { localized } from '~/utils/localized'
import type { ReviewStep } from '~/utils/stepReview'

/**
 * 1.102.0: every step of the work item as a stepper on the task page: done, the current one, still to come; "งานนี้"
 * marks the step of the task on screen. A step with something to read opens its output beside the task (`select`); this
 * task's own step, or "กลับไปงานนี้", closes it again (`select` null).
 */
const props = defineProps<{ steps: ReviewStep[]; own: string; selected: string | null }>()
const emit = defineEmits<{ select: [string | null] }>()
const { t, locale } = useI18n()

function pick(s: ReviewStep) {
  if (s.key === props.own || s.key === props.selected) emit('select', null)
  else if (s.reviewable) emit('select', s.key)
}
const stateLabel = (s: ReviewStep) => t(`chip.step.${s.step.status}`)
</script>

<template>
  <nav class="step-nav mb-4" :aria-label="t('task.steps.label')" data-testid="task-step-nav">
    <div class="step-nav__head">
      <h2 class="text-subtitle-2">{{ t('task.steps.title') }}</h2>
      <span class="text-caption text-medium-emphasis">{{ t('task.steps.hint') }}</span>
      <v-btn
        v-if="selected"
        size="small"
        variant="tonal"
        color="primary"
        prepend-icon="mdi-keyboard-return"
        class="ms-auto"
        data-testid="step-nav-back"
        @click="emit('select', null)"
      >{{ t('task.steps.backToTask') }}</v-btn>
    </div>
    <ol class="step-nav__list">
      <li
        v-for="s in steps"
        :key="s.key"
        class="step-nav__item"
        :class="[`step-nav__item--${s.step.status}`, { 'step-nav__item--own': s.key === own, 'step-nav__item--selected': s.key === selected }]"
      >
        <button
          type="button"
          class="step-nav__btn"
          :disabled="!s.reviewable && s.key !== own"
          :aria-current="s.key === own ? 'step' : undefined"
          :aria-pressed="s.key === selected"
          :title="`${localized(s.step.name, locale)} · ${stateLabel(s)}`"
          :data-testid="`step-nav-${s.key}`"
          :data-status="s.step.status"
          @click="pick(s)"
        >
          <span class="step-nav__dot" aria-hidden="true">
            <v-icon v-if="s.step.status === 'done'" icon="mdi-check" size="14" />
            <template v-else>{{ s.n }}</template>
          </span>
          <span class="step-nav__text">
            <span class="step-nav__name">{{ localized(s.step.name, locale) }}</span>
            <span class="step-nav__state">
              <template v-if="s.key === own">{{ t('task.steps.thisTask') }}</template>
              <template v-else-if="s.key === selected">{{ t('task.steps.viewing') }}</template>
              <template v-else>{{ stateLabel(s) }}</template>
            </span>
          </span>
        </button>
      </li>
    </ol>
  </nav>
</template>

<style scoped>
.step-nav { border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; background: rgb(var(--v-theme-surface)); }
.step-nav__head { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 12px; padding: 8px 16px 0; min-height: 40px; }
.step-nav__head h2 { margin: 0; font-weight: 600; }
.step-nav__list { display: flex; list-style: none; margin: 0; padding: 8px 8px 10px; overflow-x: auto; scrollbar-width: thin; }
.step-nav__item { position: relative; flex: 1 0 128px; min-width: 128px; max-width: 220px; }
/* The line between steps: filled up to the last done step. */
.step-nav__item + .step-nav__item::before {
  content: ''; position: absolute; top: 18px; left: -50%; right: 50%; height: 2px; margin: 0 18px;
  background: #C4CCD8;
}
.step-nav__item--done + .step-nav__item::before { background: rgb(var(--v-theme-primary)); }
.step-nav__btn {
  position: relative; z-index: 1; display: flex; flex-direction: column; align-items: center; gap: 4px; width: 100%;
  padding: 6px 6px 8px; border: 0; border-radius: 6px; background: transparent; color: inherit; font: inherit; cursor: pointer; text-align: center;
}
.step-nav__btn:hover:not(:disabled) { background: rgba(var(--v-theme-primary), .06); }
.step-nav__btn:focus-visible { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 1px; }
.step-nav__btn:disabled { cursor: default; }
.step-nav__dot {
  display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; border-radius: 50%;
  font-size: .75rem; font-weight: 600; background: rgb(var(--v-theme-surface)); color: rgba(var(--v-theme-on-surface), .6);
  box-shadow: inset 0 0 0 2px #C4CCD8;
}
.step-nav__item--done .step-nav__dot { background: rgb(var(--v-theme-primary)); color: rgb(var(--v-theme-on-primary)); box-shadow: none; }
.step-nav__item--current .step-nav__dot { color: rgb(var(--v-theme-primary)); box-shadow: inset 0 0 0 2px rgb(var(--v-theme-primary)); }
.step-nav__item--own .step-nav__dot { box-shadow: 0 0 0 3px rgba(var(--v-theme-primary), .22), inset 0 0 0 2px rgb(var(--v-theme-primary)); }
.step-nav__item--own.step-nav__item--done .step-nav__dot { box-shadow: 0 0 0 3px rgba(var(--v-theme-primary), .22); }
.step-nav__item--selected .step-nav__btn { background: rgba(var(--v-theme-primary), .1); }
.step-nav__text { display: flex; flex-direction: column; min-width: 0; max-width: 100%; }
.step-nav__name { font-size: .8125rem; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.step-nav__item--pending .step-nav__name { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.step-nav__state { font-size: .6875rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.step-nav__item--own .step-nav__state, .step-nav__item--selected .step-nav__state { color: rgb(var(--v-theme-primary)); font-weight: 600; }
</style>
