<script setup lang="ts">
import { computed, useI18n } from '#imports'
import type { WorkspaceDocument } from '@yoda/shared'

/**
 * The SRS (§9): made by code from the agreed version (the AI writes only a short introduction), checked before it is
 * handed in, and handed in as the BA task's result (the requirements form kept for the steps after).
 */
const props = defineProps<{
  modelValue: boolean
  doc: WorkspaceDocument | null
  loading: boolean
  /** The version is agreed and the viewer holds the task: the hand-off is offered. */
  canHandOff: boolean
  agreed: boolean
  busy: boolean
  error: string
}>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; handoff: []; download: [] }>()
const { t } = useI18n()
/** The Markdown cut at its Mermaid blocks, so each diagram is drawn. */
const parts = computed(() => {
  const src = props.doc?.markdown ?? ''
  const out: { kind: 'md' | 'mermaid'; text: string }[] = []
  const re = /```mermaid\n([\s\S]*?)```/g
  let last = 0
  for (let m = re.exec(src); m; m = re.exec(src)) {
    if (m.index > last) out.push({ kind: 'md', text: src.slice(last, m.index) })
    out.push({ kind: 'mermaid', text: m[1]! })
    last = m.index + m[0].length
  }
  if (last < src.length) out.push({ kind: 'md', text: src.slice(last) })
  return out
})
</script>

<template>
  <AppDialog :model-value="modelValue" :title="t('workspace.doc.title', { n: doc?.n ?? '' })" size="editor" :busy="busy" scrollable data-testid="ws-document" @update:model-value="(v: boolean) => emit('update:modelValue', v)">
    <v-skeleton-loader v-if="loading" type="article, paragraph@3" />
    <template v-else-if="doc">
      <ul class="ws-checks" data-testid="ws-doc-checks">
        <li v-for="c in doc.checks" :key="c.key" class="text-body-2">
          <v-icon :icon="c.ok ? 'mdi-check-circle' : 'mdi-alert-circle-outline'" :color="c.ok ? 'success' : 'warning-dot'" size="18" aria-hidden="true" />
          {{ t(`workspace.doc.check.${c.key}`, { count: c.count, total: c.total }) }}
        </li>
      </ul>
      <p v-if="doc.aiIntro" class="text-caption text-medium-emphasis mb-2"><v-icon icon="mdi-creation-outline" size="14" color="ai" aria-hidden="true" /> {{ t('workspace.doc.aiIntro') }}</p>
      <article class="ws-doc">
        <template v-for="(p, i) in parts" :key="i">
          <MarkdownView v-if="p.kind === 'md'" :source="p.text" />
          <WorkspaceMermaid v-else :code="p.text" :label="t('workspace.diagram.title')" class="my-3" />
        </template>
      </article>
    </template>
    <v-alert v-if="error" type="warning" variant="tonal" density="compact" class="mt-3" data-testid="ws-doc-error">{{ error }}</v-alert>
    <template #start>
      <v-btn v-if="doc" variant="text" prepend-icon="mdi-download" @click="emit('download')">{{ t('workspace.doc.download') }}</v-btn>
    </template>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.close') }}</v-btn>
      <v-tooltip v-if="canHandOff" :disabled="agreed" :text="t('workspace.doc.agreeFirst')" location="top">
        <template #activator="{ props: p }">
          <span v-bind="p">
            <v-btn color="primary" variant="flat" prepend-icon="mdi-send-check-outline" :loading="busy" :disabled="!doc || !agreed" data-testid="ws-handoff" @click="emit('handoff')">{{ t('workspace.doc.handoff') }}</v-btn>
          </span>
        </template>
      </v-tooltip>
    </template>
  </AppDialog>
</template>

<style scoped>
.ws-checks { list-style: none; padding: 12px; margin: 0 0 16px; display: grid; gap: 6px; border-radius: 8px; background: rgb(var(--v-theme-surface-light)); }
.ws-checks li { display: flex; align-items: center; gap: 8px; }
.ws-doc { border: 1px solid rgb(var(--v-theme-on-surface), 0.1); border-radius: 8px; padding: 16px 20px; }
</style>
