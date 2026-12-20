<script setup lang="ts">
import { Priority, type InboxRequest, type RequestLabel, type RequestLink, type RequestPart, type WorkflowTemplateSummary, type WorkItem } from '@yoda/shared'
import { errorParams } from '~/utils/errors'
import { localized } from '~/utils/localized'
import { requestLabel } from '~/utils/inbox'

/**
 * One request in the inbox's side panel (docs/design/request-triage.md §11): what the requester said, the AI's view
 * (TriagePanel), who asked, and the decisions (D4). Phase A and B moved here from the project tab; phase C (1.113.0)
 * adds split and its undo, undo of a merge, move to another project, the person who triages it, and merge or attach
 * from a possible duplicate. What the reader may do is the request's own (`can`), so the cross-project inbox mixes
 * projects safely.
 */
const props = defineProps<{
  request: InboxRequest
  labels: RequestLabel[]
  /** The workflows of the request's project; loaded here when not given (the cross-project inbox). */
  templates?: WorkflowTemplateSummary[] | null
  /** Active work items of the request's project (attach); loaded here when not given. */
  items?: WorkItem[] | null
  /** The inbox the panel is in (a request with no project is the shared space's). */
  inboxProjectId: string
  /** Projects the reader may move requests to. */
  moveTargets: { id: string; name: string }[]
  flat?: boolean
  dialog?: boolean
}>()
const emit = defineEmits<{ changed: []; open: [requestId: string]; openLink: [link: RequestLink]; merge: [otherId: string]; converted: [workItemId: string] }>()
const { t, locale } = useI18n()
const { dateTime, date } = useDateFormat()
const api = useApi()
const { me } = useMe()
const router = useRouter()

const r = computed(() => props.request)
const projectId = computed(() => r.value.projectId ?? props.inboxProjectId)
const UNDECIDED = ['new', 'triaging', 'needs_info', 'ready', 'deferred', 'parked']
const undecided = computed(() => UNDECIDED.includes(r.value.state))
const canTriage = computed(() => r.value.can.triage && undecided.value)
const canDecide = computed(() => r.value.can.decide && undecided.value)
const canReopen = computed(() => r.value.can.decide && ['deferred', 'parked', 'rejected'].includes(r.value.state))
const canUndo = computed(() => r.value.can.triage && r.value.undoable)
const canWithdrawFiled = computed(() => !!r.value.filedBy && r.value.filedBy.id === me.value?.id && undecided.value)
const ownRequest = computed(() => !r.value.crossProject && r.value.source !== 'project')

// The project's workflows (names and the convert dialog's list).
const loadedTemplates = ref<WorkflowTemplateSummary[] | null>(null)
const templateList = computed(() => props.templates ?? loadedTemplates.value ?? [])
watch(() => [projectId.value, props.templates] as const, async ([pid, given]) => {
  if (given || !pid) return
  loadedTemplates.value = await api<WorkflowTemplateSummary[]>(`/projects/${pid}/workflow-templates`).catch(() => [])
}, { immediate: true })
const workflowName = (key: string | null) => {
  if (!key) return null
  const x = templateList.value.find(w => w.key === key)
  return x ? localized(x.name, locale.value) : key
}

const busy = ref(false)
const actionError = ref('')
const fail = (e: unknown) => { actionError.value = t(errorKey(e), errorParams(e, t)) }
watch(() => r.value.id, () => { actionError.value = '' })
async function act(path: string, body: Record<string, unknown> = {}) {
  busy.value = true
  actionError.value = ''
  try {
    await api(`/requests/${r.value.id}/${path}`, { method: 'POST', body })
    emit('changed')
    return true
  } catch (e) {
    fail(e)
    return false
  } finally {
    busy.value = false
  }
}

// Edit (triagers)
const PRIORITIES = [...Priority.options].reverse()
const priorityFromMatrix = computed(() => !!r.value.impact && !!r.value.urgency && !r.value.priorityOverride)
const editOpen = ref(false)
const edit = reactive({ title: '', summary: '', priority: 'normal' as Priority, templateKey: null as string | null })
function startEdit() {
  Object.assign(edit, { title: r.value.title, summary: r.value.summary, priority: r.value.priority, templateKey: r.value.templateKey })
  actionError.value = ''
  editOpen.value = true
}
async function saveEdit() {
  busy.value = true
  try {
    await api(`/requests/${r.value.id}`, { method: 'PATCH', body: { title: edit.title.trim(), summary: edit.summary, templateKey: edit.templateKey, ...(priorityFromMatrix.value || r.value.priorityOverride ? {} : { priority: edit.priority }) } })
    editOpen.value = false
    emit('changed')
  } catch (e) {
    fail(e)
  } finally {
    busy.value = false
  }
}

