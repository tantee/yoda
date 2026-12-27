<script setup lang="ts">
import { ref, useApi, useI18n } from '#imports'
import type { MergeRequestState } from '@yoda/shared'
import { errorKey } from '~/utils/errors'

/**
 * "ตรวจสถานะ MR อีกครั้ง / Check MR status again" (1.128.5) beside an open merge request: has Yoda ask the code host
 * about it now, for a merge no webhook reported. Core limits how often, and who. `checked` tells the parent to load again;
 * the parent keeps the words for one that merged or closed (`useMrChecked`), since this button goes away then.
 */
const props = defineProps<{ mergeRequestId: string; iid: number }>()
const emit = defineEmits<{ checked: [state: MergeRequestState, iid: number] }>()
const { t } = useI18n()
const api = useApi()
const busy = ref(false)
const failed = ref(false)
const message = ref('')

async function check() {
  busy.value = true
  message.value = ''
  failed.value = false
  try {
    const { state } = await api<{ state: MergeRequestState }>(`/merge-requests/${props.mergeRequestId}/check`, { method: 'POST' })
    if (state === 'opened') message.value = t('mrCheck.opened')
    emit('checked', state, props.iid)
  } catch (e) {
    failed.value = true
    message.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <span class="mc">
    <v-btn size="x-small" variant="tonal" color="primary" prepend-icon="mdi-refresh" :loading="busy" :aria-label="t('mrCheck.aria', { iid })" data-testid="mr-check" @click="check">{{ t('mrCheck.button') }}</v-btn>
    <span role="status" class="text-caption" :class="failed ? 'text-error' : 'text-medium-emphasis'" data-testid="mr-check-result">{{ message }}</span>
  </span>
</template>

<style scoped>
.mc { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 2px 6px; margin-block: 2px; }
</style>
