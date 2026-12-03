<script setup lang="ts">
import type { WorkflowMovePlan, WorkflowMoveResult } from '@yoda/shared'

/**
 * "ย้ายงานที่ค้างอยู่ไปรุ่นใหม่" (D8, §6.5): open items on older versions, each safe to move or with why not. Items
 * stay where they are unless a PM or admin moves them; unsafe ones cannot be picked.
 */
const props = defineProps<{ modelValue: boolean; workflowKey: string }>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; moved: [WorkflowMoveResult] }>()
const { t } = useI18n()
const api = useApi()

const plan = ref<WorkflowMovePlan | null>(null)
const picked = ref<string[]>([])
const busy = ref(false)
const error = ref('')
const result = ref<WorkflowMoveResult | null>(null)

watch(() => props.modelValue, async (open) => {
  if (!open) return
  plan.value = null
  picked.value = []
  error.value = ''
  result.value = null
  try {
    plan.value = await api<WorkflowMovePlan>(`/workflows/${props.workflowKey}/move`)
    picked.value = plan.value.items.filter(i => !i.unsafe).map(i => i.workItemId)
  } catch (e) {
    error.value = t(errorKey(e))
  }
})

async function move() {
  busy.value = true
  error.value = ''
  try {
    result.value = await api<WorkflowMoveResult>(`/workflows/${props.workflowKey}/move`, { method: 'POST', body: { workItemIds: picked.value } })
    emit('moved', result.value)
    plan.value = await api<WorkflowMovePlan>(`/workflows/${props.workflowKey}/move`)
    picked.value = []
  } catch (e) {
    error.value = workflowErrorText(e, t)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog
    :model-value="modelValue"
    :title="t('workflowEditor.move.title')"
    size="editor"
    :busy="busy"
    data-testid="workflow-move-dialog"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <p class="text-body-2 mb-3">{{ t('workflowEditor.move.hint', { v: plan?.toVersion ?? '' }) }}</p>
    <v-alert v-if="result" type="success" variant="tonal" density="compact" class="mb-3">{{ t('workflowEditor.move.done', { n: result.moved.length }) }}</v-alert>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3">{{ error }}</v-alert>
    <SkeletonList v-if="!plan && !error" :rows="3" quiet />
    <EmptyState v-else-if="plan && !plan.items.length" data-testid="workflow-move-empty" icon="mdi-check-circle-outline" :title="t('workflowEditor.move.none')" />
    <v-list v-else-if="plan" density="compact" class="py-0">
      <v-list-item v-for="i in plan.items" :key="i.workItemId" :data-testid="`move-${i.workItemId}`">
        <template #prepend>
          <v-checkbox-btn v-model="picked" :value="i.workItemId" :disabled="!!i.unsafe" :aria-label="i.title" />
        </template>
        <v-list-item-title class="text-wrap"><NuxtLink :to="`/work-items/${i.workItemId}`">{{ i.title }}</NuxtLink></v-list-item-title>
        <v-list-item-subtitle class="text-wrap">
          {{ i.projectName }} · {{ t('workflowEditor.version', { n: i.version }) }}<template v-if="i.stepKey"> · {{ i.stepKey }}</template>
          <span v-if="i.unsafe" class="d-block text-warning">{{ t(`workflowEditor.move.unsafe.${i.unsafe}`, { at: i.unsafeAt ?? '' }) }}</span>
        </v-list-item-subtitle>
      </v-list-item>
    </v-list>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.close') }}</v-btn>
      <v-btn color="primary" variant="flat" :disabled="!picked.length" :loading="busy" data-testid="workflow-move-confirm" @click="move">
        {{ t('workflowEditor.move.action', { n: picked.length }) }}
      </v-btn>
    </template>
  </AppDialog>
</template>
