<script setup lang="ts">
import { computed, useI18n } from '#imports'
import type { TaskInput } from '@yoda/shared'
import { localized } from '~/utils/localized'
import { checklistCounts } from '~/utils/testCases'
import { inputAnchor } from '~/utils/taskView'

/**
 * อนุมัติ (task views §4.5): what is being approved, at a glance: each earlier result it rests on, with its test counts
 * when it was a testing task, and a link to its card below.
 */
const props = defineProps<{ inputs: TaskInput[]; requester?: boolean }>()
const { t, locale } = useI18n()

const rows = computed(() =>
  props.inputs.map((i) => {
    const marks = i.result.data?.view === 'verify' ? i.result.data.cases : (i.result.cases ?? [])
    return { key: i.templateTaskKey, title: localized(i.title, locale.value), kind: i.kind ?? null, counts: marks.length ? { ...checklistCounts(marks), total: marks.length } : null, decision: i.result.decision ?? null }
  }),
)
</script>

<template>
  <div class="as" data-testid="approval-summary">
    <h3 class="as__h">{{ requester ? t('taskView.approval.requesterWhat') : t('taskView.approval.what') }}</h3>
    <p v-if="!rows.length" class="text-body-2 text-medium-emphasis">{{ t('taskView.approval.noInputs') }}</p>
    <ul v-else class="as__list">
      <li v-for="r in rows" :key="r.key" data-testid="approval-evidence">
        <v-icon :icon="r.counts?.fail ? 'mdi-alert-circle-outline' : 'mdi-check-circle-outline'" :color="r.counts?.fail ? 'error' : 'success'" size="20" aria-hidden="true" />
        <a :href="`#${inputAnchor(r.key)}`" class="as__title">{{ r.title }}</a>
        <span v-if="r.counts" class="as__counts tabular-nums" data-testid="approval-counts">{{ t('taskView.approval.counts', { pass: r.counts.pass, fail: r.counts.fail, total: r.counts.total }) }}</span>
        <span v-else-if="r.kind" class="as__kind">{{ t(`task.inputKind.${r.kind}`) }}</span>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.as__h { font-size: .9375rem; font-weight: 600; margin: 0 0 8px; }
.as__list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.as__list li { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-radius: 8px; background: rgb(var(--v-theme-surface-light)); font-size: .875rem; min-width: 0; }
.as__title { flex: 1; min-width: 0; color: inherit; font-weight: 500; overflow-wrap: anywhere; }
.as__counts, .as__kind { flex: none; font-size: .75rem; padding: 1px 8px; border-radius: 4px; background: rgb(var(--v-theme-neutral-soft)); color: rgb(var(--v-theme-neutral)); }
</style>
