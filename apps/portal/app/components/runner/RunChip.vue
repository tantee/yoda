<script setup lang="ts">
import { giveBackEnglish, giveBackThai, type TaskRunSummary } from '@yoda/shared'
import { computed, onBeforeUnmount, onMounted, ref, useApi, useI18n } from '#imports'
import StatusChip from '~/components/StatusChip.vue'
import { formatDateTime } from '~/utils/dates'
import { heartbeatAgeMinutes, heldInfo } from '~/utils/runners'

/**
 * Staff only: the latest runner run of a task (state, runner, heartbeat age, branch). A failed run carries the
 * reason the runner gave: in the chip's tooltip, and inline behind "ดูสาเหตุ" (touch screens have no hover). A
 * run held for its silent runner says since when and until when it waits, with "stop waiting" (core checks who
 * may: the project's PM, an admin or the runner's owner).
 */
const props = defineProps<{ run: TaskRunSummary }>()
const { t, locale } = useI18n()
const api = useApi()

const now = ref(new Date())
let timer: ReturnType<typeof setInterval> | null = null
onMounted(() => {
  timer = setInterval(() => { now.value = new Date() }, 30000)
})
onBeforeUnmount(() => {
  if (timer) clearInterval(timer)
})

const held = computed(() => heldInfo(props.run, now.value))
const label = computed(() =>
  held.value
    ? t('runners.run.held', { name: props.run.runnerName })
    : props.run.state === 'running'
      ? t('runners.run.runningOn', { name: props.run.runnerName })
      : t('runners.run.chip', { state: t(`runners.state.${props.run.state}`), name: props.run.runnerName }),
)
const age = computed(() => heartbeatAgeMinutes(props.run.heartbeatAt, now.value))
const reason = computed(() => (props.run.state === 'failed' && props.run.error ? t('runners.run.failedReason', { reason: props.run.error }) : null))
const showReason = ref(false)

/**
 * 1.81.0: why the runner gave the run back ("GitLab ตอบ 500 ตอน git fetch"), how many times in a row, and when core
 * lets a runner take it again, next to "คืนงานแล้ว". A cause no retry fixes (auth, disk) says it needs a person.
 */
const giveBack = computed(() => {
  const g = props.run.giveBack
  if (!g) return null
  const text = locale.value === 'th' ? giveBackThai(g, g.host) : giveBackEnglish(g, g.host)
  const left = g.retryAt ? Math.ceil((Date.parse(g.retryAt) - now.value.getTime()) / 60_000) : 0
  const parts = [text]
  if (g.count > 1) parts.push(t('runners.run.giveBackTimes', { n: g.count }))
  parts.push(!g.transient ? t('runners.run.giveBackAttention') : left > 0 ? t('runners.run.giveBackRetry', { n: left }) : t('runners.run.giveBackRetryNow'))
  return { text: parts.join(' · '), message: g.message, transient: g.transient }
})

const releasing = ref(false)
const releaseError = ref('')
const released = ref(false)
async function releaseHold() {
  if (!props.run.runId || releasing.value) return
  releasing.value = true
  releaseError.value = ''
  try {
    await api(`/runs/${props.run.runId}/release-hold`, { method: 'POST' })
    released.value = true
  } catch {
    releaseError.value = t('runners.run.releaseHoldFailed')
  } finally {
    releasing.value = false
  }
}
</script>

<template>
  <span class="d-inline-flex align-center flex-wrap ga-1" data-testid="run-chip" :data-state="held ? 'held' : run.state">
    <v-tooltip v-if="reason" :text="reason" location="bottom" max-width="420">
      <template #activator="{ props: tip }">
        <span v-bind="tip"><StatusChip kind="run" :value="run.state" :label="label" size="x-small" /></span>
      </template>
    </v-tooltip>
    <StatusChip v-else kind="run" :value="held ? 'expired' : run.state" :label="label" size="x-small" />
    <v-btn
      v-if="reason"
      variant="text"
      size="x-small"
      density="compact"
      class="text-caption px-1"
      :aria-expanded="showReason"
      data-testid="run-error-toggle"
      @click="showReason = !showReason"
    >
      {{ showReason ? t('runners.run.hideReason') : t('runners.run.showReason') }}
    </v-btn>
    <span v-if="run.state === 'running' && !held" class="text-caption text-medium-emphasis" data-testid="run-heartbeat">{{ t('runners.run.heartbeat', { n: age }) }}</span>
    <v-tooltip v-if="giveBack" :text="giveBack.message" location="bottom" max-width="420">
      <template #activator="{ props: tip }">
        <span v-bind="tip" class="text-caption" :class="giveBack.transient ? 'text-medium-emphasis' : 'text-warning'" data-testid="run-give-back">· {{ giveBack.text }}</span>
      </template>
    </v-tooltip>
    <v-tooltip v-if="run.baseline" :text="t('runners.run.baselineTip', { org: run.baseline.org ?? '-', project: run.baseline.project ?? '-', entries: run.baseline.entries, memory: run.baseline.memory })" location="bottom" max-width="420">
      <template #activator="{ props: tip }">
        <span v-bind="tip" class="text-caption text-medium-emphasis" data-testid="run-baseline">· {{ t('runners.run.baseline', { rev: run.baseline.revision.slice(0, 8) }) }}</span>
      </template>
    </v-tooltip>
    <span v-if="run.branch" class="text-caption text-medium-emphasis" data-testid="run-branch">· <code>{{ run.branch }}</code></span>
    <span v-if="reason && showReason" class="d-block w-100 text-caption text-error text-wrap" style="word-break: break-word" data-testid="run-error">{{ reason }}</span>
    <span v-if="held" class="d-flex w-100 align-center flex-wrap ga-1 text-caption text-medium-emphasis" data-testid="run-held">
      <span>{{ t('runners.run.heldSince', { since: formatDateTime(held.since, locale), until: formatDateTime(held.until, locale) }) }}</span>
      <v-btn
        v-if="run.runId && !released"
        variant="text"
        size="x-small"
        density="compact"
        color="primary"
        class="text-caption px-1"
        :loading="releasing"
        data-testid="run-release-hold"
        @click="releaseHold"
      >
        {{ t('runners.run.releaseHold') }}
      </v-btn>
      <span v-if="released" data-testid="run-hold-released">{{ t('runners.run.holdReleased') }}</span>
      <span v-if="releaseError" class="text-error">{{ releaseError }}</span>
    </span>
  </span>
</template>
