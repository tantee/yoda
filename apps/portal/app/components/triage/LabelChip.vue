<script setup lang="ts">
import type { RequestLabel } from '@yoda/shared'
import { localized } from '~/utils/localized'
import { LABEL_SWATCH } from '~/utils/triage'

/** A request label (request triage phase B, §6): its name in the UI language, in its muted colour; dashed when suggested. */
const props = defineProps<{ label: RequestLabel; suggested?: boolean; closable?: boolean }>()
defineEmits<{ close: [] }>()
const { locale } = useI18n()
const swatch = computed(() => LABEL_SWATCH[props.label.color])
</script>

<template>
  <span
    class="label-chip"
    :class="{ 'label-chip--suggested': suggested, 'label-chip--archived': label.archived }"
    :style="{ background: suggested ? 'transparent' : swatch.bg, color: swatch.fg, borderColor: swatch.fg }"
    data-testid="label-chip"
  >
    {{ localized(label.name, locale) }}
    <button v-if="closable" type="button" class="label-chip__x" :aria-label="`× ${localized(label.name, locale)}`" @click="$emit('close')">×</button>
  </span>
</template>

<style scoped>
.label-chip { display: inline-flex; align-items: center; gap: 2px; border: 1px solid transparent; border-radius: 999px; padding: 0 8px; font-size: .75rem; line-height: 1.5rem; white-space: nowrap; }
.label-chip--suggested { border-style: dashed; font-style: italic; }
.label-chip--archived { opacity: .6; }
.label-chip__x { background: none; border: 0; color: inherit; cursor: pointer; padding: 0 0 0 2px; font-size: .9rem; line-height: 1; }
</style>
