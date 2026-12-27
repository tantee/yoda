<script setup lang="ts">
import type { ActionKind, Discussion, Person, TopicAction, TopicFollowUp } from '@yoda/shared'
import { entryHref } from '~/utils/knowledgeView'

/**
 * สิ่งที่ต้องทำต่อ (1.58): the actions that follow a topic's decision or minutes. AI proposals wait for the topic's
 * owner, a meeting chair or a PM to confirm, edit or reject; confirmed ones become work items, tasks, follow-up topics,
 * to-dos (in the owner's งานของฉัน) or decision entries. A topic finishes when its actions are done, or is closed
 * with a reason.
 */
const props = defineProps<{ discussion: Discussion; meetingItemId?: string | null }>()
const emit = defineEmits<{ changed: [] }>()

const { t } = useI18n()
const api = useApi()
const { date } = useDateFormat()
const { me } = useMe()
const followUp = ref<TopicFollowUp | null>(null)
const actions = ref<TopicAction[]>([])
const people = ref<Person[]>([])
const busy = ref<string | null>(null)
const error = ref('')
const editOpen = ref(false)
const editing = ref<TopicAction | null>(null)
const form = reactive({ kind: 'todo' as ActionKind, title: '', details: '', ownerId: null as string | null, dueDate: '' })
const formTried = ref(false)
const closeOpen = ref(false)
const closeReason = ref('')
const closeTried = ref(false)

const KIND_ICON: Record<ActionKind, string> = { work_item: 'mdi-briefcase-plus-outline', task: 'mdi-checkbox-marked-circle-plus-outline', topic: 'mdi-forum-plus-outline', todo: 'mdi-format-list-checks', knowledge: 'mdi-book-plus-outline' }
const STATE_COLOR: Record<string, string> = { proposed: 'ai', open: 'primary', done: 'success', cancelled: 'grey', rejected: 'grey' }
const kinds = computed(() => (['todo', 'work_item', 'topic', 'knowledge', ...(props.discussion.workItemId ? ['task'] : [])] as ActionKind[]).map(k => ({ value: k, title: t(`topicActions.kind.${k}`) })))
const peopleItems = computed(() => people.value.filter(p => p.isStaff).map(p => ({ value: p.id, title: p.displayName })))
const visible = computed(() => actions.value.filter(a => a.state !== 'rejected'))
const canManage = computed(() => !!followUp.value?.canManage)
const decided = computed(() => props.discussion.state === 'decided')

async function load() {
  try {
    const r = await api<{ followUp: TopicFollowUp; actions: TopicAction[] }>(`/discussions/${props.discussion.id}/actions`)
    followUp.value = r.followUp
    actions.value = r.actions
  } catch (e) {
    error.value = t(errorKey(e))
  }
}
onMounted(async () => {
  await load()
  if (canManage.value) people.value = await api<Person[]>('/people').catch(() => [])
})
watch(() => [props.discussion.state, props.discussion.updatedAt], load)
defineExpose({ load })

