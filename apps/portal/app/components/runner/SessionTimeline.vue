<script setup lang="ts">
import { RunSessionLive, type RunSession, type RunSessionEvent, type RunSessionRun } from '@yoda/shared'
import { lastSeq, mergeSteps, sessionRows } from '~/utils/runSession'

/**
 * One run's session: the full history, then, while the run is running, new steps live (its own stream) with
 * auto-scroll that the viewer can pause. A run of an older runner has no steps: its progress notes show alone.
 */
const props = defineProps<{ runId: string }>()
const emit = defineEmits<{ run: [run: RunSessionRun] }>()
const { t } = useI18n()
const api = useApi()

const run = ref<RunSessionRun | null>(null)
const steps = ref<RunSessionEvent[]>([])
const progress = ref<RunSession['progress']>([])
const full = ref(false)
const loading = ref(true)
const failed = ref(false)
const paused = ref(false)
const unseen = ref(false)
const box = ref<HTMLElement | null>(null)

const live = computed(() => run.value?.state === 'running')
const rows = computed(() => sessionRows(steps.value, progress.value))
const olderRunner = computed(() => !loading.value && !steps.value.length && !live.value)

let reading: Promise<void> | null = null
/** Reads what is new since the last step (all pages), the run's state and its progress notes. */
function catchUp(): Promise<void> {
  reading ??= (async () => {
    try {
      for (let i = 0; i < 20; i++) {
        const page = await api<RunSession>(`/runs/${props.runId}/session`, { query: { after: lastSeq(steps.value) } })
        run.value = page.run
        emit('run', page.run)
        progress.value = page.progress
        full.value = page.full
        add(page.events)
        if (!page.more) break
      }
      failed.value = false
    } catch {
      if (!steps.value.length) failed.value = true
    } finally {
      loading.value = false
      reading = null
    }
  })()
  return reading
}

function add(events: RunSessionEvent[]) {
  if (!events.length) return
  steps.value = mergeSteps(steps.value, events)
  // The run ended (its final step came): read its state again.
  if (live.value && events.some((e) => e.kind === 'result' || e.kind === 'error')) setTimeout(() => void catchUp(), 1500)
}

function atBottom(): boolean {
  const el = box.value
  return !el || el.scrollHeight - el.scrollTop - el.clientHeight < 40
}
function toBottom() {
  const el = box.value
  if (el) el.scrollTop = el.scrollHeight
  unseen.value = false
}
watch(() => rows.value.length, async () => {
  // History reads from the top; only a live run follows the newest step.
  if (!live.value) return
  if (paused.value) {
    unseen.value = true
    return
  }
  await nextTick()
  toBottom()
})
/** Scrolling up pauses following; back at the bottom resumes it. */
function onScroll() {
  if (!live.value) return
  if (atBottom()) {
    if (paused.value && unseen.value) unseen.value = false
  } else if (!paused.value) {
    paused.value = true
  }
}
function togglePause() {
  paused.value = !paused.value
  if (!paused.value) void nextTick(toBottom)
}

// Live: the run's own stream while it runs, a slower re-read for progress notes and the run's state.
const stream = sseConnection(
  `/api/runs/${props.runId}/session/stream`,
  (ev) => {
    if (ev.event !== 'session') return
    try {
      const r = RunSessionLive.safeParse(JSON.parse(ev.data))
      if (r.success && r.data.runId === props.runId) add(r.data.events)
    } catch {
      // ignore malformed payloads
    }
  },
  () => void catchUp(),
)
let poll: ReturnType<typeof setInterval> | null = null
watch(live, (on) => {
  if (on) {
    stream.start()
    poll ??= setInterval(() => void catchUp(), 15000)
  } else {
    stream.stop()
    if (poll) clearInterval(poll)
    poll = null
  }
})
onMounted(async () => {
  await catchUp()
  await nextTick()
  if (live.value) toBottom()
})
onBeforeUnmount(() => {
  stream.stop()
  if (poll) clearInterval(poll)
})
</script>

<template>
  <section class="session" :aria-busy="loading" data-testid="session-timeline" :data-live="live">
    <div class="session__bar">
      <span v-if="live" class="session__live" data-testid="session-live">
        <span class="session__dot" aria-hidden="true" />{{ t('runners.session.live') }}
      </span>
      <span v-else-if="run" class="text-caption text-medium-emphasis">{{ t('runners.session.steps', { n: steps.length }) }}</span>
      <v-spacer />
      <v-btn
        v-if="live"
        size="small"
        variant="text"
        :prepend-icon="paused ? 'mdi-play' : 'mdi-pause'"
        :aria-pressed="paused"
        data-testid="session-pause"
        @click="togglePause"
      >{{ paused ? t('runners.session.resume') : t('runners.session.pause') }}</v-btn>
    </div>

    <div ref="box" class="session__scroll" tabindex="0" :aria-label="t('runners.session.title')" aria-live="off" @scroll.passive="onScroll">
      <div v-if="loading" class="pa-4"><v-skeleton-loader type="list-item-two-line@3" /></div>
      <v-alert v-else-if="failed" type="error" variant="tonal" density="compact" data-testid="session-error">
        {{ t('runners.session.loadFailed') }}
        <template #append><v-btn size="small" variant="text" @click="catchUp">{{ t('runners.session.retry') }}</v-btn></template>
      </v-alert>
      <template v-else>
        <p v-if="olderRunner" class="session__empty text-body-2 text-medium-emphasis" data-testid="session-older">{{ t('runners.session.olderRunner') }}</p>
        <p v-else-if="!rows.length" class="session__empty text-body-2 text-medium-emphasis">{{ t('runners.session.empty') }}</p>
        <RunnerSessionSteps :rows="rows" :live="live" :run-id="runId" />
        <p v-if="full" class="session__empty text-caption text-medium-emphasis">{{ t('runners.session.full') }}</p>
      </template>
    </div>
    <v-btn
      v-if="paused && unseen"
      class="session__jump"
      size="small"
      color="primary"
      variant="flat"
      prepend-icon="mdi-arrow-down"
      data-testid="session-jump"
      @click="paused = false; toBottom()"
    >{{ t('runners.session.jumpLatest') }}</v-btn>
    <p class="text-caption text-medium-emphasis mt-2 mb-0">
      <v-icon icon="mdi-shield-lock-outline" size="14" aria-hidden="true" /> {{ t('runners.session.filtered') }}
    </p>
  </section>
</template>

<style scoped>
.session { position: relative; display: flex; flex-direction: column; min-height: 0; }
.session__bar { display: flex; align-items: center; gap: 8px; min-height: 36px; }
.session__live { display: inline-flex; align-items: center; gap: 6px; font-size: 0.8125rem; font-weight: 600; color: rgb(var(--v-theme-primary)); }
.session__dot { width: 8px; height: 8px; border-radius: 50%; background: rgb(var(--v-theme-primary)); animation: session-pulse 1.6s ease-in-out infinite; }
@keyframes session-pulse { 50% { opacity: 0.35; } }
@media (prefers-reduced-motion: reduce) { .session__dot { animation: none; } }
.session__scroll {
  height: min(62vh, 600px);
  overflow-y: auto;
  padding: 0 4px;
  border: 1px solid rgba(var(--v-border-color), 0.12);
  border-radius: 8px;
}
.session__scroll:focus-visible { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 2px; }
.session__empty { padding: 16px 8px; margin: 0; }
.session__jump { position: absolute; left: 50%; bottom: 40px; transform: translateX(-50%); }
@media (max-width: 599px) {
  .session__scroll { height: calc(100dvh - 220px); }
}
</style>
