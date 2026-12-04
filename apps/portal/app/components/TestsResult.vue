<script setup lang="ts">
import type { RunTests } from '@yoda/shared'

/** The runner's own checks on a code change (D12) and the evidence it attached (D13). */
defineProps<{ tests: RunTests }>()
const { t } = useI18n()
const color = (s: RunTests['status']) => (s === 'passing' ? 'success' : s === 'failing' ? 'error' : undefined)
</script>

<template>
  <div class="tests-result" data-testid="tests-result">
    <div class="d-flex align-center flex-wrap ga-2 mb-1">
      <span class="text-body-2 font-weight-medium">{{ t('tests.title') }}</span>
      <v-chip size="x-small" :color="color(tests.status)" variant="tonal" data-testid="tests-status">{{ t(`tests.${tests.status}`) }}</v-chip>
      <span class="text-caption text-medium-emphasis">{{ t(`tests.profile.${tests.profile}`) }}</span>
      <span v-if="tests.retries" class="text-caption text-medium-emphasis">· {{ t('tests.retries', { n: tests.retries }) }}</span>
    </div>
    <details v-for="c in tests.checks" :key="c.name" class="tests-result__check">
      <summary>
        <v-icon :icon="c.ok ? 'mdi-check-circle' : 'mdi-close-circle'" :color="c.ok ? 'success' : 'error'" size="14" aria-hidden="true" />
        <span class="font-weight-medium">{{ c.name }}</span> <code>{{ c.command }}</code>
      </summary>
      <pre v-if="c.output" class="tests-result__output" :aria-label="t('tests.output')">{{ c.output }}</pre>
    </details>
    <div v-if="tests.evidence.length" class="text-caption mt-1" data-testid="tests-evidence">
      {{ t('tests.evidence') }}: {{ tests.evidence.join(', ') }} <span class="text-medium-emphasis">({{ t('tests.evidenceHint') }})</span>
    </div>
  </div>
</template>

<style scoped>
.tests-result__check summary { cursor: pointer; display: flex; align-items: center; gap: 6px; font-size: .8125rem; flex-wrap: wrap; }
.tests-result__check code { font-size: .75rem; overflow-wrap: anywhere; }
.tests-result__output { max-height: 240px; overflow: auto; font-size: .75rem; padding: 8px; margin: 4px 0 8px; border-radius: 4px; background: rgb(var(--v-theme-neutral-soft)); white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
