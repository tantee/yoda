<script setup lang="ts">
import { useI18n } from '#imports'
import type { WsChange } from '@yoda/shared'

/**
 * The quiet change mark (1.94.1): a coloured dot and a short word ("new" / "changed") in a small pill, so a mark is
 * never colour alone and never tints the card's background (every text keeps its contrast). `onDark` is for the
 * navy activity headers of the story map.
 */
defineProps<{ change: WsChange | null | undefined; onDark?: boolean }>()
const { t } = useI18n()
</script>

<template>
  <span v-if="change === 'added' || change === 'changed'" class="ws-mark" :class="[`ws-mark--${change}`, { 'ws-mark--dark': onDark }]" data-testid="ws-mark">
    <i class="ws-mark__dot" aria-hidden="true" />{{ t(change === 'added' ? 'workspace.legend.newShort' : 'workspace.legend.changedShort') }}
  </span>
</template>
