<script setup lang="ts">
import { XpQuestionCard, type Proposal } from '@yoda/shared'

/**
 * The chat's question card to another project (an `xp_question` proposal, 1.112.0, D8): the question as drafted, to
 * whom, and the work item it is about. ส่งคำถาม (ProposalDecide) sends it as the person pressing it; nothing reaches
 * the other project before.
 */
const props = defineProps<{ proposal: Proposal }>()
const { t } = useI18n()
const card = computed(() => {
  const r = XpQuestionCard.safeParse(props.proposal.payload)
  return r.success ? r.data : null
})
</script>

<template>
  <div v-if="card" class="xp-qcard mt-1" data-testid="xp-question-preview">
    <div class="text-body-2"><span class="text-medium-emphasis">{{ t('xp.send.to') }}:</span> <span class="font-weight-medium">{{ card.toProjectName }}</span></div>
    <div v-if="card.workItemTitle" class="text-body-2"><span class="text-medium-emphasis">{{ t('xp.ask.aboutLabel') }}:</span> {{ card.workItemTitle }}</div>
    <div class="xp-qcard__q text-body-2">{{ card.question }}</div>
    <div class="text-caption text-medium-emphasis">{{ t('xp.ask.cardNote') }}</div>
  </div>
</template>

<style scoped>
.xp-qcard { display: flex; flex-direction: column; gap: 4px; }
.xp-qcard__q { border-left: 3px solid rgb(var(--v-theme-primary)); padding-left: 8px; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
