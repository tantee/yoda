<script setup lang="ts">
import { ref, useI18n, watch } from '#imports'
import type { DepartmentCoordinator, ProjectCoordinator } from '@yoda/shared'

/**
 * The phase coordinator's settings (ผู้ประสานงาน AI, phase A). `department` (admins): the kill switch and the default
 * caps per item. `project` (its PM or an admin): the switch, off by default, and caps that may only be lower than the
 * department's (blank = the department's).
 */
const props = defineProps<{
  mode: 'project' | 'department'
  value: ProjectCoordinator | DepartmentCoordinator
  /** Project mode: the department's values (the limits and the placeholders). */
  department?: DepartmentCoordinator
  editable: boolean
  busy?: boolean
  saved?: boolean
  error?: string
}>()
const emit = defineEmits<{ save: [value: ProjectCoordinator | DepartmentCoordinator] }>()
const { t } = useI18n()

const on = ref(false)
const usd = ref('')
const minutes = ref('')
const localError = ref('')
watch(
  () => props.value,
  (v) => {
    on.value = 'enabled' in v ? v.enabled : v.killSwitch
    usd.value = 'enabled' in v ? (v.capUsd === null ? '' : String(v.capUsd)) : String(v.capUsd)
    minutes.value = 'enabled' in v ? (v.capRunnerMinutes === null ? '' : String(v.capRunnerMinutes)) : String(v.capRunnerMinutes)
  },
  { immediate: true },
)

/**
 * A number field: '' → null (project: the department's), else a number in range, or undefined when invalid. 0 is no
 * cap: a project may use it (or any cap) only when the department has none; otherwise from above 0 up to its cap.
 */
function parse(raw: string, deptCap: number | null, absMax: number, integer: boolean): number | null | undefined {
  const s = raw.trim()
  if (s === '') return props.mode === 'project' ? null : undefined
  const n = Number(s)
  if (!Number.isFinite(n) || n < 0 || n > absMax || (integer && !Number.isInteger(n))) return undefined
  if (deptCap !== null && deptCap > 0 && (n === 0 || n > deptCap)) return undefined
  return n
}
const capPlaceholder = (cap: number) => (cap > 0 ? String(cap) : t('coordinator.settings.noCap'))

function save() {
  localError.value = ''
  const dept = props.mode === 'project' && props.department ? props.department : null
  const u = parse(usd.value, dept ? dept.capUsd : null, 10_000, false)
  const m = parse(minutes.value, dept ? dept.capRunnerMinutes : null, 45_000, true)
  if (u === undefined || m === undefined) {
    localError.value = t(props.mode === 'project' ? 'coordinator.settings.invalidProject' : 'coordinator.settings.invalid')
    return
  }
  emit('save', props.mode === 'project' ? { enabled: on.value, capUsd: u, capRunnerMinutes: m } : { killSwitch: on.value, capUsd: u!, capRunnerMinutes: m! })
}
</script>

<template>
  <v-card class="mt-4" :data-testid="`coordinator-${mode}-card`">
    <div class="card-head">
      <h2>{{ t('coordinator.settings.title') }}</h2>
      <span v-if="!editable" class="text-caption text-medium-emphasis">{{ t('ai.readOnly') }}</span>
    </div>
    <div class="card-body">
      <p class="setting-meta mt-0 mb-3">{{ t('coordinator.settings.lead') }}</p>
      <v-switch
        v-model="on"
        :label="mode === 'project' ? t('coordinator.settings.enabled') : t('coordinator.settings.killSwitch')"
        :color="mode === 'project' ? 'primary' : 'error'"
        :disabled="!editable"
        hide-details
        inset
        data-testid="coordinator-switch"
      />
      <p class="setting-meta">{{ mode === 'project' ? t('coordinator.settings.enabledHint') : t('coordinator.settings.killSwitchHint') }}</p>
      <div class="co-caps mt-3">
        <v-text-field
          v-model="usd"
          :label="t('coordinator.settings.capUsd')"
          :placeholder="mode === 'project' && department ? capPlaceholder(department.capUsd) : undefined"
          persistent-placeholder
          type="number"
          min="0"
          step="0.5"
          suffix="USD"
          :disabled="!editable"
          hide-details="auto"
          data-testid="coordinator-cap-usd"
        />
        <v-text-field
          v-model="minutes"
          :label="t('coordinator.settings.capMinutes')"
          :placeholder="mode === 'project' && department ? capPlaceholder(department.capRunnerMinutes) : undefined"
          persistent-placeholder
          type="number"
          min="0"
          step="1"
          :suffix="t('ai.runnerMinutes.unit')"
          :disabled="!editable"
          hide-details="auto"
          data-testid="coordinator-cap-minutes"
        />
      </div>
      <p class="setting-meta">{{ mode === 'project' ? t('coordinator.settings.capsProjectHint') : t('coordinator.settings.capsHint') }}</p>
      <v-alert v-if="localError || error" type="error" variant="tonal" density="compact" class="mb-2">{{ localError || error }}</v-alert>
      <div v-if="editable" class="d-flex align-center ga-3">
        <v-btn color="primary" :loading="busy" data-testid="coordinator-save" @click="save">{{ t('coordinator.settings.save') }}</v-btn>
        <span v-if="saved" class="text-caption text-success d-flex align-center ga-1"><v-icon icon="mdi-check" size="14" aria-hidden="true" />{{ t('ai.saved') }}</span>
      </div>
    </div>
  </v-card>
</template>

<style scoped>
.co-caps { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 260px)); gap: 12px; }
</style>
