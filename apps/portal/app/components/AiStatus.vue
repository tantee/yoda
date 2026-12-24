<script setup lang="ts">
import type { Task } from '@yoda/shared'

const props = defineProps<{ task: Pick<Task, 'id' | 'aiStatus' | 'aiFailReason'> & Partial<Pick<Task, 'aiFailTests'>>; canRetry?: boolean; canOverride?: boolean }>()
const emit = defineEmits<{ retried: [] }>()
/** The runner's checks failed (D12): a DEV or PM may continue anyway with a reason. */
const testsFailing = computed(() => props.task.aiFailReason === 'tests_failing')
const overrideOpen = ref(false)
const overrideReason = ref('')
const showTests = ref(false)
async function override() {
  const reason = overrideReason.value.trim()
  if (!reason) return
  error.value = ''
  busy.value = true
  try {
    await api(`/tasks/${props.task.id}/override-failing-tests`, { method: 'POST', body: { reason } })
    overrideOpen.value = false
    emit('retried')
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
const { t, te } = useI18n()
const api = useApi()
const busy = ref(false)
const error = ref('')

const reason = computed(() => {
  const r = props.task.aiFailReason
  if (!r) return ''
  return te(`events.reason.${r}`) ? t(`events.reason.${r}`) : r
})

async function retry() {
  error.value = ''
  busy.value = true
  try {
    await api(`/tasks/${props.task.id}/retry-ai`, { method: 'POST' })
    emit('retried')
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <span v-if="task.aiStatus === 'drafting'" class="d-inline-flex align-center ga-1 text-ai" data-testid="ai-drafting">
    <v-progress-circular indeterminate size="14" width="2" />
    {{ t('ai.drafting') }}
  </span>
  <span v-else-if="task.aiStatus === 'failed'" class="d-inline-flex align-center flex-wrap ga-2" data-testid="ai-failed">
    <!-- The icon keeps to its text when the row wraps. -->
    <span class="ai-status__message text-error" data-testid="ai-failed-message">
      <v-icon icon="mdi-alert-circle-outline" size="small" aria-hidden="true" />
      <span>{{ t('ai.failed', { reason }) }}</span>
    </span>
    <v-btn v-if="canRetry" size="small" variant="outlined" :loading="busy" data-testid="retry-ai-btn" @click.prevent.stop="retry">{{ t('ai.retry') }}</v-btn>
    <template v-if="testsFailing">
      <v-btn v-if="task.aiFailTests" size="small" variant="text" data-testid="tests-show-btn" @click.prevent.stop="showTests = !showTests">{{ t('tests.title') }}</v-btn>
      <v-btn v-if="canOverride" size="small" variant="outlined" data-testid="override-tests-btn" @click.prevent.stop="overrideReason = ''; error = ''; overrideOpen = true">{{ t('tests.override') }}</v-btn>
    </template>
    <span v-if="error && !overrideOpen" class="text-error text-caption" data-testid="retry-error">{{ error }}</span>
    <span v-if="testsFailing" class="text-caption text-medium-emphasis w-100">{{ t('tests.failingHint') }}</span>
    <TestsResult v-if="showTests && task.aiFailTests" :tests="task.aiFailTests.tests" class="w-100" />
    <AppDialog v-model="overrideOpen" :title="t('tests.overrideTitle')" size="form" :busy="busy" data-testid="override-tests-dialog">
      <p class="text-body-2 mb-4">{{ t('tests.overrideHint') }}</p>
      <v-textarea v-model="overrideReason" autofocus :label="t('tests.overrideReason')" rows="3" auto-grow maxlength="4000" data-testid="override-tests-reason" />
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-2">{{ error }}</v-alert>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="overrideOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :disabled="!overrideReason.trim()" :loading="busy" data-testid="override-tests-confirm" @click="override">{{ t('tests.overrideConfirm') }}</v-btn>
      </template>
    </AppDialog>
  </span>
</template>

<style scoped>
.ai-status__message { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }
.ai-status__message > span { min-width: 0; overflow-wrap: anywhere; }
</style>
