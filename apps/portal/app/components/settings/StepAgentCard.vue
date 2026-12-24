<script setup lang="ts">
import {
  STEP_KINDS,
  STEP_LOG_DAYS_MAX,
  STEP_LOG_DAYS_MIN,
  STEP_ROUNDS_MAX,
  STEP_SECONDS_MAX,
  STEP_SECONDS_MIN,
  STEP_STEPS_MAX,
  STEP_STEPS_MIN,
  STEP_TOKENS_MAX,
  STEP_TOKENS_MIN,
  type ProjectStepAgent,
  type StepAgentSettings,
  type StepAgentSettingsInput,
  type StepKind,
} from '@yoda/shared'

/**
 * Agentic steps (1.63.0, wave 2 in 1.64.0): how the AI prepares task drafts, discussion briefs, phase plans and agenda
 * slides step by step, and whether ถาม AI looks things up step by step. Department (admins):
 * each step's switch and limits (steps, minutes of model work, tokens, self-check rounds), runner delegation and how
 * long work logs are kept. Project (its PM): each one empty = the department's; it may only turn off or lower.
 */
const props = defineProps<{
  mode: 'department' | 'project'
  value: StepAgentSettings | ProjectStepAgent
  /** Project mode: the department's settings. */
  ceiling?: StepAgentSettings | null
  editable: boolean
  busy?: boolean
  saved?: boolean
  error?: string
}>()
const emit = defineEmits<{ save: [value: StepAgentSettingsInput | ProjectStepAgent] }>()
const { t } = useI18n()

type Row = { enabled: boolean | null; steps: string; minutes: string; tokens: string; rounds: string }
const project = computed(() => props.mode === 'project')
const str = (n: number | null | undefined) => (n == null ? '' : String(n))
const rows = ref<Record<StepKind, Row>>(Object.fromEntries(STEP_KINDS.map((k) => [k, blank()])) as Record<StepKind, Row>)
const runners = ref<boolean | null>(null)
/** ถาม AI step by step (1.64.0): a switch only; it runs on the secretary's limits. */
const ask = ref<boolean | null>(null)
const logDays = ref('')
function blank(): Row {
  return { enabled: null, steps: '', minutes: '', tokens: '', rounds: '' }
}
function fromValue(): void {
  const v = props.value
  for (const k of STEP_KINDS) {
    const x = v[k]
    rows.value[k] = { enabled: x.enabled, steps: str(x.maxSteps), minutes: x.maxSeconds == null ? '' : String(Math.round(x.maxSeconds / 60)), tokens: str(x.maxTokens), rounds: str(x.checkRounds) }
  }
  runners.value = v.runners
  ask.value = v.ask ?? (project.value ? null : true)
  logDays.value = 'logDays' in v ? String(v.logDays) : ''
}
// By content: a reload with the same saved values keeps what is typed.
watch(() => JSON.stringify(props.value), fromValue, { immediate: true })

const num = (s: string): number | null => (s.trim() === '' ? null : Number(s))
const ok = (s: string, min: number, max: number) => {
  const n = num(s)
  return n === null ? project.value : Number.isInteger(n) && n >= min && n <= max
}

/** The first field out of bounds (or above the department's), as an i18n key. */
const issue = computed<string | null>(() => {
  for (const k of STEP_KINDS) {
    const r = rows.value[k]
    const c = props.ceiling?.[k]
    if (!ok(r.steps, STEP_STEPS_MIN, c?.maxSteps ?? STEP_STEPS_MAX)) return 'stepAgent.issue.steps'
    if (!ok(r.minutes, STEP_SECONDS_MIN / 60, (c?.maxSeconds ?? STEP_SECONDS_MAX) / 60)) return 'stepAgent.issue.minutes'
    if (!ok(r.tokens, STEP_TOKENS_MIN, c?.maxTokens ?? STEP_TOKENS_MAX)) return 'stepAgent.issue.tokens'
    if (!ok(r.rounds, 0, c?.checkRounds ?? STEP_ROUNDS_MAX)) return 'stepAgent.issue.rounds'
  }
  if (!project.value && !ok(logDays.value, STEP_LOG_DAYS_MIN, STEP_LOG_DAYS_MAX)) return 'stepAgent.issue.logDays'
  return null
})

