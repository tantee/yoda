<script setup lang="ts">
import { Priority, type InboxRequest, type RequestInbox, type RequestLink, type RequestStateFilter, type WorkflowTemplateSummary, type WorkItem } from '@yoda/shared'
import { useDisplay } from 'vuetify'
import { errorParams } from '~/utils/errors'
import { localized } from '~/utils/localized'
import { filterRequests, inboxAge, requestLabel } from '~/utils/inbox'
import { labelsOf } from '~/utils/triage'

/**
 * The project's request inbox (คำขอ, request triage phase A, docs/design/request-triage.md §11): requests that are
 * not work yet, a list with the selected request in a side panel, and the decisions (D4): triagers edit, ask the
 * requester and mark ready; the PM converts, defers, parks, rejects and reopens. Below 1,024 px the panel opens as a
 * dialog. The shared space's inbox also holds requests no project matched. Phase B (1.111.0): labels, impact × urgency,
 * the AI's suggestion and possible duplicates in the panel (TriagePanel), and the matrix view (TriageMatrix, §11).
 */
const props = defineProps<{ projectId: string; templates: WorkflowTemplateSummary[]; items: WorkItem[] | null; initialView?: 'list' | 'matrix' }>()
const emit = defineEmits<{ changed: [] }>()
const { t, locale } = useI18n()
const { dateTime, date } = useDateFormat()
const api = useApi()
const { me } = useMe()
const route = useRoute()
const router = useRouter()
const { width } = useDisplay()
const stacked = computed(() => width.value < 1024)
// Below 1,024 px the panel opens in a dialog; above it sits beside the list.
const PanelDialog = resolveComponent('AppDialog')

const inbox = ref<RequestInbox | null>(null)
const loadError = ref<unknown>(null)
const filter = ref<RequestStateFilter>('open')
const q = ref('')
const selectedId = ref<string | null>((route.query.request as string) || null)
// Work across projects (1.109.0): the inbox, or the incoming / outgoing panels of requests between projects.
// 1.112.0: and the questions between projects (คำถาม).
const view = ref<'inbox' | 'incoming' | 'outgoing' | 'questions'>(route.query.xp === 'out' ? 'outgoing' : route.query.xp === 'in' ? 'incoming' : route.query.xp === 'questions' ? 'questions' : 'inbox')
const xpCounts = ref<{ incoming: number; outgoing: number } | null>(null)
const questionsOpen = ref<number | null>(null)
watch(view, (v) => {
  router.replace({ query: { ...route.query, xp: v === 'inbox' ? undefined : v === 'incoming' ? 'in' : v === 'outgoing' ? 'out' : 'questions' } })
})
function openFromPanel(requestId: string) {
  if (!inbox.value?.requests.some((r) => r.id === requestId)) filter.value = 'all'
  view.value = 'inbox'
  selectedId.value = requestId
  if (stacked.value) panelOpen.value = true
}
const sendOpen = ref(false)
const xpPanel = ref<{ load: () => Promise<void> } | null>(null)
const panelOpen = ref(false)
/** Phase B: the list, or the impact × urgency matrix (§11). */
const layout = ref<'list' | 'matrix'>(props.initialView ?? 'list')

let seq = 0
async function load() {
  const mine = ++seq
  try {
    const res = await api<RequestInbox>(`/projects/${props.projectId}/requests`, { query: { state: filter.value } })
    if (mine !== seq) return
    inbox.value = res
    loadError.value = null
    if (!selectedId.value && !stacked.value) selectedId.value = res.requests[0]?.id ?? null
  } catch (e) {
    if (mine === seq) loadError.value = e
  }
}
onMounted(load)
watch(filter, load)
useLiveEvents(() => load(), () => load())

const rows = computed(() => filterRequests(inbox.value?.requests ?? [], q.value))
const selected = computed(() => inbox.value?.requests.find(r => r.id === selectedId.value) ?? null)
watch(selectedId, (id) => {
  router.replace({ query: { ...route.query, request: id ?? undefined } })
})
function open(r: InboxRequest) {
  selectedId.value = r.id
  if (stacked.value) panelOpen.value = true
}
/** A tile of the matrix: back to the list with it selected. */
function openFromMatrix(id: string) {
  layout.value = 'list'
  selectedId.value = id
  if (stacked.value) panelOpen.value = true
}
/** A possible duplicate: a request of this inbox is selected here; a work item opens its page. */
async function openLink(l: RequestLink) {
  if (l.target.kind === 'work_item') return router.push(`/work-items/${l.target.id}`)
  if (!inbox.value?.requests.some(r => r.id === l.target.id)) filter.value = 'all'
  selectedId.value = l.target.id
}
const rowLabels = (r: InboxRequest) => labelsOf(r.labelIds, inbox.value?.labels ?? []).slice(0, 3)
const maybeDuplicate = (r: InboxRequest) => r.links.some(l => l.kind === 'possible_duplicate')
// A priority the matrix gives is not edited by hand (the PM pins it in the panel instead).
const priorityFromMatrix = computed(() => !!selected.value?.impact && !!selected.value?.urgency && !selected.value.priorityOverride)

