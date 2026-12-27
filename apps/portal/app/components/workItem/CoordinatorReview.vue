<script setup lang="ts">
import { computed, ref, useDateFormat, useI18n } from '#imports'
import type { CoordinatorReview, ReviewGate, ReviewOff } from '@yoda/shared'
import { REVIEW_SEVERITY_COLOR, REVIEW_STATE_COLOR } from '~/utils/coordinator'

/**
 * The independent review of a phase (ผู้ตรวจอิสระ, coordinator phase C): the round, its state and verdict, the
 * reviewer's and the writer's model, and the findings (severity, file:line, the failure scenario, the suggested fix),
 * or why there is no AI review. `compact` (the panel's phase card) shows one line and opens the findings on a click.
 * It never counts as the person's code review and never approves. Findings are the reviewer's text: shown as text,
 * never HTML.
 */
const props = defineProps<{ review: CoordinatorReview | null; off?: ReviewOff | null; /** D3: the gate before the person's code review. */ gate?: ReviewGate | null; compact?: boolean; now?: Date; busy?: boolean }>()
const emit = defineEmits<{ skipGate: [] }>()
const { t } = useI18n()
const { dateTime, relative } = useDateFormat()
const open = ref(!props.compact)
const now = computed(() => props.now ?? new Date())
const r = computed(() => props.review)
const counts = computed(() => {
  const f = r.value?.findings ?? []
  return { blocking: f.filter((x) => x.severity === 'blocking').length, should_fix: f.filter((x) => x.severity === 'should_fix').length, note: f.filter((x) => x.severity === 'note').length }
})
const where = (f: { file: string; line: number | null }) => (f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '')
const stateKey = computed(() => (r.value ? (r.value.verdict ?? r.value.state) : null))
</script>

