<script setup lang="ts">
import type { RunSessionRun } from '@yoda/shared'

/**
 * "การทำงานของ agent": the runs of a workflow task or an agent task, newest first, and the chosen run's session
 * (live while it runs). Staff who see the task only (core enforces).
 */
const props = defineProps<{ modelValue: boolean; source: { kind: 'task' | 'agentTask'; id: string } | null; subtitle?: string | null }>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>()
const { t } = useI18n()
const api = useApi()
const { dateTime } = useDateFormat()

const runs = ref<RunSessionRun[]>([])
const runId = ref<string | null>(null)
const loading = ref(false)
const failed = ref(false)

async function load() {
  const src = props.source
  if (!src) return
  loading.value = true
  failed.value = false
  try {
    runs.value = await api<RunSessionRun[]>(src.kind === 'task' ? `/tasks/${src.id}/runs` : `/agent-tasks/${src.id}/runs`)
    if (!runs.value.some((r) => r.id === runId.value)) runId.value = runs.value[0]?.id ?? null
  } catch {
    failed.value = true
  } finally {
    loading.value = false
  }
}
watch(() => [props.modelValue, props.source?.id] as const, ([open]) => {
  if (open) void load()
  else runId.value = null
}, { immediate: true })

/** Keeps the picker's state chip current as the timeline reads the run. */
function onRun(r: RunSessionRun) {
  runs.value = runs.value.map((x) => (x.id === r.id ? r : x))
}
const runLabel = (r: RunSessionRun) => t('runners.session.runLabel', { time: dateTime(r.startedAt), name: r.runnerName })
</script>

<template>
  <AppDialog
    :model-value="modelValue"
    size="editor"
    :title="t('runners.session.title')"
    data-testid="session-dialog"
    @update:model-value="v => emit('update:modelValue', v)"
  >
    <p v-if="subtitle" class="text-body-2 text-medium-emphasis mb-2">{{ subtitle }}</p>
    <v-skeleton-loader v-if="loading && !runs.length" type="list-item@2" />
    <v-alert v-else-if="failed" type="error" variant="tonal" density="compact">
      {{ t('runners.session.loadFailed') }}
      <template #append><v-btn size="small" variant="text" @click="load">{{ t('runners.session.retry') }}</v-btn></template>
    </v-alert>
    <p v-else-if="!runs.length" class="text-body-2 text-medium-emphasis" data-testid="session-no-runs">{{ t('runners.session.noRuns') }}</p>
    <template v-else>
      <v-chip-group v-if="runs.length > 1" v-model="runId" mandatory selected-class="text-primary" class="mb-2" :aria-label="t('runners.session.runs')" data-testid="session-runs">
        <v-chip v-for="r in runs" :key="r.id" :value="r.id" size="small" variant="outlined" filter>
          <StatusChip kind="run" :value="r.state" size="x-small" class="mr-1" />
          {{ runLabel(r) }}
        </v-chip>
      </v-chip-group>
      <p v-else class="text-caption text-medium-emphasis mb-2">
        <StatusChip kind="run" :value="runs[0]!.state" size="x-small" class="mr-1" />
        {{ runLabel(runs[0]!) }}
      </p>
      <RunnerSessionTimeline v-if="runId" :key="runId" :run-id="runId" @run="onRun" />
    </template>
    <template #actions>
      <v-btn variant="text" @click="emit('update:modelValue', false)">{{ t('common.close') }}</v-btn>
    </template>
  </AppDialog>
</template>
