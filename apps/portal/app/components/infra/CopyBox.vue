<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, useI18n, watch } from '#imports'

/**
 * A command, script or key with its copy button (1.122.1). The text scrolls in its own box, so the button under it stays
 * in reach. Copies `text` exactly. When the browser refuses (no permission, or a plain http page has no clipboard),
 * the text is selected and the box says so: never a false "copied".
 * `readOnly` (1.124.1): text to read, not to run: no copy button, and it does not look like a command.
 */
const props = withDefaults(defineProps<{ text: string; testid?: string; maxHeight?: number; readOnly?: boolean }>(), { testid: undefined, maxHeight: 280, readOnly: false })
const { t } = useI18n()
const box = ref<HTMLElement | null>(null)
const result = ref<'copied' | 'failed' | null>(null)
let timer: ReturnType<typeof setTimeout> | null = null
const clear = () => {
  if (timer) clearTimeout(timer)
  timer = null
  result.value = null
}
watch(() => props.text, clear)
onBeforeUnmount(clear)
async function copy() {
  clear()
  const text = props.text
  try {
    await navigator.clipboard.writeText(text)
    // Another text came meanwhile: what is shown now was not copied.
    if (text !== props.text) return
    result.value = 'copied'
    timer = setTimeout(clear, 2000)
  } catch {
    result.value = 'failed'
    await nextTick()
    if (box.value) window.getSelection()?.selectAllChildren(box.value)
  }
}
</script>

<template>
  <div>
    <pre ref="box" class="copy-box" :class="{ reading: readOnly }" :style="{ maxHeight: `${maxHeight}px` }" tabindex="0" :data-testid="testid">{{ text }}</pre>
    <div v-if="!readOnly" class="d-flex flex-wrap align-center ga-2 mt-2">
      <v-btn size="small" variant="tonal" :prepend-icon="result === 'copied' ? 'mdi-check' : 'mdi-content-copy'" :data-testid="testid && `${testid}-copy`" @click="copy">{{ result === 'copied' ? t('infra.vault.copied') : t('infra.vault.copy') }}</v-btn>
      <slot />
      <span role="status" class="text-caption text-error" :data-testid="testid && `${testid}-copy-failed`">{{ result === 'failed' ? t('infra.vault.copyFailed') : '' }}</span>
    </div>
  </div>
</template>

<style scoped>
.copy-box { background: rgba(var(--v-theme-on-surface), .05); padding: 8px 12px; border-radius: 6px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; white-space: pre-wrap; word-break: break-all; margin: 0; overflow: auto; }
.copy-box.reading { background: none; border-inline-start: 3px solid rgba(var(--v-theme-on-surface), .2); border-radius: 0; color: rgba(var(--v-theme-on-surface), .7); }
</style>
