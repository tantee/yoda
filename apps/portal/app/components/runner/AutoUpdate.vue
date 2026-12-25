<script setup lang="ts">
import type { Runner } from '@yoda/shared'
import { autoUpdateProblem } from '~/utils/runners'

/** An infra runner's automatic updates, as it last reported them (1.124.0): on, off or not set up, and the last check. */
const props = defineProps<{ runner: Runner; coreVersion: string; relative: (iso: string) => string }>()
const { t } = useI18n()
const state = computed(() => props.runner.updateState)
const problem = computed(() => autoUpdateProblem(state.value, props.coreVersion, new Date()))
const trouble = computed(() => !!problem.value || ['busy', 'check_failed', 'refused', 'failed', 'rolled_back', 'broken'].includes(state.value?.result ?? ''))
</script>

<template>
  <span class="text-caption" :class="trouble ? 'text-warning' : 'text-medium-emphasis'" data-testid="runner-auto-update">
    {{ t(`runners.autoUpdate.${state?.auto ?? 'unknown'}`) }}<template v-if="state && state.auto !== 'none' && state.checkedAt"> · {{ t('runners.autoUpdate.checked', { when: relative(state.checkedAt) }) }}</template><template v-if="state?.result && state.auto !== 'none'"> · {{ t(`runners.autoUpdate.result.${state.result}`) }}</template><template v-if="problem && state?.auto !== 'stopped'"> · {{ t(`runners.autoUpdate.problem.${problem}`, { latest: state?.latest ?? '', core: coreVersion }) }}</template>
  </span>
</template>
