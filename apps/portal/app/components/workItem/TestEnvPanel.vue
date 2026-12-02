<script setup lang="ts">
import type { WorkItemTestEnvironment } from '@yoda/shared'

/**
 * The work item's test environment (staff): the project's test URL to open, whether the item's merged change is
 * deployed there (from the GitLab environments / GitHub deployments Yoda tracks), the pipeline, and the defects
 * found while testing it. Hidden when the project has no test environment and the item never reached the gate.
 */
const props = defineProps<{ workItemId: string; compact?: boolean }>()

const { t, locale } = useI18n()
const api = useApi()
const env = ref<WorkItemTestEnvironment | null>(null)
const error = ref('')

let seq = 0
async function load() {
  const mine = ++seq
  try {
    const r = await api<WorkItemTestEnvironment>(`/work-items/${props.workItemId}/test-environment`)
    if (mine !== seq) return
    env.value = r
    error.value = ''
  } catch (e) {
    if (mine === seq) error.value = t(errorKey(e))
  }
}

const shown = computed(() => !!env.value && (!!env.value.url || !!env.value.state || env.value.defects.length > 0))
const tracked = computed(() => env.value?.details.filter((d) => d.environment) ?? [])
const blocking = computed(() => env.value?.defects.filter((d) => d.blocking).length ?? 0)
const short = (sha: string | null) => (sha ? sha.slice(0, 8) : '')
const when = (iso: string | null) => (iso ? formatDateTime(iso, locale.value) : '')

defineExpose({ reload: load })
onMounted(load)
</script>

<template>
  <v-card v-if="shown || error" class="mb-4" data-testid="test-env-panel">
    <div class="te-head">
      <h2 class="text-subtitle-2 d-flex align-center ga-2"><v-icon icon="mdi-flask-outline" size="18" aria-hidden="true" />{{ t('testEnv.title') }}</h2>
      <StatusChip v-if="env?.state" kind="testEnv" :value="env.state" size="x-small" data-testid="test-env-state" />
    </div>
    <div class="te-body">
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="test-env-error">{{ error }}</v-alert>
      <template v-if="env">
        <template v-if="env.url">
          <v-btn
            :href="env.url"
            target="_blank"
            rel="noopener noreferrer"
            color="primary"
            variant="tonal"
            prepend-icon="mdi-open-in-new"
            block
            class="mb-2"
            data-testid="test-env-open"
          >{{ t('testEnv.open') }}</v-btn>
          <div class="text-caption text-medium-emphasis te-url" data-testid="test-env-url">{{ env.url }}</div>
          <p v-if="env.state" class="text-body-2 mt-2 mb-0" data-testid="test-env-explain">{{ t(`testEnv.explain.${env.state}`) }}</p>
          <p v-else class="text-body-2 text-medium-emphasis mt-2 mb-0">{{ t('testEnv.notYet') }}</p>
        </template>
        <p v-else class="text-body-2 text-medium-emphasis mb-0" data-testid="test-env-none">{{ t('testEnv.noEnvironment') }}</p>

        <template v-if="tracked.length && !compact">
          <h3 class="te-label mt-3">{{ t('testEnv.deployed') }}</h3>
          <div v-for="d in tracked" :key="`${d.repo}!${d.mrIid}`" class="te-row" data-testid="test-env-deployment">
            <span class="te-repo">{{ d.repo }}</span>
            <span class="text-caption text-medium-emphasis tabular-nums">
              <code>{{ short(d.deployedSha) }}</code> · {{ when(d.deployedAt) }}
              <v-icon v-if="d.contained === true" icon="mdi-check" size="14" color="success" :aria-label="t('testEnv.contains')" />
              <v-icon v-else-if="d.contained === false" icon="mdi-clock-outline" size="14" :aria-label="t('testEnv.notContains')" />
            </span>
          </div>
        </template>
        <div v-if="env.pipeline !== 'none' && !compact" class="te-row mt-2">
          <span class="text-body-2">{{ t('testEnv.pipeline') }}</span>
          <StatusChip kind="pipeline" :value="env.pipeline" size="x-small" data-testid="test-env-pipeline" />
        </div>

        <template v-if="env.defects.length">
          <h3 class="te-label mt-3">{{ t('testEnv.defects') }}</h3>
          <v-alert v-if="blocking" type="warning" variant="tonal" density="compact" class="mb-2" data-testid="test-env-blocking">{{ t('testEnv.blocking', { n: blocking }) }}</v-alert>
          <div v-for="d in env.defects" :key="d.workItemId" class="te-row" data-testid="test-env-defect">
            <NuxtLink :to="`/work-items/${d.workItemId}`" class="te-repo">{{ d.title }}</NuxtLink>
            <span class="d-inline-flex align-center ga-1">
              <StatusChip kind="severity" :value="d.severity" size="x-small" />
              <v-icon v-if="d.blocking" icon="mdi-octagon-outline" size="14" color="error" :aria-label="t('testEnv.blocksRelease')" />
              <span v-if="d.state !== 'active'" class="text-caption text-medium-emphasis">{{ t(`testEnv.defectState.${d.state}`) }}</span>
            </span>
          </div>
        </template>
      </template>
    </div>
  </v-card>
</template>

<style scoped>
.te-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 48px; padding: 8px 16px;
  border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
}
.te-head h2 { margin: 0; font-weight: 600; }
.te-body { padding: 16px; min-width: 0; }
.te-label { font-size: .75rem; font-weight: 500; margin: 0 0 4px; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.te-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 4px 8px; padding: 4px 0; }
.te-repo { font-size: .875rem; min-width: 0; overflow-wrap: anywhere; }
.te-url { overflow-wrap: anywhere; }
</style>
