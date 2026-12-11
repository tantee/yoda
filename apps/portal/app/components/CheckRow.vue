<script setup lang="ts">
/**
 * One row of a checkbox list: the box at the left and its label (title, badges, a hint line) right beside it,
 * left-aligned. Its hint line goes in the `description` slot, which the box's aria-describedby points at. The whole row is the label, so a click anywhere on it ticks the box. The box keeps its own width:
 * Vuetify's selection control grows (`flex: 1 0`) and would otherwise push the text to the far right.
 */
import { useId, useSlots } from 'vue'

defineProps<{ modelValue: boolean; disabled?: boolean; ariaLabel?: string }>()
const emit = defineEmits<{ 'update:modelValue': [boolean] }>()
const slots = useSlots()
// The hint line (the `description` slot) describes the box for screen readers, by a per-row id.
const descriptionId = `check-row-desc-${useId()}`
</script>

<template>
  <label class="check-row" :class="{ 'check-row--disabled': disabled }">
    <v-checkbox-btn
      class="check-row__box"
      :model-value="modelValue"
      :disabled="disabled"
      :aria-label="ariaLabel"
      :aria-describedby="slots.description ? descriptionId : undefined"
      color="primary"
      density="compact"
      @update:model-value="(v: boolean | null) => emit('update:modelValue', !!v)"
    />
    <span class="check-row__body">
      <slot />
      <span v-if="slots.description" :id="descriptionId" class="check-row__desc text-caption text-medium-emphasis"><slot name="description" /></span>
    </span>
  </label>
</template>

<style scoped>
.check-row { display: flex; align-items: flex-start; gap: 4px; padding: 2px 8px 2px 0; border-radius: 6px; cursor: pointer; text-align: start; }
.check-row:hover:not(.check-row--disabled) { background: rgba(var(--v-theme-primary), .04); }
.check-row--disabled { cursor: default; }
.check-row__box { flex: 0 0 auto; }
.check-row__desc { display: block; }
.check-row__body { display: block; flex: 1 1 auto; min-width: 0; padding-top: 6px; overflow-wrap: anywhere; }
</style>
