<script setup lang="ts">
import { computed, ref, useDateFormat, useI18n } from '#imports'
import type { CoordinatorChoice, CoordinatorLogEntry, CoordinatorPhase, CoordinatorView } from '@yoda/shared'
import { LEVEL_COLOR, LOG_ICON, logText, percent, SIGNAL_ICON, signalText, STATE_COLOR, timelineBars, worstLevel } from '~/utils/coordinator'

/**
 * The phase coordinator's board (ผู้ประสานงาน AI, phases A and B): state, mode and spend, a timeline of the phases, a
 * live card per phase (runner, progress, last activity, problems, hold, re-queues and moves), its questions to people,
 * the other decisions waiting for people, the merge order and release plan (phase D), and the decision log. Pure display: `CoordinatorPanel` loads the view and
 * carries out pause, resume, phase holds and answers. Text only, never HTML.
 */
const props = defineProps<{ view: CoordinatorView; busy?: boolean; now?: Date; /** The heading's id (the panel's section is labelled by it). */ headingId?: string }>()
const emit = defineEmits<{
  pause: []
  resume: []
  holdPhase: [phaseId: string]
  resumePhase: [phaseId: string]
  giveBack: [phaseId: string]
  skipGate: [phaseId: string]
  answer: [id: string, choice: CoordinatorChoice, note: string, assignTo: string | null]
  forward: [id: string]
}>()

const { t } = useI18n()
const { dateTime, relative } = useDateFormat()
const now = computed(() => props.now ?? new Date())
const timeline = computed(() => timelineBars(props.view.phases, now.value))
const live = computed(() => props.view.phases.filter((p) => p.state !== 'cancelled'))
const total = computed(() => live.value.length)
const showAll = ref(false)
const log = computed(() => (showAll.value ? props.view.log : props.view.log.slice(0, 8)))

const sig = (s: CoordinatorPhase['signals'][number]) => {
  const x = signalText(s, dateTime)
  return t(x.key, x.params)
}
function entry(e: CoordinatorLogEntry): string {
  const x = logText(e, dateTime)
  const params: Record<string, string | number> = { ...x.params }
  if (x.inner) params.what = t(x.inner.key, x.inner.params)
  if (e.code === 'phase_state') {
    params.from = t(`coordinator.phaseState.${params.from}`)
    params.to = t(`coordinator.phaseState.${params.to}`)
  }
  return t(x.key, params)
}
const LIMITS = { retries: 2, moves: 2 }
const openAsks = computed(() => props.view.asks.filter((a) => a.state === 'open' || a.state === 'queued'))
const doneAsks = computed(() => props.view.asks.filter((a) => a.state === 'answered'))
const actingText = computed(() => {
  if (props.view.acting === 'budget') return t('coordinator.acting.budget')
  if (props.view.acting !== 'yes') return t('coordinator.acting.watchOnly')
  return t(props.view.mode === 'auto-assign' ? 'coordinator.acting.auto' : 'coordinator.acting.propose')
})
const budgetPct = computed(() => (props.view.budget && props.view.budget.capUsd > 0 ? Math.min(100, (props.view.budget.usd / props.view.budget.capUsd) * 100) : 0))
const stateChip = computed(() =>
  props.view.state === 'stopped'
    ? { color: 'error', icon: 'mdi-power', text: t('coordinator.state.stopped') }
    : props.view.state === 'not_watched'
      ? { color: 'grey', icon: 'mdi-eye-off-outline', text: t('coordinator.state.not_watched') }
    : props.view.state === 'paused'
      ? { color: 'warning', icon: 'mdi-pause', text: t('coordinator.state.paused') }
      : { color: 'success', icon: 'mdi-eye-outline', text: t('coordinator.state.watching') },
)
</script>

