<script setup lang="ts">
import { onMounted, ref, useI18n } from '#imports'
import type { WorkspaceMockDoc, WorkspacePinInput, WorkspacePlainView } from '@yoda/shared'

/**
 * The requester's plain view on a task page (1.92.0): reads `/tasks/:id/workspace-plain` and shows nothing when the
 * task has none (core answers 404: not a requester task of a step with a requirements workspace, or none opened yet).
 */
const props = defineProps<{ taskId: string }>()
const { t } = useI18n()
const api = useApi()
const view = ref<WorkspacePlainView | null>(null)
const busy = ref(false)
const error = ref('')

async function load() {
  try {
    view.value = await api<WorkspacePlainView>(`/tasks/${props.taskId}/workspace-plain`)
  } catch {
    view.value = null
  }
}
onMounted(load)

const loadDoc = (roundId: string, state: string | null) => api<WorkspaceMockDoc>(`/tasks/${props.taskId}/workspace-plain/screens/${roundId}`, { query: state ? { state } : {} })
async function pin(input: WorkspacePinInput) {
  busy.value = true
  error.value = ''
  try {
    await api(`/tasks/${props.taskId}/workspace-plain/pins`, { method: 'POST', body: input })
    await load()
  } catch {
    error.value = t('workspace.plain.pinFailed')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <WorkspacePlainView v-if="view" :view="view" :load-doc="loadDoc" :busy="busy" :error="error" @pin="pin" />
</template>
