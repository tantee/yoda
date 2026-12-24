<script setup lang="ts">
import { useI18n } from '#imports'

/**
 * Names the required fields that keep a form's main button disabled ("ยังขาด: ไซต์, ที่อยู่"). Every form uses this one
 * (Add server and the infrastructure dialogs, 1.121.2): in a dialog it goes in the `start` slot, left of the buttons.
 * The button is disabled by the same list and points here with `aria-describedby`.
 */
defineProps<{ id: string; items: string[] }>()
const { t } = useI18n()
</script>

<template>
  <p v-if="items.length" :id="id" class="missing-fields" :data-testid="id">{{ t('common.missing', { items: items.join(', ') }) }}</p>
</template>

<style scoped>
.missing-fields { flex: 1 1 240px; margin: 0; font-size: .8125rem; line-height: 1.5; color: rgb(var(--v-theme-warning)); overflow-wrap: anywhere; }
</style>
