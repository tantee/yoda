<script setup lang="ts">
import type { TaskExecutor, TaskResult } from '@yoda/shared'

/**
 * A finished task's result, read-only (1.102.0, shared by the task page's own result and the step review): the text
 * (an AI draft with its confidence note to staff), and the runner's own checks on a code change.
 */
defineProps<{ result: TaskResult; taskId: string; executor: TaskExecutor; staff?: boolean }>()
const { t } = useI18n()
</script>

<template>
  <div class="result-body">
    <AiDraft v-if="staff && executor === 'ai' && result.text" :confidence="result.confidence" :missing="result.missing">
      <MarkdownView :source="result.text" :diagrams="!!result.workspace" :screens="result.workspace?.screens" :task-id="taskId" :links="!result.workspace" data-testid="result-text" />
    </AiDraft>
    <MarkdownView v-else-if="result.text" :source="result.text" :diagrams="!!result.workspace" :screens="result.workspace?.screens" :task-id="taskId" :links="!result.workspace" data-testid="result-text" />
    <p v-else class="text-body-2 text-medium-emphasis mb-0" data-testid="result-empty">{{ t('task.noPreviousText') }}</p>
    <TestsResult v-if="staff && result.tests" :tests="result.tests" class="mt-2" />
  </div>
</template>
