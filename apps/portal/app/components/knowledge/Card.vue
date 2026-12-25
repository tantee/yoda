<script setup lang="ts">
import { computed, useI18n } from '#imports'
import type { KnowledgeEntry } from '@yoda/shared'
import StatusChip from '~/components/StatusChip.vue'
import { formatDate } from '~/utils/dates'
import { authorOf, plainExcerpt } from '~/utils/knowledgeView'

/**
 * One entry in the knowledge list: title, a plain-text excerpt (never raw Markdown), type and status, and who
 * updated it when. A real link to the reader page (open in a new tab, copy the address); a plain click opens the
 * side panel instead (`open`).
 */
const props = defineProps<{ entry: KnowledgeEntry; href: string; snippet?: string; showType?: boolean }>()
const emit = defineEmits<{ open: [id: string] }>()
const { t, locale } = useI18n()
const excerpt = computed(() => plainExcerpt(props.snippet || props.entry.body, 200))
const proposal = computed(() => props.entry.status === 'draft' && !!props.entry.supersedesId)
/** Captured during work (1.49): it cites the work item it came from. */
const captured = computed(() => props.entry.sourceKind === 'ai' && !props.entry.sourceRef?.startsWith('screen:') && props.entry.sources.some(s => 'workItemId' in s))
/** An AI summary of project files (1.122.0). */
const fromFiles = computed(() => props.entry.sourceKind === 'ai' && !!props.entry.sourceRef?.startsWith('screen:'))
const ai = computed(() => authorOf(props.entry) === 'ai')
const updated = computed(() => formatDate(props.entry.createdAt, locale.value))

function onClick(e: MouseEvent) {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
  e.preventDefault()
  emit('open', props.entry.id)
}
</script>

<template>
  <a :href="href" class="kb-card" :data-status="entry.status" data-testid="knowledge-row" @click="onClick">
    <span class="kb-card__top">
      <v-icon v-if="ai" icon="mdi-creation-outline" size="16" color="ai" class="kb-card__ai" :aria-label="t('knowledge.sources.ai')" />
      <span class="kb-card__title">{{ entry.title }}</span>
    </span>
    <span v-if="excerpt" class="kb-card__excerpt">{{ excerpt }}</span>
    <span class="kb-card__meta">
      <span v-if="showType" class="kb-card__type">{{ t(`knowledge.types.${entry.type}`) }}</span>
      <StatusChip kind="knowledge" :value="entry.status" :label="t(`knowledge.statuses.${entry.status}`)" size="x-small" data-testid="status-chip" />
      <v-chip v-if="proposal" size="x-small" color="ai" variant="tonal" prepend-icon="mdi-file-compare" data-testid="proposal-chip">{{ t(entry.proposes === 'retire' ? 'knowledge.bulk.kinds.retired' : 'knowledge.review.proposalChip') }}</v-chip>
      <v-chip v-if="captured && entry.status === 'draft'" size="x-small" variant="tonal" prepend-icon="mdi-clipboard-text-outline" data-testid="captured-chip">{{ t('capture.fromWork') }}</v-chip>
      <v-chip v-if="fromFiles" size="x-small" color="ai" variant="tonal" prepend-icon="mdi-file-document-check-outline" data-testid="files-chip">{{ t('knowledge.files.chip') }}</v-chip>
      <v-chip v-if="entry.due" size="x-small" color="warning" variant="tonal" prepend-icon="mdi-clock-alert-outline" data-testid="due-chip">{{ t('knowledge.review.due') }}</v-chip>
      <v-chip v-if="entry.noAi" size="x-small" color="warning" data-testid="no-ai-chip">{{ t('knowledge.noAi') }}</v-chip>
      <span class="kb-card__when">{{ t('knowledge.list.updated', { date: updated }) }}<template v-if="entry.createdByName"> · {{ entry.createdByName }}</template></span>
    </span>
  </a>
</template>

<style scoped>
.kb-card { display: flex; flex-direction: column; gap: 6px; height: 100%; padding: 14px 16px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; background: rgb(var(--v-theme-surface)); color: inherit; text-decoration: none; min-width: 0; transition: border-color .12s, box-shadow .12s; }
.kb-card:hover { border-color: rgba(var(--v-theme-primary), .5); box-shadow: 0 2px 8px rgba(11, 37, 69, .06); }
.kb-card[data-status='draft'] { border-left: 3px solid rgb(var(--v-theme-ai)); }
.kb-card__top { display: flex; align-items: flex-start; gap: 6px; }
.kb-card__ai { margin-top: 3px; flex: none; }
.kb-card__title { font-weight: 600; line-height: 1.45; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.kb-card:hover .kb-card__title { color: rgb(var(--v-theme-primary)); }
.kb-card__excerpt { font-size: .875rem; line-height: 1.6; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); display: -webkit-box; -webkit-line-clamp: 3; line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.kb-card__meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; margin-top: auto; padding-top: 2px; font-size: .75rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.kb-card__type { font-weight: 500; color: rgb(var(--v-theme-primary)); }
.kb-card__when { overflow-wrap: anywhere; }
</style>
