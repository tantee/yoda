<script setup lang="ts">
/** One line to run or paste on a runner's machine, with a copy button. It stays selectable when copying fails. */
const props = defineProps<{ value: string; testid: string }>()
const { t } = useI18n()
const copied = ref(false)

async function copy() {
  try {
    await navigator.clipboard.writeText(props.value)
    copied.value = true
  } catch {
    // the line stays visible to copy by hand
  }
}
</script>

<template>
  <div class="command-line">
    <code :data-testid="testid">{{ value }}</code>
    <v-btn size="small" variant="text" :icon="copied ? 'mdi-check' : 'mdi-content-copy'" :aria-label="`${copied ? t('runners.copied') : t('runners.copy')}: ${value}`" :data-testid="`${testid}-copy`" @click="copy" />
  </div>
</template>

<style scoped>
.command-line { display: flex; align-items: center; gap: 4px; max-width: 520px; background: rgba(var(--v-theme-on-surface), .06); border-radius: 6px; padding: 2px 4px 2px 12px; }
.command-line code { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; font-size: .8125rem; }
</style>
