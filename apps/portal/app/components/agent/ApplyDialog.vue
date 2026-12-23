<script setup lang="ts">
import type { AgentApplyView, AgentTask, WaitingDraft } from '@yoda/shared'
import { localized } from '~/utils/localized'
import { agentErrorText } from '~/utils/agentTasks'
import { actionsToSend, type EditableAction } from '~/utils/agentApply'
import { waitingDraftOf } from '~/utils/waitingDraft'

/**
 * "ใช้ผลนี้กับงาน" (1.50.0): the AI's draft of what a runner's result changes on the work item's current step, as a
 * preview a person edits, keeps or leaves out part by part: a task's result (before → after, with the runner's files),
 * answers to open questions, a send-back when information is missing, follow-up work. Only a task's assignee applies
 * its result; approvals and reviews are listed as people's to decide. Opening it makes the draft when there is none.
 */
const props = defineProps<{ modelValue: boolean; task: AgentTask }>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean]; applied: [] }>()

const { t, te, locale } = useI18n()
const api = useApi()
const view = ref<AgentApplyView | null>(null)
const actions = ref<EditableAction[]>([])
const loading = ref(false)
const drafting = ref(false)
const saving = ref(false)
const error = ref('')
/** Files or an AI's result in the person's own task draft that applying would delete: they confirm first. */
const waiting = ref<WaitingDraft | null>(null)
let agreed: string[] = []
const showDiff = ref<Record<string, boolean>>({})

const taskOf = (id: string) => view.value?.tasks.find(x => x.id === id) ?? null
const questionOf = (id: string) => view.value?.discussions.find(d => d.id === id)?.question ?? ''
const stepName = (key: string) => {
  const s = view.value?.sendBackTo.find(x => x.key === key)
  return s ? localized(s.name, locale.value) : key
}
const fileOf = (id: string) => view.value?.files.find(f => f.id === id) ?? null
const skipped = computed(() => (view.value?.tasks ?? []).filter(x => x.skip && x.skip !== 'not_open'))
const draft = computed(() => view.value?.apply ?? null)
const applied = computed(() => draft.value?.state === 'applied')
const sendBack = computed(() => actions.value.some(a => a.include && a.kind === 'send_back'))
const toSend = computed(() => actionsToSend(actions.value))
const dirty = computed(() => JSON.stringify(toSend.value) !== JSON.stringify(draft.value?.actions ?? []))

/** Can the viewer apply this action (the server checks again)? */
function mayApply(a: EditableAction): boolean {
  if (a.kind === 'task_result') return !!taskOf(a.taskId)?.mine
  if (a.kind === 'send_back') return !!view.value?.canSendBack
  return true
}

function edit(v: AgentApplyView) {
  view.value = v
  actions.value = (v.apply?.actions ?? []).map(a => ({ ...a, include: true }))
  for (const a of actions.value) if (!mayApply(a)) a.include = false
}

async function load() {
  loading.value = true
  error.value = ''
  waiting.value = null
  agreed = []
  try {
    const v = await api<AgentApplyView>(`/agent-tasks/${props.task.id}/apply`)
    const needsDraft = !v.apply || v.stale || v.apply.state === 'discarded' || v.apply.state === 'failed'
    if (needsDraft && v.canDraft) {
      edit(v)
      await redraft()
    } else edit(v)
  } catch (e) {
    error.value = agentErrorText(e, t, te)
  } finally {
    loading.value = false
  }
}

async function redraft() {
  drafting.value = true
  error.value = ''
  try {
    edit(await api<AgentApplyView>(`/agent-tasks/${props.task.id}/apply/draft`, { method: 'POST' }))
  } catch (e) {
    error.value = agentErrorText(e, t, te)
  } finally {
    drafting.value = false
  }
}

async function apply(drop: string[] = []) {
  saving.value = true
  error.value = ''
  waiting.value = null
  // Several tasks are refused one at a time: what was agreed for the first still counts for the next.
  agreed = [...new Set([...agreed, ...drop])]
  try {
    await api(`/agent-tasks/${props.task.id}/apply`, { method: 'POST', body: { actions: toSend.value, ...(agreed.length ? { dropDraft: agreed } : {}) } })
    emit('applied')
    emit('update:modelValue', false)
  } catch (e) {
    waiting.value = waitingDraftOf(e)
    if (!waiting.value) error.value = agentErrorText(e, t, te)
  } finally {
    saving.value = false
  }
}

async function discard() {
  saving.value = true
  error.value = ''
  try {
    await api(`/agent-tasks/${props.task.id}/apply/discard`, { method: 'POST' })
    emit('applied')
    emit('update:modelValue', false)
  } catch (e) {
    error.value = agentErrorText(e, t, te)
  } finally {
    saving.value = false
  }
}

/** A send-back goes without results: choosing it leaves them out. */
function toggle(a: EditableAction, on: boolean | null) {
  a.include = !!on
  if (a.kind === 'send_back' && a.include) for (const x of actions.value) if (x.kind === 'task_result') x.include = false
  if (a.kind === 'task_result' && a.include) for (const x of actions.value) if (x.kind === 'send_back') x.include = false
}

