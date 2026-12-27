<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useApi, useI18n, watch } from '#imports'
import { useMrChecked } from '~/composables/useMrChecked'
import { errorKey } from '~/utils/errors'
import type { CoordinatorAnswerResult, CoordinatorChoice, CoordinatorView } from '@yoda/shared'

/**
 * The phase coordinator on a work item (ผู้ประสานงาน AI, phases A and B). Shown to staff who see the project, only
 * when the project turned the coordinator on and the item runs in phases (`applies`). PMs, SAs and the stream lead
 * pause it (with an optional reason) or resume it, and hold or resume one phase; the person asked (or a planner)
 * answers its questions or hands them to the PM. Reloads every minute while open.
 */
const props = defineProps<{ workItemId: string }>()
/** A merge was found on the host: the phases (and the item) moved on. */
const emit = defineEmits<{ changed: [] }>()

const { t } = useI18n()
const api = useApi()
const view = ref<CoordinatorView | null>(null)
const error = ref('')
const notice = ref('')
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
const { notice: mrNotice, checked } = useMrChecked(load, () => emit('changed'))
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
async function run(fn: () => Promise<unknown>) {
  busy.value = true
  error.value = ''
  try {
    await fn()
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
const holdOpen = ref(false)
const holdPhase = ref('')
const holdReason = ref('')
function openHold(phaseId: string) {
  holdPhase.value = phaseId
  holdReason.value = ''
  holdOpen.value = true
}
const skipOpen = ref(false)
const skipPhase = ref('')
const skipReason = ref('')
function openSkip(phaseId: string) {
  skipPhase.value = phaseId
  skipReason.value = ''
  skipOpen.value = true
}
/** D3: a planner opens the person's code review without waiting for the independent review (a reason is required). */
const skip = () =>
  run(async () => {
    view.value = await api<CoordinatorView>(phaseUrl(skipPhase.value, 'review-gate/skip'), { method: 'POST', body: { reason: skipReason.value } })
    skipOpen.value = false
  })
const phaseUrl = (phaseId: string, path: 'hold' | 'resume' | 'give-back' | 'review-gate/skip') => `/work-items/${props.workItemId}/coordinator/phases/${phaseId}/${path}`
const hold = () =>
  run(async () => {
    view.value = await api<CoordinatorView>(phaseUrl(holdPhase.value, 'hold'), { method: 'POST', body: { reason: holdReason.value } })
    holdOpen.value = false
  })
const resumePhase = (phaseId: string) =>
  run(async () => {
    view.value = await api<CoordinatorView>(phaseUrl(phaseId, 'resume'), { method: 'POST', body: {} })
  })
const giveBack = (phaseId: string) =>
  run(async () => {
    view.value = await api<CoordinatorView>(phaseUrl(phaseId, 'give-back'), { method: 'POST', body: {} })
  })
const answer = (id: string, choice: CoordinatorChoice, note: string, assignTo: string | null = null) =>
  run(async () => {
    notice.value = ''
    const r = await api<CoordinatorAnswerResult>(`/coordinator/questions/${id}/answer`, { method: 'POST', body: { choice, note, assignTo } })
    if (r?.outcome === 'withdrawn') notice.value = t('coordinator.ask.withdrawnNotice')
    await load()
  })
const forward = (id: string) =>
  run(async () => {
    await api(`/coordinator/questions/${id}/forward`, { method: 'POST', body: {} })
    await load()
  })
function openPause() {
  reason.value = ''
  pauseOpen.value = true
}
</script>

<template>
  <section v-if="view?.applies || error || notice || mrNotice" class="mb-6" :aria-label="t('coordinator.title')" data-testid="coordinator-panel">
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" closable @click:close="error = ''">{{ error }}</v-alert>
    <v-alert v-if="notice" type="info" variant="tonal" density="compact" class="mb-3" closable data-testid="coordinator-notice" @click:close="notice = ''">{{ notice }}</v-alert>
    <v-alert v-if="mrNotice" type="info" variant="tonal" density="compact" class="mb-3" closable data-testid="mr-check-notice" @click:close="mrNotice = ''">{{ mrNotice }}</v-alert>
    <WorkItemCoordinatorBoard
      v-if="view?.applies"
      :view="view"
      :busy="busy"
      @pause="openPause"
      @resume="act('resume')"
      @hold-phase="openHold"
      @resume-phase="resumePhase"
      @give-back="giveBack"
      @skip-gate="openSkip"
      @answer="answer"
      @forward="forward"
      @checked="checked"
    />
    <!-- The coordinator's re-plan as it works step by step (1.65.0); a planner may stop it. -->
    <AiWorkLog v-if="view?.applies" :work-item-id="workItemId" kind="replan" :can-stop="view.canControl" class="mt-3" @ended="load" />
    <AppDialog v-model="holdOpen" :title="t('coordinator.holdTitle')" size="form" :busy="busy" data-testid="coordinator-hold-dialog">
      <p class="text-body-2 mb-3">{{ t('coordinator.holdHint') }}</p>
      <v-textarea v-model="holdReason" :label="t('coordinator.pauseReason')" rows="2" counter="500" maxlength="500" auto-grow />
      <template #actions>
        <v-btn variant="text" @click="holdOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" data-testid="coordinator-hold-confirm" @click="hold">{{ t('coordinator.holdPhase') }}</v-btn>
      </template>
    </AppDialog>
    <AppDialog v-model="skipOpen" :title="t('coordinator.review.gate.skipTitle')" size="form" :busy="busy" data-testid="coordinator-skip-dialog">
      <p class="text-body-2 mb-3">{{ t('coordinator.review.gate.skipHint') }}</p>
      <v-textarea v-model="skipReason" :label="t('coordinator.review.gate.skipReason')" rows="2" counter="500" maxlength="500" auto-grow />
      <template #actions>
        <v-btn variant="text" @click="skipOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!skipReason.trim()" data-testid="coordinator-skip-confirm" @click="skip">{{ t('coordinator.review.gate.skip') }}</v-btn>
      </template>
    </AppDialog>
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
