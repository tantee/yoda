<script setup lang="ts">
/**
 * `/inbox` (กล่องคำขอ, request triage phase C, docs/design/request-triage.md §4.2): the requests of every inbox the
 * reader may read, together, with the same list, board, matrix, filters, saved views and bulk actions as a project's
 * inbox. A request's own project decides what the reader may do with it.
 */
const { t } = useI18n()
</script>

<template>
  <div>
    <PageHeader :title="t('nav.inbox')">
      <template #meta><span>{{ t('triage.c.crossSubtitle') }}</span></template>
    </PageHeader>
    <TriageInboxView />
  </div>
</template>
