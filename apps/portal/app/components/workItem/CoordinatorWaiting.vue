<script setup lang="ts">
import { computed, useI18n } from '#imports'
import type { CoordinatorPhase, MergeRequestState } from '@yoda/shared'
import { localized } from '~/utils/localized'

/**
 * What a phase waits for, on its card (1.128.2): the discussion points that hold it, people's tasks, questions and
 * decisions, each with its link; or why a phase has not started. Texts from people are shown as text, never HTML.
 */
const props = defineProps<{ phase: CoordinatorPhase; /** The item's phases, for the merge request a phase waits for. */ phases: CoordinatorPhase[]; asksId: string; /** May have the host asked about that merge request (1.128.5). */ canCheck?: boolean }>()
const emit = defineEmits<{ checked: [state: MergeRequestState, iid: number] }>()
const { t, te, locale } = useI18n()
const SHOWN = 3
const names = computed(() => props.phase.dependsOn.map((n) => t('coordinator.phaseN', { n })).join(', '))
const mrs = computed(() =>
  props.phase.wait === 'merge' || props.phase.wait === 'upstream' ? props.phases.filter((p) => p.state !== 'cancelled' && props.phase.dependsOn.includes(p.number)).flatMap((p) => (p.mr?.state === 'opened' ? [p.mr] : [])) : [],
)
const proposal = (kind: string) => t(`coordinator.proposalKind.${te(`coordinator.proposalKind.${kind}`) ? kind : 'other'}`)
</script>

<template>
  <div v-if="phase.wait" class="cw text-caption" data-testid="coordinator-not-started">
    <v-icon icon="mdi-timer-sand" size="16" aria-hidden="true" />
    <div>
      {{ t(`phases.wait.${phase.wait}`, { phases: names }) }}
      <span v-for="m in mrs" :key="m.url" class="cw-mr">
        <a :href="m.url" target="_blank" rel="noopener noreferrer">!{{ m.iid }}</a>
        <WorkItemMrCheck v-if="canCheck" :merge-request-id="m.id" :iid="m.iid" @checked="(s, n) => emit('checked', s, n)" />
      </span>
    </div>
  </div>
  <div v-else-if="phase.waiting.length" class="cw cw--people text-caption" data-testid="coordinator-waiting">
    <v-icon icon="mdi-account-clock-outline" size="16" aria-hidden="true" />
    <ul class="cw-list">
      <li v-for="(w, i) in phase.waiting" :key="i" :data-kind="w.kind">
        <template v-if="w.kind === 'discussions'">
          <div class="font-weight-medium">{{ t('discussions.blocked', { n: w.discussions.length }, w.discussions.length) }}</div>
          <div>{{ t('coordinator.waiting.discussionsHint') }}</div>
          <ul class="cw-points">
            <li v-for="d in w.discussions.slice(0, SHOWN)" :key="d.id"><NuxtLink :to="`/discussions/${d.id}`" data-testid="coordinator-waiting-discussion">{{ d.question }}</NuxtLink></li>
            <li v-if="w.discussions.length > SHOWN"><NuxtLink :to="`/work-items/${phase.childId}`">{{ t('coordinator.waiting.more', { n: w.discussions.length - SHOWN }) }}</NuxtLink></li>
          </ul>
        </template>
        <template v-else-if="w.kind === 'task'">
          {{ w.person ? t('coordinator.waiting.task', { person: w.person }) : t('coordinator.waiting.taskNobody') }}
          <NuxtLink :to="`/todo/${w.taskId}`">{{ localized(w.title, locale) }}</NuxtLink>
        </template>
        <template v-else-if="w.kind === 'approval'">
          {{ t('coordinator.waiting.approval') }}
          <NuxtLink :to="`/todo/${w.taskId}`">{{ localized(w.title, locale) }}</NuxtLink>
        </template>
        <template v-else-if="w.kind === 'proposal'">
          {{ t('coordinator.waiting.proposal') }}
          <NuxtLink :to="`/work-items/${w.workItemId}`">{{ proposal(w.proposalKind) }}</NuxtLink>
        </template>
        <a v-else :href="`#${asksId}`">{{ t('coordinator.waiting.question', { person: w.person }) }}</a>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.cw { display: flex; gap: 6px; align-items: flex-start; overflow-wrap: anywhere; }
.cw > div, .cw-list { min-width: 0; flex: 1; }
.cw--people { padding: 8px; border-radius: 6px; background: rgba(var(--v-theme-primary), .08); }
.cw-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 6px; }
.cw-points { padding-left: 16px; margin: 4px 0 0; display: grid; gap: 4px; }
.cw-mr { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 0 4px; }
</style>
