<script setup lang="ts">
import { computed, useI18n } from '#imports'
import type { MockLookView } from '@yoda/shared'

/**
 * Where a mock screen's look comes from: the project's confirmed DESIGN.md (its version and app, and what the document
 * does not say), or Yoda's neutral look and why, so nobody takes it for the product's. The requester (`plain`) is told
 * only that a neutral page is not the product's look.
 */
const props = defineProps<{ look: MockLookView; plain?: boolean; projectId?: string }>()
const { t } = useI18n()

/** Groups by name; one with only some values (`button.height`) says so. */
const parts = (list: string[]) =>
  [...new Set(list.map((x) => x.split('.')[0]!))].map((g) => (list.includes(g) ? t(`workspace.look.part.${g}`) : t('workspace.look.some', { part: t(`workspace.look.part.${g}`) }))).join(', ')
const notes = computed(() => {
  if (props.look.neutral) return []
  const l = props.look
  return [
    l.fallback.length ? t('workspace.look.fallback', { parts: parts(l.fallback) }) : '',
    l.guessed.length ? t('workspace.look.guessed', { parts: parts(l.guessed) }) : '',
    l.contrast.length ? t('workspace.look.contrast', { pairs: l.contrast.map((c) => t(`workspace.look.pair.${c}`)).join(', ') }) : '',
    l.font ? t('workspace.look.font', { font: l.font }) : '',
  ].filter(Boolean)
})
</script>

<template>
  <v-alert v-if="look.neutral" type="info" variant="tonal" density="compact" class="text-body-2" icon="mdi-palette-outline" data-testid="ws-look-neutral">
    <strong>{{ t('workspace.look.neutral') }}</strong>
    <template v-if="!plain">
      {{ ' ' + t(`workspace.look.why.${look.neutral}`) + ' ' }}
      <NuxtLink v-if="projectId" :to="`/projects/${projectId}?tab=knowledge`">{{ t('workspace.look.open') }}</NuxtLink>
    </template>
  </v-alert>
  <details v-else-if="!plain" class="ws-look text-caption" data-testid="ws-look">
    <summary>
      <v-icon icon="mdi-palette-outline" size="14" aria-hidden="true" />
      {{ t('workspace.look.from', { version: look.version ?? 1, app: look.app ?? '' }) }}<template v-if="notes.length"> · {{ t('workspace.look.notes', { n: notes.length }) }}</template>
    </summary>
    <ul v-if="notes.length"><li v-for="n in notes" :key="n">{{ n }}</li></ul>
    <p v-else class="mb-0">{{ t('workspace.look.complete') }}</p>
  </details>
</template>

<style scoped>
.ws-look { color: rgb(var(--v-theme-on-surface), 0.72); }
.ws-look summary { cursor: pointer; width: fit-content; }
.ws-look ul { margin: 4px 0 0; padding-left: 20px; }
</style>
