<script setup lang="ts">
import type { TestCaseMark } from '@yoda/shared'
import type { TestCase } from '~/utils/testCases'
import { checklistCounts } from '~/utils/testCases'

/**
 * The test cases of a testing task (verify, UAT) as a checklist: pass, fail or not run, with a note per case. The
 * marks go back with the result (`TaskResult.cases`, and as a table in its text). Staff see where to report a failed
 * case with Yoda Tester (the work item it is tested on).
 */
const props = defineProps<{
  cases: TestCase[]
  modelValue: TestCaseMark[]
  disabled?: boolean
  /** Staff: the Yoda Tester hint on failed cases. */
  staff?: boolean
  workItemId?: string
}>()
const emit = defineEmits<{ 'update:modelValue': [TestCaseMark[]] }>()
const { t } = useI18n()

const markOf = (id: string) => props.modelValue.find(m => m.id === id)
function set(c: TestCase, patch: Partial<TestCaseMark>) {
  const cur = markOf(c.id) ?? { id: c.id, title: c.title, status: 'not-run' as const, note: '' }
  const next = props.cases.map(x => (x.id === c.id ? { ...cur, ...patch } : (markOf(x.id) ?? { id: x.id, title: x.title, status: 'not-run' as const, note: '' })))
  emit('update:modelValue', next)
}
const counts = computed(() => checklistCounts(props.modelValue))
const statuses = ['pass', 'fail', 'not-run'] as const
const icon: Record<(typeof statuses)[number], string> = { pass: 'mdi-check-circle-outline', fail: 'mdi-close-circle-outline', 'not-run': 'mdi-minus-circle-outline' }
const color: Record<(typeof statuses)[number], string> = { pass: 'success', fail: 'error', 'not-run': 'default' }
</script>

<template>
  <div class="checklist" data-testid="test-checklist">
    <div class="d-flex align-center flex-wrap ga-2 mb-2">
      <h3 class="text-subtitle-2 me-auto">{{ t('task.checklist.title') }}</h3>
      <span class="text-body-2 text-medium-emphasis tabular-nums" data-testid="checklist-counts">
        {{ t('task.checklist.counts', { pass: counts.pass, fail: counts.fail, notRun: counts.notRun, total: cases.length }) }}
      </span>
    </div>
    <div v-for="c in cases" :key="c.id" class="checklist__row" data-testid="checklist-row">
      <div class="checklist__case">
        <span class="font-weight-medium">{{ c.id }}</span>
        <span v-if="c.title">: {{ c.title }}</span>
        <v-chip v-if="c.uat" size="x-small" class="ms-1" variant="tonal">UAT</v-chip>
      </div>
      <v-btn-toggle
        :model-value="markOf(c.id)?.status ?? 'not-run'"
        mandatory
        density="compact"
        divided
        variant="outlined"
        :disabled="disabled"
        :aria-label="t('task.checklist.resultOf', { id: c.id })"
        @update:model-value="(v: TestCaseMark['status']) => set(c, { status: v })"
      >
        <v-btn v-for="s in statuses" :key="s" :value="s" :color="color[s]" size="small" :prepend-icon="icon[s]" :data-testid="`checklist-${s}`">
          {{ t(`task.checklist.status.${s}`) }}
        </v-btn>
      </v-btn-toggle>
      <v-text-field
        :model-value="markOf(c.id)?.note ?? ''"
        :label="t('task.checklist.note')"
        density="compact"
        hide-details
        maxlength="2000"
        :disabled="disabled"
        class="checklist__note"
        data-testid="checklist-note"
        @update:model-value="(v: string) => set(c, { note: v })"
      />
    </div>
    <p v-if="staff && counts.fail" class="text-body-2 text-medium-emphasis mt-2" data-testid="checklist-tester">
      {{ t('task.checklist.reportFailed', { ids: counts.failed.join(', ') }) }}
      <NuxtLink to="/tester">{{ t('task.checklist.tester') }}</NuxtLink>
      <template v-if="workItemId"> · <NuxtLink :to="`/work-items/${workItemId}`">{{ t('task.checklist.workItem') }}</NuxtLink></template>
    </p>
    <p class="text-body-2 text-medium-emphasis mt-2">{{ t('task.checklist.evidence') }}</p>
  </div>
</template>

<style scoped>
.checklist__row {
  display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px 12px; align-items: center;
  padding: 8px 0; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
}
.checklist__case { min-width: 0; overflow-wrap: anywhere; }
.checklist__note { grid-column: 1 / -1; }
@media (max-width: 599px) { .checklist__row { grid-template-columns: minmax(0, 1fr); } }
</style>
