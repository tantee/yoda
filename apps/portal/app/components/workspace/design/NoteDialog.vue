<script setup lang="ts">
import { computed, ref, useI18n, watch } from '#imports'

/**
 * A short note on one element (1.94.0): a DEV reviewer's pin on a design element, or why a requirement goes back to the
 * BA (the send-back, which moves the work item back to the requirements step).
 */
const props = defineProps<{ modelValue: boolean; mode: 'pin' | 'sendback'; elementId: string; elementTitle: string; to?: string | null; busy: boolean; error: string }>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; submit: [text: string] }>()
const { t } = useI18n()
const text = ref('')
watch(
  () => props.modelValue,
  (open) => {
    if (open) text.value = ''
  },
)
const min = computed(() => (props.mode === 'sendback' ? 3 : 1))
const title = computed(() => (props.mode === 'pin' ? t('workspace.design.pin.title', { id: props.elementId }) : t('workspace.design.sendBack.title', { id: props.elementId })))
</script>

<template>
  <AppDialog :model-value="modelValue" :title="title" :busy="busy" :dirty="!!text.trim()" :data-testid="`wd-${mode}-dialog`" @update:model-value="(v: boolean) => emit('update:modelValue', v)">
    <p class="text-body-2 mb-1"><span class="wd-mono">{{ elementId }}</span> {{ elementTitle }}</p>
    <p v-if="mode === 'sendback'" class="text-body-2 text-medium-emphasis mb-3">{{ t('workspace.design.sendBack.hint', { to: to ?? '' }) }}</p>
    <v-textarea v-model="text" :label="t(mode === 'pin' ? 'workspace.design.pin.text' : 'workspace.design.sendBack.reason')" rows="3" auto-grow counter="1000" maxlength="1000" autofocus data-testid="wd-note-text" />
    <v-alert v-if="error" type="warning" variant="tonal" density="compact" class="mt-2">{{ error }}</v-alert>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn
        :color="mode === 'sendback' ? 'warning' : 'primary'"
        variant="flat"
        :loading="busy"
        :disabled="text.trim().length < min"
        :prepend-icon="mode === 'sendback' ? 'mdi-undo-variant' : 'mdi-pin-outline'"
        data-testid="wd-note-submit"
        @click="emit('submit', text.trim())"
        >{{ t(mode === 'pin' ? 'workspace.design.pin.save' : 'workspace.design.sendBack.save') }}</v-btn
      >
    </template>
  </AppDialog>
</template>

<style scoped>
.wd-mono { font-family: ui-monospace, monospace; }
</style>