// Ask / defer / park / reject
type Decide = 'ask' | 'defer' | 'park' | 'reject'
const decide = ref<Decide | null>(null)
const decideText = ref('')
const decideNote = ref('')
const deferUntil = ref('')
const availableIn = ref('')
const VERSION = /^\d{1,6}(\.\d{1,6}){0,2}(-[0-9A-Za-z.-]{1,40})?$/
function startDecide(k: Decide) {
  decide.value = k
  decideText.value = ''
  decideNote.value = ''
  deferUntil.value = ''
  availableIn.value = ''
  actionError.value = ''
}
defineExpose({ startDecide, startConvert: () => startConvert(), startEdit })
const decideReady = computed(() => !!decideText.value.trim() && (decide.value !== 'defer' || !!deferUntil.value) && (!availableIn.value.trim() || VERSION.test(availableIn.value.trim())))
async function submitDecide() {
  if (!decide.value || !decideReady.value) return
  const body: Record<string, unknown> = decide.value === 'ask'
    ? { question: decideText.value.trim() }
    : {
        reason: decideText.value.trim(),
        ...(decideNote.value.trim() ? { note: decideNote.value.trim() } : {}),
        ...(decide.value === 'defer' ? { until: deferUntil.value } : {}),
        ...(decide.value === 'reject' && r.value.crossProject && availableIn.value.trim() ? { availableIn: availableIn.value.trim() } : {}),
      }
  if (await act(decide.value, body)) decide.value = null
}
const maxDefer = computed(() => new Date(Date.now() + 183 * 86_400_000).toISOString().slice(0, 10))
const minDefer = computed(() => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10))

// Convert (one new item, or added to an active one)
const convertOpen = ref(false)
const convert = reactive({ mode: 'new' as 'new' | 'attach', templateKey: null as string | null, priority: 'normal' as Priority, title: '', closeIntake: true, workItemId: null as string | null, note: '', projectId: null as string | null })
const offered = ref<WorkflowTemplateSummary[] | null>(null)
const projects = ref<{ id: string; name: string }[]>([])
const activeList = ref<WorkItem[] | null>(null)
const unassigned = computed(() => !r.value.projectId)
const intakeComplete = computed(() => !!r.value.intake && r.value.intake.complete && !r.value.intake.missing.length)
async function startConvert(attachTo: string | null = null) {
  Object.assign(convert, { mode: attachTo ? 'attach' : 'new', templateKey: r.value.templateKey, priority: r.value.priority, title: r.value.title, closeIntake: intakeComplete.value, workItemId: attachTo, note: '', projectId: null })
  actionError.value = ''
  convertOpen.value = true
  offered.value = null
  if (unassigned.value) {
    projects.value = (await api<{ id: string; name: string; status: string }[]>('/projects').catch(() => [])).filter(p => p.status === 'active')
  } else {
    offered.value = await api<WorkflowTemplateSummary[]>(`/projects/${r.value.projectId}/workflow-templates`).catch(() => null)
    if (!offered.value?.some(w => w.key === convert.templateKey)) convert.templateKey = offered.value?.[0]?.key ?? convert.templateKey
    activeList.value = props.items ?? (await api<WorkItem[]>(`/projects/${r.value.projectId}/work-items`).catch(() => []))
  }
}
watch(() => convert.projectId, async (pid) => {
  if (!pid) return
  offered.value = await api<WorkflowTemplateSummary[]>(`/projects/${pid}/workflow-templates`).catch(() => null)
  if (!offered.value?.some(w => w.key === convert.templateKey)) convert.templateKey = offered.value?.[0]?.key ?? null
})
const workflowItems = computed(() => (offered.value ?? templateList.value).map(w => ({ title: localized(w.name, locale.value), value: w.key })))
const activeItems = computed(() => (activeList.value ?? []).filter(w => w.state === 'active').map(w => ({ title: w.title, value: w.id })))
const convertReady = computed(() => convert.mode === 'attach' ? !!convert.workItemId : !!convert.templateKey && !!convert.title.trim() && (!unassigned.value || !!convert.projectId))
async function submitConvert() {
  if (!convertReady.value) return
  busy.value = true
  actionError.value = ''
  try {
    const body = convert.mode === 'attach'
      ? { mode: 'attach', workItemId: convert.workItemId, ...(convert.note.trim() ? { note: convert.note.trim() } : {}) }
      : { mode: 'new', templateKey: convert.templateKey, priority: convert.priority, title: convert.title.trim(), closeIntake: convert.closeIntake, ...(convert.projectId ? { projectId: convert.projectId } : {}) }
    const res = await api<{ workItemId: string }>(`/requests/${r.value.id}/convert`, { method: 'POST', body })
    convertOpen.value = false
    emit('converted', res.workItemId)
    if (convert.mode === 'new') await router.push(`/work-items/${res.workItemId}`)
    else emit('changed')
  } catch (e) {
    fail(e)
  } finally {
    busy.value = false
  }
}

