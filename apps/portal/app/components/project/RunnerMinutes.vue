<script setup lang="ts">
import { RUNNER_MINUTES_MAX, type ProjectDetail, type ProjectPatch, type RunnerMinutesSource, type RunnerMinutesUse } from '@yoda/shared'
import { computed, ref, useApi, useI18n, watch } from '#imports'
import { errorKey } from '~/utils/errors'
import { parseRunnerMinutes } from '~/utils/runnerMinutes'

/**
 * The project's runner minutes a month (D10, 1.122.3): the department's default, a number of its own, or no limit.
 * Everyone sees which applies; an admin changes it.
 */
const props = defineProps<{ project: ProjectDetail; canManage: boolean }>()
const emit = defineEmits<{ changed: [] }>()
const { t, locale } = useI18n()
const api = useApi()
const num = (n: number) => n.toLocaleString(locale.value)

const source = ref<RunnerMinutesSource>('default')
const own = ref('')
const error = ref('')
const saved = ref(false)
const busy = ref(false)
const use = ref<RunnerMinutesUse | null>(null)

const savedOwn = computed(() => (props.project.runnerMinutesSource === 'own' ? String(props.project.runnerMinutesBudget) : ''))
watch(() => [props.project.runnerMinutesSource, props.project.runnerMinutesBudget], () => {
  source.value = props.project.runnerMinutesSource
  own.value = savedOwn.value
}, { immediate: true })
const dirty = computed(() => source.value !== props.project.runnerMinutesSource || (source.value === 'own' && String(own.value).trim() !== savedOwn.value))
watch([source, own], () => {
  error.value = ''
  if (dirty.value) saved.value = false
})

async function load() {
  use.value = await api<RunnerMinutesUse>(`/projects/${props.project.id}/runner-minutes`).catch(() => null)
}
watch(() => props.project.id, load, { immediate: true })

async function save() {
  error.value = ''
  const n = source.value === 'own' ? parseRunnerMinutes(own.value) : null
  if (source.value === 'own' && n === null) {
    error.value = t('ai.runnerMinutes.invalid', { max: num(RUNNER_MINUTES_MAX) })
    return
  }
  busy.value = true
  try {
    const body: ProjectPatch = { runnerMinutesBudget: source.value === 'default' ? 'default' : n }
    await api(`/projects/${props.project.id}`, { method: 'PATCH', body })
    saved.value = true
    emit('changed')
    await load()
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}

const applies = computed(() => {
  const p = props.project
  if (p.runnerMinutesSource === 'none') return t('ai.runnerMinutes.applies.none')
  return t(`ai.runnerMinutes.applies.${p.runnerMinutesSource}`, { n: num(p.runnerMinutesBudget ?? 0) })
})
/** The department's total stops the project before its own limit does. */
const totalFirst = computed(() => {
  const total = use.value?.department?.limit ?? null
  const limit = props.project.runnerMinutesBudget
  return total !== null && (limit === null || limit > total) ? total : null
})
</script>

<template>
  <div data-testid="runner-minutes">
    <p class="text-body-2 mb-2" data-testid="minutes-applies">{{ applies }}</p>
    <template v-if="canManage">
      <v-radio-group v-model="source" :aria-label="t('ai.runnerMinutes.label')" density="compact" hide-details class="mb-2" data-testid="minutes-source">
        <v-radio value="default" :label="t('ai.runnerMinutes.choice.default', { n: num(project.runnerMinutesDefault) })" data-testid="minutes-source-default" />
        <v-radio value="own" :label="t('ai.runnerMinutes.choice.own')" data-testid="minutes-source-own" />
        <v-radio value="none" :label="t('ai.runnerMinutes.choice.none')" data-testid="minutes-source-none" />
      </v-radio-group>
      <div class="d-flex flex-wrap ga-3 align-start">
        <v-text-field
          v-if="source === 'own'"
          v-model="own"
          :aria-label="t('ai.runnerMinutes.label')"
          :error-messages="error ? [error] : []"
          type="number"
          min="0"
          :max="RUNNER_MINUTES_MAX"
          step="1"
          :suffix="t('ai.runnerMinutes.unit')"
          hide-details="auto"
          class="minutes-field"
          data-testid="minutes-input"
          @keyup.enter="save"
        />
        <v-btn color="primary" :loading="busy" :disabled="!dirty" data-testid="save-minutes" @click="save">{{ t('ai.runnerMinutes.save') }}</v-btn>
      </div>
      <p v-if="error && source !== 'own'" class="text-caption text-error mt-1 mb-0" role="alert">{{ error }}</p>
      <p v-if="saved" class="text-caption text-success d-flex align-center ga-1 mt-1 mb-0" role="status" data-testid="minutes-saved"><v-icon icon="mdi-check" size="14" aria-hidden="true" />{{ t('ai.runnerMinutes.saved') }}</p>
    </template>
    <p v-if="use" class="text-caption text-medium-emphasis mt-2 mb-0 tabular-nums" data-testid="minutes-used">
      {{ use.limit === null ? t('ai.runnerMinutes.usedNoLimit', { n: num(use.used) }) : t('ai.runnerMinutes.used', { n: num(use.used), budget: num(use.limit) }) }}
    </p>
    <p class="text-caption text-medium-emphasis mt-1 mb-0">{{ t('ai.runnerMinutes.hint') }}</p>
    <p v-if="!canManage" class="text-caption text-medium-emphasis mt-1 mb-0" data-testid="minutes-who">{{ t('ai.runnerMinutes.note.who') }}</p>
    <v-alert v-if="totalFirst !== null" type="info" variant="tonal" density="compact" class="mt-2" data-testid="minutes-total-first">{{ t('ai.runnerMinutes.totalFirst', { total: num(totalFirst) }) }}</v-alert>
    <v-alert v-if="use && (use.level !== 'ok' || (use.department && use.department.level !== 'ok'))" type="warning" variant="tonal" density="compact" class="mt-2">
      <RunnerMinutesNote :project-id="project.id" :minutes="use" on-settings />
    </v-alert>
  </div>
</template>

<style scoped>
.minutes-field { flex: 1 1 160px; max-width: 280px; }
</style>
