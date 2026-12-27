<script setup lang="ts">
import { computed, useDateFormat, useI18n } from '#imports'
import type { CoordinatorPeriodKind, CoordinatorPhase } from '@yoda/shared'
import { durationParts, timelineBars, type Bar } from '~/utils/coordinator'

/**
 * The phases on a time line (1.128.2): each phase's row runs from its start to its end or now, in pieces that say
 * whether AI or a runner worked, it waited for people, or nothing ran. It shows time, never progress: the label, the
 * times and the legend stand outside the bar, and what a colour means is also written out per phase.
 */
const props = defineProps<{ phases: CoordinatorPhase[]; now: Date }>()
const { t } = useI18n()
const { dateTime } = useDateFormat()
const timeline = computed(() => timelineBars(props.phases, props.now))
const total = computed(() => props.phases.filter((p) => p.state !== 'cancelled').length)
const KINDS: CoordinatorPeriodKind[] = ['work', 'people', 'idle']
const span = (ms: number) => durationParts(ms).map((d) => t(`coordinator.duration.${d.unit}`, { n: d.n })).join(' ')
const sums = (b: Bar) => KINDS.filter((k) => b.spent[k] >= 60_000).map((k) => `${t(`coordinator.period.${k}`)} ${span(b.spent[k])}`).join(' · ')
</script>

<template>
  <section v-if="timeline.bars.length" class="ct" :aria-label="t('coordinator.timelineAria')" data-testid="coordinator-timeline">
    <div class="ct-head">
      <h3 class="text-subtitle-2">{{ t('coordinator.timelineTitle') }}</h3>
      <ul class="ct-legend text-caption" data-testid="coordinator-timeline-legend">
        <li v-for="k in KINDS" :key="k"><span class="ct-key" :class="`ct-seg--${k}`" aria-hidden="true" />{{ t(`coordinator.period.${k}`) }}</li>
      </ul>
    </div>
    <div v-for="b in timeline.bars" :key="b.id" class="ct-row" data-testid="coordinator-timeline-row">
      <div class="ct-label text-caption">
        <span class="font-weight-medium">{{ b.state === 'cancelled' ? t('coordinator.cancelled') : t('coordinator.phaseOf', { n: b.number, total }) }}</span>
        <span class="text-medium-emphasis tabular-nums">{{ sums(b) }}</span>
      </div>
      <div class="ct-track" aria-hidden="true">
        <div class="ct-bar" :style="{ left: `${b.left}%`, width: `${b.width}%` }">
          <span
            v-for="(s, i) in b.segments"
            :key="i"
            class="ct-seg"
            :class="`ct-seg--${s.kind}`"
            :style="{ left: `${s.left}%`, width: `${s.width}%` }"
            :title="`${t(`coordinator.period.${s.kind}`)}: ${dateTime(s.from)} – ${dateTime(s.to)}`"
          />
        </div>
      </div>
    </div>
    <div class="ct-axis text-caption text-medium-emphasis">
      <span>{{ dateTime(timeline.from) }}</span>
      <span>{{ t('coordinator.now') }}</span>
    </div>
  </section>
</template>

<style scoped>
.ct-head { display: flex; align-items: baseline; justify-content: space-between; gap: 4px 16px; flex-wrap: wrap; margin-bottom: 8px; }
.ct-legend { display: flex; gap: 4px 16px; flex-wrap: wrap; list-style: none; padding: 0; margin: 0; }
.ct-legend li { display: flex; align-items: center; gap: 6px; }
.ct-key { width: 12px; height: 12px; border-radius: 2px; }
.ct-row { margin-bottom: 8px; }
.ct-label { display: flex; gap: 0 8px; flex-wrap: wrap; margin-bottom: 2px; }
.ct-track { position: relative; height: 12px; border-radius: 2px; background: rgba(var(--v-theme-on-surface), .04); }
.ct-bar { position: absolute; top: 0; bottom: 0; }
.ct-seg { position: absolute; top: 0; bottom: 0; min-width: 2px; }
.ct-seg--work { background: rgb(var(--v-theme-primary)); }
.ct-seg--people { background: rgb(var(--v-theme-secondary)); }
.ct-seg--idle { background: rgba(var(--v-theme-border-strong), .45); }
.ct-axis { display: flex; justify-content: space-between; padding-top: 2px; border-top: 1px solid rgba(var(--v-theme-on-surface), .24); }
</style>