// Withdraw (the team member who filed it for someone else)
const withdrawOpen = ref(false)
async function withdrawFiled() {
  busy.value = true
  actionError.value = ''
  try {
    await api(`/requests/${r.value.id}/withdraw`, { method: 'POST' })
    withdrawOpen.value = false
    emit('changed')
  } catch (e) {
    fail(e)
  } finally {
    busy.value = false
  }
}

// Phase C: split (§9.3), with the AI's proposal
const splitOpen = ref(false)
const parts = ref<RequestPart[]>([])
const drafting = ref(false)
const draftNote = ref('')
function startSplit() {
  parts.value = [{ title: '', summary: '' }, { title: '', summary: '' }]
  draftNote.value = ''
  actionError.value = ''
  splitOpen.value = true
}
async function draftParts() {
  drafting.value = true
  draftNote.value = ''
  try {
    const res = await api<{ parts: RequestPart[] }>(`/requests/${r.value.id}/split/draft`, { method: 'POST' })
    if (res.parts.length) parts.value = res.parts.map(p => ({ ...p }))
    draftNote.value = res.parts.length < 2 ? t('triage.c.splitOneAsk') : t('triage.c.draftReady')
  } catch (e) {
    draftNote.value = t(errorKey(e), errorParams(e, t))
  } finally {
    drafting.value = false
  }
}
const splitReady = computed(() => parts.value.filter(p => p.title.trim()).length >= 2)
async function submitSplit() {
  const body = { parts: parts.value.filter(p => p.title.trim()).map(p => ({ title: p.title.trim(), summary: p.summary })) }
  if (await act('split', body)) splitOpen.value = false
}

// Phase C: move (§14.3) and assign (§11)
const moveOpen = ref(false)
const moveTo = ref<string | null>(null)
const targets = computed(() => props.moveTargets.filter(p => p.id !== projectId.value))
async function submitMove() {
  if (!moveTo.value) return
  if (await act('move', { projectId: moveTo.value })) moveOpen.value = false
}
const assignOpen = ref(false)
const triagers = ref<{ id: string; name: string }[]>([])
const assignTo = ref<string | null>(null)
async function startAssign() {
  assignTo.value = r.value.triager?.id ?? null
  actionError.value = ''
  assignOpen.value = true
  triagers.value = await api<{ id: string; name: string }[]>(`/projects/${projectId.value}/triagers`).catch(() => [])
}
async function submitAssign() {
  if (await act('assign', { triagerId: assignTo.value })) assignOpen.value = false
}

</script>

