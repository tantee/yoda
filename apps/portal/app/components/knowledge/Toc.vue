<script setup lang="ts">
import { useI18n } from '#imports'
import type { KnowledgeHeading } from '~/utils/knowledgeView'

/** The table of contents of an entry, from its headings (levels below the shallowest one indent). */
const props = defineProps<{ headings: KnowledgeHeading[]; active?: string | null }>()
const emit = defineEmits<{ go: [id: string] }>()
const { t } = useI18n()
const top = () => Math.min(...props.headings.map(h => h.level))
</script>

<template>
  <nav v-if="headings.length" class="kb-toc" :aria-label="t('knowledge.reader.toc')" data-testid="knowledge-toc">
    <div class="kb-toc__title">{{ t('knowledge.reader.toc') }}</div>
    <ul>
      <li v-for="h in headings" :key="h.id" :style="{ paddingLeft: `${(h.level - top()) * 12}px` }">
        <a :href="`#${h.id}`" :class="{ 'kb-toc__link--active': active === h.id }" :aria-current="active === h.id ? 'location' : undefined" @click.prevent="emit('go', h.id)">{{ h.text }}</a>
      </li>
    </ul>
  </nav>
</template>

<style scoped>
.kb-toc__title { font-size: .75rem; font-weight: 600; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); margin-bottom: 6px; }
.kb-toc ul { list-style: none; margin: 0; padding: 0; border-left: 2px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.kb-toc li a { display: block; padding: 3px 10px; margin-left: -2px; border-left: 2px solid transparent; font-size: .8125rem; line-height: 1.45; color: rgba(var(--v-theme-on-surface), .75); text-decoration: none; overflow-wrap: anywhere; }
.kb-toc li a:hover { color: rgb(var(--v-theme-primary)); }
.kb-toc li a.kb-toc__link--active { color: rgb(var(--v-theme-primary)); border-left-color: rgb(var(--v-theme-primary)); font-weight: 500; }
</style>
