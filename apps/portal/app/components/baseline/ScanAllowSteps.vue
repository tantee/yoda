<script setup lang="ts">
import BaselineCommandLine from './CommandLine.vue'
import { SCAN_ALLOW } from '~/utils/agent-baseline'

/** What the runner's owner does on that machine to allow setup scans: one command, or the other ways. */
const { t } = useI18n()
</script>

<template>
  <div data-testid="baseline-scan-allow">
    <p class="mb-1">{{ t('baseline.import.allow.run') }}</p>
    <BaselineCommandLine :value="SCAN_ALLOW.command" testid="baseline-scan-allow-cmd" />
    <details class="mt-2">
      <summary class="scan-allow__more">{{ t('baseline.import.allow.other') }}</summary>
      <p class="mt-2 mb-1">{{ t('baseline.import.allow.menu') }}</p>
      <BaselineCommandLine :value="SCAN_ALLOW.menu" testid="baseline-scan-allow-menu" />
      <p class="mt-2 mb-1">{{ t('baseline.import.allow.config', { since: SCAN_ALLOW.since, file: SCAN_ALLOW.configFile }) }}</p>
      <BaselineCommandLine :value="SCAN_ALLOW.setting" testid="baseline-scan-allow-setting" />
      <p class="mt-2 mb-1">{{ t('baseline.import.allow.restart') }}</p>
      <BaselineCommandLine :value="SCAN_ALLOW.restart" testid="baseline-scan-allow-restart" />
    </details>
    <p class="text-caption mt-2 mb-0">{{ t('baseline.import.allow.sent') }}</p>
  </div>
</template>

<style scoped>
.scan-allow__more { cursor: pointer; }
</style>