async function act(a: TopicAction | null, path: string, body?: Record<string, unknown>) {
  busy.value = a?.id ?? path
  error.value = ''
  try {
    await api(path, { method: 'POST', body })
    await load()
    emit('changed')
    return true
  } catch (e) {
    const reason = (e as { data?: { reason?: string } }).data?.reason
    error.value = reason ? t(`topicActions.refused.${reason}`, t(errorKey(e))) : t(errorKey(e))
    return false
  } finally {
    busy.value = null
  }
}
function openAdd() {
  editing.value = null
  Object.assign(form, { kind: 'todo', title: '', details: '', ownerId: null, dueDate: '' })
  formTried.value = false
  editOpen.value = true
}
function openEdit(a: TopicAction) {
  editing.value = a
  Object.assign(form, { kind: a.kind, title: a.title, details: a.details, ownerId: a.ownerId, dueDate: a.dueDate ?? '' })
  formTried.value = false
  editOpen.value = true
}
const needsOwner = computed(() => form.kind === 'todo' || form.kind === 'task')
async function submitForm(confirmToo: boolean) {
  formTried.value = true
  if (!form.title.trim() || (confirmToo && needsOwner.value && !form.ownerId)) return
  busy.value = 'form'
  error.value = ''
  try {
    const body = { kind: form.kind, title: form.title.trim(), details: form.details, ownerId: form.ownerId, dueDate: form.dueDate || null }
    if (editing.value) {
      await api(`/actions/${editing.value.id}`, { method: 'PATCH', body: editing.value.state === 'proposed' ? body : { title: body.title, details: body.details, ownerId: body.ownerId, dueDate: body.dueDate } })
      if (confirmToo && editing.value.state === 'proposed') await api(`/actions/${editing.value.id}/confirm`, { method: 'POST' })
    } else {
      await api(`/discussions/${props.discussion.id}/actions`, {
        method: 'POST',
        body: { ...body, ...(form.kind === 'task' ? { workItemId: props.discussion.workItemId } : {}), ...(props.meetingItemId ? { agendaItemId: props.meetingItemId } : {}), confirm: confirmToo },
      })
    }
    editOpen.value = false
    await load()
    emit('changed')
  } catch (e) {
    const reason = (e as { data?: { reason?: string } }).data?.reason
    error.value = reason ? t(`topicActions.refused.${reason}`, t(errorKey(e))) : t(errorKey(e))
  } finally {
    busy.value = null
  }
}
async function close() {
  closeTried.value = true
  if (!closeReason.value.trim()) return
  if (await act(null, `/discussions/${props.discussion.id}/close`, { reason: closeReason.value.trim() })) closeOpen.value = false
}
function linkOf(a: TopicAction): string | null {
  if (a.workItemId) return `/work-items/${a.workItemId}`
  if (a.followDiscussionId) return `/discussions/${a.followDiscussionId}`
  if (a.knowledgeId) return entryHref(a.projectId, a.knowledgeId)
  return null
}
</script>

