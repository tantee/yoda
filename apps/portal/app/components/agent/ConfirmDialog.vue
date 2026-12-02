<script setup lang="ts">
import type { AgentTask } from '@yoda/shared'

/**
 * "แก้ไข" on a task the secretary proposed (D12): reword the goal and narrow what it may do (fewer repositories, no
 * commands, no web) before starting it. Never widens: the server refuses anything outside the proposal.
 */
const props = defineProps<{ modelValue: boolean; task: AgentTask }>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean]; confirm: [body: Record<string, unknown>] }>()
const { t } = useI18n()
const goal = ref('')
const repoIds = ref<string[]>([])
const exec = ref(true)
const web = ref(true)

watch(() => props.modelValue, (open) => {
  if (!open) return
  goal.value = props.task.goal
  repoIds.value = props.task.repos.map(r => r.id)
  exec.value = props.task.exec
  web.value = props.task.web
}, { immediate: true })

const goalOk = computed(() => goal.value.trim().length >= 3)

function submit() {
  if (!goalOk.value) return
  const body: Record<string, unknown> = {}
  if (goal.value.trim() !== props.task.goal) body.goal = goal.value.trim()
  if (repoIds.value.length !== props.task.repos.length) body.repoIds = repoIds.value
  if (props.task.exec && !exec.value) body.exec = false
  if (props.task.web && !web.value) body.web = false
  emit('confirm', body)
}
</script>

<template>
  <AppDialog
    :model-value="modelValue"
    size="form"
    :title="t('agentTasks.confirm.title')"
    data-testid="agent-confirm-dialog"
    @update:model-value="v => emit('update:modelValue', v)"
  >
    <v-textarea v-model="goal" :label="t('agentTasks.dialog.goal')" rows="4" auto-grow maxlength="4000" class="mb-3" :error-messages="goalOk ? [] : [t('agentTasks.dialog.goalMissing')]" />
    <v-select
      v-if="task.repos.length"
      v-model="repoIds"
      :items="task.repos"
      item-title="path"
      item-value="id"
      multiple
      chips
      closable-chips
      :label="t('agentTasks.dialog.repos')"
      class="mb-3"
    />
    <v-checkbox v-if="task.exec" v-model="exec" :label="t('agentTasks.dialog.exec')" hide-details class="mb-2" />
    <v-checkbox v-if="task.web" v-model="web" :label="t('agentTasks.dialog.web')" hide-details class="mb-2" />
    <p class="text-caption text-medium-emphasis mb-0">{{ t('agentTasks.confirm.narrowOnly') }}</p>
    <template #actions>
      <v-btn variant="text" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :disabled="!goalOk" data-testid="agent-confirm-submit" @click="submit">{{ t('agentTasks.card.confirm') }}</v-btn>
    </template>
  </AppDialog>
</template>
