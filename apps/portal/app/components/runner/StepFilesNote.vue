<script setup lang="ts">
import type { StepFilesState } from '@yoda/shared'
import { agentErrorText } from '~/utils/agentTasks'

/**
 * A runner-backed step's files (runner-step-files §2, §4): how many real files go to the runner's `in/`, and, when no
 * runner of the project can take them (all older than `upgradeTo`), the warning with the choice to run text only.
 * `endpoint` is the step's text-only action (`/tasks/:id/text-only` or `/agent-tasks/:id/text-only`).
 */
const props = defineProps<{ state: StepFilesState; endpoint: string; canChoose: boolean }>()
const emit = defineEmits<{ changed: [] }>()
const { t, te } = useI18n()
const api = useApi()
const busy = ref(false)
const error = ref('')

async function setTextOnly(textOnly: boolean) {
  busy.value = true
  error.value = ''
  try {
    await api(props.endpoint, { method: 'POST', body: { textOnly } })
    emit('changed')
  } catch (e) {
    error.value = agentErrorText(e, t, te)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="step-files" data-testid="step-files">
    <p v-if="!state.textOnly" class="text-caption text-medium-emphasis mb-1 d-flex align-center ga-1" data-testid="step-files-count">
      <v-icon icon="mdi-paperclip" size="14" aria-hidden="true" />
      {{ t('stepFiles.count', { n: state.count }) }}
    </p>
    <v-alert
      v-if="state.upgradeTo && !state.textOnly"
      type="warning"
      variant="tonal"
      density="compact"
      class="mb-2"
      data-testid="step-files-upgrade"
    >
      <div class="font-weight-medium">{{ t('stepFiles.upgrade', { version: state.upgradeTo }) }}</div>
      <div class="text-body-2">{{ t('stepFiles.upgradeHelp', { n: state.count }) }}</div>
      <v-btn
        v-if="canChoose"
        class="mt-2"
        size="small"
        variant="outlined"
        color="warning"
        :loading="busy"
        data-testid="step-files-text-only"
        @click="setTextOnly(true)"
      >{{ t('stepFiles.runTextOnly') }}</v-btn>
    </v-alert>
    <div v-if="state.textOnly" class="text-caption text-medium-emphasis mb-1 d-flex flex-wrap align-center ga-1" data-testid="step-files-text-only-note">
      <v-icon icon="mdi-file-hidden" size="14" aria-hidden="true" />
      <span>{{ t('stepFiles.textOnlyNote', { n: state.count }) }}</span>
      <v-btn v-if="canChoose" size="x-small" variant="text" color="primary" :loading="busy" data-testid="step-files-with-files" @click="setTextOnly(false)">{{ t('stepFiles.withFiles') }}</v-btn>
    </div>
    <p v-if="error" class="text-caption text-error mb-1" role="alert">{{ error }}</p>
  </div>
</template>
