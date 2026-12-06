<script setup lang="ts">
import { ref, useI18n } from '#imports'
import type { IntakeChip, IntakeData } from '@yoda/shared'

/**
 * รับเรื่อง (task views §4.1, phase C): the summary the requester confirmed, as chips (a chip opens a small editor; an
 * empty one is dashed amber), and what is still missing: the ticked gaps go to the requester as questions with the
 * decision. The requester's own words stay in the input card below; nothing here is AI-written text.
 */
const props = defineProps<{ modelValue: IntakeData; disabled?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [IntakeData] }>()
const { t } = useI18n()

const set = (patch: Partial<IntakeData>) => emit('update:modelValue', { ...props.modelValue, ...patch })
const editing = ref<number | null>(null)
const draft = ref('')
function edit(i: number) {
  editing.value = i
  draft.value = props.modelValue.fields[i]!.value
}
function save() {
  const i = editing.value
  if (i === null) return
  set({ fields: props.modelValue.fields.map((f, n) => (n === i ? { ...f, value: draft.value.slice(0, 2000) } : f)) })
  editing.value = null
}
const short = (f: IntakeChip) => (f.value.length > 60 ? `${f.value.slice(0, 59)}…` : f.value)

const setGap = (i: number, patch: Partial<IntakeData['gaps'][number]>) => set({ gaps: props.modelValue.gaps.map((g, n) => (n === i ? { ...g, ...patch } : g)) })
const addGap = () => set({ gaps: [...props.modelValue.gaps, { text: '', ask: true }] })
const removeGap = (i: number) => set({ gaps: props.modelValue.gaps.filter((_, n) => n !== i) })
</script>

<template>
  <div class="vf" data-testid="intake-form">
    <section>
      <h3 class="vf__h">{{ t('taskView.intake.summary') }}</h3>
      <p class="vf__hint">{{ t('taskView.intake.summaryHint') }}</p>
      <div class="ik__chips">
        <v-menu
          v-for="(f, i) in modelValue.fields"
          :key="f.key"
          :model-value="editing === i"
          :close-on-content-click="false"
          location="bottom start"
          @update:model-value="(v: boolean) => { if (v) edit(i); else if (editing === i) editing = null }"
        >
          <template #activator="{ props: menu }">
            <button
              v-bind="menu"
              type="button"
              class="ik__chip"
              :class="{ 'ik__chip--empty': !f.value.trim() }"
              :disabled="disabled"
              :aria-label="t('taskView.intake.editChip', { label: f.label })"
              data-testid="intake-chip"
            >
              <span class="ik__label">{{ f.label }}</span>
              <span class="ik__value">{{ f.value.trim() ? short(f) : t('taskView.intake.missingValue') }}</span>
              <v-icon icon="mdi-pencil-outline" size="14" aria-hidden="true" />
            </button>
          </template>
          <v-card class="pa-3" min-width="280" max-width="420">
            <v-textarea v-model="draft" :label="f.label" rows="2" auto-grow maxlength="2000" autofocus hide-details data-testid="intake-chip-input" @keydown.enter.exact.prevent="save" />
            <div class="d-flex justify-end ga-2 mt-2">
              <v-btn variant="text" size="small" @click="editing = null">{{ t('common.cancel') }}</v-btn>
              <v-btn color="primary" variant="flat" size="small" data-testid="intake-chip-save" @click="save">{{ t('common.save') }}</v-btn>
            </div>
          </v-card>
        </v-menu>
        <p v-if="!modelValue.fields.length" class="text-body-2 text-medium-emphasis">{{ t('taskView.intake.noSummary') }}</p>
      </div>
    </section>

    <section class="mt-6" data-testid="intake-gaps">
      <h3 class="vf__h">{{ t('taskView.intake.gaps') }}</h3>
      <p class="vf__hint">{{ t('taskView.intake.gapsHint') }}</p>
      <div v-for="(g, i) in modelValue.gaps" :key="i" class="vf__line">
        <v-checkbox-btn :model-value="g.ask" :disabled="disabled" density="compact" :aria-label="t('taskView.intake.askThis')" data-testid="intake-gap-ask" @update:model-value="(v: boolean) => setGap(i, { ask: v })" />
        <v-text-field :model-value="g.text" :aria-label="t('taskView.intake.gaps')" :disabled="disabled" maxlength="500" hide-details data-testid="intake-gap" @update:model-value="(v: string) => setGap(i, { text: v })" />
        <v-btn icon="mdi-close" size="small" variant="text" :disabled="disabled" :aria-label="t('taskView.remove')" @click="removeGap(i)" />
      </div>
      <v-btn variant="text" size="small" color="primary" prepend-icon="mdi-plus" :disabled="disabled || modelValue.gaps.length >= 20" data-testid="intake-gap-add" @click="addGap">{{ t('taskView.intake.addGap') }}</v-btn>
    </section>
  </div>
</template>

<style scoped>
.ik__chips { display: flex; flex-wrap: wrap; gap: 8px; }
.ik__chip {
  display: inline-flex; align-items: center; gap: 6px; max-width: 100%; min-height: 36px; padding: 4px 10px;
  border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 18px;
  background: rgb(var(--v-theme-surface-light)); font-size: .8125rem; text-align: start; cursor: pointer;
}
.ik__chip:disabled { cursor: default; opacity: .7; }
.ik__chip:focus-visible { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 2px; }
.ik__chip--empty { border-style: dashed; border-color: rgb(var(--v-theme-warning)); background: transparent; }
.ik__label { font-weight: 600; flex: none; }
.ik__value { min-width: 0; overflow-wrap: anywhere; }
.ik__chip--empty .ik__value { color: rgb(var(--v-theme-warning)); }
</style>
