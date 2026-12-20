<script setup lang="ts">
import { computed, ref, useDateFormat, useI18n } from '#imports'
import { safeUrl, type DeployData, type DeployStep, type TaskInput } from '@yoda/shared'
import { localized } from '~/utils/localized'

/**
 * นำขึ้นระบบ (task views §4.9, phase C): whether the release was approved (the earlier approval tasks), the runbook as
 * a timed checklist (a tick records the time), links (http and https only) and "ถอยกลับ…", which records a rollback
 * with its reason. The steps start from the view's defaults; people add, edit and remove them.
 */
const props = defineProps<{ modelValue: DeployData; inputs?: TaskInput[]; disabled?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [DeployData] }>()
const { t, locale } = useI18n()
const { dateTime } = useDateFormat()

const set = (patch: Partial<DeployData>) => emit('update:modelValue', { ...props.modelValue, ...patch })
const setStep = (i: number, patch: Partial<DeployStep>) => set({ steps: props.modelValue.steps.map((s, n) => (n === i ? { ...s, ...patch } : s)) })
const tick = (i: number, on: boolean) => setStep(i, { doneAt: on ? new Date().toISOString() : null })
const addStep = () => set({ steps: [...props.modelValue.steps, { text: '', doneAt: null }] })
const removeStep = (i: number) => set({ steps: props.modelValue.steps.filter((_, n) => n !== i) })

const approvals = computed(() => (props.inputs ?? []).filter(i => i.result.decision).map(i => ({ key: i.templateTaskKey, title: localized(i.title, locale.value), ok: i.result.decision === 'approve' })))
const done = computed(() => props.modelValue.steps.filter(s => s.doneAt).length)

const linkTitle = ref('')
const linkUrl = ref('')
const linkError = computed(() => (linkUrl.value.trim() && !safeUrl(linkUrl.value) ? t('taskView.deploy.linkInvalid') : ''))
function addLink() {
  const url = safeUrl(linkUrl.value)
  if (!url || props.modelValue.links.length >= 10) return
  set({ links: [...props.modelValue.links, { title: linkTitle.value.trim().slice(0, 200), url }] })
  linkTitle.value = ''
  linkUrl.value = ''
}
const removeLink = (i: number) => set({ links: props.modelValue.links.filter((_, n) => n !== i) })

const rollbackOpen = ref(false)
const rollbackReason = ref('')
function openRollback() {
  rollbackReason.value = props.modelValue.rollback?.reason ?? ''
  rollbackOpen.value = true
}
function saveRollback() {
  if (!rollbackReason.value.trim()) return
  set({ rollback: { reason: rollbackReason.value.trim().slice(0, 2000), at: props.modelValue.rollback?.at ?? new Date().toISOString() } })
  rollbackOpen.value = false
}
</script>