const counts = computed(() => inbox.value?.counts ?? {})
const n = (k: string) => (counts.value as Record<string, number>)[k] ?? 0
const filters = computed(() => [
  { value: 'open' as const, label: t('inbox.filter.open'), count: n('new') + n('triaging') + n('needs_info') + n('ready') },
  { value: 'waiting' as const, label: t('inbox.filter.waiting'), count: n('needs_info') },
  { value: 'deferred' as const, label: t('inbox.filter.deferred'), count: n('deferred') + n('parked') },
  { value: 'closed' as const, label: t('inbox.filter.closed'), count: null },
])
const workflowName = (key: string | null) => {
  if (!key) return null
  const x = props.templates.find(w => w.key === key)
  return x ? localized(x.name, locale.value) : key
}
const UNDECIDED = ['new', 'triaging', 'needs_info', 'ready', 'deferred', 'parked']
const canTriageIt = computed(() => !!inbox.value?.canTriage && !!selected.value && UNDECIDED.includes(selected.value.state))
const canDecideIt = computed(() => !!inbox.value?.canDecide && !!selected.value && UNDECIDED.includes(selected.value.state))
const canReopen = computed(() => !!inbox.value?.canDecide && !!selected.value && ['deferred', 'parked', 'rejected'].includes(selected.value.state))
// The team member who filed it for someone else may take it back (the named requester cannot).
const canWithdrawFiled = computed(() => !!selected.value?.filedBy && selected.value.filedBy.id === me.value?.id && UNDECIDED.includes(selected.value.state))
const withdrawOpen = ref(false)
async function withdrawFiled() {
  if (!selected.value) return
  busy.value = true
  actionError.value = ''
  try {
    await api(`/requests/${selected.value.id}/withdraw`, { method: 'POST' })
    withdrawOpen.value = false
    await load()
  } catch (e) {
    actionError.value = t(errorKey(e), errorParams(e, t))
  } finally {
    busy.value = false
  }
}
const lastQuestion = computed(() => [...(selected.value?.messages ?? [])].reverse().find(m => m.kind === 'question') ?? null)

// --- actions --------------------------------------------------------------------------------------------------
const busy = ref(false)
const actionError = ref('')
async function act(path: string, body: Record<string, unknown> = {}) {
  if (!selected.value) return false
  busy.value = true
  actionError.value = ''
  try {
    await api(`/requests/${selected.value.id}/${path}`, { method: 'POST', body })
    await load()
    return true
  } catch (e) {
    actionError.value = t(errorKey(e), errorParams(e, t))
    return false
  } finally {
    busy.value = false
  }
}

// Edit (triagers)
const editOpen = ref(false)
const edit = reactive({ title: '', summary: '', priority: 'normal' as Priority, templateKey: null as string | null })
function startEdit() {
  if (!selected.value) return
  Object.assign(edit, { title: selected.value.title, summary: selected.value.summary, priority: selected.value.priority, templateKey: selected.value.templateKey })
  actionError.value = ''
  editOpen.value = true
}
async function saveEdit() {
  if (!selected.value) return
  busy.value = true
  try {
    await api(`/requests/${selected.value.id}`, { method: 'PATCH', body: { title: edit.title.trim(), summary: edit.summary, templateKey: edit.templateKey, ...(priorityFromMatrix.value || selected.value.priorityOverride ? {} : { priority: edit.priority }) } })
    editOpen.value = false
    await load()
  } catch (e) {
    actionError.value = t(errorKey(e), errorParams(e, t))
  } finally {
    busy.value = false
  }
}

