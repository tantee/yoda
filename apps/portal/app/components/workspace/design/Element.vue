<script setup lang="ts">
import { useI18n } from '#imports'
import WorkspaceChangeMark from '../ChangeMark.vue'

/**
 * One design element in a list (1.92.0): its id, title and a line under it, marked (accent and word) when new or changed in
 * the version looked at, with its open DEV pins counted and a pin button for reviewers. Clicking it opens the editor.
 */
defineProps<{ id: string; title: string; sub?: string | null; mark: string | null; pins: number; canPin: boolean; mono?: boolean }>()
const emit = defineEmits<{ open: []; pin: [] }>()
const { t } = useI18n()
</script>

<template>
  <div class="wd-el" :class="mark" :data-testid="`wd-el-${id}`">
    <button type="button" class="wd-el__main" @click="emit('open')">
      <span class="wd-el__id">{{ id }}</span>
      <span class="wd-el__text">
        <span class="text-body-2 font-weight-medium" :class="{ 'wd-mono': mono }">{{ title }}</span>
        <span v-if="sub" class="text-caption text-medium-emphasis wd-el__sub">{{ sub }}</span>
      </span>
    </button>
    <WorkspaceChangeMark :change="mark === 'ws-new' ? 'added' : mark === 'ws-changed' ? 'changed' : null" />
    <v-chip v-if="pins" size="x-small" color="warning" variant="tonal" prepend-icon="mdi-pin-outline" :data-testid="`wd-pins-${id}`">{{ pins }}</v-chip>
    <v-btn v-if="canPin" icon="mdi-pin-outline" size="x-small" variant="text" :aria-label="t('workspace.design.pin.add', { id })" :data-testid="`wd-pin-${id}`" @click="emit('pin')" />
    <slot />
  </div>
</template>

<style scoped>
.wd-el { display: flex; align-items: center; gap: 6px; padding: 6px 8px; border-radius: 8px; border: 1px solid rgba(26, 36, 51, 0.08); }
.wd-el + .wd-el { margin-top: 6px; }
/* New / changed (1.94.1): the accent on the left border and the worded mark, no tinted background. */
.wd-el.ws-new, .wd-el.ws-changed { box-shadow: none; border-left: 3px solid var(--ws-mark); padding-left: 6px; }
.wd-el__main { flex: 1; min-width: 0; display: flex; gap: 10px; align-items: baseline; background: none; border: 0; padding: 0; text-align: left; cursor: pointer; color: inherit; }
.wd-el__id { font-family: ui-monospace, monospace; font-size: 12px; color: rgba(26, 36, 51, 0.72); flex: none; min-width: 48px; }
.wd-el__text { display: flex; flex-direction: column; min-width: 0; }
.wd-el__sub { white-space: pre-line; overflow-wrap: anywhere; }
.wd-mono { font-family: ui-monospace, monospace; }
</style>
