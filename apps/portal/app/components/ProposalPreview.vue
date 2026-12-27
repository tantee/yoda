<script setup lang="ts">
import type { Proposal } from '@yoda/shared'
import { raisePayload } from '~/utils/discussions'

/**
 * What a raise_discussion proposal would raise, or the decision a record_decision proposal (minutes, D14) would record
 * on its discussion: shown before the person accepts. Plain text only.
 */
const props = defineProps<{ proposal: Proposal }>()
const { t } = useI18n()
const p = computed(() => raisePayload(props.proposal.payload))
const decision = computed(() => {
  const d = (props.proposal.payload as { decision?: unknown } | null)?.decision
  return typeof d === 'string' ? d : ''
})
</script>

<template>
  <div v-if="proposal.kind === 'raise_discussion'" class="mt-1" data-testid="raise-preview">
    <div class="font-weight-medium" data-testid="raise-preview-question">{{ p.question }}</div>
    <div v-if="p.details" class="text-body-2" style="white-space: pre-wrap" data-testid="raise-preview-details">{{ p.details }}</div>
    <div v-if="p.options.length" class="text-body-2 mt-1">
      <span class="text-caption text-medium-emphasis">{{ t('discussions.proposal.options') }}</span>
      <ul class="pl-5" data-testid="raise-preview-options">
        <li v-for="o in p.options" :key="o.key">{{ o.title }}<span v-if="o.needsDetail" class="text-caption text-medium-emphasis"> · {{ t('discussions.decide.needsDetail') }}</span></li>
      </ul>
    </div>
  </div>
  <div v-else-if="proposal.kind === 'record_decision'" class="mt-1" data-testid="decision-preview">
    <span class="text-caption text-medium-emphasis">{{ t('discussions.proposal.decision') }}</span>
    <div class="text-body-2" style="white-space: pre-wrap">{{ decision }}</div>
  </div>
</template>