<template>
  <v-card data-testid="coordinator-board">
    <div class="co-head">
      <div class="co-title">
        <v-icon icon="mdi-robot-outline" color="primary" />
        <h2 :id="headingId" class="text-subtitle-1 font-weight-medium co-h">{{ t('coordinator.title') }}</h2>
        <v-chip size="small" :color="stateChip.color" variant="tonal" :prepend-icon="stateChip.icon" data-testid="coordinator-state">{{ stateChip.text }}</v-chip>
      </div>
      <div v-if="view.canControl && (view.state === 'watching' || view.state === 'paused')" class="co-actions">
        <v-btn v-if="view.state === 'paused'" color="primary" variant="flat" size="small" prepend-icon="mdi-play" :loading="busy" data-testid="coordinator-resume" @click="emit('resume')">{{ t('coordinator.resume') }}</v-btn>
        <v-btn v-else variant="outlined" size="small" prepend-icon="mdi-pause" :loading="busy" data-testid="coordinator-pause" @click="emit('pause')">{{ t('coordinator.pause') }}</v-btn>
      </div>
    </div>
    <div class="co-meta text-body-2">
      <span data-testid="coordinator-acting">{{ actingText }}</span>
      <v-chip v-if="view.rulesOnly" size="x-small" variant="outlined" data-testid="coordinator-rules-only">{{ t('coordinator.rulesOnly') }}</v-chip>
      <template v-if="view.budget">
        <!-- A cap of 0 is no cap: the spend alone, no bar. -->
        <span class="tabular-nums" data-testid="coordinator-budget">{{ view.budget.capUsd > 0 ? t('coordinator.budgetUsd', { used: view.budget.usd.toFixed(2), cap: view.budget.capUsd }) : t('coordinator.budgetUsdNoCap', { used: view.budget.usd.toFixed(2) }) }}</span>
        <v-progress-linear v-if="view.budget.capUsd > 0" :model-value="budgetPct" :color="budgetPct >= 100 ? 'error' : budgetPct >= 80 ? 'warning' : 'primary'" height="6" rounded class="co-bar" :aria-label="t('coordinator.budgetAria')" />
        <span class="tabular-nums" data-testid="coordinator-budget-minutes">{{ view.budget.capMinutes > 0 ? t('coordinator.budgetMinutes', { used: view.budget.minutes, cap: view.budget.capMinutes }) : t('coordinator.budgetMinutesNoCap', { used: view.budget.minutes }) }}</span>
      </template>
      <span v-if="view.lastTickAt" class="text-medium-emphasis">{{ t('coordinator.lastLook', { when: relative(view.lastTickAt, now) }) }}</span>
    </div>

    <v-alert v-if="view.state === 'paused' && view.paused" type="warning" variant="tonal" density="compact" class="mx-4 mb-3" data-testid="coordinator-paused">
      <div>{{ t('coordinator.pausedBy', { name: view.paused.byName ?? '—', when: dateTime(view.paused.at) }) }}</div>
      <div v-if="view.paused.reason" class="text-body-2">{{ view.paused.reason }}</div>
      <div class="text-body-2">{{ t('coordinator.pausedHint') }}</div>
    </v-alert>
    <v-alert v-if="view.acting === 'budget'" type="warning" variant="tonal" density="compact" class="mx-4 mb-3" data-testid="coordinator-budget-stop">{{ t('coordinator.budgetStopHint') }}</v-alert>
    <v-alert v-if="view.state === 'stopped'" type="error" variant="tonal" density="compact" class="mx-4 mb-3">{{ t('coordinator.stoppedHint') }}</v-alert>
    <v-alert v-if="view.state === 'not_watched'" type="info" variant="tonal" density="compact" class="mx-4 mb-3" data-testid="coordinator-not-watched">{{ t('coordinator.notWatchedHint') }}</v-alert>
    <v-alert v-for="s in view.signals" :key="s.signal + s.since" :type="s.level === 'error' ? 'error' : 'warning'" variant="tonal" density="compact" class="mx-4 mb-3" data-testid="coordinator-item-signal">
      {{ sig(s) }}
    </v-alert>

    <!-- Timeline -->
    <div v-if="timeline.bars.length" class="co-timeline mx-4 mb-4" role="img" :aria-label="t('coordinator.timelineAria')" data-testid="coordinator-timeline">
      <div class="co-axis text-caption text-medium-emphasis">
        <span>{{ dateTime(timeline.from) }}</span>
        <span>{{ t('coordinator.now') }}</span>
      </div>
      <div v-for="b in timeline.bars" :key="b.id" class="co-row">
        <div class="co-barline" :class="[`bg-${STATE_COLOR[b.state]}`, { 'co-barline--open': b.open }]" :style="{ left: `${b.left}%`, width: `${b.width}%` }">
          {{ t('coordinator.phaseOf', { n: b.number, total }) }}
        </div>
      </div>
    </div>

    <!-- Live phase cards -->
    <div class="co-phases mx-4 mb-4">
      <v-card
        v-for="p in view.phases"
        :key="p.id"
        variant="outlined"
        class="co-phase"
        :class="worstLevel(p.signals) ? `co-phase--${worstLevel(p.signals)}` : ''"
        data-testid="coordinator-phase"
      >
        <div class="co-row-between mb-1">
          <span class="text-caption text-medium-emphasis">{{ p.state === 'cancelled' ? t('coordinator.cancelled') : t('coordinator.phaseOf', { n: p.number, total }) }}</span>
          <v-chip size="x-small" :color="STATE_COLOR[p.state]" variant="tonal">{{ t(`coordinator.phaseState.${p.state}`) }}</v-chip>
        </div>
        <div class="text-subtitle-2 mb-2 co-phase__title">
          <NuxtLink v-if="p.childId" :to="`/work-items/${p.childId}`">{{ p.title }}</NuxtLink>
          <span v-else>{{ p.title }}</span>
        </div>
        <v-progress-linear :model-value="percent(p.progress.done, p.progress.total)" :color="STATE_COLOR[p.state]" height="6" rounded class="mb-1" :aria-label="t('coordinator.progressAria')" />
        <div class="text-caption mb-1 tabular-nums">{{ t('coordinator.progress', { done: p.progress.done, total: p.progress.total }) }}</div>
        <div class="co-phase__meta text-caption">
          <span v-if="p.runner" data-testid="coordinator-runner">
            <v-icon :icon="p.runner.online ? 'mdi-laptop' : 'mdi-laptop-off'" size="14" :color="p.runner.online ? undefined : 'error'" />
            {{ p.runner.name }}<template v-if="!p.runner.running"> · {{ t('coordinator.lastRunner') }}</template>
          </span>
          <a v-if="p.mr" :href="p.mr.url" target="_blank" rel="noopener noreferrer">
            <v-icon icon="mdi-source-pull" size="14" /> !{{ p.mr.iid }}
            <v-icon v-if="p.mr.pipeline === 'failed'" icon="mdi-close" color="error" size="14" :aria-label="t('coordinator.checksFailed')" />
            <v-icon v-else-if="p.mr.pipeline === 'success'" icon="mdi-check" color="success" size="14" :aria-label="t('coordinator.checksPassed')" />
          </a>
        </div>
        <div v-if="p.lastActivityAt" class="text-caption text-medium-emphasis mt-1">{{ t('coordinator.lastActivity', { when: relative(p.lastActivityAt, now) }) }}</div>
        <div v-if="p.hold || p.manual || p.counters.retriesToday || p.counters.moves" class="co-phase__chips mt-2">
          <v-chip v-if="p.hold" size="x-small" color="warning" variant="tonal" prepend-icon="mdi-hand-back-left-outline" data-testid="coordinator-hold">
            {{ p.hold.byName ? t('coordinator.holdBy', { name: p.hold.byName }) : t('coordinator.holdAsking') }}
          </v-chip>
          <v-chip v-if="p.manual" size="x-small" variant="tonal" prepend-icon="mdi-account-hard-hat-outline" data-testid="coordinator-manual">{{ t('coordinator.manual') }}</v-chip>
          <span v-if="p.counters.retriesToday || p.counters.moves" class="text-caption text-medium-emphasis tabular-nums" data-testid="coordinator-counters">
            {{ t('coordinator.counters', { retries: p.counters.retriesToday, maxRetries: LIMITS.retries, moves: p.counters.moves, maxMoves: LIMITS.moves }) }}
          </span>
        </div>
        <div v-if="p.hold?.reason && p.hold.byName" class="text-caption text-medium-emphasis mt-1 co-phase__title">{{ p.hold.reason }}</div>
        <div v-for="s in p.signals" :key="s.signal + s.since" class="co-signal text-caption mt-2" :class="`text-${LEVEL_COLOR[s.level]}`" data-testid="coordinator-signal">
          <v-icon :icon="SIGNAL_ICON[s.signal]" size="16" />
          <span>{{ sig(s) }} · {{ t('coordinator.since', { when: relative(s.since, now) }) }}</span>
        </div>
        <WorkItemCoordinatorReview v-if="p.review || p.reviewOff || p.reviewGate" :review="p.review" :off="p.reviewOff" :gate="p.reviewGate" :now="now" :busy="busy" compact class="mt-2" @skip-gate="emit('skipGate', p.id)" />
        <div v-if="view.canControl && view.state === 'watching' && (p.state === 'running' || p.state === 'planned')" class="mt-2">
          <v-btn v-if="p.manual" size="x-small" variant="text" prepend-icon="mdi-robot-outline" :disabled="busy" data-testid="coordinator-give-back" @click="emit('giveBack', p.id)">{{ t('coordinator.giveBack') }}</v-btn>
          <v-btn v-else-if="p.hold" size="x-small" variant="text" prepend-icon="mdi-play" :disabled="busy" data-testid="coordinator-phase-resume" @click="emit('resumePhase', p.id)">{{ t('coordinator.resumePhase') }}</v-btn>
          <v-btn v-else size="x-small" variant="text" prepend-icon="mdi-hand-back-left-outline" :disabled="busy" data-testid="coordinator-phase-hold" @click="emit('holdPhase', p.id)">{{ t('coordinator.holdPhase') }}</v-btn>
        </div>
      </v-card>
    </div>

    <!-- Phase D: the merge order and the release plan (people merge and tag) -->
    <WorkItemCoordinatorRelease v-if="view.mergeOrder?.steps.length || view.releasePlan?.groups.length" :order="view.mergeOrder" :plan="view.releasePlan" class="mx-4 mb-4" />

    <div class="co-split mx-4 mb-4">
      <!-- Its questions (phase B), then the other decisions waiting for people -->
      <div>
        <div class="text-subtitle-2 mb-2">{{ t('coordinator.asks', { n: openAsks.length }) }}</div>
        <p v-if="!openAsks.length" class="text-body-2 text-medium-emphasis mb-3">{{ t('coordinator.noAsks') }}</p>
        <div class="co-asks mb-3">
          <WorkItemCoordinatorAsk v-for="a in openAsks" :key="a.id" :ask="a" :busy="busy" :now="now" :assignees="view.assignees" @answer="(id, c, n, to) => emit('answer', id, c, n, to)" @forward="(id) => emit('forward', id)" />
          <WorkItemCoordinatorAsk v-for="a in doneAsks" :key="a.id" :ask="a" :now="now" />
        </div>
        <div class="text-subtitle-2 mb-2">{{ t('coordinator.questions', { n: view.questions.length }) }}</div>
        <p v-if="!view.questions.length" class="text-body-2 text-medium-emphasis">{{ t('coordinator.noQuestions') }}</p>
        <v-card v-for="q in view.questions" :key="q.id" variant="tonal" color="warning" class="pa-3 mb-2" data-testid="coordinator-question">
          <div class="text-body-2 font-weight-medium">
            <template v-if="q.phaseNumber">{{ t('coordinator.phaseN', { n: q.phaseNumber }) }} · </template>{{ q.kind === 'plan' ? t('coordinator.planQuestion') : t(`coordinator.proposalKind.${q.proposalKind}`, t('coordinator.proposalKind.other')) }}
          </div>
          <div v-if="q.summary" class="text-body-2">{{ q.summary }}</div>
          <NuxtLink :to="q.kind === 'plan' ? `/work-items/${q.workItemId}#phases` : `/work-items/${q.workItemId}`" class="text-body-2">{{ t('coordinator.open') }}</NuxtLink>
        </v-card>
      </div>
      <!-- Decision log -->
      <div>
        <div class="text-subtitle-2 mb-2">{{ t('coordinator.logTitle') }}</div>
        <ol class="co-log" data-testid="coordinator-log">
          <li v-for="e in log" :key="e.id" class="co-log__row">
            <span class="co-log__at text-caption tabular-nums">{{ dateTime(e.at) }}</span>
            <v-icon :icon="e.signal ? SIGNAL_ICON[e.signal] : LOG_ICON[e.code] ?? (e.kind === 'person' ? 'mdi-account' : 'mdi-information-outline')" :color="e.code === 'signal_cleared' ? 'success' : LEVEL_COLOR[e.level]" size="18" />
            <div class="co-log__body text-body-2">
              {{ entry(e) }}
              <v-chip size="x-small" variant="outlined" class="ml-1">{{ t(`coordinator.kind.${e.kind}`) }}</v-chip>
              <div v-if="e.reason" class="text-caption text-medium-emphasis">{{ e.reason }}</div>
            </div>
          </li>
        </ol>
        <v-btn v-if="view.log.length > 8" variant="text" size="small" @click="showAll = !showAll">{{ showAll ? t('coordinator.showLess') : t('coordinator.showAll', { n: view.log.length }) }}</v-btn>
      </div>
    </div>
  </v-card>
