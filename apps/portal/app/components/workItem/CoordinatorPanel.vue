<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useApi, useI18n, watch } from '#imports'
import { errorKey } from '~/utils/errors'
import type { CoordinatorView } from '@yoda/shared'

/**
 * The phase coordinator on a work item (ผู้ประสานงาน AI, phase A: watch). Shown to staff who see the project, only
 * when the project turned the coordinator on and the item runs in phases (`applies`). PMs, SAs and the stream lead
 * pause it (with an optional reason) or resume it. Reloads every minute while open.
 */
const props = defineProps<{ workItemId: string }>()

const { t } = useI18n()
const api = useApi()
const view = ref<CoordinatorView | null>(null)
const error = ref('')
const busy = ref(false)

let seq = 0
async function load() {
  const mine = ++seq
  try {
    const v = await api<CoordinatorView>(`/work-items/${props.workItemId}/coordinator`)
    if (mine === seq) {
      view.value = v
      error.value = ''
    }
  } catch (e) {
    if (mine === seq) error.value = t(errorKey(e))
  }
}
defineExpose({ reload: load })
let timer: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  load()
  timer = setInterval(load, 60_000)
})
onBeforeUnmount(() => clearInterval(timer))
watch(() => props.workItemId, load)

const pauseOpen = ref(false)
const reason = ref('')
async function act(path: 'pause' | 'resume', body: { reason?: string } = {}) {
  busy.value = true
  error.value = ''
  try {
    view.value = await api<CoordinatorView>(`/work-items/${props.workItemId}/coordinator/${path}`, { method: 'POST', body })
    pauseOpen.value = false
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
function openPause() {
  reason.value = ''
  pauseOpen.value = true
}
</script>

<template>
  <section v-if="view?.applies || error" class="mb-6" :aria-label="t('coordinator.title')" data-testid="coordinator-panel">
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" closable @click:close="error = ''">{{ error }}</v-alert>
    <WorkItemCoordinatorBoard v-if="view?.applies" :view="view" :busy="busy" @pause="openPause" @resume="act('resume')" />
    <AppDialog v-model="pauseOpen" :title="t('coordinator.pauseTitle')" size="form" :busy="busy" data-testid="coordinator-pause-dialog">
      <p class="text-body-2 mb-3">{{ t('coordinator.pauseHint') }}</p>
      <v-textarea v-model="reason" :label="t('coordinator.pauseReason')" rows="2" counter="500" maxlength="500" auto-grow />
      <template #actions>
        <v-btn variant="text" @click="pauseOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" data-testid="coordinator-pause-confirm" @click="act('pause', { reason })">{{ t('coordinator.pause') }}</v-btn>
      </template>
    </AppDialog>
  </section>
</template>
