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
 *
 * 1.117.38: its parts are laid out by the row it is in (`display: contents`), so put it in a wrapping flex row. The chip
 * and its "ดูสาเหตุ" stay together; the reason and the hold take a line of their own under the whole row.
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
  <span class="run-chip" data-testid="run-chip" :data-state="held ? 'held' : run.state">
    <span v-if="reason" class="run-chip__head" data-testid="run-chip-head">
      <v-tooltip :text="reason" location="bottom" max-width="420">
        <template #activator="{ props: tip }">
          <span v-bind="tip" class="run-chip__tip"><StatusChip kind="run" :value="run.state" :label="label" size="x-small" /></span>
        </template>
      </v-tooltip>
      <button type="button" class="run-chip__toggle" :aria-expanded="showReason" data-testid="run-error-toggle" @click="showReason = !showReason">{{ showReason ? t('runners.run.hideReason') : t('runners.run.showReason') }}</button>
    </span>
    <StatusChip v-else kind="run" :value="held ? 'expired' : run.state" :label="label" size="x-small" />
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
    <span v-if="reason && showReason" class="run-chip__line text-caption text-error" data-testid="run-error">{{ reason }}</span>
    <span v-if="held" class="run-chip__line d-flex align-center flex-wrap ga-1 text-caption text-medium-emphasis" data-testid="run-held">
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

<style scoped>
.run-chip { display: contents; }
.run-chip__head { display: inline-flex; align-items: center; gap: 8px; min-width: 0; max-width: 100%; }
.run-chip__tip { display: inline-flex; min-width: 0; }
/* A plain text link in the row's own font: a v-btn's height and padding put it off the line. */
.run-chip__toggle { flex: none; padding: 0; border: 0; background: none; font: inherit; white-space: nowrap; color: rgb(var(--v-theme-primary)); cursor: pointer; }
.run-chip__toggle:hover { text-decoration: underline; }
/* After everything else in the row (`order`) and never what makes the row wide (`contain`), so opening the reason moves
   nothing on the first line. */
.run-chip__line { order: 1; flex: 0 0 100%; min-width: 0; contain: inline-size; overflow-wrap: anywhere; }
</style>
