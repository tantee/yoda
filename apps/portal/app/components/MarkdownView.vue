<script setup lang="ts">
import { hasTranslatedMark, withNoteMarks, type WorkLanguage, type WorkspaceRef } from '@yoda/shared'
import { computed, ref, useApi, useI18n, useMe, watch } from '#imports'
import { markdownSegments, renderMarkdown } from '~/utils/markdown'

/**
 * `links: false`: no link is made (Markdown links and bare addresses stay text), for documents others wrote.
 * `diagrams` (1.95.1): a top-level ```` ```mermaid ```` block is drawn as a diagram (the requirements and design
 * documents handed in from a workspace), with its source behind a toggle; see `markdownSegments`. Such a document is
 * written by Yoda and carries no machine note, so none is stripped from it (1.100.0 re-review 2, RRM1).
 */
const props = withDefaults(defineProps<{ source: string; links?: boolean; diagrams?: boolean; taskId?: string; screens?: WorkspaceRef['screens'] }>(), { links: true, diagrams: false })
const { t } = useI18n()
const api = useApi()
const { me } = useMe()
// 1.84.0: a text core translated carries a mark (the id of the original core kept); core gives staff that original
// when it was kept for this exact text, in a project they see. A forged or copied mark, or an edited text: no toggle.
const original = ref<{ lang: WorkLanguage; text: string } | null>(null)
const showOriginal = ref(false)
watch(
  () => props.source,
  async (src) => {
    original.value = null
    showOriginal.value = false
    if (!src || !hasTranslatedMark(src) || !me.value?.isStaff) return
    try {
      const r = await api<{ original: { lang: WorkLanguage; text: string } | null }>('/translations/original', { method: 'POST', body: { text: src } })
      if (props.source === src) original.value = r.original
    } catch {
      // no toggle: the translation is what people read
    }
  },
  { immediate: true },
)
/**
 * Copying from a document Yoda wrote (1.100.2, re-review 3 RRRL1): its `<!--`, `-->` and `--!>` carry a zero-width
 * space (`noNoteMarks`), put back here so the copied code is the code shown. Nothing else in the selection changes.
 */
function onCopy(e: ClipboardEvent) {
  const sel = window.getSelection()?.toString() ?? ''
  const text = withNoteMarks(sel)
  if (text === sel || !e.clipboardData) return
  e.clipboardData.setData('text/plain', text)
  e.preventDefault()
}
// markdown-it runs with html disabled, so this is the one place v-html is allowed.
const html = computed(() => (props.diagrams ? '' : renderMarkdown(props.source ?? '', { links: props.links })))
const segments = computed(() => (props.diagrams ? markdownSegments(props.source ?? '', { links: props.links, notes: false, screens: props.taskId ? props.screens : undefined }) : []))
const originalHtml = computed(() => (original.value ? renderMarkdown(original.value.text, { links: props.links }) : ''))
const originalLang = computed(() => (original.value?.lang === 'th' ? t('settings.option.th') : t('settings.option.en')))
</script>

<template>
  <div @copy="onCopy">
    <div v-if="diagrams" class="markdown-view" data-testid="markdown">
      <template v-for="(s, i) in segments" :key="i">
        <!-- eslint-disable-next-line vue/no-v-html -->
        <div v-if="s.kind === 'html'" v-html="s.html" />
        <WorkspaceDocumentScreen v-else-if="s.kind === 'screen'" :task-id="taskId" :round-id="s.roundId" :alt="s.alt" />
        <WorkspaceMermaid v-else :code="s.code" :label="t('workspace.diagram.title')" lazy class="my-3" data-testid="markdown-diagram" />
      </template>
    </div>
    <!-- eslint-disable-next-line vue/no-v-html -->
    <div v-else class="markdown-view" data-testid="markdown" v-html="html" />
    <div v-if="original" class="markdown-original" data-testid="markdown-original">
      <v-btn
        size="x-small"
        variant="text"
        density="comfortable"
        :prepend-icon="showOriginal ? 'mdi-chevron-up' : 'mdi-translate'"
        :aria-expanded="showOriginal"
        data-testid="markdown-original-toggle"
        @click="showOriginal = !showOriginal"
      >
        {{ showOriginal ? t('common.original.hide') : `${t('common.original.translated')} · ${t('common.original.show')}` }}
      </v-btn>
      <div v-if="showOriginal" class="mt-1 pl-3 markdown-original-text" :aria-label="t('common.original.label', { lang: originalLang })">
        <div class="text-caption text-medium-emphasis mb-1">{{ t('common.original.label', { lang: originalLang }) }}</div>
        <!-- eslint-disable-next-line vue/no-v-html -->
        <div class="markdown-view" data-testid="markdown-original-text" v-html="originalHtml" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.markdown-view :deep(p),
.markdown-view :deep(ul),
.markdown-view :deep(ol),
.markdown-view :deep(pre),
.markdown-view :deep(blockquote) { margin-bottom: 0.75rem; }
.markdown-view :deep(ul),
.markdown-view :deep(ol) { padding-left: 1.5rem; }
/* Reading size, and headings capped below the page title (proposal §3.3). */
.markdown-view { font-size: .9375rem; line-height: 1.7; overflow-wrap: anywhere; }
.markdown-view :deep(h1),
.markdown-view :deep(h2),
.markdown-view :deep(h3),
.markdown-view :deep(h4),
.markdown-view :deep(h5),
.markdown-view :deep(h6) { margin: 0.75rem 0 0.5rem; font-size: .875rem; font-weight: 600; line-height: 1.5; letter-spacing: 0; }
.markdown-view :deep(h1),
.markdown-view :deep(h2) { font-size: 1rem; }
.markdown-view :deep(code) { font-family: 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace; }
.markdown-view :deep(pre) { overflow-x: auto; padding: 0.5rem; background: rgba(128, 128, 128, 0.12); border-radius: 4px; }
.markdown-view :deep(code) { background: rgba(128, 128, 128, 0.12); padding: 0 0.25rem; border-radius: 3px; }
.markdown-view :deep(pre code) { background: none; padding: 0; }
.markdown-view :deep(blockquote) { border-left: 3px solid rgba(128, 128, 128, 0.4); padding-left: 0.75rem; }
.markdown-view :deep(pre) { max-width: 100%; }
/* 1.100.0: a wide table scrolls inside its column rather than pushing the page or a panel wider. */
.markdown-view :deep(table) { border-collapse: collapse; display: block; max-width: 100%; overflow-x: auto; }
.markdown-view :deep(th),
.markdown-view :deep(td) { border: 1px solid rgba(128, 128, 128, 0.4); padding: 0.25rem 0.5rem; }
.markdown-original-text { border-left: 2px solid rgba(128, 128, 128, 0.3); }
</style>