<template>
  <div class="co-review" :class="{ 'co-review--compact': compact }" data-testid="coordinator-review">
    <div class="co-review__head">
      <v-icon icon="mdi-shield-search" size="16" color="primary" aria-hidden="true" />
      <span class="text-caption font-weight-medium">{{ t('coordinator.review.title') }}</span>
      <template v-if="r">
        <span class="text-caption text-medium-emphasis tabular-nums">{{ t('coordinator.review.round', { n: r.round, max: r.maxRounds }) }}</span>
        <v-chip size="x-small" variant="tonal" :color="REVIEW_STATE_COLOR[stateKey!]" data-testid="coordinator-review-state">{{ t(`coordinator.review.state.${stateKey}`) }}</v-chip>
        <v-chip v-if="r.sentBack" size="x-small" variant="tonal" color="info" data-testid="coordinator-review-sent">{{ t('coordinator.review.sentBack') }}</v-chip>
        <v-chip v-if="r.attached" size="x-small" variant="tonal" color="warning" data-testid="coordinator-review-attached">{{ t('coordinator.review.attached') }}</v-chip>
      </template>
      <span v-else-if="off" class="text-caption text-medium-emphasis" data-testid="coordinator-review-off">{{ t(`coordinator.review.off.${off}`) }}</span>
      <span v-else class="text-caption text-medium-emphasis">{{ t('coordinator.review.none') }}</span>
    </div>
    <div v-if="gate" class="co-review__gate text-caption mt-1" :data-gate="gate.state" data-testid="coordinator-review-gate">
      <template v-if="gate.state === 'held'">
        <v-icon icon="mdi-lock-clock" size="14" color="warning" aria-hidden="true" />
        <span>{{ t('coordinator.review.gate.held', { when: relative(gate.since, now) }) }}</span>
        <v-btn v-if="gate.canSkip" size="x-small" variant="text" color="primary" :disabled="busy" data-testid="coordinator-review-skip" @click="emit('skipGate')">{{ t('coordinator.review.gate.skip') }}</v-btn>
      </template>
      <template v-else>
        <v-icon icon="mdi-lock-open-variant-outline" size="14" aria-hidden="true" />
        <span>{{ t(`coordinator.review.gate.reason.${gate.reason ?? 'clean'}`) }}<template v-if="gate.byName"> · {{ t('coordinator.review.gate.by', { name: gate.byName }) }}</template></span>
        <span v-if="gate.note" class="co-review__text text-medium-emphasis">“{{ gate.note }}”</span>
      </template>
    </div>
    <template v-if="r">
      <div v-if="off" class="text-caption text-medium-emphasis mt-1" data-testid="coordinator-review-off">{{ t(`coordinator.review.off.${off}`) }}</div>
      <div v-if="r.state === 'cancelled'" class="text-caption text-medium-emphasis mt-1" data-testid="coordinator-review-stopped">{{ t('coordinator.review.stoppedHint') }}</div>
      <div v-if="r.findings.length" class="co-review__counts text-caption mt-1">
        <span v-for="s in (['blocking', 'should_fix', 'note'] as const)" :key="s" :class="counts[s] ? `text-${REVIEW_SEVERITY_COLOR[s]}` : 'text-medium-emphasis'">{{ t(`coordinator.review.count.${s}`, { n: counts[s] }) }}</span>
        <v-btn v-if="compact" size="x-small" variant="text" :aria-expanded="open" data-testid="coordinator-review-toggle" @click="open = !open">{{ open ? t('coordinator.review.hide') : t('coordinator.review.show') }}</v-btn>
      </div>
      <div class="text-caption text-medium-emphasis mt-1">
        <template v-if="r.endedAt">{{ t('coordinator.review.ended', { when: compact ? relative(r.endedAt, now) : dateTime(r.endedAt) }) }}</template>
        <template v-else>{{ t('coordinator.review.started', { when: relative(r.startedAt, now) }) }}</template>
        <template v-if="r.reviewerRunner || r.reviewerModel"> · {{ t('coordinator.review.by', { runner: r.reviewerRunner ?? '—', model: r.reviewerModel ?? '—' }) }}</template>
        <template v-if="r.writerModel"> · {{ t('coordinator.review.writer', { model: r.writerModel }) }}</template>
      </div>
      <div v-if="r.sameModel" class="text-caption text-warning mt-1" data-testid="coordinator-review-same-model">{{ t('coordinator.review.sameModel') }}</div>
      <template v-if="open">
        <p v-if="!compact && r.summary" class="text-body-2 mt-2 co-review__text">{{ r.summary }}</p>
        <ol v-if="r.findings.length" class="co-review__list mt-2">
          <li v-for="(f, i) in r.findings" :key="i" class="co-review__finding" data-testid="coordinator-finding">
            <div class="co-review__line">
              <v-chip size="x-small" variant="tonal" :color="REVIEW_SEVERITY_COLOR[f.severity]">{{ t(`coordinator.review.severity.${f.severity}`) }}</v-chip>
              <code v-if="where(f)" class="co-review__where">{{ where(f) }}</code>
              <span class="text-body-2 font-weight-medium co-review__text">{{ f.title }}</span>
            </div>
            <div v-if="f.scenario" class="text-caption co-review__text"><span class="text-medium-emphasis">{{ t('coordinator.review.scenario') }}</span> {{ f.scenario }}</div>
            <div v-if="f.fix" class="text-caption co-review__text"><span class="text-medium-emphasis">{{ t('coordinator.review.fix') }}</span> {{ f.fix }}</div>
          </li>
        </ol>
        <p v-else-if="r.verdict === 'clean'" class="text-caption text-medium-emphasis mt-1">{{ t('coordinator.review.nothing') }}</p>
      </template>
      <p v-if="!compact" class="text-caption text-medium-emphasis mt-2" data-testid="coordinator-review-never">{{ t('coordinator.review.never') }}</p>
    </template>
  </div>
</template>

<style scoped>
.co-review { padding: 8px; border-radius: 6px; background: rgba(var(--v-theme-on-surface), .04); }
.co-review__head { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.co-review__counts { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.co-review__list { margin: 0 0 0 18px; padding: 0; display: grid; gap: 8px; }
.co-review__line { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.co-review__gate { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.co-review__where { font-size: .75rem; overflow-wrap: anywhere; }
.co-review__text { overflow-wrap: anywhere; white-space: pre-line; }
</style>
