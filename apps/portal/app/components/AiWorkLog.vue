<script setup lang="ts">
import { StepProgress, type StepRunView } from '@yoda/shared'

/**
 * The work log of an agentic step (1.63.0): how the AI prepared a task's draft or a discussion's brief, step by step:
 * its plan, each lookup, the self-check rounds, what it could not finish, the one question it asked, and a run that
 * waits for a runner. Live while it works (`ai_step.progress`), kept afterwards. A PM or lead may stop a task's run.
 * Nothing shows for a task or topic without a run. 1.64.0: also a work item's phase plan and an agenda item's slides;
 * 1.65.0: the coordinator's re-plan.
 */
const props = defineProps<{
  taskId?: string
  discussionId?: string
  /** A work item's phase plan (1.64.0). */
  workItemId?: string
  /** An agenda item's slides (1.64.0). */
  agendaItemId?: string
  /** A work item's run of this kind instead of its phase plan: the coordinator's re-plan (1.65.0). */
  kind?: 'replan'
  /**
   * May stop the run: a PM or lead of the item or an admin (a task draft); the brief's raiser or a decider (a brief);
   * whoever may plan (a phase plan); whoever may edit the agenda item (slides).
   */
  canStop?: boolean
}>()
const emit = defineEmits<{ ended: [] }>()
const { t } = useI18n()
const api = useApi()

const run = ref<StepRunView | null>(null)
const live = ref<StepProgress | null>(null)
const now = ref(Date.now())
const busy = ref(false)
const error = ref('')
let timer: ReturnType<typeof setInterval> | null = null

const path = computed(() =>
  props.taskId ? `/tasks/${props.taskId}/step-run`
    : props.discussionId ? `/discussions/${props.discussionId}/step-run`
      : props.workItemId ? `/work-items/${props.workItemId}/step-run${props.kind ? `?kind=${props.kind}` : ''}`
        : `/agenda-items/${props.agendaItemId}/step-run`)
/** The run kind this log follows: a task's draft (never its ถาม AI runs), a brief, a phase plan or slides. */
const followKind = computed(() => (props.taskId ? 'draft' : props.discussionId ? 'brief' : props.workItemId ? (props.kind ?? 'phase_plan') : 'deck'))

async function load() {
  try {
    run.value = await api<StepRunView | null>(path.value)
    if (run.value && run.value.state !== 'running') live.value = null
  } catch {
    // The log is an extra: the page works without it.
  }
}

const state = computed(() => live.value?.state ?? run.value?.state ?? null)
const working = computed(() => state.value === 'running')
const waiting = computed(() => state.value === 'waiting_runner')
const plan = computed(() => live.value?.plan ?? run.value?.plan ?? [])
const steps = computed(() => live.value?.steps ?? run.value?.steps ?? [])
const reasoning = computed(() => live.value?.reasoning ?? run.value?.reasoning ?? null)
const stats = computed(() => {
  const s = run.value?.stats
  return s && !working.value ? { ...s, stop: (s.stop ?? 'answered') as never, reasoning: 'off' as never } : null
})
const stateColor = computed(() => ({ running: 'ai', waiting_runner: 'info', done: 'success', failed: 'error', fell_back: undefined, cancelled: 'warning' })[state.value ?? 'done'])
/** The step's phase in the secretary panel's words (checking reads as working, writing as answering). */
const chatPhase = computed(() => ({ thinking: 'thinking', working: 'working', checking: 'working', writing: 'answering', waiting: 'thinking', done: 'done' } as const)[live.value?.phase ?? 'thinking'])
const kindLabel = computed(() => t(`stepLog.kind.${run.value?.kind ?? live.value?.kind ?? 'draft'}`))
const fellBack = computed(() => (run.value?.state === 'fell_back' ? run.value.fallback : null))

watch(working, (on) => {
  if (on && !timer) timer = setInterval(() => (now.value = Date.now()), 1000)
  if (!on && timer) {
    clearInterval(timer)
    timer = null
  }
})