function build(): StepAgentSettingsInput | ProjectStepAgent {
  const kind = (k: StepKind) => {
    const r = rows.value[k]
    const minutes = num(r.minutes)
    return { enabled: r.enabled, maxSteps: num(r.steps), maxSeconds: minutes === null ? null : minutes * 60, maxTokens: num(r.tokens), checkRounds: num(r.rounds) }
  }
  const kinds = Object.fromEntries(STEP_KINDS.map((k) => [k, kind(k)]))
  if (project.value) return { ...kinds, ask: ask.value, runners: runners.value } as ProjectStepAgent
  return { ...kinds, ask: !!ask.value, runners: !!runners.value, logDays: Number(logDays.value) } as StepAgentSettingsInput
}
const dirty = computed(() => {
  const now = JSON.stringify(build())
  const v = props.value
  const kinds = Object.fromEntries(STEP_KINDS.map((k) => [k, v[k]]))
  const base = project.value
    ? { ...kinds, ask: v.ask ?? null, runners: v.runners }
    : { ...kinds, ask: v.ask ?? true, runners: v.runners, logDays: (v as StepAgentSettings).logDays }
  return now !== JSON.stringify(base)
})

/** Project mode: "the department's" or "off" (a project may not turn on what the department has off). */
const switchItems = (deptOn: boolean | undefined) => [
  { value: null, title: t('stepAgent.useDepartment', { value: t(deptOn === false ? 'stepAgent.off' : 'stepAgent.on') }) },
  { value: false, title: t('stepAgent.off') },
]
const placeholder = (k: StepKind, f: 'maxSteps' | 'maxSeconds' | 'maxTokens' | 'checkRounds') => {
  const c = props.ceiling?.[k]
  if (!project.value || !c) return ''
  return String(f === 'maxSeconds' ? Math.round(c[f] / 60) : c[f])
}
const noTools = computed(() => (!project.value && 'noTools' in props.value ? props.value.noTools : null))
/** Every model remembered as unable to call tools (1.91.0: projects' own deep models too), else the latest. */
const noToolsModels = computed(() => {
  if (!noTools.value) return ''
  const all = 'noToolsModels' in props.value ? Object.keys(props.value.noToolsModels ?? {}) : []
  return (all.length ? all : [noTools.value.model]).join(', ')
})

function save() {
  if (issue.value) return
  emit('save', build())
}
</script>

