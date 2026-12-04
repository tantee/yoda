<script setup lang="ts">
import type { ChatPlanItem, ChatProgress, ChatStep, ChatTraceStats } from '@yoda/shared'
import { elapsedSeconds, planIcon, stepIcon } from '~/utils/chatAgent'

/**
 * The secretary's "กำลังคิด / ขั้นตอน" panel (1.41.0), like Claude / ChatGPT: the plan it keeps, each tool step with
 * its state, and a short reasoning summary when the provider gives one. Live (a turn in progress, open by default,
 * with a running clock) or kept on the reply (`stats`, collapsed).
 */
const props = defineProps<{
  plan: ChatPlanItem[]
  steps: ChatStep[]
  reasoning: string | null
  /** A turn in progress: its phase and start. */
  live?: { phase: ChatProgress['phase']; startedAt: string; now: number } | null
  /** A finished reply's numbers. */
  stats?: ChatTraceStats | null
}>()
const { t } = useI18n()
const open = ref(!!props.live)

const seconds = computed(() => (props.live ? elapsedSeconds(props.live.startedAt, props.live.now) : Math.round((props.stats?.ms ?? 0) / 1000)))
const head = computed(() => {
  if (props.live) return t(`chatAgent.phase.${props.live.phase === 'done' ? 'answering' : props.live.phase}`)
  return t('chatAgent.steps')
})
const limited = computed(() => (props.stats && props.stats.stop !== 'answered' ? props.stats.stop : null))
const empty = computed(() => !props.plan.length && !props.steps.length && !props.reasoning)
</script>

<template>
  <details class="thinking" :class="{ 'thinking--live': !!live }" :open="open" data-testid="thinking-panel" @toggle="open = ($event.target as HTMLDetailsElement).open">
    <summary class="thinking__head">
      <v-progress-circular v-if="live" indeterminate size="14" width="2" color="ai" aria-hidden="true" />
      <v-icon v-else icon="mdi-head-cog-outline" size="16" color="ai" aria-hidden="true" />
      <span class="font-weight-medium" data-testid="thinking-head">{{ head }}</span>
      <span class="text-caption text-medium-emphasis tabular-nums" data-testid="thinking-meta">
        <template v-if="steps.length">{{ t('chatAgent.stepCount', { n: steps.length }) }} · </template>{{ t('chatAgent.seconds', { n: seconds }) }}
      </span>
      <v-chip v-if="limited" size="x-small" color="warning" variant="tonal" data-testid="thinking-limit">{{ t(`chatAgent.stop.${limited}`) }}</v-chip>
      <v-icon class="thinking__chevron" icon="mdi-chevron-down" size="16" aria-hidden="true" />
    </summary>
    <div class="thinking__body">
      <p v-if="empty" class="text-caption text-medium-emphasis mb-0">{{ t('chatAgent.starting') }}</p>
      <section v-if="plan.length" class="thinking__section" data-testid="thinking-plan">
        <h4 class="thinking__label">{{ t('chatAgent.plan') }}</h4>
        <ol class="thinking__list">
          <li v-for="(p, i) in plan" :key="i" :class="`plan--${p.status}`">
            <v-icon :icon="planIcon(p.status)" size="14" aria-hidden="true" />
            <span>{{ p.text }}</span>
          </li>
        </ol>
      </section>
      <section v-if="steps.length" class="thinking__section" data-testid="thinking-steps">
        <h4 class="thinking__label">{{ t('chatAgent.toolSteps') }}</h4>
        <ol class="thinking__list">
          <li v-for="(s, i) in steps" :key="i" :class="`step--${s.status}`" data-testid="thinking-step">
            <v-progress-circular v-if="s.status === 'running'" indeterminate size="12" width="2" aria-hidden="true" />
            <v-icon v-else :icon="s.status === 'failed' ? 'mdi-alert-circle-outline' : stepIcon(s.kind)" size="14" aria-hidden="true" />
            <span class="thinking__step">{{ s.label }}</span>
          </li>
        </ol>
      </section>
      <section v-if="reasoning" class="thinking__section" data-testid="thinking-reasoning">
        <h4 class="thinking__label">{{ t('chatAgent.reasoningSummary') }}</h4>
        <p class="thinking__reasoning">{{ reasoning }}</p>
      </section>
    </div>
  </details>
</template>

<style scoped>
.thinking { margin: 2px 0 6px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; background: rgba(var(--v-theme-ai), .05); font-size: .8125rem; }
.thinking--live { border-color: rgba(var(--v-theme-ai), .45); }
.thinking__head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 6px 10px; cursor: pointer; list-style: none; }
.thinking__head::-webkit-details-marker { display: none; }
.thinking__chevron { margin-left: auto; transition: transform .15s; }
.thinking[open] .thinking__chevron { transform: rotate(180deg); }
.thinking[open] .thinking__head { border-bottom: 1px dashed rgba(var(--v-border-color), var(--v-border-opacity)); }
.thinking__body { padding: 6px 10px 8px; display: flex; flex-direction: column; gap: 6px; }
.thinking__label { font-size: .6875rem; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; margin: 0 0 2px; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.thinking__list { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 2px; }
.thinking__list li { display: flex; align-items: flex-start; gap: 6px; line-height: 1.4; }
.thinking__list li > :first-child { margin-top: 2px; flex: none; }
.thinking__step { overflow-wrap: anywhere; }
.plan--done span { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); text-decoration: line-through; }
.plan--in_progress { font-weight: 600; }
.plan--skipped span { color: rgba(var(--v-theme-on-surface), var(--v-disabled-opacity)); }
.step--failed { color: rgb(var(--v-theme-error)); }
.step--done { color: rgba(var(--v-theme-on-surface), var(--v-high-emphasis-opacity)); }
.thinking__reasoning { margin: 0; white-space: pre-wrap; font-style: italic; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); max-height: 10em; overflow-y: auto; }
</style>
