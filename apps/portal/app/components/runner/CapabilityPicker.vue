<script setup lang="ts">
import { capabilitiesForKind, type RunnerCapability, type RunnerKind } from '@yoda/shared'
import { capabilityNotes } from '~/utils/runners'

/**
 * The runner's capabilities as ticks, each with what it means and what it needs (1.41.1): agent-write builds on
 * agent, and some need a newer runner. Only the kind's own capabilities are offered (an infra runner: infra only).
 * `version`: the runner's reported version for the "needs 1.x" warnings (undefined on a new runner: no warnings).
 * `highlight`: a capability to point at (the runner queue's "turn it on" link).
 */
const props = defineProps<{ modelValue: RunnerCapability[]; kind: RunnerKind; version?: string | null; highlight?: string | null }>()
const emit = defineEmits<{ 'update:modelValue': [RunnerCapability[]] }>()
const { t } = useI18n()

const options = computed(() => capabilitiesForKind(props.kind))
const notes = computed(() => (props.version === undefined ? [] : capabilityNotes(props.modelValue, props.version)))
const notesOf = (c: RunnerCapability) => notes.value.filter((n) => n.capability === c)

function toggle(c: RunnerCapability, on: boolean | null) {
  const next = on ? [...props.modelValue, c] : props.modelValue.filter((x) => x !== c)
  // Keep the canonical order, so a save compares and audits cleanly.
  emit('update:modelValue', options.value.filter((x) => next.includes(x)))
}
</script>

<template>
  <fieldset class="caps" data-testid="runner-capabilities">
    <legend class="text-body-2 font-weight-medium mb-1">{{ t('runners.col.capabilities') }}</legend>
    <div
      v-for="c in options"
      :key="c"
      class="caps__item"
      :class="{ 'caps__item--highlight': c === highlight }"
      :data-testid="`runner-cap-${c}`"
    >
      <v-checkbox-btn class="caps__check" :model-value="modelValue.includes(c)" color="primary" density="compact" :aria-describedby="`cap-help-${c}`" @update:model-value="(v) => toggle(c, v)" />
      <div class="caps__text">
        <div class="text-body-2 font-weight-medium">{{ t(`runners.capability.${c}`) }}</div>
        <div :id="`cap-help-${c}`" class="text-caption text-medium-emphasis">{{ t(`runners.capabilityHelp.${c}`) }}</div>
        <div v-for="n in notesOf(c)" :key="n.code" class="caps__note text-caption" data-testid="runner-cap-note">
          <v-icon icon="mdi-alert-outline" size="14" aria-hidden="true" />
          <span v-if="n.code === 'requires'">{{ t('runners.capabilityNote.requires', { cap: t(`runners.capability.${n.requires}`) }) }}</span>
          <span v-else>{{ t('runners.capabilityNote.version', { version: n.version }) }}</span>
        </div>
      </div>
    </div>
  </fieldset>
</template>

<style scoped>
.caps { border: 0; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 4px; }
.caps__item { display: flex; align-items: flex-start; gap: 4px; padding: 6px 8px 6px 0; border-radius: 6px; }
.caps__item--highlight { box-shadow: inset 3px 0 0 rgb(var(--v-theme-primary)); background: rgba(var(--v-theme-primary), .06); }
.caps__check { flex: 0 0 auto; }
.caps__text { flex: 1 1 auto; min-width: 0; padding-top: 6px; }
.caps__note { display: flex; align-items: flex-start; gap: 4px; margin-top: 2px; color: rgb(var(--v-theme-warning)); }
</style>