<template>
  <v-card class="mt-4" data-testid="step-agent-card">
    <div class="card-head">
      <h2>{{ t('stepAgent.title') }}</h2>
      <span class="apply-live text-caption text-medium-emphasis"><v-icon icon="mdi-flash-outline" size="14" aria-hidden="true" />{{ t('settings.apply.live') }}</span>
    </div>
    <div class="card-body">
      <p class="setting-meta mt-0">{{ t(project ? 'stepAgent.projectHint' : 'stepAgent.departmentHint') }}</p>
      <v-alert v-if="noTools" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="step-agent-no-tools">
        {{ t('stepAgent.noTools', { model: noToolsModels }) }}
      </v-alert>

      <section v-for="k in STEP_KINDS" :key="k" class="step-kind" :data-testid="`step-agent-${k}`">
        <div class="d-flex align-center flex-wrap ga-3 mb-2">
          <h3 class="step-kind__title">{{ t(`stepAgent.kind.${k}`) }}</h3>
          <v-switch
            v-if="!project"
            v-model="rows[k].enabled"
            :label="t('stepAgent.enabled')"
            color="primary"
            density="compact"
            hide-details
            :disabled="!editable"
            :data-testid="`step-agent-${k}-enabled`"
          />
          <v-select
            v-else
            v-model="rows[k].enabled"
            :items="switchItems(ceiling?.[k].enabled)"
            hide-details
            class="step-kind__switch"
            :disabled="!editable"
            :data-testid="`step-agent-${k}-enabled`"
          />
        </div>
        <div class="step-grid">
          <v-text-field v-model="rows[k].steps" type="number" :label="t('stepAgent.maxSteps')" :suffix="t('stepAgent.stepsUnit')" :placeholder="placeholder(k, 'maxSteps')" persistent-placeholder :disabled="!editable" hide-details :data-testid="`step-agent-${k}-steps`" />
          <v-text-field v-model="rows[k].minutes" type="number" :label="t('stepAgent.maxMinutes')" :suffix="t('stepAgent.minutesUnit')" :placeholder="placeholder(k, 'maxSeconds')" persistent-placeholder :disabled="!editable" hide-details :data-testid="`step-agent-${k}-minutes`" />
          <v-text-field v-model="rows[k].tokens" type="number" :step="10000" :label="t('stepAgent.maxTokens')" :placeholder="placeholder(k, 'maxTokens')" persistent-placeholder :disabled="!editable" hide-details :data-testid="`step-agent-${k}-tokens`" />
          <v-text-field v-model="rows[k].rounds" type="number" :label="t('stepAgent.checkRounds')" :suffix="t('stepAgent.roundsUnit')" :placeholder="placeholder(k, 'checkRounds')" persistent-placeholder :disabled="!editable" hide-details :data-testid="`step-agent-${k}-rounds`" />
        </div>
      </section>

      <div class="step-grid mt-2">
        <v-switch v-if="!project" v-model="ask" :label="t('stepAgent.ask')" color="primary" density="compact" hide-details :disabled="!editable" data-testid="step-agent-ask" />
        <v-select v-else v-model="ask" :items="switchItems(ceiling?.ask)" :label="t('stepAgent.ask')" hide-details :disabled="!editable" data-testid="step-agent-ask" />
        <v-switch v-if="!project" v-model="runners" :label="t('stepAgent.runners')" color="primary" density="compact" hide-details :disabled="!editable" data-testid="step-agent-runners" />
        <v-select v-else v-model="runners" :items="switchItems(ceiling?.runners)" :label="t('stepAgent.runners')" hide-details :disabled="!editable" data-testid="step-agent-runners" />
        <v-text-field v-if="!project" v-model="logDays" type="number" :label="t('stepAgent.logDays')" :suffix="t('stepAgent.daysUnit')" :disabled="!editable" hide-details data-testid="step-agent-log-days" />
      </div>
      <p class="setting-meta">{{ t('stepAgent.runnersHint') }} {{ t('stepAgent.askHint') }} {{ t('stepAgent.limitHint') }}</p>
      <p v-if="issue" class="text-caption text-error mb-1" data-testid="step-agent-issue">{{ t(issue) }}</p>
      <p v-if="error" class="text-caption text-error mb-1">{{ error }}</p>
      <div v-if="editable" class="d-flex align-center ga-3">
        <v-btn color="primary" :loading="busy" :disabled="!dirty || !!issue" data-testid="step-agent-save" @click="save">{{ t('common.save') }}</v-btn>
        <span v-if="saved" class="text-caption text-success d-flex align-center ga-1" data-testid="step-agent-saved"><v-icon icon="mdi-check" size="14" aria-hidden="true" />{{ t('ai.saved') }}</span>
      </div>
    </div>
  </v-card>
</template>

<style scoped>
.step-kind + .step-kind { margin-top: 16px; padding-top: 12px; border-top: 1px dashed rgba(var(--v-border-color), var(--v-border-opacity)); }
.step-kind__title { font-size: .9375rem; font-weight: 600; margin: 0; }
.step-kind__switch { max-width: 260px; }
.step-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; }
</style>
