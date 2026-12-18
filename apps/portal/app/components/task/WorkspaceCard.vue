<script setup lang="ts">
import { computed, useI18n } from '#imports'
import type { TaskWithContext, WorkspaceKind } from '@yoda/shared'

/**
 * The task page's workspace card: open the requirements or the design workspace this task is worked in (or the one its
 * AI draft seeds), or turn one on for an item started before it existed (1.90.3 requirements, 1.94.3 design). The
 * page decides `kind` (the task's own, its draft's, or the one it may turn on) and calls core.
 */
const props = defineProps<{ task: Pick<TaskWithContext, 'type' | 'workspace' | 'draftWorkspace'>; kind: WorkspaceKind; busy?: boolean; error?: string }>()
const emit = defineEmits<{ open: []; enable: [] }>()
const { t } = useI18n()

const opens = computed(() => !!(props.task.workspace || props.task.draftWorkspace))
const hint = computed(() => {
  const tk = props.task
  if (props.kind === 'design') {
    if (!opens.value) return t('workspace.design.taskCard.enableHint')
    if (tk.draftWorkspace) return t('workspace.design.taskCard.draftHint')
    return t(tk.type === 'review' || tk.type === 'approval' ? 'workspace.design.taskCard.reviewHint' : 'workspace.design.taskCard.hint')
  }
  return t(tk.workspace ? 'workspace.taskCard.hint' : tk.draftWorkspace ? 'workspace.taskCard.draftHint' : 'workspace.taskCard.enableHint')
})
const design = computed(() => props.kind === 'design')
</script>

<template>
  <v-card class="mb-4 task-workspace" data-testid="task-workspace" :data-kind="kind">
    <div class="card-body d-flex align-center ga-3 flex-wrap">
      <v-icon :icon="design ? 'mdi-vector-polyline' : 'mdi-sitemap-outline'" color="primary" aria-hidden="true" />
      <div style="flex: 1 1 220px; min-width: 0">
        <div class="text-subtitle-2">{{ t(design ? 'workspace.design.taskCard.title' : 'workspace.taskCard.title') }}</div>
        <div class="text-body-2 text-medium-emphasis">{{ hint }}</div>
      </div>
      <v-btn v-if="opens" color="primary" variant="flat" :loading="busy" append-icon="mdi-arrow-right" data-testid="open-workspace" @click="emit('open')">{{ t(design ? 'workspace.design.taskCard.open' : 'workspace.taskCard.open') }}</v-btn>
      <v-btn v-else color="primary" variant="tonal" :loading="busy" prepend-icon="mdi-toggle-switch-outline" data-testid="enable-workspace" @click="emit('enable')">{{ t(design ? 'workspace.design.taskCard.enable' : 'workspace.taskCard.enable') }}</v-btn>
    </div>
    <v-alert v-if="error" type="warning" variant="tonal" density="compact" class="mx-4 mb-4">{{ error }}</v-alert>
  </v-card>
</template>
