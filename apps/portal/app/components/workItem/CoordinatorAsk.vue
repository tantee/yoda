<script setup lang="ts">
import { computed, ref, useDateFormat, useI18n, watch } from '#imports'
import type { CoordinatorAsk, CoordinatorChoice } from '@yoda/shared'
import { askText, changeText, CHOICE_ICON } from '~/utils/coordinator'

/**
 * One question from the phase coordinator (ผู้ประสานงาน AI, phase B): why it asks, the 2 to 4 choices with the one it
 * recommends (by the AI or by its rules) and why, an AI's split draft, a note, then answer or hand it to the PM. Taking
 * over and splitting are planners' choices (others see them disabled); taking over can name who gets the phase. An
 * answered question shows its answer. Phase D: a proposed re-plan shows its changes and the plan after them. Text only, never HTML: the AI's reason and draft are shown as plain text.
 */
const PLANNER = new Set<CoordinatorChoice>(['take_over', 'split', 'apply_replan'])
const props = defineProps<{
  ask: CoordinatorAsk
  busy?: boolean
  now?: Date
  /** The work item's title (To-do). */
  itemTitle?: string
  projectName?: string
  /** Who a planner may hand the phase to when taking over (none: to the one answering). */
  assignees?: { id: string; name: string }[]
}>()
const emit = defineEmits<{ answer: [id: string, choice: CoordinatorChoice, note: string, assignTo: string | null]; forward: [id: string] }>()

const { t } = useI18n()
const { dateTime, relative } = useDateFormat()
const now = computed(() => props.now ?? new Date())
const allowed = (c: CoordinatorChoice) => props.ask.canPlan || !PLANNER.has(c)
const first = () => (allowed(props.ask.recommended) ? props.ask.recommended : (props.ask.choices.find(allowed) ?? props.ask.recommended))
const picked = ref<CoordinatorChoice>(first())
const note = ref('')
const assignTo = ref<string | null>(null)
watch(
  () => props.ask.id,
  () => {
    picked.value = first()
    note.value = ''
    assignTo.value = null
  },
)
const people = computed(() => [{ id: null as string | null, name: t('coordinator.ask.myself') }, ...(props.assignees ?? [])])
const text = computed(() => {
  const x = askText(props.ask)
  return t(x.key, x.params)
})
const changes = computed(() => (props.ask.replan?.changes ?? []).map((c) => ({ text: t(changeText(c).key, changeText(c).params), why: c.why })))
const open = computed(() => props.ask.state === 'open' || props.ask.state === 'queued')
</script>

