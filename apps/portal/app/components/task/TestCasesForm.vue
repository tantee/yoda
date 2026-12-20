<script setup lang="ts">
import { computed, useI18n } from '#imports'
import { TEST_PRIORITIES, uncoveredCriteria, type RequirementsData, type TestCaseRow, type TestCasesData } from '@yoda/shared'

/**
 * กรณีทดสอบ (task views §4.5, phase C): the test cases, each with its steps, expected result, priority and the
 * acceptance criteria it covers. Above them, the coverage of the requirements' criteria (a missing one is amber). Each
 * case is a card that lays out as a row on a wide screen. The text written from it is the table later testing reads.
 */
const props = defineProps<{ modelValue: TestCasesData; requirements?: RequirementsData | null; disabled?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [TestCasesData] }>()
const { t } = useI18n()

const set = (cases: TestCaseRow[]) => emit('update:modelValue', { ...props.modelValue, cases })
const setCase = (i: number, patch: Partial<TestCaseRow>) => set(props.modelValue.cases.map((c, n) => (n === i ? { ...c, ...patch } : c)))
function addCase(ac: string[] = []) {
  const nums = props.modelValue.cases.map(c => Number(/^TC-(\d+)$/.exec(c.id)?.[1] ?? 0))
  set([...props.modelValue.cases, { id: `TC-${Math.max(0, ...nums) + 1}`, title: '', steps: '', expected: '', priority: 'medium', ac, uat: false }])
}
const removeCase = (i: number) => set(props.modelValue.cases.filter((_, n) => n !== i))

const criteria = computed(() => (props.requirements?.stories ?? []).flatMap(s => s.ac.filter(a => a.text.trim()).map(a => ({ value: a.id, title: `${a.id} ${a.text}` }))))
const missing = computed(() => uncoveredCriteria(props.requirements, props.modelValue.cases))
const priorityItems = computed(() => TEST_PRIORITIES.map(p => ({ value: p, title: t(`taskView.testCases.priority.${p}`) })))
</script>

<template>
  <div class="vf" data-testid="test-cases-form">
    <section v-if="criteria.length" class="tcf__coverage" data-testid="test-coverage">
      <h3 class="vf__h">{{ t('taskView.testCases.coverage') }}</h3>
      <p class="vf__hint">
        {{ missing.length ? t('taskView.testCases.coverageMissing', { n: missing.length, total: criteria.length }) : t('taskView.testCases.coverageAll', { total: criteria.length }) }}
      </p>
      <div class="d-flex flex-wrap ga-1">
        <v-chip
          v-for="c in criteria"
          :key="c.value"
          size="small"
          :color="missing.includes(c.value) ? 'warning' : 'success'"
          :variant="missing.includes(c.value) ? 'outlined' : 'tonal'"
          :prepend-icon="missing.includes(c.value) ? 'mdi-alert-outline' : 'mdi-check'"
          :title="c.title"
          :data-testid="missing.includes(c.value) ? 'test-coverage-missing' : 'test-coverage-ok'"
          @click="missing.includes(c.value) && !disabled ? addCase([c.value]) : undefined"
        >{{ c.value }}</v-chip>
      </div>
    </section>

    <section>
      <h3 class="vf__h">{{ t('taskView.testCases.cases') }}</h3>
      <p class="vf__hint">{{ t('taskView.testCases.casesHint') }}</p>
      <div v-for="(c, i) in modelValue.cases" :key="c.id" class="tcf__case" data-testid="test-case">
        <div class="tcf__head">
          <span class="tcf__id">{{ c.id }}</span>
          <v-text-field :model-value="c.title" :label="t('taskView.testCases.title')" maxlength="500" :disabled="disabled" hide-details density="compact" data-testid="test-case-title" @update:model-value="(v: string) => setCase(i, { title: v })" />
          <v-btn icon="mdi-delete-outline" size="small" variant="text" :disabled="disabled" :aria-label="t('taskView.testCases.remove', { id: c.id })" @click="removeCase(i)" />
        </div>
        <div class="tcf__grid">
          <v-textarea :model-value="c.steps" :label="t('taskView.testCases.steps')" rows="2" auto-grow maxlength="2000" :disabled="disabled" hide-details density="compact" @update:model-value="(v: string) => setCase(i, { steps: v })" />
          <v-textarea :model-value="c.expected" :label="t('taskView.testCases.expected')" rows="2" auto-grow maxlength="2000" :disabled="disabled" hide-details density="compact" data-testid="test-case-expected" @update:model-value="(v: string) => setCase(i, { expected: v })" />
        </div>
        <div class="tcf__meta">
          <v-select :model-value="c.priority" :items="priorityItems" :label="t('taskView.testCases.priorityLabel')" :disabled="disabled" hide-details density="compact" class="tcf__prio" @update:model-value="(v: TestCaseRow['priority']) => setCase(i, { priority: v })" />
          <v-select
            v-if="criteria.length"
            :model-value="c.ac"
            :items="criteria"
            :label="t('taskView.testCases.criteria')"
            item-title="value"
            multiple
            chips
            closable-chips
            :disabled="disabled"
            hide-details
            density="compact"
            class="tcf__ac"
            @update:model-value="(v: string[]) => setCase(i, { ac: v.slice(0, 10) })"
          />
          <v-checkbox :model-value="c.uat" :label="t('taskView.testCases.uat')" :disabled="disabled" hide-details density="compact" class="flex-grow-0" @update:model-value="(v: boolean | null) => setCase(i, { uat: !!v })" />
        </div>
      </div>
      <v-btn variant="outlined" size="small" prepend-icon="mdi-plus" :disabled="disabled || modelValue.cases.length >= 200" data-testid="test-case-add" @click="addCase()">{{ t('taskView.testCases.add') }}</v-btn>
    </section>
  </div>
</template>

<style scoped>
.tcf__coverage { margin-bottom: 16px; padding: 10px 12px; border-radius: 8px; background: rgb(var(--v-theme-surface-light)); }
.tcf__case { border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; padding: 8px 12px 10px; margin-bottom: 10px; }
.tcf__head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
.tcf__head > .v-input { flex: 1; min-width: 0; }
.tcf__id { flex: none; font-size: .75rem; font-weight: 600; padding: 1px 8px; border-radius: 4px; background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-on-primary-soft)); }
.tcf__grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--field-gap) 8px; margin-bottom: var(--field-gap); }
.tcf__meta { display: flex; flex-wrap: wrap; align-items: center; gap: var(--field-gap) 8px; }
.tcf__prio { flex: 0 0 140px; }
.tcf__ac { flex: 1 1 220px; min-width: 0; }
@media (max-width: 767px) { .tcf__grid { grid-template-columns: minmax(0, 1fr); } }
</style>
