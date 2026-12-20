<script setup lang="ts">
import { useI18n } from '#imports'
import type { RequirementsData, UserStory } from '@yoda/shared'

/**
 * ข้อกำหนด (task views §4.2): user stories, each with its acceptance criteria, what is out of scope and the questions
 * still open for the requester. The text of the result is composed from it on submit (D1).
 */
const props = defineProps<{ modelValue: RequirementsData; disabled?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [RequirementsData] }>()
const { t } = useI18n()

const set = (patch: Partial<RequirementsData>) => emit('update:modelValue', { ...props.modelValue, ...patch })
const setStory = (i: number, patch: Partial<UserStory>) =>
  set({ stories: props.modelValue.stories.map((s, n) => (n === i ? { ...s, ...patch } : s)) })

/** The next free number of a story (US-n), so ids stay stable when one is removed. */
function nextStoryNo(): number {
  const nums = props.modelValue.stories.map(s => Number(/^US-(\d+)$/.exec(s.id)?.[1] ?? 0))
  return Math.max(0, ...nums) + 1
}
function addStory() {
  const n = nextStoryNo()
  set({ stories: [...props.modelValue.stories, { id: `US-${n}`, role: '', want: '', so: '', ac: [{ id: `AC-${n}.1`, text: '' }] }] })
}
const removeStory = (i: number) => set({ stories: props.modelValue.stories.filter((_, n) => n !== i) })

function addAc(i: number) {
  const s = props.modelValue.stories[i]!
  const base = s.id.replace(/^US-/, '')
  const nums = s.ac.map(a => Number(new RegExp(`^AC-${base}\\.(\\d+)$`).exec(a.id)?.[1] ?? 0))
  setStory(i, { ac: [...s.ac, { id: `AC-${base}.${Math.max(0, ...nums) + 1}`, text: '' }] })
}
const setAc = (i: number, j: number, text: string) =>
  setStory(i, { ac: props.modelValue.stories[i]!.ac.map((a, n) => (n === j ? { ...a, text } : a)) })
const removeAc = (i: number, j: number) => setStory(i, { ac: props.modelValue.stories[i]!.ac.filter((_, n) => n !== j) })

type ListKey = 'outOfScope' | 'openQuestions'
const setLine = (key: ListKey, i: number, v: string) => set({ [key]: props.modelValue[key].map((x, n) => (n === i ? v : x)) })
const addLine = (key: ListKey) => set({ [key]: [...props.modelValue[key], ''] })
const removeLine = (key: ListKey, i: number) => set({ [key]: props.modelValue[key].filter((_, n) => n !== i) })
</script>

