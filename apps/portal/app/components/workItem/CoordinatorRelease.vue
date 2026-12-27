<script setup lang="ts">
import { computed, useI18n } from '#imports'
import type { CoordinatorMergeOrder, CoordinatorReleasePlan, MergeRequestState } from '@yoda/shared'
import { blockerText, NEED_ICON, needText } from '~/utils/coordinator'

/**
 * Phase D of the coordinator (ผู้ประสานงาน AI): the planned merge order of the phase merge requests (what each waits
 * for, and why it sits where it does) and the release plan (which phases go out in which release, what blocks them,
 * draft notes). It prepares and recommends; people merge, tag and release (D2). Text only, never HTML: titles and the
 * draft notes come from runners and plans.
 */
const props = defineProps<{ order: CoordinatorMergeOrder | null; plan: CoordinatorReleasePlan | null; /** May have the host asked about a merge request (1.128.5). */ canCheck?: boolean }>()
const emit = defineEmits<{ checked: [state: MergeRequestState, iid: number] }>()
const { t, locale } = useI18n()
const tx = (x: { key: string; params: Record<string, string | number> }) => t(x.key, x.params)
const notes = computed(() => (props.plan ? (locale.value === 'th' ? props.plan.notes.th : props.plan.notes.en) : ''))
</script>

<template>
  <div class="co-rel" data-testid="coordinator-release">
    <div v-if="order?.steps.length" data-testid="coordinator-merge-order">
      <div class="text-subtitle-2 mb-1">{{ t('coordinator.merge.title') }}</div>
      <p class="text-caption text-medium-emphasis mb-2">{{ order.updatesBranches ? t('coordinator.merge.hintAuto') : t('coordinator.merge.hintPropose') }}</p>
      <ol class="co-rel__list">
        <li v-for="s in order.steps" :key="s.phaseId" class="co-rel__step" data-testid="coordinator-merge-step">
          <div class="co-rel__row">
            <v-chip size="x-small" :color="s.ready ? 'success' : 'grey'" variant="tonal" :prepend-icon="s.ready ? 'mdi-check' : 'mdi-timer-sand'">{{ s.ready ? t('coordinator.merge.ready') : t('coordinator.merge.waiting') }}</v-chip>
            <span class="text-body-2 font-weight-medium co-rel__title">{{ t('coordinator.phaseN', { n: s.phaseNumber }) }} · {{ s.title }}</span>
            <a :href="s.mr.url" target="_blank" rel="noopener noreferrer" class="text-caption"><v-icon icon="mdi-source-pull" size="14" /> !{{ s.mr.iid }}</a>
            <WorkItemMrCheck v-if="canCheck" :merge-request-id="s.mr.id" :iid="s.mr.iid" @checked="(st, n) => emit('checked', st, n)" />
          </div>
          <div v-for="(n, i) in s.needs" :key="i" class="co-rel__need text-caption" data-testid="coordinator-merge-need">
            <v-icon :icon="NEED_ICON[n.code]" size="14" /> {{ tx(needText(n)) }}
          </div>
          <div v-if="s.why.length" class="text-caption text-medium-emphasis">{{ s.why.map((w) => t(`coordinator.merge.why.${w}`)).join(' · ') }}</div>
        </li>
      </ol>
    </div>
    <div v-if="plan?.groups.length" data-testid="coordinator-release-plan">
      <div class="text-subtitle-2 mb-1">{{ t('coordinator.release.title') }}</div>
      <p class="text-caption text-medium-emphasis mb-2">{{ t('coordinator.release.hint') }}</p>
      <v-card v-for="(g, i) in plan.groups" :key="i" variant="outlined" class="pa-3 mb-2" data-testid="coordinator-release-group">
        <div class="co-rel__row mb-1">
          <v-icon :icon="g.kind === 'alone' ? 'mdi-flag-outline' : 'mdi-package-variant-closed'" size="18" />
          <span class="text-body-2 font-weight-medium">
            <template v-if="g.release">{{ g.release.proposed ? t('coordinator.release.proposed', { version: g.release.version }) : t('coordinator.release.in', { version: g.release.version }) }}</template>
            <template v-else>{{ t('coordinator.release.none') }}</template>
          </span>
          <v-chip v-if="g.release?.train" size="x-small" variant="tonal">{{ g.release.train }}</v-chip>
          <v-chip size="x-small" variant="outlined">{{ t(`coordinator.release.kind.${g.kind}`) }}</v-chip>
        </div>
        <ol class="co-rel__list text-body-2">
          <li v-for="p in g.phases" :key="p.id" class="co-rel__title">{{ t('coordinator.phaseN', { n: p.number }) }} · {{ p.title }}<span v-if="p.flag" class="text-caption text-medium-emphasis"> · {{ t('coordinator.release.flag', { flag: p.flag }) }}</span></li>
        </ol>
        <div v-for="(b, j) in g.blockers" :key="j" class="co-rel__need text-caption text-warning" data-testid="coordinator-release-blocker">
          <v-icon icon="mdi-alert-outline" size="14" /> {{ tx(blockerText(b)) }}
        </div>
      </v-card>
      <details v-if="notes" class="co-rel__notes" data-testid="coordinator-release-notes">
        <summary class="text-body-2">{{ t('coordinator.release.notes') }}</summary>
        <pre class="text-body-2">{{ notes }}</pre>
      </details>
    </div>
  </div>
</template>

<style scoped>
.co-rel { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; align-items: start; }
.co-rel__list { margin: 0 0 0 18px; padding: 0; }
.co-rel__step { margin-bottom: 8px; }
.co-rel__row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.co-rel__title { overflow-wrap: anywhere; }
.co-rel__need { display: flex; gap: 4px; align-items: flex-start; }
.co-rel__notes pre { white-space: pre-wrap; overflow-wrap: anywhere; font-family: inherit; margin: 6px 0 0; padding: 8px; border-radius: 6px; background: rgba(var(--v-theme-on-surface), .04); }
@media (max-width: 1023px) { .co-rel { grid-template-columns: 1fr; } }
</style>
