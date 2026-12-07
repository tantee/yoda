<script setup lang="ts">
import type { RelatedDecision } from '@yoda/shared'
import { entryHref } from '~/utils/knowledgeView'

/** เคยตัดสินใจเรื่องนี้แล้ว (1.58): past decision records on a similar question, with their standing. */
defineProps<{ items: RelatedDecision[] }>()
const { t } = useI18n()
const { date } = useDateFormat()
</script>

<template>
  <v-alert v-if="items.length" type="info" variant="tonal" icon="mdi-history" class="mb-4" data-testid="related-decisions">
    <div class="font-weight-medium mb-1">{{ t('decisionRecords.related') }}</div>
    <ul class="rel-list">
      <li v-for="r in items" :key="r.id">
        <NuxtLink :to="entryHref(r.projectId, r.id)">{{ r.title }}</NuxtLink>
        <span class="text-caption"> · {{ date(r.createdAt) }}</span>
        <v-chip v-if="r.decisionState === 'superseded'" size="x-small" variant="outlined" class="ml-1">{{ t('decisionRecords.state.superseded') }}</v-chip>
        <NuxtLink v-if="r.discussionId" :to="`/discussions/${r.discussionId}`" class="text-caption ml-1">{{ t('decisionRecords.topicLink') }}</NuxtLink>
      </li>
    </ul>
  </v-alert>
</template>

<style scoped>
.rel-list { margin: 0; padding-left: 18px; font-size: .875rem; }
</style>
