<script setup lang="ts">
import { XpSendCard, type Proposal } from '@yoda/shared'
import type { XpDraft } from './RequestDialog.vue'

/**
 * The chat's send card of a request to another project (an `xp_request` proposal, D8, 1.108.0): what would be sent,
 * to whom, and what would wait. ส่งคำขอ sends it as drafted (ProposalDecide); แก้ไข opens the form filled with it.
 */
const props = defineProps<{ proposal: Proposal; canEdit?: boolean }>()
const emit = defineEmits<{ sent: [] }>()
const { t } = useI18n()
const { date } = useDateFormat()
const card = computed(() => {
  const r = XpSendCard.safeParse(props.proposal.payload)
  return r.success ? r.data : null
})
const editOpen = ref(false)
const draft = computed<XpDraft | null>(() => (card.value ? { ...card.value, toProjectId: card.value.toProjectId, toProjectName: card.value.toProjectName } : null))
</script>

<template>
  <div v-if="card" class="xp-card mt-1" data-testid="xp-card-preview">
    <div class="text-body-2"><span class="text-medium-emphasis">{{ t('xp.send.to') }}:</span> <span class="font-weight-medium">{{ card.toProjectName }}</span></div>
    <div v-if="card.summary" class="text-body-2" style="white-space: pre-wrap">{{ card.summary }}</div>
    <div class="text-body-2"><span class="text-medium-emphasis">{{ t('xp.send.reason') }}:</span> {{ card.reason }}</div>
    <div v-if="card.acceptance" class="text-body-2"><span class="text-medium-emphasis">{{ t('inbox.xp.acceptance') }}:</span> {{ card.acceptance }}</div>
    <ul v-if="card.interface.length" class="pl-5 text-body-2">
      <li v-for="(i, n) in card.interface" :key="n"><span class="text-medium-emphasis">{{ t(`xp.ifKind.${i.kind}`) }}</span> <code>{{ i.name }}</code><span v-if="i.detail">: {{ i.detail }}</span></li>
    </ul>
    <div v-if="card.blocksTitle" class="text-body-2 xp-card__blocks">
      <v-icon icon="mdi-pause-circle-outline" size="14" color="warning" aria-hidden="true" />
      {{ t('xp.send.blocks') }}: {{ card.phaseTitle ? t('xp.send.blocksPhase', { title: card.blocksTitle, phase: card.phaseTitle }) : card.blocksTitle }}
    </div>
    <div class="text-caption text-medium-emphasis">
      <span v-if="card.neededBy">{{ t('xp.panels.neededBy', { date: date(card.neededBy) }) }} · </span>
      {{ t('xp.send.condition') }}: {{ card.condition ? t(`xp.condition.${card.condition}`) : t('xp.send.conditionDefault') }}<span v-if="card.versionRange"> ({{ card.versionRange }})</span>
    </div>
    <div v-if="canEdit && proposal.state === 'pending'" class="mt-1">
      <v-btn size="small" variant="text" color="primary" prepend-icon="mdi-pencil-outline" data-testid="xp-card-edit" @click="editOpen = true">{{ t('xp.send.edit') }}</v-btn>
    </div>
    <XpRequestDialog
      v-model="editOpen"
      :from-project-id="card.fromProjectId"
      :blocks="card.blocks ? { workItemId: card.blocks.workItemId, phaseId: card.blocks.phaseId ?? null, title: card.blocksTitle ?? '', phaseTitle: card.phaseTitle } : null"
      :draft="draft"
      :proposal-id="proposal.id"
      @sent="emit('sent')"
    />
  </div>
</template>

<style scoped>
.xp-card { display: flex; flex-direction: column; gap: 4px; }
.xp-card__blocks { background: rgb(var(--v-theme-warning-soft)); border-radius: 6px; padding: 4px 8px; }
</style>
