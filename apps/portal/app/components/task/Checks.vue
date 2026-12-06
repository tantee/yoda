<script setup lang="ts">
import { useI18n } from '#imports'
import type { CheckItem } from '~/utils/taskView'

/**
 * เกณฑ์ตรวจรับ (task views §3.4): the view's own checks ("ตรวจจากแบบฟอร์ม") and the template's items, ticked by hand.
 * Unmet items warn on submit; they never block it (D7).
 */
defineProps<{ items: CheckItem[]; editable?: boolean; requester?: boolean }>()
const emit = defineEmits<{ toggle: [index: number] }>()
const { t } = useI18n()
</script>

<template>
  <v-card class="mb-4" data-testid="task-checks">
    <div class="card-head">
      <h2 class="d-flex align-center ga-2"><v-icon icon="mdi-clipboard-check-outline" size="20" aria-hidden="true" />{{ requester ? t('taskView.checks.requesterTitle') : t('taskView.checks.title') }}</h2>
      <span class="count-pill">{{ items.filter(i => i.done).length }}/{{ items.length }}</span>
    </div>
    <ul class="tc">
      <li v-for="c in items" :key="c.key" :class="{ 'tc--done': c.done }" data-testid="task-check">
        <v-checkbox-btn
          v-if="!c.auto && editable"
          :model-value="c.done"
          density="compact"
          color="success"
          :aria-label="c.label"
          data-testid="task-check-tick"
          @update:model-value="emit('toggle', c.index!)"
        />
        <v-icon v-else :icon="c.done ? 'mdi-checkbox-marked-circle' : 'mdi-checkbox-blank-circle-outline'" :color="c.done ? 'success' : undefined" size="20" aria-hidden="true" class="tc__icon" />
        <span>{{ c.label }}<span v-if="c.auto" class="tc__auto">{{ t('taskView.checks.auto') }}</span></span>
      </li>
    </ul>
  </v-card>
</template>

<style scoped>
.tc { list-style: none; margin: 0; padding: 8px 16px 12px; display: flex; flex-direction: column; gap: 6px; }
.tc li { display: flex; gap: 8px; align-items: flex-start; font-size: .875rem; line-height: 1.5; }
.tc li :deep(.v-selection-control) { flex: none; margin: -8px -6px -8px -10px; }
.tc__icon { margin-top: 1px; flex: none; }
.tc--done > span { color: rgba(var(--v-theme-on-surface), .72); }
.tc__auto { display: inline-block; margin-left: 6px; font-size: .6875rem; padding: 0 6px; border-radius: 4px; background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-on-primary-soft)); }
</style>