<template>
  <div class="rf" data-testid="requirements-form">
    <section>
      <h3 class="rf__h">{{ t('taskView.requirements.stories') }}</h3>
      <p class="rf__hint">{{ t('taskView.requirements.storiesHint') }}</p>
      <div v-for="(s, i) in modelValue.stories" :key="s.id" class="rf__story" data-testid="req-story">
        <div class="rf__story-head">
          <span class="rf__id">{{ s.id }}</span>
          <v-btn
            icon="mdi-delete-outline"
            size="small"
            variant="text"
            :disabled="disabled"
            :aria-label="t('taskView.requirements.removeStory', { id: s.id })"
            data-testid="req-story-remove"
            @click="removeStory(i)"
          />
        </div>
        <div class="rf__story-grid">
          <v-text-field :model-value="s.role" :label="t('taskView.requirements.role')" :placeholder="t('taskView.requirements.rolePh')" :disabled="disabled" maxlength="1000" data-testid="req-role" @update:model-value="v => setStory(i, { role: v })" />
          <v-text-field :model-value="s.want" :label="t('taskView.requirements.want')" :placeholder="t('taskView.requirements.wantPh')" :disabled="disabled" maxlength="2000" data-testid="req-want" @update:model-value="v => setStory(i, { want: v })" />
          <v-text-field :model-value="s.so" :label="t('taskView.requirements.so')" :placeholder="t('taskView.requirements.soPh')" :disabled="disabled" maxlength="2000" data-testid="req-so" @update:model-value="v => setStory(i, { so: v })" />
        </div>
        <div class="rf__ac">
          <div class="rf__ac-title">{{ t('taskView.requirements.ac') }}</div>
          <div v-for="(a, j) in s.ac" :key="a.id" class="rf__line">
            <span class="rf__id rf__id--ac">{{ a.id }}</span>
            <v-text-field
              :model-value="a.text"
              :placeholder="t('taskView.requirements.acPh')"
              :aria-label="a.id"
              :disabled="disabled"
              maxlength="2000"
              hide-details
              data-testid="req-ac"
              @update:model-value="v => setAc(i, j, v)"
            />
            <v-btn icon="mdi-close" size="small" variant="text" :disabled="disabled" :aria-label="t('taskView.requirements.removeAc', { id: a.id })" @click="removeAc(i, j)" />
          </div>
          <v-btn variant="text" size="small" color="primary" prepend-icon="mdi-plus" :disabled="disabled || s.ac.length >= 30" data-testid="req-ac-add" @click="addAc(i)">{{ t('taskView.requirements.addAc') }}</v-btn>
        </div>
      </div>
      <v-btn variant="outlined" size="small" prepend-icon="mdi-plus" :disabled="disabled || modelValue.stories.length >= 50" data-testid="req-story-add" @click="addStory">{{ t('taskView.requirements.addStory') }}</v-btn>
    </section>

    <section v-for="key in (['outOfScope', 'openQuestions'] as const)" :key="key" class="mt-6" :data-testid="`req-${key}`">
      <h3 class="rf__h">{{ t(`taskView.requirements.${key}`) }}</h3>
      <p class="rf__hint">{{ t(`taskView.requirements.${key}Hint`) }}</p>
      <div v-for="(line, i) in modelValue[key]" :key="i" class="rf__line">
        <v-text-field
          :model-value="line"
          :aria-label="t(`taskView.requirements.${key}`)"
          :disabled="disabled"
          :maxlength="key === 'outOfScope' ? 1000 : 2000"
          hide-details
          :data-testid="`req-${key}-line`"
          @update:model-value="v => setLine(key, i, v)"
        />
        <v-btn icon="mdi-close" size="small" variant="text" :disabled="disabled" :aria-label="t('taskView.remove')" @click="removeLine(key, i)" />
      </div>
      <v-btn variant="text" size="small" color="primary" prepend-icon="mdi-plus" :disabled="disabled || modelValue[key].length >= 50" :data-testid="`req-${key}-add`" @click="addLine(key)">{{ t('taskView.requirements.addLine') }}</v-btn>
    </section>
  </div>
</template>

<style scoped>
.rf__h { font-size: .9375rem; font-weight: 600; margin: 0 0 2px; }
.rf__hint { font-size: .8125rem; color: rgba(var(--v-theme-on-surface), .72); margin: 0 0 10px; }
.rf__story { border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; padding: 8px 12px 10px; margin-bottom: 12px; }
.rf__story-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 4px; }
.rf__story-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--field-gap) 12px; }
.rf__id { font-size: .75rem; font-weight: 600; padding: 1px 8px; border-radius: 4px; background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-on-primary-soft)); }
.rf__id--ac { flex: none; min-width: 56px; text-align: center; background: rgb(var(--v-theme-neutral-soft)); color: rgb(var(--v-theme-neutral)); }
.rf__ac { padding: 4px 0 0 12px; border-left: 2px solid rgb(var(--v-theme-success-dot)); }
.rf__ac-title { font-size: .8125rem; font-weight: 600; margin-bottom: 6px; }
.rf__line { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
.rf__line :deep(.v-input) { flex: 1; min-width: 0; }
@media (max-width: 767px) { .rf__story-grid { grid-template-columns: minmax(0, 1fr); } }
</style>