<template>
  <v-card data-testid="topic-actions">
    <div class="card-head">
      <h2><v-icon icon="mdi-arrow-right-bold-box-outline" size="20" class="mr-1" aria-hidden="true" />{{ t('topicActions.title') }}</h2>
      <v-chip v-if="followUp && followUp.stage !== 'none'" size="x-small" :color="followUp.stage === 'finished' ? 'success' : followUp.stage === 'proposed' ? 'ai' : 'primary'" variant="tonal" data-testid="followup-stage">
        {{ t(`topicActions.stage.${followUp.stage}`) }}
      </v-chip>
    </div>
    <div class="card-body">
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="actions-error">{{ error }}</v-alert>
      <div v-if="followUp?.proposing" class="text-body-2 mb-3" data-testid="actions-proposing"><v-progress-circular indeterminate size="16" width="2" class="mr-2" />{{ t('topicActions.proposing') }}</div>
      <v-alert v-if="followUp?.overdue" type="warning" variant="tonal" density="compact" class="mb-3">{{ t('topicActions.overdue', { n: followUp.overdue }) }}</v-alert>
      <v-alert v-if="followUp?.closedAt" type="info" variant="tonal" density="compact" class="mb-3" data-testid="topic-closed">
        {{ t('topicActions.closed', { name: followUp.closedByName ?? '', reason: followUp.closedReason ?? '' }) }}
      </v-alert>
      <p v-if="!visible.length && !followUp?.proposing" class="text-body-2 text-medium-emphasis mb-2">{{ decided ? t('topicActions.noneDecided') : t('topicActions.noneYet') }}</p>
      <div v-else class="act-table-wrap">
        <table class="act-table" data-testid="actions-table">
          <thead>
            <tr><th>{{ t('topicActions.cols.what') }}</th><th>{{ t('topicActions.cols.owner') }}</th><th>{{ t('topicActions.cols.due') }}</th><th>{{ t('topicActions.cols.state') }}</th><th /></tr>
          </thead>
          <tbody>
            <tr v-for="a in visible" :key="a.id" :class="{ 'act--proposed': a.state === 'proposed' }" data-testid="action-row">
              <td>
                <div class="d-flex align-start ga-2">
                  <v-icon :icon="KIND_ICON[a.kind]" size="18" class="mt-1" :title="t(`topicActions.kind.${a.kind}`)" />
                  <div class="min-w-0">
                    <NuxtLink v-if="linkOf(a)" :to="linkOf(a)!">{{ a.title }}</NuxtLink>
                    <span v-else>{{ a.title }}</span>
                    <div class="text-caption text-medium-emphasis">
                      {{ t(`topicActions.kind.${a.kind}`) }}
                      <template v-if="a.templateKey && a.kind === 'work_item'"> · {{ t('topicActions.workflow', { key: a.templateKey }) }}</template>
                      <template v-if="a.agendaTitle"> · {{ a.agendaTitle }}</template>
                      <template v-if="a.source === 'ai'"> · <span class="text-ai">{{ t('topicActions.byAi') }}</span></template>
                      <template v-if="a.autoNote === 'auto'"> · {{ t('topicActions.auto') }}</template>
                    </div>
                  </div>
                </div>
              </td>
              <td class="act__owner" :data-label="t('topicActions.cols.owner')">{{ a.ownerName ?? '—' }}</td>
              <td :class="{ 'text-error': a.overdue }" class="text-no-wrap" :data-label="t('topicActions.cols.due')">{{ a.dueDate ? date(a.dueDate) : '—' }}</td>
              <td><v-chip size="x-small" :color="a.overdue ? 'error' : STATE_COLOR[a.state]" variant="tonal">{{ a.overdue ? t('topicActions.overdueChip') : t(`topicActions.state.${a.state}`) }}</v-chip></td>
              <td class="act__buttons text-right text-no-wrap">
                <template v-if="a.state === 'proposed' && canManage">
                  <v-btn size="small" color="primary" variant="tonal" :loading="busy === a.id" data-testid="action-confirm" @click="act(a, `/actions/${a.id}/confirm`)">{{ t('topicActions.confirm') }}</v-btn>
                  <v-btn size="small" variant="text" icon="mdi-pencil-outline" :aria-label="t('topicActions.edit')" @click="openEdit(a)" />
                  <v-btn size="small" variant="text" icon="mdi-close" :aria-label="t('topicActions.reject')" data-testid="action-reject" @click="act(a, `/actions/${a.id}/reject`)" />
                </template>
                <template v-else-if="a.state === 'open' && (canManage || a.ownerId === me?.id)">
                  <v-btn v-if="a.kind === 'todo' || a.kind === 'task'" size="small" variant="tonal" color="success" :loading="busy === a.id" data-testid="action-done" @click="act(a, `/actions/${a.id}/done`)">{{ t('topicActions.done') }}</v-btn>
                  <v-btn v-if="canManage" size="small" variant="text" icon="mdi-pencil-outline" :aria-label="t('topicActions.edit')" @click="openEdit(a)" />
                  <v-btn v-if="canManage" size="small" variant="text" icon="mdi-cancel" :aria-label="t('topicActions.cancel')" @click="act(a, `/actions/${a.id}/cancel`, { reason: t('topicActions.cancelledByManager') })" />
                </template>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="canManage" class="d-flex flex-wrap ga-2 mt-3">
        <v-btn size="small" variant="tonal" prepend-icon="mdi-plus" data-testid="action-add" @click="openAdd">{{ t('topicActions.add') }}</v-btn>
        <v-btn v-if="decided" size="small" variant="text" prepend-icon="mdi-creation-outline" :loading="busy === 'propose'" data-testid="action-propose" @click="act(null, `/discussions/${discussion.id}/actions/propose`)">{{ t('topicActions.proposeAgain') }}</v-btn>
        <v-spacer />
        <v-btn v-if="decided && followUp && !followUp.closedAt && followUp.stage !== 'finished'" size="small" variant="text" prepend-icon="mdi-flag-checkered" data-testid="topic-close" @click="closeReason = ''; closeTried = false; closeOpen = true">{{ t('topicActions.closeTopic') }}</v-btn>
      </div>
    </div>

    <AppDialog v-model="editOpen" :title="editing ? t('topicActions.edit') : t('topicActions.add')" size="form" :busy="busy === 'form'">
      <v-select v-model="form.kind" :items="kinds" :label="t('topicActions.kindLabel')" :disabled="!!editing && editing.state !== 'proposed'" data-testid="action-kind" />
      <v-text-field v-model="form.title" :label="t('topicActions.titleLabel')" maxlength="300" :error-messages="formTried && !form.title.trim() ? [t('topicActions.titleMissing')] : []" data-testid="action-title" />
      <v-textarea v-model="form.details" :label="t('topicActions.details')" rows="2" auto-grow />
      <v-autocomplete v-model="form.ownerId" :items="peopleItems" :label="t('topicActions.owner')" clearable :error-messages="formTried && needsOwner && !form.ownerId ? [t('topicActions.ownerMissing')] : []" data-testid="action-owner" />
      <v-text-field v-model="form.dueDate" type="date" :label="t('topicActions.due')" data-testid="action-due" />
      <template #actions>
        <v-btn variant="text" @click="editOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn v-if="!editing || editing.state !== 'proposed'" variant="tonal" :loading="busy === 'form'" @click="submitForm(false)">{{ editing ? t('common.save') : t('topicActions.saveAsProposal') }}</v-btn>
        <v-btn v-if="!editing || editing.state === 'proposed'" color="primary" :loading="busy === 'form'" data-testid="action-save-confirm" @click="submitForm(true)">{{ t('topicActions.saveConfirm') }}</v-btn>
      </template>
    </AppDialog>
    <ConfirmDialog
      v-model="closeOpen"
      :title="t('topicActions.closeTitle')"
      :text="t('topicActions.closeText')"
      :confirm-label="t('topicActions.closeTopic')"
      :busy="!!busy"
      :dirty="!!closeReason.trim()"
      confirm-testid="topic-close-submit"
      @confirm="close"
    >
      <v-textarea v-model="closeReason" :label="t('topicActions.closeReason')" rows="2" auto-grow class="mt-4" :error-messages="closeTried && !closeReason.trim() ? [t('topicActions.closeReasonMissing')] : []" data-testid="topic-close-reason" />
    </ConfirmDialog>
  </v-card>
