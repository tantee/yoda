<script setup lang="ts">
import type { TaskRunSummary } from '@yoda/shared'
import { computed, onBeforeUnmount, onMounted, ref, useI18n } from '#imports'
import StatusChip from '~/components/StatusChip.vue'
import { heartbeatAgeMinutes } from '~/utils/runners'

/**
 * Staff only: the latest runner run of a task (state, runner, heartbeat age, branch). A failed run carries the
 * reason the runner gave: in the chip's tooltip, and inline behind "ดูสาเหตุ" (touch screens have no hover).
 */
const props = defineProps<{ run: TaskRunSummary }>()
const { t } = useI18n()

const now = ref(new Date())
let timer: ReturnType<typeof setInterval> | null = null
onMounted(() => {
  timer = setInterval(() => { now.value = new Date() }, 30000)
})
onBeforeUnmount(() => {
  if (timer) clearInterval(timer)
})

const label = computed(() =>
  props.run.state === 'running'
    ? t('runners.run.runningOn', { name: props.run.runnerName })
    : t('runners.run.chip', { state: t(`runners.state.${props.run.state}`), name: props.run.runnerName }),
)
const age = computed(() => heartbeatAgeMinutes(props.run.heartbeatAt, now.value))
const reason = computed(() => (props.run.state === 'failed' && props.run.error ? t('runners.run.failedReason', { reason: props.run.error }) : null))
const showReason = ref(false)
</script>

<template>
  <span class="d-inline-flex align-center flex-wrap ga-1" data-testid="run-chip" :data-state="run.state">
    <v-tooltip v-if="reason" :text="reason" location="bottom" max-width="420">
      <template #activator="{ props: tip }">
        <span v-bind="tip"><StatusChip kind="run" :value="run.state" :label="label" size="x-small" /></span>
      </template>
    </v-tooltip>
    <StatusChip v-else kind="run" :value="run.state" :label="label" size="x-small" />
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
    <span v-if="run.state === 'running'" class="text-caption text-medium-emphasis" data-testid="run-heartbeat">{{ t('runners.run.heartbeat', { n: age }) }}</span>
    <span v-if="run.branch" class="text-caption text-medium-emphasis" data-testid="run-branch">· <code>{{ run.branch }}</code></span>
    <span v-if="reason && showReason" class="d-block w-100 text-caption text-error text-wrap" style="word-break: break-word" data-testid="run-error">{{ reason }}</span>
  </span>
</template>