// Ask / defer / park / reject: one dialog with a text (and a date for defer)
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
const decideReady = computed(() => !!decideText.value.trim() && (decide.value !== 'defer' || !!deferUntil.value) && (!availableIn.value.trim() || VERSION.test(availableIn.value.trim())))
async function submitDecide() {
  if (!decide.value || !decideReady.value) return
  const body: Record<string, unknown> = decide.value === 'ask'
    ? { question: decideText.value.trim() }
    : {
        reason: decideText.value.trim(),
        ...(decideNote.value.trim() ? { note: decideNote.value.trim() } : {}),
        ...(decide.value === 'defer' ? { until: deferUntil.value } : {}),
        ...(decide.value === 'reject' && selected.value?.crossProject && availableIn.value.trim() ? { availableIn: availableIn.value.trim() } : {}),
      }
  if (await act(decide.value, body)) decide.value = null
}

// Convert
const convertOpen = ref(false)
const convert = reactive({ mode: 'new' as 'new' | 'attach', templateKey: null as string | null, priority: 'normal' as Priority, title: '', closeIntake: true, workItemId: null as string | null, note: '', projectId: null as string | null })
const offered = ref<WorkflowTemplateSummary[] | null>(null)
const projects = ref<{ id: string; name: string }[]>([])
const unassigned = computed(() => !!selected.value && !selected.value.projectId)
const intakeComplete = computed(() => !!selected.value?.intake && (selected.value.intake.complete && !selected.value.intake.missing.length))
async function startConvert() {
  if (!selected.value) return
  const r = selected.value
  Object.assign(convert, { mode: 'new', templateKey: r.templateKey, priority: r.priority, title: r.title, closeIntake: intakeComplete.value, workItemId: null, note: '', projectId: null })
  actionError.value = ''
  convertOpen.value = true
  offered.value = null
  if (unassigned.value) {
    projects.value = (await api<{ id: string; name: string; status: string }[]>('/projects').catch(() => [])).filter(p => p.status === 'active')
  } else {
    offered.value = await api<WorkflowTemplateSummary[]>(`/projects/${props.projectId}/workflow-templates`).catch(() => null)
    if (!offered.value?.some(w => w.key === convert.templateKey)) convert.templateKey = offered.value?.[0]?.key ?? convert.templateKey
  }
}
watch(() => convert.projectId, async (pid) => {
  if (!pid) return
  offered.value = await api<WorkflowTemplateSummary[]>(`/projects/${pid}/workflow-templates`).catch(() => null)
  if (!offered.value?.some(w => w.key === convert.templateKey)) convert.templateKey = offered.value?.[0]?.key ?? null
})
const workflowItems = computed(() => (offered.value ?? props.templates).map(w => ({ title: localized(w.name, locale.value), value: w.key })))
const activeItems = computed(() => (props.items ?? []).filter(w => w.state === 'active').map(w => ({ title: w.title, value: w.id })))
const convertReady = computed(() => convert.mode === 'attach' ? !!convert.workItemId : !!convert.templateKey && !!convert.title.trim() && (!unassigned.value || !!convert.projectId))
async function submitConvert() {
  if (!selected.value || !convertReady.value) return
  busy.value = true
  actionError.value = ''
  try {
    const body = convert.mode === 'attach'
      ? { mode: 'attach', workItemId: convert.workItemId, ...(convert.note.trim() ? { note: convert.note.trim() } : {}) }
      : { mode: 'new', templateKey: convert.templateKey, priority: convert.priority, title: convert.title.trim(), closeIntake: convert.closeIntake, ...(convert.projectId ? { projectId: convert.projectId } : {}) }
    const res = await api<{ workItemId: string }>(`/requests/${selected.value.id}/convert`, { method: 'POST', body })
    convertOpen.value = false
    emit('changed')
    if (convert.mode === 'new') await router.push(`/work-items/${res.workItemId}`)
    else await load()
  } catch (e) {
    actionError.value = t(errorKey(e), errorParams(e, t))
  } finally {
    busy.value = false
  }
}
const PRIORITIES = [...Priority.options].reverse()
const maxDefer = computed(() => new Date(Date.now() + 183 * 86_400_000).toISOString().slice(0, 10))
const minDefer = computed(() => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10))
</script>