async function stop() {
  if (!run.value) return
  error.value = ''
  busy.value = true
  try {
    run.value = await api<StepRunView>(`/step-runs/${run.value.id}/stop`, { method: 'POST' })
    live.value = null
    emit('ended')
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}

onMounted(load)
onBeforeUnmount(() => timer && clearInterval(timer))
watch(path, load)
useLiveEvents((e) => {
  if (e.type !== 'ai_step.progress') return
  const p = StepProgress.safeParse(e.payload)
  if (!p.success) return
  if (p.data.kind !== followKind.value) return
  if ((props.taskId && p.data.taskId !== props.taskId) || (props.discussionId && p.data.discussionId !== props.discussionId)) return
  if ((props.workItemId && p.data.workItemId !== props.workItemId) || (props.agendaItemId && p.data.agendaItemId !== props.agendaItemId)) return
  const was = state.value
  live.value = p.data
  // A new run, or one that ended or started waiting: the stored log has what the live event leaves out.
  if (!run.value || run.value.id !== p.data.runId || p.data.state !== 'running') void load()
  if (was === 'running' && p.data.state !== 'running' && p.data.state !== 'waiting_runner') emit('ended')
}, load)
</script>

<template>
  <section v-if="run || live" class="worklog" :class="{ 'worklog--live': working || waiting }" data-testid="ai-work-log">
    <div class="worklog__head">
      <v-icon icon="mdi-robot-outline" size="16" color="ai" aria-hidden="true" />
      <span class="font-weight-medium">{{ t('stepLog.title', { kind: kindLabel }) }}</span>
      <v-chip v-if="state" size="x-small" variant="tonal" :color="stateColor" data-testid="work-log-state">{{ t(`stepLog.state.${state}`) }}</v-chip>
      <span v-if="fellBack" class="text-caption text-medium-emphasis" data-testid="work-log-fallback">{{ t(`stepLog.fallback.${fellBack}`) }}</span>
      <span v-else-if="run?.stats.rounds" class="text-caption text-medium-emphasis tabular-nums">{{ t('stepLog.rounds', { n: run.stats.rounds }) }}</span>
      <v-spacer />
      <v-btn
        v-if="canStop && (working || waiting) && run"
        size="small"
        variant="outlined"
        color="error"
        prepend-icon="mdi-stop-circle-outline"
        :loading="busy"
        data-testid="work-log-stop"
        @click="stop"
      >{{ t('stepLog.stop') }}</v-btn>
    </div>

    <v-alert v-if="waiting" type="info" variant="tonal" density="compact" class="mt-2" icon="mdi-account-hard-hat-outline" data-testid="work-log-waiting">
      {{ t('stepLog.waiting') }}
    </v-alert>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-2">{{ error }}</v-alert>

    <p v-if="run?.trimmed" class="text-caption text-medium-emphasis mt-2 mb-0" data-testid="work-log-trimmed">{{ t('stepLog.trimmed') }}</p>
    <ChatThinkingPanel
      v-else-if="!fellBack && (plan.length || steps.length || working)"
      class="mt-2"
      :plan="plan"
      :steps="steps"
      :reasoning="reasoning"
      :live="working && live ? { phase: chatPhase, startedAt: live.startedAt, now } : null"
      :stats="stats"
    />

    <div v-if="run && !working && (run.question || run.check.length || run.unfinished.length)" class="worklog__notes mt-2">
      <div v-if="run.question" data-testid="work-log-question">
        <h4 class="worklog__label">{{ t('stepLog.question') }}</h4>
        <p class="mb-0">{{ run.question.text }}<span v-if="run.question.choices.length" class="text-medium-emphasis"> ({{ run.question.choices.join(' / ') }})</span></p>
      </div>
      <div v-if="run.check.length" data-testid="work-log-check">
        <h4 class="worklog__label">{{ t('stepLog.check') }}</h4>
        <ul><li v-for="(c, i) in run.check" :key="i">{{ c }}</li></ul>
      </div>
      <div v-if="run.unfinished.length" data-testid="work-log-unfinished">
        <h4 class="worklog__label">{{ t('stepLog.unfinished') }}</h4>
        <ul><li v-for="(u, i) in run.unfinished" :key="i">{{ u }}</li></ul>
      </div>
    </div>
  </section>
</template>

<style scoped>
.worklog { border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; padding: 8px 10px; background: rgba(var(--v-theme-ai), .04); font-size: .8125rem; }
.worklog--live { border-color: rgba(var(--v-theme-ai), .45); }
.worklog__head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.worklog__notes { display: flex; flex-direction: column; gap: 6px; }
.worklog__notes ul { margin: 0; padding-left: 1.2em; }
.worklog__label { font-size: .6875rem; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; margin: 0 0 2px; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
</style>
