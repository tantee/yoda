<script setup lang="ts">
import { RUNNER_MINUTES_MAX, type DepartmentAiSettings, type DepartmentAiSettingsPatch } from '@yoda/shared'
import { computed, ref, useApi, useI18n, watch } from '#imports'
import { errorKey } from '~/utils/errors'
import { parseRunnerMinutes } from '~/utils/runnerMinutes'

/**
 * Runner minutes a month (D10), admins: what each project gets unless it has a limit of its own (1.122.3), and the
 * total across all projects (empty = no limit). Both apply; each saves on its own.
 */
const props = defineProps<{ settings: DepartmentAiSettings }>()
const emit = defineEmits<{ saved: [value: DepartmentAiSettings] }>()
const { t, locale } = useI18n()
const api = useApi()
const num = (n: number) => n.toLocaleString(locale.value)

type Field = 'each' | 'total'
const stored = computed<Record<Field, string>>(() => ({
  each: String(props.settings.projectRunnerMinutes),
  total: props.settings.runnerMinutesBudget === null ? '' : String(props.settings.runnerMinutesBudget),
}))
const each = ref('')
const total = ref('')
watch(() => stored.value.each, (v) => { each.value = v }, { immediate: true })
watch(() => stored.value.total, (v) => { total.value = v }, { immediate: true })
const error = ref<Record<Field, string>>({ each: '', total: '' })
const busy = ref<Field | null>(null)
const saved = ref<Field | null>(null)
const dirty = computed(() => ({ each: String(each.value ?? '').trim() !== stored.value.each, total: String(total.value ?? '').trim() !== stored.value.total }))

/** The default as typed is above the total as typed: one project could never reach its limit. */
const aboveTotal = computed(() => {
  const e = parseRunnerMinutes(each.value)
  const d = parseRunnerMinutes(total.value)
  return e !== null && d !== null && e > d ? { each: num(e), total: num(d) } : null
})

async function save(field: Field) {
  if (busy.value) return
  error.value = { ...error.value, [field]: '' }
  saved.value = null
  const raw = String((field === 'each' ? each.value : total.value) ?? '').trim()
  const n = parseRunnerMinutes(raw)
  if (n === null && !(field === 'total' && raw === '')) {
    error.value = { ...error.value, [field]: t(field === 'each' ? 'ai.runnerMinutes.invalid' : 'ai.runnerMinutes.invalidTotal', { max: num(RUNNER_MINUTES_MAX) }) }
    return
  }
  busy.value = field
  try {
    const body: DepartmentAiSettingsPatch = field === 'each' ? { projectRunnerMinutes: n! } : { runnerMinutesBudget: n }
    emit('saved', await api<DepartmentAiSettings>('/admin/ai-settings', { method: 'PATCH', body }))
    saved.value = field
  } catch (e) {
    error.value = { ...error.value, [field]: t(errorKey(e)) }
  } finally {
    busy.value = null
  }
}
</script>

<template>
  <v-card class="mt-4" data-testid="runner-minutes-card">
    <div class="card-head">
      <h2>{{ t('ai.runnerMinutes.deptCard') }}</h2>
      <span class="apply-live text-caption text-medium-emphasis"><v-icon icon="mdi-flash-outline" size="14" aria-hidden="true" />{{ t('settings.apply.live') }}</span>
    </div>
    <div class="card-body">
      <p class="text-body-2 mb-4" data-testid="minutes-both">{{ t('ai.runnerMinutes.both') }}</p>
      <div class="minutes-grid">
        <div>
          <label for="project-minutes" class="setting-label">{{ t('ai.runnerMinutes.eachLabel') }}</label>
          <div class="d-flex flex-wrap ga-3 align-start">
            <v-text-field
              id="project-minutes"
              v-model="each"
              :error-messages="error.each ? [error.each] : []"
              type="number"
              min="0"
              :max="RUNNER_MINUTES_MAX"
              step="1"
              :suffix="t('ai.runnerMinutes.unit')"
              hide-details="auto"
              class="minutes-field"
              data-testid="project-minutes-input"
              @keyup.enter="save('each')"
            />
            <v-btn color="primary" :loading="busy === 'each'" :disabled="!dirty.each" data-testid="save-project-minutes" @click="save('each')">{{ t('ai.runnerMinutes.save') }}</v-btn>
          </div>
          <p class="setting-meta">{{ t('ai.runnerMinutes.eachHint') }}</p>
          <p v-if="saved === 'each'" class="text-caption text-success d-flex align-center ga-1 mt-1 mb-0" role="status" data-testid="project-minutes-saved"><v-icon icon="mdi-check" size="14" aria-hidden="true" />{{ t('ai.runnerMinutes.saved') }}</p>
        </div>
        <div>
          <label for="dept-minutes" class="setting-label">{{ t('ai.runnerMinutes.totalLabel') }}</label>
          <div class="d-flex flex-wrap ga-3 align-start">
            <v-text-field
              id="dept-minutes"
              v-model="total"
              :placeholder="t('ai.runnerMinutes.noLimit')"
              persistent-placeholder
              :error-messages="error.total ? [error.total] : []"
              type="number"
              min="0"
              :max="RUNNER_MINUTES_MAX"
              step="1"
              :suffix="t('ai.runnerMinutes.unit')"
              hide-details="auto"
              class="minutes-field"
              data-testid="dept-minutes-input"
              @keyup.enter="save('total')"
            />
            <v-btn color="primary" :loading="busy === 'total'" :disabled="!dirty.total" data-testid="save-dept-minutes" @click="save('total')">{{ t('ai.runnerMinutes.save') }}</v-btn>
          </div>
          <p class="setting-meta">{{ t('ai.runnerMinutes.deptHint') }}</p>
          <p class="setting-meta tabular-nums" data-testid="dept-minutes-used">
            {{ settings.runnerMinutesBudget === null ? t('ai.runnerMinutes.usedNoLimit', { n: num(settings.runnerMinutes) }) : t('ai.runnerMinutes.used', { n: num(settings.runnerMinutes), budget: num(settings.runnerMinutesBudget) }) }}
          </p>
          <p v-if="saved === 'total'" class="text-caption text-success d-flex align-center ga-1 mt-1 mb-0" role="status" data-testid="dept-minutes-saved"><v-icon icon="mdi-check" size="14" aria-hidden="true" />{{ t('ai.runnerMinutes.saved') }}</p>
        </div>
      </div>
      <v-alert v-if="aboveTotal" type="warning" variant="tonal" density="compact" class="mt-3" data-testid="minutes-above-total">{{ t('ai.runnerMinutes.aboveTotal', aboveTotal) }}</v-alert>
    </div>
  </v-card>
</template>

<style scoped>
.minutes-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr)); gap: 16px 24px; align-items: start; }
.minutes-field { flex: 1 1 160px; max-width: 220px; }
.apply-live { display: inline-flex; align-items: center; gap: 4px; }
</style>
