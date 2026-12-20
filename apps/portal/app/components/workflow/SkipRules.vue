<script setup lang="ts">
import { BUILTIN_REQUEST_TYPES, Priority, SKIP_FACTS, type SkipFact, type SkipRule } from '@yoda/shared'

/**
 * "ข้ามเมื่อ…" (skip when): an optional step or task, and the facts that skip it (any one holds). Facts are what
 * Yoda knows about the item (§8.1), never the AI's opinion. Floors can never be optional (the checks say so).
 */
const props = defineProps<{ optional: boolean; rules: SkipRule[]; disabled?: boolean; locked?: boolean; testid: string }>()
const emit = defineEmits<{ 'update:optional': [boolean]; 'update:rules': [SkipRule[]] }>()
const { t } = useI18n()

const factItems = computed(() => SKIP_FACTS.map(f => ({ value: f, title: t(`workflowEditor.fact.${f}`) })))
const typeItems = computed(() => BUILTIN_REQUEST_TYPES.map(x => ({ value: x, title: t(`requestType.${x}`) })))
const priorityItems = computed(() => Priority.options.map(x => ({ value: x, title: t(`priority.${x}`) })))

function blank(fact: SkipFact): SkipRule {
  if (fact === 'request-type') return { fact, in: ['small-change'] }
  if (fact === 'priority') return { fact, in: ['low'] }
  return { fact } as SkipRule
}
function setFact(i: number, fact: SkipFact) {
  const next = [...props.rules]
  next[i] = blank(fact)
  emit('update:rules', next)
}
function setValues(i: number, values: string[]) {
  const r = props.rules[i]
  if (!r || !('in' in r)) return
  const next = [...props.rules]
  next[i] = { ...r, in: values } as SkipRule
  emit('update:rules', next)
}
const add = () => emit('update:rules', [...props.rules, blank('no-repository')])
const remove = (i: number) => emit('update:rules', props.rules.filter((_, j) => j !== i))
function toggle(v: boolean | null) {
  emit('update:optional', !!v)
  if (v && !props.rules.length) add()
  if (!v) emit('update:rules', [])
}
</script>

<template>
  <div class="skip-rules" :data-testid="testid">
    <v-switch
      :model-value="optional"
      :disabled="disabled || locked"
      :label="t('workflowEditor.optional')"
      :hint="locked ? t('workflowEditor.optionalLocked') : t('workflowEditor.optionalHint')"
      persistent-hint
      color="primary"
      inset
      density="compact"
      :data-testid="`${testid}-optional`"
      @update:model-value="toggle"
    />
    <div v-if="optional" class="mt-3">
      <div class="text-body-2 font-weight-medium mb-2">{{ t('workflowEditor.skipWhen') }}</div>
      <div v-for="(r, i) in rules" :key="i" class="skip-rules__row">
        <v-select
          :model-value="r.fact"
          :items="factItems"
          :disabled="disabled"
          density="compact"
          hide-details
          :data-testid="`${testid}-fact-${i}`"
          @update:model-value="(v: SkipFact) => setFact(i, v)"
        />
        <v-select
          v-if="r.fact === 'request-type' || r.fact === 'priority'"
          :model-value="r.in"
          :items="r.fact === 'priority' ? priorityItems : typeItems"
          :disabled="disabled"
          multiple
          chips
          density="compact"
          hide-details
          @update:model-value="(v: string[]) => setValues(i, v)"
        />
        <v-btn icon="mdi-close" variant="text" size="small" :disabled="disabled" :aria-label="t('workflowEditor.remove')" @click="remove(i)" />
      </div>
      <v-btn variant="text" size="small" prepend-icon="mdi-plus" :disabled="disabled || rules.length >= 5" @click="add">{{ t('workflowEditor.addRule') }}</v-btn>
    </div>
  </div>
</template>

<style scoped>
.skip-rules__row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto; gap: var(--field-gap) 8px; align-items: center; margin-bottom: var(--field-gap); }
@media (max-width: 599px) { .skip-rules__row { grid-template-columns: minmax(0, 1fr) auto; } .skip-rules__row > :nth-child(2) { grid-column: 1 / -1; grid-row: 2; } }
</style>