<template>
  <v-card :flat="flat" class="inbox-panel" :class="{ 'inbox-panel--dialog': dialog }" data-testid="inbox-panel">
    <div class="inbox-panel__head text-caption text-medium-emphasis">
      <span class="tabular-nums">{{ requestLabel(r.number) }}</span>
      <span v-if="r.projectName">· {{ r.projectName }}</span>
      <span v-if="r.triager" data-testid="inbox-triager">· <v-icon icon="mdi-account-check-outline" size="13" aria-hidden="true" /> {{ r.triager.name }}</span>
      <v-spacer />
      <StatusChip kind="inbox" :value="r.state" size="x-small" />
    </div>
    <h2 class="inbox-panel__title" data-testid="inbox-panel-title">{{ r.title }}</h2>
    <v-alert v-if="actionError" type="error" variant="tonal" density="compact" data-testid="inbox-action-error">{{ actionError }}</v-alert>

    <div v-if="r.mergedInto" class="inbox-ref text-body-2" data-testid="inbox-merged-into">
      <v-icon icon="mdi-call-merge" size="16" aria-hidden="true" />
      {{ t('triage.c.mergedInto') }} <button type="button" class="inbox-ref__link" @click="emit('open', r.mergedInto.id)">{{ requestLabel(r.mergedInto.number) }} {{ r.mergedInto.title }}</button>
    </div>
    <div v-if="r.splitFrom" class="inbox-ref text-body-2" data-testid="inbox-split-from">
      <v-icon icon="mdi-call-split" size="16" aria-hidden="true" />
      {{ t('triage.c.splitFrom') }} <button type="button" class="inbox-ref__link" @click="emit('open', r.splitFrom.id)">{{ requestLabel(r.splitFrom.number) }} {{ r.splitFrom.title }}</button>
    </div>
    <div v-if="r.splitInto.length" class="inbox-ref text-body-2" data-testid="inbox-split-into">
      <div><v-icon icon="mdi-call-split" size="16" aria-hidden="true" /> {{ t('triage.c.splitInto', { n: r.splitInto.length }) }}</div>
      <div v-for="c in r.splitInto" :key="c.id" class="inbox-ref__row">
        <button type="button" class="inbox-ref__link" @click="emit('open', c.id)">{{ requestLabel(c.number) }} {{ c.title }}</button>
        <StatusChip kind="inbox" :value="c.state" size="x-small" />
      </div>
    </div>
    <div v-if="r.mergedFrom.length" class="inbox-ref text-body-2" data-testid="inbox-merged-from">
      <div><v-icon icon="mdi-call-merge" size="16" aria-hidden="true" /> {{ t('triage.c.mergedFrom', { n: r.mergedFrom.length }) }}</div>
      <div v-for="c in r.mergedFrom" :key="c.id" class="inbox-ref__row">
        <button type="button" class="inbox-ref__link" @click="emit('open', c.id)">{{ requestLabel(c.number) }} {{ c.title }}</button>
      </div>
    </div>

    <div v-if="r.stateReason" class="inbox-reason text-body-2" data-testid="inbox-reason">
      <span class="font-weight-medium">{{ t('inbox.reasonToRequester') }}:</span> {{ r.stateReason }}
      <span v-if="r.deferUntil"> · {{ t('inbox.until', { date: date(r.deferUntil) }) }}</span>
    </div>
    <div v-if="r.stateNote" class="inbox-note text-body-2" data-testid="inbox-note">
      <v-icon icon="mdi-note-text-outline" size="16" aria-hidden="true" /> {{ r.stateNote }}
    </div>
    <div v-if="r.crossProject" class="inbox-xp text-body-2" data-testid="inbox-xp">
      <div class="font-weight-medium"><v-icon icon="mdi-transit-connection-variant" size="16" aria-hidden="true" /> {{ t('inbox.xp.from', { name: r.crossProject.fromProject.name }) }}</div>
      <dl class="inbox-facts">
        <dt>{{ t('inbox.xp.reason') }}</dt><dd style="white-space: pre-wrap">{{ r.crossProject.reason }}</dd>
        <template v-if="r.crossProject.neededBy"><dt>{{ t('inbox.xp.neededBy') }}</dt><dd>{{ date(r.crossProject.neededBy) }}</dd></template>
        <dt>{{ t('inbox.xp.condition') }}</dt><dd>{{ t(`xp.condition.${r.crossProject.condition}`) }}<span v-if="r.crossProject.versionRange"> ({{ r.crossProject.versionRange }})</span></dd>
        <template v-if="r.crossProject.blocks.length">
          <dt>{{ t('inbox.xp.blocks') }}</dt>
          <dd data-testid="inbox-xp-blocks">
            <div v-for="(b, i) in r.crossProject.blocks" :key="i">{{ b.title }}<span v-if="b.neededBy || b.targetDate" class="text-medium-emphasis"> · {{ date(b.neededBy ?? b.targetDate!) }}</span></div>
          </dd>
        </template>
      </dl>
    </div>
    <div class="inbox-summary text-body-2" data-testid="inbox-summary">
      <MarkdownView v-if="r.summary" :source="r.summary" />
      <span v-else class="text-medium-emphasis">{{ t('inbox.noSummary') }}</span>
    </div>
    <div v-if="r.intake && (!r.intake.complete || r.intake.missing.length)" class="text-caption text-warning" data-testid="inbox-incomplete">
      <v-icon icon="mdi-alert-outline" size="14" aria-hidden="true" /> {{ t('inbox.incomplete') }}<span v-if="r.intake.missing.length">: {{ r.intake.missing.join(', ') }}</span>
    </div>
    <dl class="inbox-facts text-body-2">
      <dt>{{ t('inbox.category') }}</dt><dd>{{ r.requestType ? t(`requestType.${r.requestType}`, r.requestType) : '–' }}</dd>
      <dt>{{ t('workflow.label') }}</dt><dd>{{ workflowName(r.templateKey) ?? '–' }}</dd>
      <dt>{{ t('inbox.requester') }}</dt>
      <dd data-testid="inbox-requesters">
        <span v-for="(x, i) in r.requesters" :key="x.id">{{ i ? ', ' : '' }}{{ x.name }}<span v-if="x.role === 'merged'" class="text-medium-emphasis"> ({{ t('triage.c.roleMerged') }})</span><span v-else-if="x.role === 'me_too'" class="text-medium-emphasis"> ({{ t('triage.c.roleMeToo') }})</span></span>
        <span v-if="!r.requesters.length">–</span>
        <span v-if="r.filedBy" class="text-medium-emphasis"> · {{ t('inbox.filedBy', { name: r.filedBy.name }) }}</span>
      </dd>
      <dt>{{ t('inbox.sourceLabel') }}</dt><dd>{{ t(`inbox.source.${r.source}`) }} · {{ dateTime(r.createdAt) }}</dd>
      <template v-if="r.attachments.length">
        <dt>{{ t('inbox.files') }}</dt><dd>{{ r.attachments.map(a => a.fileName).join(', ') }}</dd>
      </template>
      <template v-if="r.workItem">
        <dt>{{ t('inbox.workItem') }}</dt><dd><NuxtLink :to="`/work-items/${r.workItem.id}`" data-testid="inbox-work-item">{{ r.workItem.title }}</NuxtLink></dd>
      </template>
    </dl>
    <TriagePanel
      :request="r"
      :labels="labels"
      :templates="templateList"
      :can-triage="canTriage"
      :can-decide="canDecide"
      :project-id="projectId"
      @changed="emit('changed')"
      @open="l => emit('openLink', l)"
      @merge="id => emit('merge', id)"
      @attach="id => startConvert(id)"
    />
    <div v-if="r.messages.length" class="inbox-thread" data-testid="inbox-thread">
      <div v-for="m in r.messages" :key="m.id" class="inbox-msg" :class="`inbox-msg--${m.kind}`">
        <div class="text-caption text-medium-emphasis">{{ m.kind === 'question' ? t('inbox.asked', { name: m.authorName ?? '' }) : m.kind === 'me_too' ? t('triage.meToo', { name: m.authorName ?? '' }) : t('inbox.answered', { name: m.authorName ?? '' }) }} · {{ dateTime(m.createdAt) }}</div>
        <div class="text-body-2">{{ m.text }}</div>
      </div>
    </div>
    <div v-if="canTriage || canDecide || canReopen || canWithdrawFiled || canUndo" class="inbox-actions">
      <v-btn v-if="canDecide" color="primary" variant="flat" prepend-icon="mdi-arrow-right-bold-box-outline" :disabled="busy" data-testid="inbox-convert" @click="startConvert()">{{ t('inbox.convert') }}</v-btn>
      <v-btn v-if="canTriage" variant="outlined" prepend-icon="mdi-pencil-outline" :disabled="busy" data-testid="inbox-edit" @click="startEdit">{{ t('inbox.edit') }}</v-btn>
      <v-btn v-if="canTriage && r.requesters.length && r.state !== 'deferred' && r.state !== 'parked'" variant="outlined" prepend-icon="mdi-help-circle-outline" :disabled="busy" data-testid="inbox-ask" @click="startDecide('ask')">{{ t('inbox.ask') }}</v-btn>
      <v-btn v-if="canTriage && ['new', 'triaging', 'needs_info'].includes(r.state)" variant="outlined" prepend-icon="mdi-check-circle-outline" :disabled="busy" data-testid="inbox-ready" @click="act('ready')">{{ t('inbox.ready') }}</v-btn>
      <v-btn v-if="canDecide" variant="outlined" prepend-icon="mdi-clock-outline" :disabled="busy" data-testid="inbox-defer" @click="startDecide('defer')">{{ t('inbox.defer') }}</v-btn>
      <v-btn v-if="canDecide && r.state !== 'parked'" variant="outlined" prepend-icon="mdi-archive-outline" :disabled="busy" data-testid="inbox-park" @click="startDecide('park')">{{ t('inbox.park') }}</v-btn>
      <v-btn v-if="canDecide" variant="outlined" color="error" prepend-icon="mdi-close-circle-outline" :disabled="busy" data-testid="inbox-reject" @click="startDecide('reject')">{{ t('inbox.reject') }}</v-btn>
      <v-btn v-if="canReopen" variant="outlined" prepend-icon="mdi-restore" :disabled="busy" data-testid="inbox-reopen" @click="act('reopen')">{{ t('inbox.reopen') }}</v-btn>
      <v-btn v-if="canUndo && r.state === 'merged'" variant="outlined" prepend-icon="mdi-call-split" :disabled="busy" data-testid="inbox-unmerge" @click="act('unmerge')">{{ t('triage.c.unmerge') }}</v-btn>
      <v-btn v-if="canUndo && r.state === 'split'" variant="outlined" prepend-icon="mdi-call-merge" :disabled="busy" data-testid="inbox-unsplit" @click="act('unsplit')">{{ t('triage.c.unsplit') }}</v-btn>
      <v-menu v-if="canTriage && ownRequest">
        <template #activator="{ props: a }">
          <v-btn v-bind="a" variant="text" prepend-icon="mdi-dots-horizontal" :disabled="busy" data-testid="inbox-more">{{ t('triage.c.more') }}</v-btn>
        </template>
        <v-list density="compact">
          <v-list-item prepend-icon="mdi-call-split" :title="t('triage.c.split')" data-testid="inbox-split" @click="startSplit" />
          <v-list-item prepend-icon="mdi-account-arrow-right-outline" :title="t('triage.c.assign')" data-testid="inbox-assign" @click="startAssign" />
          <v-list-item v-if="canDecide || !r.projectId" prepend-icon="mdi-folder-move-outline" :title="t('triage.c.move')" data-testid="inbox-move" @click="moveTo = null; actionError = ''; moveOpen = true" />
        </v-list>
      </v-menu>
      <v-btn v-if="canWithdrawFiled" variant="text" prepend-icon="mdi-undo" :disabled="busy" data-testid="inbox-withdraw-filed" @click="withdrawOpen = true; actionError = ''">{{ t('inbox.decide.withdrawFiled') }}</v-btn>
    </div>
    <div v-else-if="!r.can.triage && undecided" class="text-caption text-medium-emphasis" data-testid="inbox-readonly">{{ t('inbox.readOnly') }}</div>

    <AppDialog v-model="editOpen" :title="t('inbox.editTitle')" :busy="busy" data-testid="inbox-edit-dialog">
      <div class="inbox-form">
        <v-text-field v-model="edit.title" :label="t('workItems.titleRequired')" maxlength="200" autofocus data-testid="inbox-edit-title" />
        <v-textarea v-model="edit.summary" :label="t('workItems.description')" rows="4" auto-grow data-testid="inbox-edit-summary" />
        <div class="inbox-pair">
          <v-select v-model="edit.priority" :items="PRIORITIES.map(p => ({ title: t(`priority.${p}`), value: p }))" :label="t('workItems.priority')" :disabled="priorityFromMatrix || !!r.priorityOverride" :hint="priorityFromMatrix ? t('triage.fromMatrix') : ''" persistent-hint data-testid="inbox-edit-priority" />
          <v-select v-model="edit.templateKey" :items="workflowItems" :label="t('workflow.label')" clearable data-testid="inbox-edit-workflow" />
        </div>
      </div>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="editOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!edit.title.trim()" data-testid="inbox-edit-save" @click="saveEdit">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog :model-value="!!decide" :title="decide ? t(`inbox.decide.${decide}.title`) : ''" :busy="busy" :dirty="!!decideText" data-testid="inbox-decide-dialog" @update:model-value="v => { if (!v) decide = null }">
      <div class="inbox-form">
        <v-alert v-if="actionError" type="error" variant="tonal" density="compact">{{ actionError }}</v-alert>
        <p class="text-body-2 text-medium-emphasis mb-0">{{ decide ? t(`inbox.decide.${decide}.help`) : '' }}</p>
        <v-text-field v-if="decide === 'defer'" v-model="deferUntil" type="date" :min="minDefer" :max="maxDefer" :label="t('inbox.deferUntil')" data-testid="inbox-defer-date" />
        <v-textarea v-model="decideText" :label="decide ? t(`inbox.decide.${decide}.label`) : ''" rows="3" auto-grow autofocus data-testid="inbox-decide-text" />
        <v-text-field
          v-if="decide === 'reject' && r.crossProject"
          v-model="availableIn"
          :label="t('inbox.xp.availableIn')"
          :hint="t('inbox.xp.availableHint')"
          persistent-hint
          placeholder="2.3.0"
          data-testid="inbox-available-in"
        />
        <v-textarea v-if="decide && decide !== 'ask'" v-model="decideNote" :label="t('inbox.internalNote')" rows="2" auto-grow data-testid="inbox-decide-note" />
      </div>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="decide = null">{{ t('common.cancel') }}</v-btn>
        <v-btn :color="decide === 'reject' ? 'error' : 'primary'" variant="flat" :loading="busy" :disabled="!decideReady" data-testid="inbox-decide-submit" @click="submitDecide">{{ decide ? t(`inbox.decide.${decide}.submit`) : '' }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog v-model="convertOpen" :title="t('inbox.convertTitle', { number: requestLabel(r.number) })" :busy="busy" scrollable data-testid="inbox-convert-dialog">
      <div class="inbox-form">
        <v-alert v-if="actionError" type="error" variant="tonal" density="compact" data-testid="inbox-convert-error">{{ actionError }}</v-alert>
        <v-radio-group v-model="convert.mode" hide-details class="inbox-modes" data-testid="inbox-convert-mode">
          <label class="inbox-mode" :class="{ 'inbox-mode--on': convert.mode === 'new' }">
            <v-radio value="new" color="primary" data-testid="inbox-mode-new">
              <template #label><span><span class="d-block font-weight-medium">{{ t('inbox.mode.new') }}</span><span class="d-block text-caption text-medium-emphasis">{{ t('inbox.mode.newHelp') }}</span></span></template>
            </v-radio>
          </label>
          <label class="inbox-mode" :class="{ 'inbox-mode--on': convert.mode === 'attach' }">
            <v-radio value="attach" color="primary" :disabled="unassigned" data-testid="inbox-mode-attach">
              <template #label><span><span class="d-block font-weight-medium">{{ t('inbox.mode.attach') }}</span><span class="d-block text-caption text-medium-emphasis">{{ t('inbox.mode.attachHelp') }}</span></span></template>
            </v-radio>
          </label>
        </v-radio-group>
        <template v-if="convert.mode === 'new'">
          <v-select v-if="unassigned" v-model="convert.projectId" :items="projects" item-title="name" item-value="id" :label="t('inbox.project')" data-testid="inbox-convert-project" />
          <v-text-field v-model="convert.title" :label="t('workItems.titleRequired')" maxlength="200" data-testid="inbox-convert-title" />
          <div class="inbox-pair">
            <v-select v-model="convert.templateKey" :items="workflowItems" :label="t('workflow.label')" data-testid="inbox-convert-workflow" />
            <v-select v-model="convert.priority" :items="PRIORITIES.map(p => ({ title: t(`priority.${p}`), value: p }))" :label="t('workItems.priority')" data-testid="inbox-convert-priority" />
          </div>
          <v-checkbox v-model="convert.closeIntake" hide-details density="compact" color="primary" :label="t('inbox.closeIntake')" data-testid="inbox-convert-close-intake" />
          <p class="text-caption text-medium-emphasis mb-0">{{ convert.closeIntake ? t('inbox.closeIntakeHelp') : t('inbox.keepIntakeHelp') }}</p>
        </template>
        <template v-else>
          <v-autocomplete v-model="convert.workItemId" :items="activeItems" :label="t('inbox.existingItem')" data-testid="inbox-convert-item" />
          <v-textarea v-model="convert.note" :label="t('inbox.attachNote')" rows="2" auto-grow data-testid="inbox-convert-note" />
        </template>
        <p class="text-caption text-medium-emphasis mb-0"><v-icon icon="mdi-bell-outline" size="14" aria-hidden="true" /> {{ r.requesters.length > 1 ? t('triage.c.requestersToldN', { n: r.requesters.length }) : t('inbox.requestersTold') }}</p>
      </div>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="convertOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!convertReady" data-testid="inbox-convert-submit" @click="submitConvert">{{ convert.mode === 'new' ? t('inbox.convertSubmit') : t('inbox.attachSubmit') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog v-model="splitOpen" :title="t('triage.c.splitTitle', { number: requestLabel(r.number) })" :busy="busy" scrollable data-testid="inbox-split-dialog">
      <div class="inbox-form">
        <v-alert v-if="actionError" type="error" variant="tonal" density="compact">{{ actionError }}</v-alert>
        <p class="text-body-2 text-medium-emphasis mb-0">{{ t('triage.c.splitHelp') }}</p>
        <div class="d-flex align-center ga-2">
          <v-btn variant="tonal" size="small" prepend-icon="mdi-creation-outline" :loading="drafting" data-testid="inbox-split-draft" @click="draftParts">{{ t('triage.c.splitDraft') }}</v-btn>
          <span v-if="draftNote" class="text-caption text-medium-emphasis" data-testid="inbox-split-draft-note">{{ draftNote }}</span>
        </div>
        <div v-for="(p, i) in parts" :key="i" class="inbox-part" data-testid="inbox-split-part">
          <div class="d-flex align-center ga-2">
            <span class="text-caption font-weight-medium">{{ t('triage.c.part', { n: i + 1 }) }}</span>
            <v-spacer />
            <v-btn v-if="parts.length > 2" icon="mdi-close" size="x-small" variant="text" :aria-label="t('triage.c.removePart')" @click="parts.splice(i, 1)" />
          </div>
          <v-text-field v-model="p.title" :label="t('workItems.titleRequired')" maxlength="200" hide-details density="compact" :data-testid="`inbox-split-title-${i}`" />
          <v-textarea v-model="p.summary" :label="t('workItems.description')" rows="2" auto-grow hide-details density="compact" />
        </div>
        <v-btn v-if="parts.length < 10" variant="text" size="small" prepend-icon="mdi-plus" class="align-self-start" data-testid="inbox-split-add" @click="parts.push({ title: '', summary: '' })">{{ t('triage.c.addPart') }}</v-btn>
        <p class="text-caption text-medium-emphasis mb-0"><v-icon icon="mdi-bell-outline" size="14" aria-hidden="true" /> {{ t('triage.c.splitTold') }}</p>
      </div>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="splitOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!splitReady" data-testid="inbox-split-submit" @click="submitSplit">{{ t('triage.c.splitSubmit') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog v-model="moveOpen" :title="t('triage.c.moveTitle', { number: requestLabel(r.number) })" :busy="busy" data-testid="inbox-move-dialog">
      <div class="inbox-form">
        <v-alert v-if="actionError" type="error" variant="tonal" density="compact">{{ actionError }}</v-alert>
        <p class="text-body-2 text-medium-emphasis mb-0">{{ t('triage.c.moveHelp') }}</p>
        <v-autocomplete v-model="moveTo" :items="targets" item-title="name" item-value="id" :label="t('inbox.project')" data-testid="inbox-move-project" />
      </div>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="moveOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!moveTo" data-testid="inbox-move-submit" @click="submitMove">{{ t('triage.c.moveSubmit') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog v-model="assignOpen" :title="t('triage.c.assignTitle')" :busy="busy" data-testid="inbox-assign-dialog">
      <div class="inbox-form">
        <v-alert v-if="actionError" type="error" variant="tonal" density="compact">{{ actionError }}</v-alert>
        <v-select v-model="assignTo" :items="triagers" item-title="name" item-value="id" :label="t('triage.c.triager')" clearable data-testid="inbox-assign-person" />
      </div>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="assignOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" data-testid="inbox-assign-submit" @click="submitAssign">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>

    <ConfirmDialog
      v-model="withdrawOpen"
      :title="t('inbox.decide.withdrawFiledTitle')"
      :text="t('inbox.decide.withdrawFiledText', { name: r.requesters[0]?.name ?? '' })"
      :confirm-label="t('inbox.decide.withdrawFiled')"
      destructive
      :busy="busy"
      :error="actionError"
      @confirm="withdrawFiled"
    />
  </v-card>
</template>

<style scoped>
.inbox-panel { padding: 16px; display: flex; flex-direction: column; gap: 12px; position: sticky; top: 72px; }
.inbox-panel--dialog { position: static; border: 0; padding: 0; }
.inbox-panel__head { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.inbox-panel__title { font-size: 1rem; font-weight: 600; line-height: 1.4; margin: 0; overflow-wrap: anywhere; }
.inbox-summary { background: rgb(var(--v-theme-background)); border-radius: 6px; padding: 8px 12px; overflow-wrap: anywhere; max-height: 280px; overflow: auto; }
.inbox-reason { border-left: 3px solid rgb(var(--v-theme-warning-dot)); padding-left: 8px; }
.inbox-note { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.inbox-xp { border: 1px solid rgb(var(--v-theme-primary)); background: rgb(var(--v-theme-primary-soft)); border-radius: 6px; padding: 8px 12px; display: flex; flex-direction: column; gap: 6px; }
.inbox-ref { border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 6px; padding: 6px 10px; display: flex; flex-direction: column; gap: 2px; }
.inbox-ref__row { display: flex; align-items: center; gap: 6px; }
.inbox-ref__link { background: none; border: 0; padding: 0; color: rgb(var(--v-theme-primary)); font: inherit; text-align: left; cursor: pointer; overflow-wrap: anywhere; }
.inbox-ref__link:hover { text-decoration: underline; }
.inbox-facts { display: grid; grid-template-columns: 110px minmax(0, 1fr); gap: 4px 8px; margin: 0; }
.inbox-facts dt { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.inbox-facts dd { margin: 0; overflow-wrap: anywhere; }
.inbox-thread { display: flex; flex-direction: column; gap: 6px; }
.inbox-msg { border-radius: 6px; padding: 6px 10px; }
.inbox-msg--question { background: rgb(var(--v-theme-warning-soft)); }
.inbox-msg--answer { background: rgb(var(--v-theme-primary-soft)); }
.inbox-msg--me_too { background: rgb(var(--v-theme-background)); border: 1px dashed rgba(var(--v-border-color), var(--v-border-opacity)); }
.inbox-actions { display: flex; flex-wrap: wrap; gap: 8px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); padding-top: 12px; }
.inbox-form { display: flex; flex-direction: column; gap: 12px; }
.inbox-pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.inbox-part { display: flex; flex-direction: column; gap: 12px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; padding: 8px 12px 12px; }
.inbox-modes :deep(.v-selection-control-group) { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.inbox-mode { display: block; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; padding: 6px 10px 6px 2px; cursor: pointer; }
.inbox-mode--on { border-color: rgb(var(--v-theme-primary)); background: rgb(var(--v-theme-primary-soft)); }
.inbox-mode :deep(.v-label) { opacity: 1; white-space: normal; }
@media (max-width: 599px) {
  .inbox-pair, .inbox-modes :deep(.v-selection-control-group) { grid-template-columns: minmax(0, 1fr); }
}
</style>