</template>

<style scoped>
.act-table-wrap { overflow-x: auto; container-type: inline-size; }
.act-table { width: 100%; border-collapse: collapse; font-size: .875rem; }
.act-table th { text-align: left; font-weight: 600; font-size: .75rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); padding: 6px 8px; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.act-table td { padding: 8px; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); vertical-align: middle; }
.act__owner { min-width: 96px; overflow-wrap: break-word; }
/* Narrow (a phone): the title takes the row's width; then the owner and due date, then the chip and buttons on one line. */
@container (max-width: 559px) {
  .act-table, .act-table tbody { display: block; }
  .act-table thead { display: none; }
  .act-table tr { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; padding: 8px; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
  .act-table td { padding: 0; border: 0; }
  .act-table td:first-child { flex: 1 0 100%; }
  .act-table td[data-label]::before { content: attr(data-label) ': '; font-size: .75rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
  .act-table .act__owner { min-width: 0; }
  .act-table tr::after { content: ''; order: 1; flex: 0 0 100%; }
  .act-table td:not([data-label], :first-child) { order: 2; }
  .act-table .act__buttons { margin-left: auto; }
  .act-table .act__buttons:empty { display: none; }
}
.act--proposed { background: rgba(var(--v-theme-ai), .04); }
.min-w-0 { min-width: 0; overflow-wrap: anywhere; }
.text-ai { color: rgb(var(--v-theme-ai)); }
</style>