<template>
  <div class="vf" data-testid="deploy-form">
    <section v-if="approvals.length" class="dp__approvals" data-testid="deploy-approvals">
      <div v-for="a in approvals" :key="a.key" class="dp__approval">
        <v-icon :icon="a.ok ? 'mdi-check-decagram' : 'mdi-alert-decagram-outline'" :color="a.ok ? 'success' : 'warning'" size="20" aria-hidden="true" />
        <span>{{ a.ok ? t('taskView.deploy.approved', { title: a.title }) : t('taskView.deploy.notApproved', { title: a.title }) }}</span>
      </div>
    </section>

    <section>
      <div class="d-flex align-center flex-wrap ga-2">
        <h3 class="vf__h me-auto">{{ t('taskView.deploy.runbook') }}</h3>
        <span class="text-body-2 text-medium-emphasis tabular-nums" data-testid="deploy-count">{{ t('taskView.deploy.count', { done, total: modelValue.steps.length }) }}</span>
      </div>
      <p class="vf__hint">{{ t('taskView.deploy.runbookHint') }}</p>
      <ol class="dp__steps">
        <li v-for="(s, i) in modelValue.steps" :key="i" :class="{ 'dp__step--done': s.doneAt }" data-testid="deploy-step">
          <v-checkbox-btn :model-value="!!s.doneAt" :disabled="disabled || !s.text.trim()" color="success" :aria-label="s.text || t('taskView.deploy.step')" data-testid="deploy-tick" @update:model-value="(v: boolean) => tick(i, v)" />
          <v-text-field :model-value="s.text" :aria-label="t('taskView.deploy.step')" maxlength="500" :disabled="disabled || !!s.doneAt" hide-details density="compact" data-testid="deploy-step-text" @update:model-value="(v: string) => setStep(i, { text: v })" />
          <span v-if="s.doneAt" class="dp__at tabular-nums" data-testid="deploy-step-at">{{ dateTime(s.doneAt) }}</span>
          <v-btn icon="mdi-close" size="small" variant="text" :disabled="disabled" :aria-label="t('taskView.remove')" @click="removeStep(i)" />
        </li>
      </ol>
      <v-btn variant="text" size="small" color="primary" prepend-icon="mdi-plus" :disabled="disabled || modelValue.steps.length >= 30" data-testid="deploy-step-add" @click="addStep">{{ t('taskView.deploy.addStep') }}</v-btn>
    </section>

    <section class="mt-6" data-testid="deploy-links">
      <h3 class="vf__h">{{ t('taskView.deploy.links') }}</h3>
      <p class="vf__hint">{{ t('taskView.deploy.linksHint') }}</p>
      <ul v-if="modelValue.links.length" class="dp__links">
        <li v-for="(l, i) in modelValue.links" :key="i" data-testid="deploy-link">
          <v-icon icon="mdi-link-variant" size="16" aria-hidden="true" />
          <a v-if="safeUrl(l.url)" :href="safeUrl(l.url)!" target="_blank" rel="noopener noreferrer">{{ l.title || l.url }}</a>
          <v-btn icon="mdi-close" size="x-small" variant="text" :disabled="disabled" :aria-label="t('taskView.remove')" @click="removeLink(i)" />
        </li>
      </ul>
      <div class="dp__add">
        <v-text-field v-model="linkTitle" :label="t('taskView.deploy.linkTitle')" maxlength="200" :disabled="disabled" hide-details density="compact" />
        <v-text-field v-model="linkUrl" :label="t('taskView.deploy.linkUrl')" placeholder="https://" maxlength="2000" :disabled="disabled" :error-messages="linkError ? [linkError] : []" density="compact" data-testid="deploy-link-url" @keydown.enter.prevent="addLink" />
        <v-btn variant="outlined" size="small" :disabled="disabled || !safeUrl(linkUrl) || modelValue.links.length >= 10" data-testid="deploy-link-add" @click="addLink">{{ t('taskView.deploy.addLink') }}</v-btn>
      </div>
    </section>

    <section class="mt-4">
      <v-alert v-if="modelValue.rollback" type="warning" variant="tonal" density="compact" class="mb-2" data-testid="deploy-rollback">
        <div class="font-weight-medium">{{ t('taskView.deploy.rolledBack', { time: dateTime(modelValue.rollback.at) }) }}</div>
        <div style="white-space: pre-wrap">{{ modelValue.rollback.reason }}</div>
      </v-alert>
      <div class="d-flex flex-wrap ga-2">
        <v-btn variant="outlined" color="warning" size="small" prepend-icon="mdi-undo-variant" :disabled="disabled" data-testid="deploy-rollback-btn" @click="openRollback">{{ modelValue.rollback ? t('taskView.deploy.editRollback') : t('taskView.deploy.rollback') }}</v-btn>
        <v-btn v-if="modelValue.rollback" variant="text" size="small" :disabled="disabled" @click="set({ rollback: null })">{{ t('taskView.deploy.clearRollback') }}</v-btn>
      </div>
    </section>

    <AppDialog v-model="rollbackOpen" :title="t('taskView.deploy.rollbackTitle')" :dirty="!!rollbackReason.trim()" data-testid="deploy-rollback-dialog">
      <p class="text-body-2 text-medium-emphasis mb-3">{{ t('taskView.deploy.rollbackHint') }}</p>
      <v-textarea v-model="rollbackReason" :label="t('taskView.deploy.rollbackReason')" rows="3" auto-grow maxlength="2000" autofocus data-testid="deploy-rollback-reason" />
      <template #actions>
        <v-btn variant="text" @click="rollbackOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="warning" variant="flat" :disabled="!rollbackReason.trim()" data-testid="deploy-rollback-save" @click="saveRollback">{{ t('taskView.deploy.rollbackSave') }}</v-btn>
      </template>
    </AppDialog>
  </div>
</template>

<style scoped>
.dp__approvals { display: flex; flex-direction: column; gap: 6px; margin-bottom: 16px; }
.dp__approval { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-radius: 8px; background: rgb(var(--v-theme-surface-light)); font-size: .875rem; overflow-wrap: anywhere; }
.dp__steps { list-style: none; margin: 0; padding: 0; counter-reset: step; }
.dp__steps li { display: flex; align-items: center; gap: 6px; margin-bottom: 4px; }
.dp__steps li > .v-input { flex: 1; min-width: 0; }
.dp__steps li > .v-selection-control { flex: none; }
.dp__step--done :deep(input) { text-decoration: line-through; }
.dp__at { flex: none; font-size: .75rem; color: rgba(var(--v-theme-on-surface), .72); }
.dp__links { list-style: none; margin: 0 0 8px; padding: 0; }
.dp__links li { display: flex; align-items: center; gap: 6px; font-size: .875rem; overflow-wrap: anywhere; }
.dp__add { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.5fr) auto; gap: var(--field-gap) 8px; align-items: start; }
@media (max-width: 767px) {
  .dp__add { grid-template-columns: minmax(0, 1fr); }
  .dp__at { display: none; }
}
</style>
