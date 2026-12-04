<script setup lang="ts">
/**
 * The rendered body of a knowledge entry (the reader and the editor's preview): GitHub-flavoured Markdown from
 * `renderMarkdownDoc` (raw HTML escaped, no remote images), at a reading size with real heading levels, tables that
 * scroll sideways in their own box, task lists and code blocks.
 */
defineProps<{ html: string }>()
</script>

<template>
  <!-- markdown-it runs with html disabled (utils/markdown.ts), so v-html is safe here. -->
  <!-- eslint-disable-next-line vue/no-v-html -->
  <div class="kb-article" data-testid="knowledge-article" v-html="html" />
</template>

<style scoped>
.kb-article { font-size: 1rem; line-height: 1.75; overflow-wrap: anywhere; color: rgb(var(--v-theme-on-surface)); }
.kb-article :deep(> :first-child) { margin-top: 0; }
.kb-article :deep(p),
.kb-article :deep(ul),
.kb-article :deep(ol),
.kb-article :deep(pre),
.kb-article :deep(blockquote),
.kb-article :deep(.md-table) { margin: 0 0 1rem; }
.kb-article :deep(ul),
.kb-article :deep(ol) { padding-left: 1.5rem; }
.kb-article :deep(li + li) { margin-top: .25rem; }
.kb-article :deep(h1),
.kb-article :deep(h2),
.kb-article :deep(h3),
.kb-article :deep(h4),
.kb-article :deep(h5),
.kb-article :deep(h6) { margin: 1.75rem 0 .625rem; font-weight: 600; line-height: 1.45; letter-spacing: 0; scroll-margin-top: 80px; }
.kb-article :deep(h1) { font-size: 1.375rem; }
.kb-article :deep(h2) { font-size: 1.1875rem; padding-bottom: .375rem; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.kb-article :deep(h3) { font-size: 1.0625rem; }
.kb-article :deep(h4),
.kb-article :deep(h5),
.kb-article :deep(h6) { font-size: 1rem; }
.kb-article :deep(a) { color: rgb(var(--v-theme-primary)); text-underline-offset: 2px; }
.kb-article :deep(code) { font-family: 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .875em; background: rgb(var(--v-theme-neutral-soft)); padding: .1em .35em; border-radius: 4px; }
.kb-article :deep(pre) { overflow-x: auto; padding: 12px 14px; background: #F4F6F9; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 6px; line-height: 1.55; }
.kb-article :deep(pre code) { background: none; padding: 0; font-size: .8125rem; }
.kb-article :deep(blockquote) { border-left: 3px solid rgb(var(--v-theme-primary)); background: rgba(var(--v-theme-primary), .04); padding: 8px 14px; border-radius: 0 6px 6px 0; color: rgba(var(--v-theme-on-surface), .8); }
.kb-article :deep(blockquote > :last-child) { margin-bottom: 0; }
.kb-article :deep(hr) { border: 0; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); margin: 1.5rem 0; }
.kb-article :deep(.md-table) { overflow-x: auto; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 6px; max-width: 100%; }
.kb-article :deep(.md-table:focus-visible) { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 2px; }
.kb-article :deep(table) { border-collapse: collapse; min-width: 100%; font-size: .9375rem; line-height: 1.55; overflow-wrap: normal; }
.kb-article :deep(th),
.kb-article :deep(td) { padding: 8px 12px; text-align: left; vertical-align: top; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.kb-article :deep(th + th),
.kb-article :deep(td + td) { border-left: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.kb-article :deep(th) { font-weight: 600; background: #F4F6F9; white-space: nowrap; }
.kb-article :deep(tbody tr:last-child td) { border-bottom: 0; }
.kb-article :deep(tbody tr:nth-child(even)) { background: rgba(var(--v-theme-on-surface), .02); }
.kb-article :deep(.md-task-item) { list-style: none; margin-left: -1.25rem; }
.kb-article :deep(.md-task-item > p) { margin: 0; }
.kb-article :deep(.md-task) { margin-right: .4rem; vertical-align: middle; accent-color: rgb(var(--v-theme-primary)); }
@media (max-width: 599px) {
  .kb-article { font-size: .9375rem; }
}
</style>
