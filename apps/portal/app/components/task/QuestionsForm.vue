<script setup lang="ts">
import { computed, useI18n } from '#imports'
import type { QuestionAnswer, QuestionsData } from '@yoda/shared'

/**
 * ถาม-ตอบ (task views §4.3): one answer per question the team asked, in the requester's words (D11). "ไม่แน่ใจ ให้ทีม
 * ตัดสิน" leaves a question to the team instead of an answer.
 */
const props = defineProps<{ modelValue: QuestionsData; disabled?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [QuestionsData] }>()
const { t } = useI18n()

const set = (i: number, patch: Partial<QuestionAnswer>) =>
  emit('update:modelValue', { ...props.modelValue, answers: props.modelValue.answers.map((a, n) => (n === i ? { ...a, ...patch } : a)) })
const answered = computed(() => props.modelValue.answers.filter(a => a.teamDecides || a.answer.trim()).length)
</script>

<template>
  <div class="qf" data-testid="questions-form">
    <div class="qf__count text-body-2 text-medium-emphasis" data-testid="questions-count">
      {{ t('taskView.questions.count', { done: answered, total: modelValue.answers.length }) }}
    </div>
    <ol class="qf__list">
      <li v-for="(a, i) in modelValue.answers" :key="a.question" class="qf__item" :class="{ 'qf__item--done': a.teamDecides || a.answer.trim() }" data-testid="question-item">
        <div class="qf__q"><span class="qf__n">{{ i + 1 }}</span><span>{{ a.question }}</span></div>
        <v-textarea
          :model-value="a.answer"
          :label="t('taskView.questions.answer')"
          :disabled="disabled || a.teamDecides"
          rows="2"
          auto-grow
          maxlength="4000"
          hide-details
          data-testid="question-answer"
          @update:model-value="v => set(i, { answer: v })"
        />
        <v-checkbox
          :model-value="a.teamDecides"
          :label="t('taskView.questions.teamDecides')"
          :disabled="disabled"
          density="compact"
          hide-details
          data-testid="question-team"
          @update:model-value="v => set(i, { teamDecides: !!v })"
        />
      </li>
    </ol>
  </div>
</template>

<style scoped>
.qf__count { margin-bottom: 8px; }
.qf__list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 12px; }
.qf__item { padding: 12px 14px 4px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-left: 3px solid rgb(var(--v-theme-warning-dot)); border-radius: 8px; }
.qf__item--done { border-left-color: rgb(var(--v-theme-success-dot)); }
.qf__q { display: flex; gap: 8px; align-items: flex-start; font-size: .9375rem; font-weight: 500; margin-bottom: 8px; line-height: 1.5; overflow-wrap: anywhere; }
.qf__n { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; border-radius: 50%; background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-on-primary-soft)); font-size: .75rem; font-weight: 600; }
</style>
