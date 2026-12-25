<script setup lang="ts">
import type { ServerRunView } from '@yoda/shared'
import { byteSize } from '~/utils/infraDisk'
import { byBatch, opsErrorText, runLive, runProgress, runStatusColor } from '~/utils/infraOps'
import { outcomeColor } from '~/utils/infraSsh'

/**
 * A server run (server operations phase 2, 1.103.0): the canary, then batches, per-host status, and pause / resume /
 * stop for the people core allows. When the run ends, the AI summary of the masked log (or a plain count when no
 * model is set). Polls while the run moves.
 */
const props = withDefaults(defineProps<{ runId: string; full?: boolean }>(), { full: false })
const emit = defineEmits<{ loaded: [run: ServerRunView] }>()
const { t, te } = useI18n()
const { dateTime, relative } = useDateFormat()
const api = useApi()
const run = ref<ServerRunView | null>(null)
const loadError = ref<unknown>(null)
const busy = ref(false)
const error = ref('')
let timer: ReturnType<typeof setTimeout> | null = null
let stopped = false

function show(r: ServerRunView) {
  run.value = r
  emit('loaded', r)
}
async function load() {
  if (timer) clearTimeout(timer)
  try {
    show(await api<ServerRunView>(`/infra/ops/runs/${props.runId}`))
    loadError.value = null
  } catch (e) {
    loadError.value = e
  }
  // Keep polling a little after the end, for the summary the background job writes.
  const r = run.value
  const waitingSummary = r && !runLive(r.status) && !r.summary && r.finishedAt && Date.now() - Date.parse(r.finishedAt) < 120_000
  if (!stopped && (loadError.value || (r && (runLive(r.status) || waitingSummary)))) timer = setTimeout(load, loadError.value ? 10_000 : 3000)
}
watch(() => props.runId, load, { immediate: true })
onBeforeUnmount(() => {
  stopped = true
  if (timer) clearTimeout(timer)
})

async function act(action: 'pause' | 'resume' | 'stop' | 'summarise') {
  busy.value = true
  error.value = ''
  try {
    show(await api<ServerRunView>(`/infra/ops/runs/${props.runId}/${action}`, { method: 'POST' }))
    void load()
  } catch (e) {
    error.value = opsErrorText(e, t, te)
  } finally {
    busy.value = false
  }
}
const r = computed(() => run.value)
const batches = computed(() => (r.value ? byBatch(r.value.hosts) : []))
const progress = computed(() => (r.value ? runProgress(r.value) : { done: 0, total: 0, percent: 0 }))
</script>

