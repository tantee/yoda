<script setup lang="ts">
import type { SettingsTestResult } from '@yoda/shared'
import { useI18n } from '#imports'
import { computed } from 'vue'
import { checkDetails, checkHintKey, checkLabelKey, checkMessage, checkModelNote, checkPlatformError } from '~/utils/settings'

/**
 * The result of a test button (proposal §5.2, 8.5): pass or fail, then each check with its time and, on failure,
 * what the short code means. A webhook check also shows the platform's own error and a hint for the likely cause.
 * A check that passed with a warning (the AI model list could not be fetched) shows
 * its code too. Core returns codes only, never a server's own text.
 */
const props = defineProps<{
  result: SettingsTestResult
  draft?: boolean
  /** Names for check ids that are not fixed (the AI test's provider ids). */
  names?: Record<string, string>
}>()
const { t } = useI18n()
const message = (c: SettingsTestResult['checks'][number]) => checkMessage(c, (k, named) => t(k, named ?? {}))
const warned = computed(() => props.result.ok && props.result.checks.some((c) => c.warning))
const icon = (c: SettingsTestResult['checks'][number]) => (!c.ok ? 'mdi-close' : c.warning ? 'mdi-alert-outline' : 'mdi-check')
const secs = (ms: number) => (ms / 1000).toFixed(1)
const label = (id: string) => props.names?.[id] ?? t(checkLabelKey(id))
</script>

<template>
  <v-alert
    :type="!result.ok ? 'error' : warned ? 'warning' : 'success'"
    variant="tonal"
    density="compact"
    class="test-result"
    role="status"
    :data-ok="result.ok"
    data-testid="test-result"
  >
    <div class="font-weight-medium">{{ !result.ok ? t('settings.test.failed') : warned ? t('settings.test.passedWarnings') : t('settings.test.passed') }}</div>
    <ul class="test-result__checks text-body-2">
      <li v-for="c in result.checks" :key="c.id" :data-check="c.id" :data-ok="c.ok" :data-warning="c.warning ? true : undefined" data-testid="test-check">
        <v-icon :icon="icon(c)" size="16" aria-hidden="true" />
        <span>
          <span class="font-weight-medium">{{ label(c.id) }}</span>
          <span class="text-medium-emphasis"> · {{ t('settings.test.seconds', { s: secs(c.ms) }) }}</span>
          <span v-if="!c.ok || c.warning"> · <span data-testid="test-code">{{ message(c) }}</span></span>
          <span v-for="d in checkDetails(c)" :key="d" class="setting-code ml-1">{{ d }}</span>
          <span v-if="checkPlatformError(c)" class="test-result__error" data-testid="test-platform-error">{{ t('settings.test.platformError', { message: checkPlatformError(c) }) }}</span>
          <span v-if="checkModelNote(c)" class="test-result__hint" data-testid="test-model-note">
            <v-icon icon="mdi-information-outline" size="14" aria-hidden="true" />{{ t(checkModelNote(c)!.key, checkModelNote(c)!.named) }}
          </span>
          <span v-if="checkHintKey(c)" class="test-result__hint" :data-hint="c.detail?.hint" data-testid="test-hint">
            <v-icon icon="mdi-lightbulb-on-outline" size="14" aria-hidden="true" />{{ t(checkHintKey(c)!) }}
          </span>
        </span>
      </li>
    </ul>
    <div v-if="draft" class="text-caption text-medium-emphasis mt-1">{{ t('settings.test.draftNote') }}</div>
  </v-alert>
</template>

<style scoped>
.test-result__checks { list-style: none; margin: 4px 0 0; padding: 0; display: grid; gap: 2px; }
.test-result__checks li { display: flex; align-items: flex-start; gap: 6px; overflow-wrap: anywhere; }
.test-result__checks .v-icon { margin-top: 2px; flex: none; }
.test-result__error { display: block; margin-top: 2px; font-family: 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .75rem; }
.test-result__hint { display: flex; gap: 4px; margin-top: 2px; }
</style>