<template>
  <div class="inbox" data-testid="requests-tab">
    <ErrorState v-if="loadError && !inbox" :error="loadError" class="mb-4" data-testid="inbox-error" @retry="load" />
    <v-card v-else-if="!inbox"><SkeletonList :rows="5" quiet /></v-card>
    <template v-else>
      <div class="inbox-views mb-3">
        <v-btn-toggle v-model="view" mandatory density="compact" variant="outlined" divided color="primary" data-testid="inbox-view">
          <v-btn value="inbox" data-testid="inbox-view-inbox">{{ t('xp.panels.inbox') }}</v-btn>
          <v-btn value="incoming" data-testid="inbox-view-incoming">{{ t('xp.panels.incoming') }}<span v-if="xpCounts" class="ml-1 tabular-nums">({{ xpCounts.incoming }})</span></v-btn>
          <v-btn value="outgoing" data-testid="inbox-view-outgoing">{{ t('xp.panels.outgoing') }}<span v-if="xpCounts" class="ml-1 tabular-nums">({{ xpCounts.outgoing }})</span></v-btn>
          <v-btn value="questions" data-testid="inbox-view-questions">{{ t('xp.questions.tab') }}<span v-if="questionsOpen" class="ml-1 tabular-nums">({{ questionsOpen }})</span></v-btn>
        </v-btn-toggle>
        <v-spacer />
        <v-btn variant="outlined" prepend-icon="mdi-send-outline" data-testid="xp-send-open" @click="sendOpen = true">{{ t('xp.send.open') }}</v-btn>
      </div>
      <XpQuestions v-if="view === 'questions'" :project-id="projectId" @counts="c => (questionsOpen = c.open)" />
      <XpPanels v-else-if="view !== 'inbox'" ref="xpPanel" :key="view" :project-id="projectId" :side="view" @open="openFromPanel" @counts="c => (xpCounts = c)" />
      <template v-else>
      <v-alert v-if="!inbox.triage.enabled" type="info" variant="tonal" density="compact" class="mb-3" data-testid="inbox-off">{{ t('inbox.off') }}</v-alert>
      <div class="inbox-kpis mb-3" data-testid="inbox-kpis">
        <div class="inbox-kpi"><div class="inbox-kpi__v tabular-nums">{{ n('new') }}</div><div class="inbox-kpi__l">{{ t('chip.inbox.new') }}</div></div>
        <div class="inbox-kpi"><div class="inbox-kpi__v tabular-nums">{{ n('triaging') }}</div><div class="inbox-kpi__l">{{ t('chip.inbox.triaging') }}</div></div>
        <div class="inbox-kpi inbox-kpi--warn"><div class="inbox-kpi__v tabular-nums">{{ n('needs_info') }}</div><div class="inbox-kpi__l">{{ t('chip.inbox.needs_info') }}</div></div>
        <div class="inbox-kpi inbox-kpi--ok"><div class="inbox-kpi__v tabular-nums">{{ n('ready') }}</div><div class="inbox-kpi__l">{{ t('chip.inbox.ready') }}</div></div>
        <div class="inbox-kpi"><div class="inbox-kpi__v tabular-nums">{{ n('deferred') + n('parked') }}</div><div class="inbox-kpi__l">{{ t('inbox.filter.deferred') }}</div></div>
      </div>
      <div class="inbox-filters mb-3">
        <v-text-field
          v-model="q"
          :placeholder="t('inbox.search')"
          :aria-label="t('inbox.search')"
          prepend-inner-icon="mdi-magnify"
          clearable
          hide-details
          density="compact"
          class="inbox-filters__search"
          data-testid="inbox-search"
        />
        <v-chip-group v-model="filter" mandatory selected-class="text-primary" data-testid="inbox-filter">
          <v-chip v-for="f in filters" :key="f.value" :value="f.value" variant="outlined" size="small" filter :data-testid="`inbox-filter-${f.value}`">
            {{ f.label }}<span v-if="f.count !== null" class="ml-1 tabular-nums">({{ f.count }})</span>
          </v-chip>
        </v-chip-group>
        <v-spacer />
        <v-btn-toggle v-model="layout" mandatory density="compact" variant="outlined" divided data-testid="inbox-layout">
          <v-btn value="list" size="small" prepend-icon="mdi-format-list-bulleted" data-testid="inbox-layout-list">{{ t('triage.view.list') }}</v-btn>
          <v-btn value="matrix" size="small" prepend-icon="mdi-grid" data-testid="inbox-layout-matrix">{{ t('triage.view.matrix') }}</v-btn>
        </v-btn-toggle>
      </div>

      <v-card v-if="layout === 'matrix'" class="pa-3"><TriageMatrix :requests="rows" :labels="inbox.labels" :can-triage="inbox.canTriage" @changed="load" @select="openFromMatrix" /></v-card>
      <EmptyState
        v-else-if="!rows.length"
        icon="mdi-inbox-outline"
        :title="filter === 'open' && !q ? t('inbox.empty') : t('inbox.filterEmpty')"
        :text="filter === 'open' && !q ? t('inbox.emptyText') : ''"
        data-testid="inbox-empty"
      />
      <div v-else class="inbox-split" :class="{ 'inbox-split--stacked': stacked }">
        <v-card class="inbox-list" data-testid="inbox-list">
          <button
            v-for="r in rows"
            :key="r.id"
            type="button"
            class="inbox-row"
            :class="{ 'inbox-row--on': r.id === selectedId && !stacked }"
            :aria-current="r.id === selectedId ? 'true' : undefined"
            data-testid="inbox-row"
            @click="open(r)"
          >
            <div class="inbox-row__main">
              <div class="inbox-row__title">{{ r.title }}</div>
              <div v-if="r.crossProject" class="text-caption text-primary" data-testid="inbox-row-xp">
                <v-icon icon="mdi-transit-connection-variant" size="13" aria-hidden="true" /> {{ t('inbox.xp.from', { name: r.crossProject.fromProject.name }) }}
                <span v-if="r.crossProject.blocks.length" class="text-warning"> · {{ t('xp.panels.blocks', { titles: r.crossProject.blocks.map(b => b.title).join(', ') }) }}</span>
              </div>
              <div class="inbox-row__meta text-caption">
                <span class="tabular-nums">{{ requestLabel(r.number) }}</span>
                <span v-if="!r.projectId">· {{ t('inbox.unassigned') }}</span>
                <span>· <v-icon :icon="`mdi-${t(`inbox.sourceIcon.${r.source}`)}`" size="13" aria-hidden="true" /> {{ t(`inbox.source.${r.source}`) }}</span>
                <span v-if="r.requesters[0]">· {{ r.requesters[0].name }}<span v-if="r.requesters.length > 1" class="tabular-nums"> +{{ r.requesters.length - 1 }}</span></span>
              </div>
              <div v-if="rowLabels(r).length || maybeDuplicate(r)" class="inbox-row__labels">
                <TriageLabelChip v-for="l in rowLabels(r)" :key="l.id" :label="l" />
                <span v-if="maybeDuplicate(r)" class="text-caption text-warning" data-testid="inbox-row-duplicate"><v-icon icon="mdi-content-duplicate" size="13" aria-hidden="true" /> {{ t('triage.similar.possible_duplicate') }}</span>
              </div>
            </div>
            <div class="inbox-row__side">
              <PriorityMark :priority="r.priority" />
              <StatusChip kind="inbox" :value="r.state" size="x-small" />
              <span class="text-caption text-medium-emphasis tabular-nums" :title="dateTime(r.createdAt)">{{ inboxAge(r.createdAt, t) }}</span>
            </div>
          </button>
        </v-card>

        <component
          :is="stacked ? PanelDialog : 'div'"
          v-if="selected"
          v-bind="stacked ? { modelValue: panelOpen, title: requestLabel(selected.number), scrollable: true, 'onUpdate:modelValue': (v: boolean) => (panelOpen = v) } : {}"
        >
          <v-card :flat="stacked" class="inbox-panel" :class="{ 'inbox-panel--dialog': stacked }" data-testid="inbox-panel">
            <div class="inbox-panel__head text-caption text-medium-emphasis">
              <span class="tabular-nums">{{ requestLabel(selected.number) }}</span>
              <span v-if="selected.projectName">· {{ selected.projectName }}</span>
              <v-spacer />
              <StatusChip kind="inbox" :value="selected.state" size="x-small" />
            </div>
            <h2 class="inbox-panel__title" data-testid="inbox-panel-title">{{ selected.title }}</h2>
            <v-alert v-if="actionError" type="error" variant="tonal" density="compact" data-testid="inbox-action-error">{{ actionError }}</v-alert>
            <div v-if="selected.stateReason" class="inbox-reason text-body-2" data-testid="inbox-reason">
              <span class="font-weight-medium">{{ t('inbox.reasonToRequester') }}:</span> {{ selected.stateReason }}
              <span v-if="selected.deferUntil"> · {{ t('inbox.until', { date: date(selected.deferUntil) }) }}</span>
            </div>
            <div v-if="selected.stateNote" class="inbox-note text-body-2" data-testid="inbox-note">
              <v-icon icon="mdi-note-text-outline" size="16" aria-hidden="true" /> {{ selected.stateNote }}
            </div>
            <div v-if="selected.crossProject" class="inbox-xp text-body-2" data-testid="inbox-xp">
              <div class="font-weight-medium"><v-icon icon="mdi-transit-connection-variant" size="16" aria-hidden="true" /> {{ t('inbox.xp.from', { name: selected.crossProject.fromProject.name }) }}</div>
              <dl class="inbox-facts">
                <dt>{{ t('inbox.xp.reason') }}</dt><dd style="white-space: pre-wrap">{{ selected.crossProject.reason }}</dd>
                <template v-if="selected.crossProject.neededBy"><dt>{{ t('inbox.xp.neededBy') }}</dt><dd>{{ date(selected.crossProject.neededBy) }}</dd></template>
                <dt>{{ t('inbox.xp.condition') }}</dt><dd>{{ t(`xp.condition.${selected.crossProject.condition}`) }}<span v-if="selected.crossProject.versionRange"> ({{ selected.crossProject.versionRange }})</span></dd>
                <template v-if="selected.crossProject.blocks.length">
                  <dt>{{ t('inbox.xp.blocks') }}</dt>
                  <dd data-testid="inbox-xp-blocks">
                    <div v-for="(b, i) in selected.crossProject.blocks" :key="i">{{ b.title }}<span v-if="b.neededBy || b.targetDate" class="text-medium-emphasis"> · {{ date(b.neededBy ?? b.targetDate!) }}</span></div>
                  </dd>
                </template>
              </dl>
            </div>
            <div class="inbox-summary text-body-2" data-testid="inbox-summary">
              <MarkdownView v-if="selected.summary" :source="selected.summary" />
              <span v-else class="text-medium-emphasis">{{ t('inbox.noSummary') }}</span>
            </div>
            <div v-if="selected.intake && (!selected.intake.complete || selected.intake.missing.length)" class="text-caption text-warning" data-testid="inbox-incomplete">
              <v-icon icon="mdi-alert-outline" size="14" aria-hidden="true" /> {{ t('inbox.incomplete') }}<span v-if="selected.intake.missing.length">: {{ selected.intake.missing.join(', ') }}</span>
            </div>
            <dl class="inbox-facts text-body-2">
              <dt>{{ t('inbox.category') }}</dt><dd>{{ selected.requestType ? t(`requestType.${selected.requestType}`, selected.requestType) : '–' }}</dd>
              <dt>{{ t('workflow.label') }}</dt><dd>{{ workflowName(selected.templateKey) ?? '–' }}</dd>
              <dt>{{ t('inbox.requester') }}</dt>
              <dd data-testid="inbox-requesters">
                {{ selected.requesters.map(x => x.name).join(', ') || '–' }}
                <span v-if="selected.filedBy" class="text-medium-emphasis"> · {{ t('inbox.filedBy', { name: selected.filedBy.name }) }}</span>
              </dd>
              <dt>{{ t('inbox.sourceLabel') }}</dt><dd>{{ t(`inbox.source.${selected.source}`) }} · {{ dateTime(selected.createdAt) }}</dd>
              <template v-if="selected.attachments.length">
                <dt>{{ t('inbox.files') }}</dt><dd>{{ selected.attachments.map(a => a.fileName).join(', ') }}</dd>
              </template>
              <template v-if="selected.workItem">
                <dt>{{ t('inbox.workItem') }}</dt><dd><NuxtLink :to="`/work-items/${selected.workItem.id}`" data-testid="inbox-work-item">{{ selected.workItem.title }}</NuxtLink></dd>
              </template>
            </dl>
            <TriagePanel
              :request="selected"
              :labels="inbox.labels"
              :templates="templates"
              :can-triage="canTriageIt"
              :can-decide="canDecideIt"
              :project-id="projectId"
              @changed="load"
              @open="openLink"
            />
            <div v-if="selected.messages.length" class="inbox-thread" data-testid="inbox-thread">
              <div v-for="m in selected.messages" :key="m.id" class="inbox-msg" :class="`inbox-msg--${m.kind}`">
                <div class="text-caption text-medium-emphasis">{{ m.kind === 'question' ? t('inbox.asked', { name: m.authorName ?? '' }) : m.kind === 'me_too' ? t('triage.meToo', { name: m.authorName ?? '' }) : t('inbox.answered', { name: m.authorName ?? '' }) }} · {{ dateTime(m.createdAt) }}</div>
                <div class="text-body-2">{{ m.text }}</div>
              </div>
            </div>
            <div v-if="canTriageIt || canDecideIt || canReopen || canWithdrawFiled" class="inbox-actions">
              <v-btn v-if="canDecideIt" color="primary" variant="flat" prepend-icon="mdi-arrow-right-bold-box-outline" :disabled="busy" data-testid="inbox-convert" @click="startConvert">{{ t('inbox.convert') }}</v-btn>
              <v-btn v-if="canTriageIt" variant="outlined" prepend-icon="mdi-pencil-outline" :disabled="busy" data-testid="inbox-edit" @click="startEdit">{{ t('inbox.edit') }}</v-btn>
              <v-btn v-if="canTriageIt && selected.requesters.length && selected.state !== 'deferred' && selected.state !== 'parked'" variant="outlined" prepend-icon="mdi-help-circle-outline" :disabled="busy" data-testid="inbox-ask" @click="startDecide('ask')">{{ t('inbox.ask') }}</v-btn>
              <v-btn v-if="canTriageIt && ['new', 'triaging', 'needs_info'].includes(selected.state)" variant="outlined" prepend-icon="mdi-check-circle-outline" :disabled="busy" data-testid="inbox-ready" @click="act('ready')">{{ t('inbox.ready') }}</v-btn>
              <v-btn v-if="canDecideIt" variant="outlined" prepend-icon="mdi-clock-outline" :disabled="busy" data-testid="inbox-defer" @click="startDecide('defer')">{{ t('inbox.defer') }}</v-btn>
              <v-btn v-if="canDecideIt && selected.state !== 'parked'" variant="outlined" prepend-icon="mdi-archive-outline" :disabled="busy" data-testid="inbox-park" @click="startDecide('park')">{{ t('inbox.park') }}</v-btn>
              <v-btn v-if="canDecideIt" variant="outlined" color="error" prepend-icon="mdi-close-circle-outline" :disabled="busy" data-testid="inbox-reject" @click="startDecide('reject')">{{ t('inbox.reject') }}</v-btn>
              <v-btn v-if="canReopen" variant="outlined" prepend-icon="mdi-restore" :disabled="busy" data-testid="inbox-reopen" @click="act('reopen')">{{ t('inbox.reopen') }}</v-btn>
              <v-btn v-if="canWithdrawFiled" variant="text" prepend-icon="mdi-undo" :disabled="busy" data-testid="inbox-withdraw-filed" @click="withdrawOpen = true; actionError = ''">{{ t('inbox.decide.withdrawFiled') }}</v-btn>
            </div>
            <div v-else-if="!inbox.canTriage && UNDECIDED.includes(selected.state)" class="text-caption text-medium-emphasis" data-testid="inbox-readonly">{{ t('inbox.readOnly') }}</div>
          </v-card>
        </component>
      </div>
      </template>
    </template>
    <XpRequestDialog v-model="sendOpen" :from-project-id="projectId" @sent="() => { view = 'outgoing'; xpPanel?.load() }" />

    <AppDialog v-model="editOpen" :title="t('inbox.editTitle')" :busy="busy" data-testid="inbox-edit-dialog">
      <div class="inbox-form">
        <v-text-field v-model="edit.title" :label="t('workItems.titleRequired')" maxlength="200" autofocus data-testid="inbox-edit-title" />
        <v-textarea v-model="edit.summary" :label="t('workItems.description')" rows="4" auto-grow data-testid="inbox-edit-summary" />
        <div class="inbox-pair">
          <v-select v-model="edit.priority" :items="PRIORITIES.map(p => ({ title: t(`priority.${p}`), value: p }))" :label="t('workItems.priority')" :disabled="priorityFromMatrix || !!selected?.priorityOverride" :hint="priorityFromMatrix ? t('triage.fromMatrix') : ''" persistent-hint data-testid="inbox-edit-priority" />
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
          v-if="decide === 'reject' && selected?.crossProject"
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

    <AppDialog v-model="convertOpen" :title="selected ? t('inbox.convertTitle', { number: requestLabel(selected.number) }) : ''" :busy="busy" scrollable data-testid="inbox-convert-dialog">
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
        <p class="text-caption text-medium-emphasis mb-0"><v-icon icon="mdi-bell-outline" size="14" aria-hidden="true" /> {{ t('inbox.requestersTold') }}</p>
      </div>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="convertOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!convertReady" data-testid="inbox-convert-submit" @click="submitConvert">{{ convert.mode === 'new' ? t('inbox.convertSubmit') : t('inbox.attachSubmit') }}</v-btn>
      </template>
    </AppDialog>
    <ConfirmDialog
      v-model="withdrawOpen"
      :title="t('inbox.decide.withdrawFiledTitle')"
      :text="t('inbox.decide.withdrawFiledText', { name: selected?.requesters[0]?.name ?? '' })"
      :confirm-label="t('inbox.decide.withdrawFiled')"
      destructive
      :busy="busy"
      :error="actionError"
      @confirm="withdrawFiled"
    />
  </div>