<template>
  <v-card variant="outlined" class="co-ask pa-3" :class="{ 'co-ask--open': open }" data-testid="coordinator-ask">
    <div v-if="itemTitle" class="text-caption text-medium-emphasis mb-1">
      <NuxtLink :to="`/work-items/${ask.workItemId}`">{{ itemTitle }}</NuxtLink><template v-if="projectName"> · {{ projectName }}</template>
    </div>
    <div class="co-ask__head">
      <v-icon icon="mdi-robot-outline" size="18" color="primary" />
      <span class="text-body-2 font-weight-medium">
        <template v-if="ask.phaseNumber">{{ t('coordinator.phaseN', { n: ask.phaseNumber }) }} · </template>{{ text }}
      </span>
    </div>
    <div class="text-caption text-medium-emphasis mb-2">
      {{ t('coordinator.ask.to', { name: ask.askedToName, when: relative(ask.askedAt, now) }) }}
      <v-chip v-if="ask.state === 'queued'" size="x-small" variant="tonal" class="ml-1">{{ t('coordinator.ask.queued') }}</v-chip>
      <v-chip v-if="ask.remindedAt" size="x-small" variant="tonal" color="warning" class="ml-1">{{ t('coordinator.ask.reminded') }}</v-chip>
      <v-chip v-if="ask.escalatedAt" size="x-small" variant="tonal" color="warning" class="ml-1">{{ t('coordinator.ask.escalated') }}</v-chip>
    </div>

    <template v-if="open">
      <v-radio-group v-model="picked" density="compact" hide-details class="mb-1" :disabled="!ask.canAnswer || busy" :aria-label="t('coordinator.ask.choose')">
        <v-radio v-for="c in ask.choices" :key="c" :value="c" :disabled="!allowed(c)" data-testid="coordinator-choice">
          <template #label>
            <span class="co-ask__choice">
              <v-icon :icon="CHOICE_ICON[c]" size="16" />
              <span>{{ t(`coordinator.choice.${c}`) }}</span>
              <v-chip v-if="c === ask.recommended" size="x-small" color="primary" variant="tonal" data-testid="coordinator-recommended">
                {{ ask.recommendedBy === 'ai' ? t('coordinator.ask.recommendedAi') : t('coordinator.ask.recommendedRules') }}
              </v-chip>
            </span>
          </template>
        </v-radio>
      </v-radio-group>
      <div class="text-caption text-medium-emphasis mb-2">{{ t(`coordinator.effect.${picked}`) }}</div>
      <div v-if="ask.canAnswer && !ask.canPlan && ask.choices.some((c) => PLANNER.has(c))" class="text-caption text-medium-emphasis mb-2" data-testid="coordinator-planner-only">{{ t('coordinator.ask.plannerChoice') }}</div>
      <v-select
        v-if="ask.canAnswer && picked === 'take_over' && assignees?.length"
        v-model="assignTo"
        :items="people"
        item-title="name"
        item-value="id"
        :label="t('coordinator.ask.assignTo')"
        density="compact"
        hide-details
        class="mb-2"
        data-testid="coordinator-assign-to"
      />
      <div v-if="ask.aiReason" class="co-ask__why text-body-2 mb-2" data-testid="coordinator-ai-reason">
        <span class="text-caption text-medium-emphasis">{{ t('coordinator.ask.why') }}</span>
        <div>{{ ask.aiReason }}</div>
      </div>
      <div v-if="ask.split && ask.choices.includes('split')" class="co-ask__split text-body-2 mb-2" data-testid="coordinator-split">
        <div class="text-caption text-medium-emphasis">{{ t('coordinator.ask.splitDraft') }}</div>
        <ol class="co-ask__parts">
          <li><strong>{{ ask.split.first.title }}</strong><div class="text-caption">{{ ask.split.first.scope }}</div></li>
          <li><strong>{{ ask.split.second.title }}</strong><div class="text-caption">{{ ask.split.second.scope }}</div></li>
        </ol>
      </div>
      <div v-if="ask.replan" class="co-ask__split text-body-2 mb-2" data-testid="coordinator-replan">
        <div class="text-caption text-medium-emphasis">{{ t(`coordinator.replan.trigger.${ask.replan.trigger}`, { phase: ask.phaseNumber ?? 0 }) }}</div>
        <div v-if="ask.replan.reason" class="mb-1">{{ ask.replan.reason }}</div>
        <ul class="co-ask__parts" data-testid="coordinator-replan-changes">
          <li v-for="(c, i) in changes" :key="i">{{ c.text }}<div v-if="c.why" class="text-caption text-medium-emphasis">{{ c.why }}</div></li>
        </ul>
        <div class="text-caption text-medium-emphasis mt-2">{{ t('coordinator.replan.after') }}</div>
        <ol class="co-ask__parts" data-testid="coordinator-replan-plan">
          <li v-for="(p, i) in ask.replan.phases" :key="i">
            {{ p.title }}
            <v-chip v-if="p.isNew" size="x-small" color="primary" variant="tonal" class="ml-1">{{ t('coordinator.replan.new') }}</v-chip>
            <v-chip v-else-if="p.started" size="x-small" variant="tonal" class="ml-1">{{ t('coordinator.replan.started') }}</v-chip>
          </li>
        </ol>
      </div>
      <template v-if="ask.canAnswer">
        <v-textarea v-model="note" :label="t('coordinator.ask.note')" rows="1" auto-grow counter="2000" maxlength="2000" density="compact" class="mb-1" />
        <div class="co-ask__actions">
          <v-btn color="primary" variant="flat" size="small" :loading="busy" data-testid="coordinator-answer" @click="emit('answer', ask.id, picked, note, picked === 'take_over' ? assignTo : null)">{{ t('coordinator.ask.answer') }}</v-btn>
          <v-btn variant="text" size="small" :disabled="busy" data-testid="coordinator-forward" @click="emit('forward', ask.id)">{{ t('coordinator.ask.forward') }}</v-btn>
        </div>
      </template>
      <div v-else class="text-caption text-medium-emphasis">{{ t('coordinator.ask.notYours') }}</div>
    </template>
    <div v-else-if="ask.answer" class="text-body-2" data-testid="coordinator-answered">
      {{ t('coordinator.ask.answered', { name: ask.answeredByName ?? '—', choice: t(`coordinator.choice.${ask.answer}`), when: ask.answeredAt ? dateTime(ask.answeredAt) : '' }) }}
      <div v-if="ask.note" class="text-caption text-medium-emphasis">{{ ask.note }}</div>
    </div>
  </v-card>
</template>

<style scoped>
.co-ask--open { border-color: rgb(var(--v-theme-warning)); }
.co-ask__head { display: flex; gap: 6px; align-items: flex-start; margin-bottom: 2px; }
.co-ask__choice { display: inline-flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.co-ask__why, .co-ask__split { padding: 8px; border-radius: 6px; background: rgba(var(--v-theme-on-surface), .04); overflow-wrap: anywhere; white-space: pre-line; }
.co-ask__parts { margin: 4px 0 0 18px; padding: 0; }
.co-ask__actions { display: flex; gap: 8px; flex-wrap: wrap; }
</style>
