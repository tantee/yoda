<script setup lang="ts">
import type { SkipRule, TemplateStep, WorkflowProblemView } from '@yoda/shared'
import { problemText } from '~/utils/workflowEditor'

/**
 * One step (ขั้น): its name, what the requester sees for it (ข้อความที่ผู้ขอเห็น), and its skip rules. The first and
 * the last step are never optional.
 */
const props = defineProps<{ step: TemplateStep; edge: boolean; readonly: boolean; problems: WorkflowProblemView[] }>()
const emit = defineEmits<{ update: [TemplateStep] }>()
const { t } = useI18n()

const setName = (lang: 'th' | 'en', v: string) => emit('update', { ...props.step, name: { ...props.step.name, [lang]: v } })
function setRequester(lang: 'th' | 'en', v: string) {
  const cur = { ...(props.step.requesterName ?? { th: '', en: '' }), [lang]: v }
  const next: TemplateStep = { ...props.step }
  if (!cur.th.trim() && !cur.en.trim()) delete next.requesterName
  else next.requesterName = cur
  emit('update', next)
}
function setRules(optional: boolean, rules: SkipRule[]) {
  const next = { ...props.step }
  if (optional) next.optional = true
  else delete next.optional
  if (rules.length) next.skipWhen = rules
  else delete next.skipWhen
  emit('update', next)
}
</script>

<template>
  <div data-testid="step-editor">
    <v-alert v-for="(p, i) in problems" :key="i" :type="p.severity === 'error' ? 'error' : 'warning'" variant="tonal" density="compact" class="mb-3">
      {{ problemText(p, t) }}
    </v-alert>
    <v-text-field :model-value="step.name.th" :label="t('workflowEditor.stepNameTh')" :readonly="readonly" maxlength="120" data-testid="step-name-th" @update:model-value="(v: string) => setName('th', v)" />
    <v-text-field :model-value="step.name.en" :label="t('workflowEditor.stepNameEn')" :readonly="readonly" maxlength="120" @update:model-value="(v: string) => setName('en', v)" />
    <div class="text-body-2 font-weight-medium mb-1">{{ t('workflowEditor.requesterName') }}</div>
    <p class="text-caption text-medium-emphasis mb-2">{{ t('workflowEditor.requesterNameHint') }}</p>
    <v-text-field :model-value="step.requesterName?.th ?? ''" :label="t('workflowEditor.inThai')" :readonly="readonly" maxlength="200" @update:model-value="(v: string) => setRequester('th', v)" />
    <v-text-field :model-value="step.requesterName?.en ?? ''" :label="t('workflowEditor.inEnglish')" :readonly="readonly" maxlength="200" @update:model-value="(v: string) => setRequester('en', v)" />
    <WorkflowSkipRules
      :optional="!!step.optional"
      :rules="step.skipWhen ?? []"
      :disabled="readonly"
      :locked="edge"
      testid="step-skip"
      @update:optional="(v: boolean) => setRules(v, step.skipWhen ?? [])"
      @update:rules="(r: SkipRule[]) => setRules(!!step.optional || r.length > 0, r)"
    />
  </div>
</template>