</template>

<style scoped>
.inbox-kpis { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 8px; }
.inbox-kpi { background: rgb(var(--v-theme-surface)); border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; padding: 8px 12px; }
.inbox-kpi__v { font-size: 1.25rem; font-weight: 600; line-height: 1.3; }
.inbox-kpi__l { font-size: .75rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.inbox-kpi--warn .inbox-kpi__v { color: rgb(var(--v-theme-warning)); }
.inbox-kpi--ok .inbox-kpi__v { color: rgb(var(--v-theme-success)); }
.inbox-views { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.inbox-xp { border: 1px solid rgb(var(--v-theme-primary)); background: rgb(var(--v-theme-primary-soft)); border-radius: 6px; padding: 8px 12px; display: flex; flex-direction: column; gap: 6px; }
.inbox-filters { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
.inbox-filters__search { flex: 1 1 220px; max-width: 320px; min-width: 180px; }
.inbox-split { display: grid; grid-template-columns: minmax(0, 1fr) 420px; gap: 12px; align-items: start; }
.inbox-split--stacked { grid-template-columns: minmax(0, 1fr); }
.inbox-list { overflow: hidden; }
.inbox-row {
  display: flex; align-items: center; gap: 12px; width: 100%; padding: 10px 16px; text-align: left; background: none; border: 0;
  border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); color: inherit; font: inherit; cursor: pointer;
}
.inbox-row:last-child { border-bottom: 0; }
.inbox-row:hover { background: rgb(var(--v-theme-background)); }
.inbox-row--on { background: rgb(var(--v-theme-primary-soft)); box-shadow: inset 3px 0 0 rgb(var(--v-theme-primary)); }
.inbox-row__main { flex: 1 1 auto; min-width: 0; }
.inbox-row__title { font-weight: 500; overflow-wrap: anywhere; }
.inbox-row__meta { display: flex; flex-wrap: wrap; gap: 0 4px; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.inbox-row__side { display: flex; flex-direction: column; align-items: flex-end; gap: 2px; flex: none; }
.inbox-panel { padding: 16px; display: flex; flex-direction: column; gap: 12px; position: sticky; top: 72px; }
.inbox-panel--dialog { position: static; border: 0; padding: 0; }
.inbox-panel__head { display: flex; align-items: center; gap: 4px; }
.inbox-panel__title { font-size: 1rem; font-weight: 600; line-height: 1.4; margin: 0; overflow-wrap: anywhere; }
.inbox-summary { background: rgb(var(--v-theme-background)); border-radius: 6px; padding: 8px 12px; overflow-wrap: anywhere; max-height: 280px; overflow: auto; }
.inbox-reason { border-left: 3px solid rgb(var(--v-theme-warning-dot)); padding-left: 8px; }
.inbox-note { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.inbox-facts { display: grid; grid-template-columns: 110px minmax(0, 1fr); gap: 4px 8px; margin: 0; }
.inbox-facts dt { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.inbox-facts dd { margin: 0; overflow-wrap: anywhere; }
.inbox-thread { display: flex; flex-direction: column; gap: 6px; }
.inbox-msg { border-radius: 6px; padding: 6px 10px; }
.inbox-msg--question { background: rgb(var(--v-theme-warning-soft)); }
.inbox-msg--answer { background: rgb(var(--v-theme-primary-soft)); }
.inbox-msg--me_too { background: rgb(var(--v-theme-background)); border: 1px dashed rgba(var(--v-border-color), var(--v-border-opacity)); }
.inbox-row__labels { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin-top: 2px; }
.inbox-actions { display: flex; flex-wrap: wrap; gap: 8px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); padding-top: 12px; }
.inbox-form { display: flex; flex-direction: column; gap: 12px; }
.inbox-pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.inbox-modes :deep(.v-selection-control-group) { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.inbox-mode { display: block; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; padding: 6px 10px 6px 2px; cursor: pointer; }
.inbox-mode--on { border-color: rgb(var(--v-theme-primary)); background: rgb(var(--v-theme-primary-soft)); }
.inbox-mode :deep(.v-label) { opacity: 1; white-space: normal; }
@media (max-width: 599px) {
  .inbox-kpis { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .inbox-pair, .inbox-modes :deep(.v-selection-control-group) { grid-template-columns: minmax(0, 1fr); }
  .inbox-filters__search { max-width: none; flex-basis: 100%; }
}
</style>
