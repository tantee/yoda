<script setup lang="ts">
import { computed, ref, useI18n } from '#imports'
import type { KnowledgeType } from '@yoda/shared'
import { renderMarkdownDoc } from '~/utils/markdown'
import { KNOWLEDGE_TYPES } from '~/utils/knowledgeView'
import KnowledgeArticle from './Article.vue'

export interface KnowledgeDraft {
  type: KnowledgeType
  title: string
  body: string
  noAi: boolean
}

/**
 * Writing an entry: the title, then the Markdown source and its live preview side by side when there is room
 * (the reader's container is 960 px or wider), or as เขียน / ตัวอย่าง tabs when there is not. The type is chosen only for
 * a new entry; "keep from AI" only outside a proposed version.
 */
const props = defineProps<{ modelValue: KnowledgeDraft; isNew?: boolean; showNoAi?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [KnowledgeDraft] }>()
const { t } = useI18n()
const tab = ref<'edit' | 'preview'>('edit')
const set = <K extends keyof KnowledgeDraft>(k: K, v: KnowledgeDraft[K]) => emit('update:modelValue', { ...props.modelValue, [k]: v })
const preview = computed(() => renderMarkdownDoc(props.modelValue.body).html)
const types = computed(() => KNOWLEDGE_TYPES.map(x => ({ title: t(`knowledge.types.${x}`), value: x })))
</script>

<template>
  <div class="kb-editor" data-testid="knowledge-editor">
    <div class="kb-editor__head">
      <v-select v-if="isNew" :model-value="modelValue.type" :label="t('knowledge.type')" :items="types" hide-details class="kb-editor__type" data-testid="entry-type" @update:model-value="(v: KnowledgeType) => set('type', v)" />
      <v-text-field :model-value="modelValue.title" autofocus :label="t('knowledge.entryTitle')" maxlength="300" hide-details class="kb-editor__title" data-testid="entry-title" @update:model-value="(v: string) => set('title', v)" />
    </div>
    <v-tabs v-model="tab" density="compact" color="primary" class="kb-editor__tabs mb-2">
      <v-tab value="edit">{{ t('knowledge.bodyEdit') }}</v-tab>
      <v-tab value="preview" data-testid="entry-preview-tab">{{ t('knowledge.bodyPreview') }}</v-tab>
    </v-tabs>
    <div class="kb-editor__panes" :data-tab="tab">
      <div class="kb-editor__pane kb-editor__pane--source">
        <div class="kb-editor__label">{{ t('knowledge.bodyEdit') }}</div>
        <v-textarea
          :model-value="modelValue.body"
          :label="t('knowledge.body')"
          :hint="t('knowledge.markdownHint')"
          persistent-hint
          rows="16"
          auto-grow
          class="kb-editor__source"
          data-testid="entry-body"
          @update:model-value="(v: string) => set('body', v)"
        />
      </div>
      <div class="kb-editor__pane kb-editor__pane--preview" data-testid="entry-preview">
        <div class="kb-editor__label">{{ t('knowledge.bodyPreview') }}</div>
        <div class="kb-editor__preview">
          <KnowledgeArticle v-if="modelValue.body.trim()" :html="preview" />
          <p v-else class="text-body-2 text-medium-emphasis mb-0">{{ t('knowledge.previewEmpty') }}</p>
        </div>
      </div>
    </div>
    <v-checkbox v-if="showNoAi" :model-value="modelValue.noAi" :label="t('knowledge.noAi')" density="compact" hide-details data-testid="entry-no-ai" @update:model-value="(v: boolean | null) => set('noAi', !!v)" />
  </div>
</template>

<style scoped>
.kb-editor { container-type: inline-size; display: flex; flex-direction: column; gap: 12px; }
.kb-editor__head { display: flex; flex-wrap: wrap; gap: 12px; }
.kb-editor__type { flex: 0 1 200px; min-width: 160px; }
.kb-editor__title { flex: 1 1 320px; }
.kb-editor__label { display: none; font-size: .75rem; font-weight: 600; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); margin-bottom: 6px; }
.kb-editor__source :deep(textarea) { font-family: 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .875rem; line-height: 1.6; }
.kb-editor__preview { min-height: 240px; padding: 14px 18px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 6px; background: rgb(var(--v-theme-surface)); }
.kb-editor__panes[data-tab='edit'] .kb-editor__pane--preview,
.kb-editor__panes[data-tab='preview'] .kb-editor__pane--source { display: none; }
/* Room for both: source and preview side by side, no tabs. */
@container (min-width: 960px) {
  .kb-editor__tabs { display: none; }
  .kb-editor__label { display: block; }
  .kb-editor__panes { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; align-items: start; }
  .kb-editor__panes .kb-editor__pane { display: block !important; min-width: 0; }
  .kb-editor__preview { position: sticky; top: 8px; max-height: calc(100vh - 160px); overflow: auto; }
}
</style>
