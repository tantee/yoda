<script setup lang="ts">
import type { SkipRule, TemplateStep, WorkflowProblemView } from '@yoda/shared'
import { DEFAULT_MAX_SEND_BACKS } from '@yoda/shared'
import { localized } from '~/utils/localized'
import { problemText } from '~/utils/workflowEditor'

/**
 * One step (ขั้น): its name, what the requester sees for it (ข้อความที่ผู้ขอเห็น), and its skip rules. The first and
 * the last step are never optional.
 */
const props = withDefaults(
  defineProps<{ step: TemplateStep; edge: boolean; readonly: boolean; problems: WorkflowProblemView[]; earlierSteps?: TemplateStep[] }>(),
  { earlierSteps: () => [] },
)
const emit = defineEmits<{ update: [TemplateStep] }>()
const { t, locale } = useI18n()

// Send-back edges (ส่งกลับ): the earlier steps people in this step may send the item back to, with a reason.
const sendBackItems = computed(() => props.earlierSteps.map(s => ({ value: s.key, title: localized(s.name, locale.value) })))
function setSendBack(keys: string[]) {
  const next = { ...props.step }
  if (keys.length) next.sendBackTo = keys
  else {
    delete next.sendBackTo
    delete next.maxSendBacks
  }
  emit('update', next)
}
function setMaxSendBacks(v: string | number) {
  const n = Math.round(Number(v))
  const next = { ...props.step }
  if (!Number.isFinite(n) || n === DEFAULT_MAX_SEND_BACKS) delete next.maxSendBacks
  else next.maxSendBacks = Math.min(10, Math.max(1, n))
  emit('update', next)
}

// Development phases: the step runs once per phase when the item has a confirmed phase plan.
const hasCode = computed(() => props.step.tasks.some(x => x.capability === 'code-change'))
function setRepeat(on: boolean | null) {
  const next = { ...props.step }
  if (on) next.repeatPerPhase = true
  else delete next.repeatPerPhase
  emit('update', next)
}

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
  <div class="field-stack" data-testid="step-editor">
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
    <template v-if="hasCode || step.repeatPerPhase">
      <v-switch
        :model-value="!!step.repeatPerPhase"
        :readonly="readonly"
        color="primary"
        inset
        hide-details
        :label="t('workflowEditor.repeatPerPhase')"
        data-testid="step-repeat-per-phase"
        @update:model-value="setRepeat"
      />
      <p class="text-caption text-medium-emphasis mb-2">{{ t('workflowEditor.repeatPerPhaseHint') }}</p>
    </template>
    <template v-if="earlierSteps.length">
      <div class="text-body-2 font-weight-medium mt-4 mb-1">{{ t('workflowEditor.sendBackTo') }}</div>
      <p class="text-caption text-medium-emphasis mb-2">{{ t('workflowEditor.sendBackToHint') }}</p>
      <v-select
        :model-value="step.sendBackTo ?? []"
        :items="sendBackItems"
        :readonly="readonly"
        multiple
        chips
        closable-chips
        :label="t('workflowEditor.sendBackTo')"
        data-testid="step-send-back"
        @update:model-value="setSendBack"
      />
      <v-text-field
        v-if="step.sendBackTo?.length"
        :model-value="step.maxSendBacks ?? DEFAULT_MAX_SEND_BACKS"
        type="number"
        min="1"
        max="10"
        :readonly="readonly"
        :label="t('workflowEditor.maxSendBacks')"
        data-testid="step-max-send-backs"
        @update:model-value="setMaxSendBacks"
      />
    </template>
  </div>
</template>
