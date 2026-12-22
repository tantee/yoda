<script setup lang="ts">
import { computed, useI18n } from '#imports'
import type { WorkspaceReadOnly } from '@yoda/shared'

/**
 * 1.116.2: why the workspace cannot be changed, above its pictures. Core says why (`readOnly`): a finished or cancelled
 * work item, an archived project, or a viewer who is not one of its editors. The story map, the diagram canvas and the
 * mock screen editor are read only then (no drag, no edit controls); core refuses changes there as well. An older
 * version looked at has its own note (`ws-old-version`).
 */
const props = defineProps<{ canEdit: boolean; readOnly?: WorkspaceReadOnly | null }>()
const { t } = useI18n()
const reason = computed<WorkspaceReadOnly | null>(() => (props.canEdit ? null : (props.readOnly ?? 'not_editor')))
const icon = computed(() => (reason.value === 'item_done' ? 'mdi-check-circle-outline' : 'mdi-lock-outline'))
</script>

<template>
  <v-alert v-if="reason" type="info" variant="tonal" density="compact" :icon="icon" data-testid="ws-read-only" :data-reason="reason">{{ t(`workspace.readOnly.${reason}`) }}</v-alert>
</template>
