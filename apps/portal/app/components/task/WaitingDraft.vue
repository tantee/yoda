<script setup lang="ts">
import type { WaitingDraft } from '@yoda/shared'
import { waitingIds } from '~/utils/waitingDraft'

/**
 * 1.117.15: a hand-off from a workspace or a runner's result was refused (409 `draft_changed`) because the person's own
 * draft of the task holds files, or a result an AI posted, that it would delete. Shows them, with the task page (where
 * they can be sent) and the choice to delete them and go on.
 */
const props = defineProps<{ waiting: WaitingDraft; busy?: boolean }>()
const emit = defineEmits<{ confirm: [ids: string[]] }>()
const { t } = useI18n()
</script>

<template>
  <v-alert type="warning" variant="tonal" density="compact" data-testid="waiting-draft">
    <p class="mb-1">{{ t('outside.waiting.title') }}</p>
    <ul class="waiting-draft__list text-body-2 mb-2">
      <li v-for="f in props.waiting.files" :key="f.id">{{ f.fileName }}</li>
      <li v-if="props.waiting.proposalId">{{ t('outside.waiting.proposal') }}</li>
      <li v-if="props.waiting.typedId">{{ t('outside.waiting.typed') }}</li>
    </ul>
    <div class="d-flex flex-wrap ga-2">
      <v-btn size="small" variant="outlined" :to="`/todo/${props.waiting.taskId}`" data-testid="waiting-draft-open">{{ t('outside.waiting.open') }}</v-btn>
      <v-btn size="small" variant="text" color="error" :loading="props.busy" data-testid="waiting-draft-drop" @click="emit('confirm', waitingIds(props.waiting))">{{ t('outside.waiting.drop') }}</v-btn>
    </div>
  </v-alert>
</template>

<style scoped>
.waiting-draft__list { padding-inline-start: 20px; overflow-wrap: anywhere; }
</style>
