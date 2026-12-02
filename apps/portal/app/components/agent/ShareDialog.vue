<script setup lang="ts">
import type { AgentTask } from '@yoda/shared'
import { agentErrorText } from '~/utils/agentTasks'

/**
 * D9: share a kept runner result with the requester of the request. The person picks kept files of the task and/or
 * writes a short summary in plain words (pre-filled from the result's summary, to edit: the runner's report itself
 * is never shared). The requester sees them on their request page and gets a notification.
 */
const props = defineProps<{ modelValue: boolean; task: AgentTask }>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean]; shared: [task: AgentTask] }>()

const { t, te } = useI18n()
const api = useApi()
const summaryOn = ref(false)
const summary = ref('')
const fileIds = ref<string[]>([])
const busy = ref(false)
const error = ref('')

const sharedFiles = computed(() => new Set(props.task.shares.map(s => s.attachmentId).filter(Boolean)))
const files = computed(() => props.task.artifacts.filter(a => !a.draft && !sharedFiles.value.has(a.id)))
const ok = computed(() => fileIds.value.length > 0 || (summaryOn.value && summary.value.trim().length > 0))

watch(() => props.modelValue, (open) => {
  if (!open) return
  error.value = ''
  fileIds.value = []
  summaryOn.value = files.value.length === 0
  summary.value = props.task.result?.summary ?? ''
})

async function submit() {
  if (!ok.value) return
  busy.value = true
  error.value = ''
  try {
    const task = await api<AgentTask>(`/agent-tasks/${props.task.id}/share`, {
      method: 'POST',
      body: { attachmentIds: fileIds.value, ...(summaryOn.value && summary.value.trim() ? { summary: summary.value.trim() } : {}) },
    })
    emit('shared', task)
    emit('update:modelValue', false)
  } catch (e) {
    error.value = agentErrorText(e, t, te)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog
    :model-value="modelValue"
    size="form"
    :title="t('agentTasks.share.title')"
    :busy="busy"
    :dirty="fileIds.length > 0"
    data-testid="agent-share-dialog"
    @update:model-value="v => emit('update:modelValue', v)"
  >
    <p class="text-body-2 mb-3">{{ t('agentTasks.share.intro') }}</p>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3">{{ error }}</v-alert>
    <template v-if="files.length">
      <h3 class="text-subtitle-2 mb-1">{{ t('agentTasks.share.files') }}</h3>
      <v-checkbox
        v-for="f in files"
        :key="f.id"
        v-model="fileIds"
        :value="f.id"
        :label="`${f.title} (${f.fileName})`"
        density="compact"
        hide-details
        data-testid="agent-share-file"
      />
    </template>
    <v-checkbox v-model="summaryOn" :label="t('agentTasks.share.summaryOn')" density="compact" hide-details class="mt-2" data-testid="agent-share-summary-on" />
    <v-textarea
      v-if="summaryOn"
      v-model="summary"
      :label="t('agentTasks.share.summary')"
      :hint="t('agentTasks.share.summaryHint')"
      persistent-hint
      rows="4"
      auto-grow
      maxlength="4000"
      data-testid="agent-share-summary"
    />
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" :disabled="!ok" data-testid="agent-share-submit" @click="submit">{{ t('agentTasks.share.submit') }}</v-btn>
    </template>
  </AppDialog>
</template>
