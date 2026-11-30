<script setup lang="ts">
import { AI_PRESETS, type AiPresetId } from '@yoda/shared'
import { computed } from '#imports'
import { PRESET_MARK } from '~/utils/aiProviders'

/**
 * A provider's mark: an original two-letter monogram on a tile, never a vendor logo. Self-hosted presets (Ollama,
 * vLLM) get the primary blue tile and a small shield, cloud ones a neutral gray tile.
 */
const props = defineProps<{ preset: AiPresetId | 'anthropic'; small?: boolean }>()
const local = computed(() => props.preset !== 'anthropic' && AI_PRESETS[props.preset].selfHosted)
</script>

<template>
  <span class="provider-mark" :class="{ 'provider-mark--local': local, 'provider-mark--small': small }" :data-preset="preset" aria-hidden="true">
    {{ PRESET_MARK[preset] }}
    <v-icon v-if="local && !small" icon="mdi-shield-home" size="12" class="provider-mark__badge" />
  </span>
</template>

<style scoped>
.provider-mark {
  position: relative; flex: none; display: inline-flex; align-items: center; justify-content: center;
  width: 36px; height: 36px; border-radius: 8px; font-size: .8125rem; font-weight: 600; letter-spacing: .02em;
  background: rgba(var(--v-theme-on-surface), .07); color: rgba(var(--v-theme-on-surface), .8);
  border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
}
.provider-mark--local { background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-on-primary-soft)); border-color: rgba(var(--v-theme-primary), .3); }
.provider-mark--small { width: 28px; height: 28px; font-size: .6875rem; border-radius: 6px; }
.provider-mark__badge { position: absolute; right: -5px; bottom: -5px; color: rgb(var(--v-theme-primary)); background: rgb(var(--v-theme-surface)); border-radius: 50%; }
</style>