<template>
  <div class="run-card" data-testid="server-run-card">
    <div v-if="loadError && !r" class="text-caption text-error">{{ t('infra.ssh.card.loadFailed') }}</div>
    <v-progress-linear v-else-if="!r" indeterminate class="my-2" />
    <template v-else>
      <div class="d-flex align-center flex-wrap ga-1">
        <v-icon icon="mdi-play-network-outline" size="18" aria-hidden="true" />
        <span class="font-weight-medium">{{ t('infra.ops.run.title') }}</span>
        <v-chip size="x-small" :color="runStatusColor(r.status)" variant="tonal" data-testid="server-run-status">{{ t(`infra.ops.runStatus.${r.status}`) }}</v-chip>
        <span class="text-caption text-medium-emphasis tabular-nums">{{ t('infra.ops.run.progress', { done: progress.done, total: progress.total }) }}</span>
        <span v-if="r.batchCount" class="text-caption text-medium-emphasis">· {{ t('infra.ops.run.batch', { n: Math.min(r.batchIndex + 1, r.batchCount), of: r.batchCount }) }}</span>
      </div>
      <div v-if="r.status === 'queued' && r.notBefore" class="text-caption text-warning" data-testid="server-run-queued">
        <v-icon icon="mdi-calendar-clock-outline" size="14" aria-hidden="true" /> {{ t('infra.ops.run.waitingWindow', { when: dateTime(r.notBefore) }) }}
      </div>
      <div v-if="r.urgent" class="text-caption text-error" data-testid="server-run-urgent">
        <v-icon icon="mdi-alert-outline" size="14" aria-hidden="true" /> {{ t('infra.ops.run.urgent', { name: r.urgent.byName ?? '—', reason: r.urgent.reason }) }}
      </div>
      <div v-if="r.approvedAlone" class="text-caption text-warning" data-testid="server-run-alone">
        <v-icon icon="mdi-account-alert-outline" size="14" aria-hidden="true" /> {{ t('infra.ops.alone.marked', { name: r.approvedAlone.byName ?? '—' }) }} — {{ r.approvedAlone.reason }}
      </div>
      <v-progress-linear :model-value="progress.percent" :color="r.counts.failed ? 'error' : 'primary'" :indeterminate="r.status === 'queued'" class="my-1" rounded />
      <div class="text-caption text-medium-emphasis">
        <template v-if="r.startedByName">{{ t('infra.ops.run.by', { name: r.startedByName }) }} · </template>
        <span :title="dateTime(r.createdAt)">{{ relative(r.createdAt) }}</span>
        <template v-if="r.finishedAt"> · {{ t('infra.ops.run.ended', { when: relative(r.finishedAt) }) }}</template>
      </div>
      <div v-if="r.status === 'paused'" class="text-caption text-warning mt-1">{{ t('infra.ops.run.pausedHint') }}</div>
      <div v-if="r.error" class="text-caption text-error mt-1">{{ te(`infra.ops.runError.${r.error}`) ? t(`infra.ops.runError.${r.error}`) : r.error }}</div>

      <div v-for="(b, i) in batches" :key="i" class="mt-1">
        <div class="text-caption text-medium-emphasis">{{ b[0]?.canary ? t('infra.ops.run.canary') : t('infra.ops.run.batchN', { n: i }) }}</div>
        <ul class="host-list">
          <li v-for="h in b" :key="h.assetId">
            <NuxtLink v-if="full" :to="{ query: { host: h.assetId } }">{{ h.name }}</NuxtLink>
            <NuxtLink v-else :to="`/infra/assets/${h.assetId}?tab=server`">{{ h.name }}</NuxtLink>
            <v-chip size="x-small" :color="h.outcome ? outcomeColor(h.outcome) : h.status === 'running' ? 'info' : 'default'" variant="tonal" class="ml-1">
              {{ h.outcome ? t(`infra.ops.outcome.${h.outcome}`) : t(`infra.ops.hostStatus.${h.status}`) }}
            </v-chip>
            <span v-if="h.currentStep && h.status === 'running'" class="text-caption text-medium-emphasis ml-1">{{ h.currentStep }}</span>
            <span v-if="h.error" class="text-caption text-error ml-1">{{ h.error }}</span>
          </li>
        </ul>
      </div>

      <dl v-if="r.space && !runLive(r.status)" class="space mt-2" data-testid="server-run-space">
        <dt>{{ t('infra.ops.space.promised') }}</dt><dd>{{ r.space.promisedAtMost ? t('infra.ops.space.atMost', { size: byteSize(r.space.promised) }) : byteSize(r.space.promised) }}</dd>
        <dt>{{ t('infra.ops.space.freed') }}</dt><dd>{{ byteSize(r.space.freed) }}</dd>
        <dt>{{ t('infra.ops.space.measured') }}</dt><dd>{{ r.space.measured === null ? t('infra.ops.space.notMeasured') : r.space.measured < 0 ? t('infra.ops.space.less', { size: byteSize(-r.space.measured) }) : byteSize(r.space.measured) }}</dd>
      </dl>
      <template v-if="r.space && !runLive(r.status)">
        <div v-if="r.space.measured !== null" class="text-caption text-medium-emphasis">{{ t('infra.ops.space.why') }}</div>
        <div v-if="r.space.aside" class="text-caption text-warning">{{ t('infra.ops.space.aside', { n: r.space.aside }) }} <NuxtLink v-if="r.hosts[0]" :to="`/infra/assets/${r.hosts[0].assetId}?tab=server`">{{ t('infra.ops.space.asideOpen') }}</NuxtLink></div>
        <div v-if="r.space.unsure" class="text-body-2 text-error" data-testid="server-run-unsure">{{ t('infra.ops.space.unsure', { n: r.space.unsure }) }}</div>
        <div v-if="r.space.skipped" class="text-caption text-warning" data-testid="server-run-skipped">{{ t('infra.ops.space.skipped', { n: r.space.skipped }) }}</div>
      </template>

      <div v-if="r.summary" class="summary mt-2" data-testid="server-run-summary">
        <div class="text-caption font-weight-medium"><v-icon icon="mdi-creation-outline" size="14" aria-hidden="true" /> {{ t('infra.ops.run.summary') }}</div>
        <div class="text-body-2 summary-text">{{ r.summary }}</div>
      </div>
      <div v-else-if="!runLive(r.status)" class="text-caption text-medium-emphasis mt-2">{{ t('infra.ops.run.summaryPending') }}</div>

      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-2">{{ error }}</v-alert>
      <div class="d-flex flex-wrap ga-2 mt-2">
        <v-btn v-if="r.can.resume" size="small" color="primary" :loading="busy" data-testid="server-run-resume" @click="act('resume')">{{ t('infra.ops.action.resume') }}</v-btn>
        <v-btn v-if="r.can.pause" size="small" variant="tonal" :disabled="busy" data-testid="server-run-pause" @click="act('pause')">{{ t('infra.ops.action.pause') }}</v-btn>
        <v-btn v-if="r.can.stop" size="small" variant="tonal" color="error" :disabled="busy" data-testid="server-run-stop" @click="act('stop')">{{ t('infra.ops.action.stop') }}</v-btn>
        <v-btn v-if="full && r.can.summarise" size="small" variant="text" :loading="busy" @click="act('summarise')">{{ t('infra.ops.action.summarise') }}</v-btn>
        <v-btn v-if="!full" size="small" variant="text" :to="`/infra/ops/runs/${r.id}`">{{ t('infra.ops.action.openRun') }}</v-btn>
      </div>
    </template>
  </div>
</template>

<style scoped>
.run-card { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); padding-top: 8px; }
.host-list { list-style: none; margin: 2px 0 0; padding: 0; font-size: 0.875rem; }
.host-list li + li { margin-top: 2px; }
.space { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 2px 16px; margin: 0; font-size: 0.875rem; }
.space dt { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.space dd { margin: 0; font-variant-numeric: tabular-nums; }
.summary-text { white-space: pre-wrap; }
</style>