function toggleFile(a: EditableAction, id: string) {
  if (a.kind !== 'task_result') return
  a.attachmentIds = a.attachmentIds.includes(id) ? a.attachmentIds.filter(x => x !== id) : [...a.attachmentIds, id]
}

const keyOf = (a: EditableAction, i: number) => `${a.kind}-${i}`

watch(() => props.modelValue, (open) => { if (open) void load() }, { immediate: true })
</script>

<template>
  <AppDialog
    :model-value="modelValue"
    size="editor"
    :title="t('agentTasks.apply.title')"
    :busy="saving || drafting"
    :dirty="dirty"
    scrollable
    data-testid="agent-apply-dialog"
    @update:model-value="v => emit('update:modelValue', v)"
  >
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="agent-apply-error">{{ error }}</v-alert>
    <TaskWaitingDraft v-if="waiting" :waiting="waiting" :busy="saving" class="mb-3" @confirm="apply" />
    <div v-if="loading || drafting" class="agent-apply__wait text-body-2 text-medium-emphasis" data-testid="agent-apply-drafting">
      <v-progress-circular indeterminate size="20" width="2" color="primary" />
      {{ t(drafting ? 'agentTasks.apply.drafting' : 'agentTasks.apply.loading') }}
    </div>
    <template v-else-if="view">
      <p v-if="view.step" class="text-body-2 mb-2">
        {{ t('agentTasks.apply.intro', { step: localized(view.step.name, locale) }) }}
      </p>
      <v-alert v-else type="info" variant="tonal" density="compact" class="mb-3">{{ t('agentTasks.apply.notActive') }}</v-alert>

      <div v-if="draft" class="agent-apply__meta text-caption text-medium-emphasis mb-2">
        <v-chip size="x-small" :color="draft.confidence === 'high' ? 'success' : 'warning'" variant="tonal">{{ t(`agentTasks.apply.confidence.${draft.confidence}`) }}</v-chip>
        <span v-if="draft.source === 'fallback'">{{ t('agentTasks.apply.fallback') }}</span>
        <span v-if="draft.hold === 'cancelled'">{{ t('agentTasks.apply.wasCancelled') }}</span>
      </div>
      <v-alert v-if="draft?.missing.length" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="agent-apply-missing">
        {{ t('agentTasks.apply.missing') }}
        <ul class="agent-apply__list"><li v-for="m in draft.missing" :key="m">{{ m }}</li></ul>
      </v-alert>
      <v-alert v-if="applied" type="success" variant="tonal" density="compact" class="mb-3">{{ t('agentTasks.apply.alreadyApplied') }}</v-alert>

      <p v-if="!actions.length && draft && !applied" class="text-body-2 text-medium-emphasis" data-testid="agent-apply-empty">{{ t('agentTasks.apply.nothing') }}</p>

      <section v-for="(a, i) in actions" :key="keyOf(a, i)" class="agent-apply__item field-stack" :class="{ 'agent-apply__item--off': !a.include }" data-testid="agent-apply-action" :data-kind="a.kind">
        <div class="agent-apply__item-head">
          <v-checkbox-btn
            :model-value="a.include"
            :disabled="applied || !mayApply(a) || (a.kind === 'task_result' && sendBack)"
            :aria-label="t('agentTasks.apply.include')"
            density="compact"
            @update:model-value="v => toggle(a, v)"
          />
          <v-icon :icon="{ task_result: 'mdi-check-circle-outline', answer: 'mdi-forum-outline', send_back: 'mdi-undo-variant', follow_up: 'mdi-plus-box-multiple-outline' }[a.kind]" size="18" aria-hidden="true" />
          <span class="font-weight-medium">
            <template v-if="a.kind === 'task_result'">{{ t('agentTasks.apply.kind.task_result', { task: taskOf(a.taskId) ? localized(taskOf(a.taskId)!.title, locale) : '' }) }}</template>
            <template v-else-if="a.kind === 'answer'">{{ t('agentTasks.apply.kind.answer') }}</template>
            <template v-else-if="a.kind === 'send_back'">{{ t('agentTasks.apply.kind.send_back', { step: stepName(a.toStep) }) }}</template>
            <template v-else>{{ t('agentTasks.apply.kind.follow_up') }}</template>
          </span>
        </div>

        <template v-if="a.kind === 'task_result'">
          <p class="text-caption text-medium-emphasis mb-3">
            {{ taskOf(a.taskId)?.assigneeName ? t('agentTasks.apply.assignee', { name: taskOf(a.taskId)!.assigneeName }) : t('agentTasks.apply.unassigned') }}
            <template v-if="!taskOf(a.taskId)?.mine"> · {{ t('agentTasks.apply.onlyAssignee') }}</template>
          </p>
          <v-textarea v-model="a.text" :label="t('agentTasks.apply.after')" rows="5" auto-grow max-rows="16" maxlength="50000" :disabled="applied || !a.include" hide-details class="mb-1" data-testid="agent-apply-text" />
          <div v-if="view.files.length" class="agent-apply__files">
            <span class="text-caption text-medium-emphasis">{{ t('agentTasks.apply.files') }}</span>
            <v-chip
              v-for="f in view.files"
              :key="f.id"
              size="small"
              :variant="a.attachmentIds.includes(f.id) ? 'flat' : 'outlined'"
              :color="a.attachmentIds.includes(f.id) ? 'primary' : undefined"
              :prepend-icon="a.attachmentIds.includes(f.id) ? 'mdi-paperclip' : 'mdi-paperclip-off'"
              :disabled="applied || !a.include"
              @click="toggleFile(a, f.id)"
            >{{ fileOf(f.id)?.title }}</v-chip>
          </div>
          <v-btn variant="text" size="small" color="primary" class="px-1" :prepend-icon="showDiff[keyOf(a, i)] ? 'mdi-chevron-down' : 'mdi-chevron-right'" data-testid="agent-apply-diff-toggle" @click="showDiff[keyOf(a, i)] = !showDiff[keyOf(a, i)]">
            {{ t('agentTasks.apply.diff') }}
          </v-btn>
          <div v-if="showDiff[keyOf(a, i)]" class="mt-1" data-testid="agent-apply-diff">
            <p v-if="!taskOf(a.taskId)?.currentText" class="text-caption text-medium-emphasis mb-1">{{ t('agentTasks.apply.noBefore') }}</p>
            <KnowledgeVersionDiff old-title="" new-title="" :old-body="taskOf(a.taskId)?.currentText ?? ''" :new-body="a.text" :old-label="t('agentTasks.apply.before')" :new-label="t('agentTasks.apply.after')" />
          </div>
        </template>
        <template v-else-if="a.kind === 'answer'">
          <blockquote class="agent-apply__quote text-body-2">{{ questionOf(a.discussionId) }}</blockquote>
          <v-textarea v-model="a.text" :label="t('agentTasks.apply.answer')" rows="3" auto-grow maxlength="10000" :disabled="applied || !a.include" hide-details />
        </template>
        <template v-else-if="a.kind === 'send_back'">
          <p class="text-caption text-medium-emphasis mb-1">{{ view.canSendBack ? t('agentTasks.apply.sendBackNote') : t('agentTasks.apply.sendBackNotYours') }}</p>
          <v-textarea v-model="a.reason" :label="t('agentTasks.apply.reason')" rows="3" auto-grow maxlength="4000" :disabled="applied || !a.include" hide-details />
        </template>
        <template v-else>
          <v-text-field v-model="a.title" :label="t('agentTasks.apply.followTitle')" maxlength="200" :disabled="applied || !a.include" hide-details class="mb-2" />
          <v-textarea v-model="a.description" :label="t('agentTasks.apply.followDescription')" rows="2" auto-grow maxlength="10000" :disabled="applied || !a.include" hide-details />
          <p class="text-caption text-medium-emphasis mt-1 mb-0">{{ t('agentTasks.apply.followNote') }}</p>
        </template>
      </section>

      <div v-if="skipped.length" class="agent-apply__skipped" data-testid="agent-apply-skipped">
        <h3 class="text-subtitle-2 mb-1">{{ t('agentTasks.apply.peopleDecide') }}</h3>
        <ul class="agent-apply__list text-body-2">
          <li v-for="x in skipped" :key="x.id">{{ localized(x.title, locale) }} — {{ t(`agentTasks.apply.skip.${x.skip}`) }}</li>
        </ul>
      </div>
    </template>

    <template #actions>
      <v-btn v-if="draft && draft.state === 'draft' && view?.canDraft" variant="text" color="error" :disabled="saving || drafting" data-testid="agent-apply-discard" @click="discard">{{ t('agentTasks.apply.discard') }}</v-btn>
      <v-btn v-if="view?.canDraft && !applied" variant="text" :disabled="saving || drafting" prepend-icon="mdi-refresh" data-testid="agent-apply-redraft" @click="redraft">{{ t('agentTasks.apply.redraft') }}</v-btn>
      <v-spacer />
      <v-btn variant="text" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn v-if="!applied" color="primary" variant="flat" :loading="saving" :disabled="!toSend.length || drafting || draft?.state !== 'draft'" data-testid="agent-apply-submit" @click="apply()">{{ t('agentTasks.apply.submit') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.agent-apply__wait { display: flex; align-items: center; gap: 8px; padding: 24px 0; }
.agent-apply__meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.agent-apply__item { padding: 12px; margin-bottom: 12px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 6px; }
.agent-apply__item--off { opacity: .6; }
.agent-apply__item-head { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
/* The selection control grows (`flex: 1 0`) and would push the icon and title to the far right. */
.agent-apply__item-head > .v-selection-control { flex: none; }
.agent-apply__files { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 6px 0; }
.agent-apply__quote { margin: 0 0 8px; padding: 4px 10px; border-left: 3px solid rgba(var(--v-theme-on-surface), .2); white-space: pre-wrap; overflow-wrap: anywhere; }
.agent-apply__list { padding-left: 1.25rem; margin: 4px 0 0; }
.agent-apply__skipped { margin-top: 8px; }
</style>