</template>

<style scoped>
.co-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; padding: 14px 16px 6px; }
.co-title, .co-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.co-meta { display: flex; align-items: center; gap: 6px 16px; flex-wrap: wrap; padding: 0 16px 12px; color: rgba(var(--v-theme-on-surface), .72); }
.co-bar { max-width: 140px; }
.co-h { margin: 0; }
.co-timeline { position: relative; }
.co-axis { display: flex; justify-content: space-between; margin-bottom: 4px; }
.co-row { position: relative; height: 24px; margin: 4px 0; background: rgba(var(--v-theme-on-surface), .04); border-radius: 4px; }
.co-barline { position: absolute; top: 0; bottom: 0; border-radius: 4px; font-size: .75rem; padding: 3px 8px; white-space: nowrap; overflow: hidden; }
.co-barline--open { border-right: 3px dashed rgba(255, 255, 255, .8); }
.co-phases { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 12px; }
.co-phase { padding: 12px; }
.co-phase--warning { border-color: rgb(var(--v-theme-warning)); }
.co-phase--error { border-color: rgb(var(--v-theme-error)); }
.co-phase__title { overflow-wrap: anywhere; }
.co-phase__meta { display: flex; gap: 12px; flex-wrap: wrap; }
.co-row-between { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.co-phase__chips { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
.co-asks { display: grid; gap: 8px; }
.co-signal { display: flex; gap: 6px; align-items: flex-start; }
.co-split { display: grid; grid-template-columns: 1fr 2fr; gap: 16px; align-items: start; }
.co-log { list-style: none; padding: 0; margin: 0; }
.co-log__row { display: grid; grid-template-columns: 112px 20px 1fr; gap: 8px; padding: 6px 0; border-top: 1px solid rgba(var(--v-border-color), .08); }
.co-log__at { padding-top: 2px; color: rgba(var(--v-theme-on-surface), .6); }
@media (max-width: 1023px) {
  .co-split { grid-template-columns: 1fr; }
  .co-log__row { grid-template-columns: 20px 1fr; gap: 2px 8px; }
  .co-log__at { grid-column: 1 / -1; }
}
</style>
