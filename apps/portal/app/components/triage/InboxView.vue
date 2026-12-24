<script setup lang="ts">
import { InboxFilters, MAX_BULK, MAX_MERGE, Priority, RequestSource, type CrossInbox, type InboxLayout, type InboxRequest, type RequestBulkResult, type RequestInbox, type RequestLabel, type RequestLink, type RequestState, type SavedView, type WorkflowTemplateSummary, type WorkItem } from '@yoda/shared'
import { useDisplay } from 'vuetify'
import { errorParams } from '~/utils/errors'
import { activeFilterCount, applyInboxFilters, bulkErrorKey, inboxAge, requestLabel, type boardMove } from '~/utils/inbox'
import { labelsOf } from '~/utils/triage'

/**
 * The request inbox (docs/design/request-triage.md §11), of one project (its "คำขอ" tab) or of every inbox the reader
 * may read (`/inbox`, phase C). Phase A: the list with the selected request in a side panel (a dialog below 1,024 px).
 * Phase B: the impact × urgency matrix. Phase C (1.113.0): the board, the filters and saved views, ticking requests for
 * a bulk action, merging them, or making work of many at once. What the reader may do with a request is the request's
 * own (`can`), so the cross-project inbox mixes projects safely.
 */
const props = defineProps<{
  /** The project's inbox; none: the cross-project inbox. */
  projectId?: string | null
  templates?: WorkflowTemplateSummary[] | null
  items?: WorkItem[] | null
  initialView?: InboxLayout
}>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const { dateTime } = useDateFormat()
const api = useApi()
const { me } = useMe()
const route = useRoute()
const router = useRouter()
const { width } = useDisplay()
const stacked = computed(() => width.value < 1024)
const cross = computed(() => !props.projectId)

type Loaded = {
  requests: InboxRequest[]
  labels: RequestLabel[]
  counts: Partial<Record<RequestState, number>>
  triageOff: boolean
  canTriage: boolean
  canDecide: boolean
  projects: CrossInbox['projects']
  truncated: boolean
}
const data = ref<Loaded | null>(null)
const loadError = ref<unknown>(null)
const filters = reactive<InboxFilters>(InboxFilters.parse({ layout: props.initialView ?? (route.query.layout as string | undefined) ?? 'list' }))
const selectedId = ref<string | null>((route.query.request as string) || null)
const panelOpen = ref(false)

/** The board has a column for deferred and parked requests, so "to triage" there loads every state (closed ones have no column). */
const serverState = computed(() => (filters.layout === 'board' && filters.state === 'open' ? 'all' : filters.state))
let seq = 0
let firstLoad = true
async function load() {
  const mine = ++seq
  try {
    let next: Loaded
    if (props.projectId) {
      const res = await api<RequestInbox>(`/projects/${props.projectId}/requests`, { query: { state: serverState.value } })
      next = { requests: res.requests, labels: res.labels, counts: res.counts, triageOff: !res.triage.enabled, canTriage: res.canTriage, canDecide: res.canDecide, projects: [], truncated: false }
    } else {
      const res = await api<CrossInbox>('/inbox', { query: { state: serverState.value } })
      next = { requests: res.requests, labels: res.labels, counts: res.counts, triageOff: false, canTriage: res.projects.some(p => p.canTriage), canDecide: res.projects.some(p => p.canDecide), projects: res.projects, truncated: res.truncated }
    }
    if (mine !== seq) return
    data.value = next
    loadError.value = null
    const ids = new Set(next.requests.map(r => r.id))
    for (const id of [...ticked.value]) if (!ids.has(id)) ticked.value.delete(id)
    // A request named in the address (a notification, the cross-project panels) that this state does not show.
    if (firstLoad && selectedId.value && !ids.has(selectedId.value) && filters.state !== 'all') {
      firstLoad = false
      filters.state = 'all'
      return
    }
    if (firstLoad && selectedId.value && panelInDialog.value) panelOpen.value = true
    firstLoad = false
    if (!selectedId.value && !stacked.value && filters.layout === 'list') selectedId.value = rows.value[0]?.id ?? null
  } catch (e) {
    if (mine === seq) loadError.value = e
  }
}
defineExpose({ load })
onMounted(load)
watch(serverState, load)
watch(() => props.projectId, () => { selectedId.value = null; load() })
useLiveEvents(() => load(), () => load())
function changed() {
  load()
  emit('changed')
}

const rows = computed(() => applyInboxFilters(data.value?.requests ?? [], filters, me.value?.id ?? null))
const selected = computed(() => data.value?.requests.find(r => r.id === selectedId.value) ?? null)
watch(selectedId, (id) => {
  if (id !== (route.query.request ?? null)) void router.replace({ query: { ...route.query, request: id ?? undefined } })
})
// A link to a request (a notification) while the inbox is open.
watch(() => route.query.request, (id) => {
  if (typeof id === 'string' && id && id !== selectedId.value) void openRequest(id)
})
watch(() => filters.layout, (l) => {
  router.replace({ query: { ...route.query, layout: l === 'list' ? undefined : l } })
  panelOpen.value = false
})
/** Where the panel is: beside the list on a wide screen, otherwise (and on the board or the matrix) in a dialog. */
const panelInDialog = computed(() => stacked.value || filters.layout !== 'list')
function select(id: string) {
  selectedId.value = id
  if (panelInDialog.value) panelOpen.value = true
}
/** A request named in the panel (merged into, split from): selected here, the state filter widened when it is not shown. */
async function openRequest(id: string) {
  if (!data.value?.requests.some(r => r.id === id) && filters.state !== 'all') {
    filters.state = 'all'
    await load()
  }
  select(id)
}
async function openLink(l: RequestLink) {
  if (l.target.kind === 'work_item') return router.push(`/work-items/${l.target.id}`)
  await openRequest(l.target.id)
}

const sharedId = computed(() => data.value?.projects.find(p => p.shared)?.id ?? null)
const inboxOf = (r: InboxRequest) => props.projectId ?? r.projectId ?? sharedId.value ?? ''
const rowLabels = (r: InboxRequest) => labelsOf(r.labelIds, data.value?.labels ?? []).slice(0, 3)
const maybeDuplicate = (r: InboxRequest) => r.links.some(l => l.kind === 'possible_duplicate')

const counts = computed(() => data.value?.counts ?? {})
const n = (k: RequestState) => counts.value[k] ?? 0
const stateChips = computed(() => [
  { value: 'open' as const, label: t('inbox.filter.open'), count: n('new') + n('triaging') + n('needs_info') + n('ready') },
  { value: 'waiting' as const, label: t('inbox.filter.waiting'), count: n('needs_info') },
  { value: 'deferred' as const, label: t('inbox.filter.deferred'), count: n('deferred') + n('parked') },
  { value: 'closed' as const, label: t('inbox.filter.closed'), count: null },
])

// --- filters (§11) -----------------------------------------------------------------------------------------------
const filterCount = computed(() => activeFilterCount(filters))
const typeItems = computed(() => {
  const seen = new Set<string>(['bug', 'small-change', 'change', 'feature', 'data', 'access', 'infra', 'document', 'research', 'release', 'incident', 'task'])
  for (const r of data.value?.requests ?? []) if (r.requestType) seen.add(r.requestType)
  return [...seen].map(v => ({ title: t(`requestType.${v}`, v), value: v }))
})
const labelItems = computed(() => (data.value?.labels ?? []).filter(l => !l.archived).map(l => ({ title: l.name, value: l.id })))
const sourceItems = computed(() => RequestSource.options.map(s => ({ title: t(`inbox.source.${s}`), value: s })))
const PRIORITIES = [...Priority.options].reverse()
const priorityItems = computed(() => PRIORITIES.map(p => ({ title: t(`priority.${p}`), value: p })))
const levelItems = computed(() => [3, 2, 1].map(v => ({ title: t(`triage.level.${v}`), value: v })))
const projectItems = computed(() => (data.value?.projects ?? []).map(p => ({ title: p.name, value: p.id })))
const triagerItems = computed(() => [
  { title: t('triage.c.filters.anyone'), value: 'any' },
  { title: t('triage.c.filters.me'), value: 'me' },
  { title: t('triage.c.filters.nobody'), value: 'none' },
])
function clearFilters() {
  const keep = { state: filters.state, layout: filters.layout, q: filters.q }
  Object.assign(filters, InboxFilters.parse(keep))
}

// --- saved views (§11) -------------------------------------------------------------------------------------------
const views = ref<SavedView[]>([])
const activeViewId = ref<string | null>(null)
async function loadViews() {
  views.value = await api<SavedView[]>('/request-views', { query: props.projectId ? { projectId: props.projectId } : {} }).catch(() => [])
}
onMounted(loadViews)
function applyView(v: SavedView) {
  Object.assign(filters, InboxFilters.parse(v.filters))
  activeViewId.value = v.id
}
const activeView = computed(() => views.value.find(v => v.id === activeViewId.value) ?? null)
const viewOpen = ref(false)
const viewName = ref('')
const viewShared = ref(false)
const viewBusy = ref(false)
const viewError = ref('')
const snapshot = () => InboxFilters.parse(JSON.parse(JSON.stringify(filters)))
function startSaveView() {
  viewName.value = ''
  viewShared.value = false
  viewError.value = ''
  viewOpen.value = true
}
async function saveView() {
  viewBusy.value = true
  viewError.value = ''
  try {
    const v = await api<SavedView>('/request-views', { method: 'POST', body: { name: viewName.value.trim(), projectId: props.projectId ?? null, shared: viewShared.value, filters: snapshot() } })
    await loadViews()
    activeViewId.value = v.id
    viewOpen.value = false
  } catch (e) {
    viewError.value = t(errorKey(e), errorParams(e, t))
  } finally {
    viewBusy.value = false
  }
}
async function updateView() {
  if (!activeView.value) return
  await api(`/request-views/${activeView.value.id}`, { method: 'PATCH', body: { filters: snapshot() } }).catch(() => {})
  await loadViews()
}
async function deleteView(v: SavedView) {
  await api(`/request-views/${v.id}`, { method: 'DELETE' }).catch(() => {})
  if (activeViewId.value === v.id) activeViewId.value = null
  await loadViews()
}

// --- ticking requests: bulk actions, merge, convert many (§9–§11) ----------------------------------------------
const ticked = ref(new Set<string>())
const tickedRows = computed(() => (data.value?.requests ?? []).filter(r => ticked.value.has(r.id)))
const tickable = (r: InboxRequest) => r.can.triage && ['new', 'triaging', 'needs_info', 'ready', 'deferred', 'parked'].includes(r.state)
function tick(id: string, on: boolean) {
  const s = new Set(ticked.value)
  if (on && s.size < MAX_BULK) s.add(id)
  else s.delete(id)
  ticked.value = s
}
const allTicked = computed(() => rows.value.some(tickable) && rows.value.filter(tickable).every(r => ticked.value.has(r.id)))
function tickAll(on: boolean) {
  ticked.value = on ? new Set(rows.value.filter(tickable).slice(0, MAX_BULK).map(r => r.id)) : new Set()
}
const sameInbox = computed(() => new Set(tickedRows.value.map(r => r.projectId)).size === 1)
const canMerge = computed(() => tickedRows.value.length >= 2 && tickedRows.value.length <= MAX_MERGE && sameInbox.value && tickedRows.value.every(r => !r.crossProject && r.source !== 'project'))
const canConvertMany = computed(() => tickedRows.value.length >= 1 && sameInbox.value && tickedRows.value.every(r => r.can.decide))
const anyDecide = computed(() => tickedRows.value.some(r => r.can.decide))

type BulkKind = 'labels' | 'category' | 'levels' | 'priority' | 'accept_suggestion' | 'assign' | 'ready' | 'ask' | 'defer' | 'park' | 'reject' | 'move'
const bulkKinds = computed<{ kind: BulkKind; icon: string; decide?: boolean }[]>(() => [
  { kind: 'labels', icon: 'mdi-tag-multiple-outline' },
  { kind: 'category', icon: 'mdi-shape-outline' },
  { kind: 'levels', icon: 'mdi-grid' },
  { kind: 'priority', icon: 'mdi-flag-outline' },
  { kind: 'accept_suggestion', icon: 'mdi-creation-outline' },
  { kind: 'assign', icon: 'mdi-account-check-outline' },
  { kind: 'ready', icon: 'mdi-check-circle-outline' },
  { kind: 'ask', icon: 'mdi-help-circle-outline' },
  { kind: 'defer', icon: 'mdi-clock-outline', decide: true },
  { kind: 'park', icon: 'mdi-archive-outline', decide: true },
  { kind: 'reject', icon: 'mdi-close-circle-outline', decide: true },
  { kind: 'move', icon: 'mdi-folder-move-outline', decide: true },
])
const bulk = ref<BulkKind | null>(null)
const bulkForm = reactive({ add: [] as string[], remove: [] as string[], requestType: null as string | null, impact: null as number | null, urgency: null as number | null, priority: 'normal' as Priority, triagerId: null as string | null, text: '', note: '', until: '', projectId: null as string | null })
const bulkBusy = ref(false)
const bulkError = ref('')
const bulkFailed = ref<{ number: number; error: string }[]>([])
const bulkDone = ref<number | null>(null)
const triagers = ref<{ id: string; name: string }[]>([])
const moveTargets = ref<{ id: string; name: string }[]>([])
async function loadMoveTargets() {
  if (moveTargets.value.length) return
  moveTargets.value = (await api<{ id: string; name: string; status: string }[]>('/projects').catch(() => [])).filter(p => p.status === 'active').map(p => ({ id: p.id, name: p.name }))
}
onMounted(loadMoveTargets)
async function startBulk(kind: BulkKind) {
  Object.assign(bulkForm, { add: [], remove: [], requestType: null, impact: null, urgency: null, priority: 'normal', triagerId: null, text: '', note: '', until: '', projectId: null })
  bulkError.value = ''
  bulkFailed.value = []
  bulkDone.value = null
  bulk.value = kind
  if (kind === 'assign') {
    const pid = tickedRows.value[0] ? inboxOf(tickedRows.value[0]) : null
    triagers.value = pid && sameInbox.value ? await api<{ id: string; name: string }[]>(`/projects/${pid}/triagers`).catch(() => []) : []
  }
}
const minDefer = computed(() => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10))
const maxDefer = computed(() => new Date(Date.now() + 183 * 86_400_000).toISOString().slice(0, 10))
const bulkReady = computed(() => {
  switch (bulk.value) {
    case 'labels': return bulkForm.add.length + bulkForm.remove.length > 0
    case 'levels': return bulkForm.impact !== null || bulkForm.urgency !== null
    case 'assign': return sameInbox.value
    case 'ask': return !!bulkForm.text.trim()
    case 'defer': return !!bulkForm.text.trim() && !!bulkForm.until
    case 'park': case 'reject': return !!bulkForm.text.trim()
    case 'move': return !!bulkForm.projectId
    default: return !!bulk.value
  }
})
function bulkAction(): Record<string, unknown> {
  const f = bulkForm
  const note = f.note.trim() ? { note: f.note.trim() } : {}
  switch (bulk.value) {
    case 'labels': return { kind: 'labels', add: f.add, remove: f.remove }
    case 'category': return { kind: 'category', requestType: f.requestType }
    case 'levels': return { kind: 'levels', ...(f.impact !== null ? { impact: f.impact } : {}), ...(f.urgency !== null ? { urgency: f.urgency } : {}) }
    case 'priority': return { kind: 'priority', priority: f.priority }
    case 'assign': return { kind: 'assign', triagerId: f.triagerId }
    case 'ask': return { kind: 'ask', question: f.text.trim() }
    case 'defer': return { kind: 'defer', until: f.until, reason: f.text.trim(), ...note }
    case 'park': case 'reject': return { kind: bulk.value, reason: f.text.trim(), ...note }
    case 'move': return { kind: 'move', projectId: f.projectId }
    default: return { kind: bulk.value }
  }
}
async function submitBulk() {
  if (!bulkReady.value) return
  bulkBusy.value = true
  bulkError.value = ''
  try {
    const res = await api<RequestBulkResult>('/requests/bulk', { method: 'POST', body: { ids: tickedRows.value.map(r => r.id), action: bulkAction() } })
    const byId = new Map(tickedRows.value.map(r => [r.id, r.number]))
    bulkFailed.value = res.results.filter(x => !x.ok).map(x => ({ number: byId.get(x.id) ?? 0, error: x.error ?? 'invalid_state' }))
    bulkDone.value = res.results.filter(x => x.ok).length
    ticked.value = new Set(res.results.filter(x => !x.ok).map(x => x.id))
    changed()
    if (!bulkFailed.value.length) bulk.value = null
  } catch (e) {
    bulkError.value = t(errorKey(e), errorParams(e, t))
  } finally {
    bulkBusy.value = false
  }
}

const mergeOpen = ref(false)
const mergeSet = ref<InboxRequest[]>([])
function startMerge(list: InboxRequest[]) {
  mergeSet.value = list
  mergeOpen.value = true
}
/** "รวม" on a possible duplicate in the panel: the selected request and that one. */
async function mergeWith(otherId: string) {
  if (!selected.value) return
  let other = data.value?.requests.find(r => r.id === otherId) ?? null
  if (!other) other = await api<InboxRequest>(`/requests/${otherId}`).catch(() => null)
  if (other) startMerge([selected.value, other])
}
function merged(primaryId: string) {
  ticked.value = new Set()
  selectedId.value = primaryId
  changed()
}
const convertManyOpen = ref(false)
function convertedMany(workItemId: string) {
  ticked.value = new Set()
  emit('changed')
  router.push(`/work-items/${workItemId}`)
}

// --- the board (§11) ---------------------------------------------------------------------------------------------
const detail = ref<{ startDecide: (k: 'ask' | 'defer' | 'park' | 'reject') => void } | null>(null)
const boardError = ref('')
async function boardMoved(id: string, action: NonNullable<ReturnType<typeof boardMove>>) {
  boardError.value = ''
  const r = data.value?.requests.find(x => x.id === id)
  if (!r) return
  if (action === 'ask' || action === 'defer') {
    select(id)
    await nextTick()
    detail.value?.startDecide(action)
    return
  }
  try {
    // "พร้อมสร้างงาน" from the board takes the AI's suggestion nobody confirmed yet (the panel offers it field by field).
    if (action === 'ready' && r.aiSuggestion && !r.aiSuggestion.confirmed) await api(`/requests/${id}/suggestion/accept`, { method: 'POST', body: {} })
    await api(`/requests/${id}/${action}`, { method: 'POST', body: {} })
    changed()
  } catch (e) {
    boardError.value = `${requestLabel(r.number)}: ${t(errorKey(e), errorParams(e, t))}`
  }
}
</script>

<template>
  <div class="inbox" data-testid="inbox-view">
    <ErrorState v-if="loadError && !data" :error="loadError" class="mb-4" data-testid="inbox-error" @retry="load" />
    <v-card v-else-if="!data"><SkeletonList :rows="5" quiet /></v-card>
    <template v-else>
      <v-alert v-if="data.triageOff" type="info" variant="tonal" density="compact" class="mb-3" data-testid="inbox-off">{{ t('inbox.off') }}</v-alert>
      <v-alert v-if="data.truncated" type="info" variant="tonal" density="compact" class="mb-3" data-testid="inbox-truncated">{{ t('triage.c.truncated') }}</v-alert>
      <div class="inbox-kpis mb-3" data-testid="inbox-kpis">
        <div class="inbox-kpi"><div class="inbox-kpi__v tabular-nums">{{ n('new') }}</div><div class="inbox-kpi__l">{{ t('chip.inbox.new') }}</div></div>
        <div class="inbox-kpi"><div class="inbox-kpi__v tabular-nums">{{ n('triaging') }}</div><div class="inbox-kpi__l">{{ t('chip.inbox.triaging') }}</div></div>
        <div class="inbox-kpi inbox-kpi--warn"><div class="inbox-kpi__v tabular-nums">{{ n('needs_info') }}</div><div class="inbox-kpi__l">{{ t('chip.inbox.needs_info') }}</div></div>
        <div class="inbox-kpi inbox-kpi--ok"><div class="inbox-kpi__v tabular-nums">{{ n('ready') }}</div><div class="inbox-kpi__l">{{ t('chip.inbox.ready') }}</div></div>
        <div class="inbox-kpi"><div class="inbox-kpi__v tabular-nums">{{ n('deferred') + n('parked') }}</div><div class="inbox-kpi__l">{{ t('inbox.filter.deferred') }}</div></div>
      </div>

      <div class="inbox-filters mb-3">
        <v-text-field
          v-model="filters.q"
          :placeholder="t('inbox.search')"
          :aria-label="t('inbox.search')"
          prepend-inner-icon="mdi-magnify"
          clearable
          hide-details
          class="inbox-filters__search"
          data-testid="inbox-search"
          @click:clear="filters.q = ''"
        />
        <v-chip-group v-model="filters.state" mandatory selected-class="text-primary" data-testid="inbox-filter">
          <v-chip v-for="f in stateChips" :key="f.value" :value="f.value" variant="outlined" size="small" filter :data-testid="`inbox-filter-${f.value}`">
            {{ f.label }}<span v-if="f.count !== null" class="ml-1 tabular-nums">({{ f.count }})</span>
          </v-chip>
        </v-chip-group>
        <v-menu :close-on-content-click="false" max-width="420">
          <template #activator="{ props: a }">
            <v-btn v-bind="a" size="small" variant="outlined" prepend-icon="mdi-filter-variant" data-testid="inbox-more-filters">
              {{ t('triage.c.filters.title') }}<v-badge v-if="filterCount" :content="filterCount" inline color="primary" />
            </v-btn>
          </template>
          <v-card class="pa-3 inbox-filter-card" data-testid="inbox-filter-card">
            <v-autocomplete v-if="cross" v-model="filters.projectIds" :items="projectItems" :label="t('triage.c.filters.projects')" multiple chips closable-chips hide-details data-testid="inbox-filter-projects" />
            <v-autocomplete v-model="filters.requestTypes" :items="typeItems" :label="t('inbox.category')" multiple chips closable-chips hide-details />
            <v-autocomplete v-model="filters.labelIds" :items="labelItems" :label="t('triage.labels')" multiple chips closable-chips hide-details data-testid="inbox-filter-labels" />
            <v-autocomplete v-model="filters.sources" :items="sourceItems" :label="t('inbox.sourceLabel')" multiple chips closable-chips hide-details />
            <v-select v-model="filters.priorities" :items="priorityItems" :label="t('workItems.priority')" multiple chips hide-details />
            <div class="inbox-pair">
              <v-select v-model="filters.impact" :items="levelItems" :label="t('triage.impact')" multiple chips hide-details />
              <v-select v-model="filters.urgency" :items="levelItems" :label="t('triage.urgency')" multiple chips hide-details />
            </div>
            <v-select v-model="filters.triager" :items="triagerItems" :label="t('triage.c.triager')" hide-details data-testid="inbox-filter-triager" />
            <v-text-field
              :model-value="filters.olderThanDays ?? ''"
              type="number"
              min="1"
              max="365"
              :label="t('triage.c.filters.olderThan')"
              hide-details
              @update:model-value="v => (filters.olderThanDays = v ? Math.min(365, Math.max(1, Math.floor(Number(v)))) : null)"
            />
            <v-switch v-model="filters.duplicate" color="primary" density="compact" hide-details :label="t('triage.c.filters.duplicate')" data-testid="inbox-filter-duplicate" />
            <v-switch v-model="filters.unconfirmed" color="primary" density="compact" hide-details :label="t('triage.c.filters.unconfirmed')" />
            <div class="d-flex"><v-spacer /><v-btn variant="text" size="small" :disabled="!filterCount" data-testid="inbox-filter-clear" @click="clearFilters">{{ t('triage.c.filters.clear') }}</v-btn></div>
          </v-card>
        </v-menu>
        <v-menu>
          <template #activator="{ props: a }">
            <v-btn v-bind="a" size="small" variant="outlined" prepend-icon="mdi-bookmark-outline" data-testid="inbox-views">{{ activeView?.name ?? t('triage.c.views.title') }}</v-btn>
          </template>
          <v-list density="compact" min-width="260">
            <v-list-item v-for="v in views" :key="v.id" :active="v.id === activeViewId" :title="v.name" :subtitle="v.shared ? (v.mine ? t('triage.c.views.sharedMine') : t('triage.c.views.sharedBy', { name: v.ownerName ?? '' })) : ''" data-testid="inbox-view-item" @click="applyView(v)">
              <template v-if="v.mine" #append>
                <v-btn icon="mdi-delete-outline" size="x-small" variant="text" :aria-label="t('triage.c.views.delete')" @click.stop="deleteView(v)" />
              </template>
            </v-list-item>
            <v-list-item v-if="!views.length" :title="t('triage.c.views.none')" disabled />
            <v-divider />
            <v-list-item v-if="activeView?.mine" prepend-icon="mdi-content-save-outline" :title="t('triage.c.views.update', { name: activeView.name })" @click="updateView" />
            <v-list-item prepend-icon="mdi-bookmark-plus-outline" :title="t('triage.c.views.save')" data-testid="inbox-view-save" @click="startSaveView" />
          </v-list>
        </v-menu>
        <v-spacer />
        <v-btn-toggle v-model="filters.layout" mandatory density="compact" variant="outlined" divided data-testid="inbox-layout">
          <v-btn value="list" size="small" prepend-icon="mdi-format-list-bulleted" data-testid="inbox-layout-list">{{ t('triage.view.list') }}</v-btn>
          <v-btn value="board" size="small" prepend-icon="mdi-view-column-outline" data-testid="inbox-layout-board">{{ t('triage.view.board') }}</v-btn>
          <v-btn value="matrix" size="small" prepend-icon="mdi-grid" data-testid="inbox-layout-matrix">{{ t('triage.view.matrix') }}</v-btn>
        </v-btn-toggle>
      </div>

      <div v-if="ticked.size" class="inbox-bulk mb-3" role="toolbar" :aria-label="t('triage.c.bulk.title')" data-testid="inbox-bulk">
        <span class="font-weight-medium tabular-nums">{{ t('triage.c.bulk.selected', { n: ticked.size }) }}</span>
        <v-menu>
          <template #activator="{ props: a }">
            <v-btn v-bind="a" size="small" variant="flat" color="primary" append-icon="mdi-chevron-down" data-testid="inbox-bulk-actions">{{ t('triage.c.bulk.actions') }}</v-btn>
          </template>
          <v-list density="compact">
            <v-list-item v-for="b in bulkKinds" :key="b.kind" :prepend-icon="b.icon" :title="t(`triage.c.bulk.kind.${b.kind}`)" :disabled="b.decide && !anyDecide" :data-testid="`inbox-bulk-${b.kind}`" @click="startBulk(b.kind)" />
          </v-list>
        </v-menu>
        <v-btn size="small" variant="outlined" prepend-icon="mdi-call-merge" :disabled="!canMerge" data-testid="inbox-bulk-merge" @click="startMerge(tickedRows)">{{ t('triage.c.bulk.merge') }}</v-btn>
        <v-btn size="small" variant="outlined" prepend-icon="mdi-arrow-right-bold-box-outline" :disabled="!canConvertMany" data-testid="inbox-bulk-convert" @click="convertManyOpen = true">{{ t('triage.c.bulk.convert') }}</v-btn>
        <v-spacer />
        <v-btn size="small" variant="text" data-testid="inbox-bulk-clear" @click="ticked = new Set()">{{ t('triage.c.bulk.clear') }}</v-btn>
      </div>
      <v-alert v-if="boardError" type="error" variant="tonal" density="compact" closable class="mb-3" data-testid="inbox-board-error" @click:close="boardError = ''">{{ boardError }}</v-alert>

      <v-card v-if="filters.layout === 'matrix'" class="pa-3"><TriageMatrix :requests="rows" :labels="data.labels" :can-triage="data.canTriage" @changed="changed" @select="select" /></v-card>
      <TriageBoard v-else-if="filters.layout === 'board'" :requests="rows" :labels="data.labels" :selected-id="selectedId" @select="select" @move="boardMoved" />
      <EmptyState
        v-else-if="!rows.length"
        icon="mdi-inbox-outline"
        :title="filters.state === 'open' && !filters.q && !filterCount ? t('inbox.empty') : t('inbox.filterEmpty')"
        :text="filters.state === 'open' && !filters.q && !filterCount ? t('inbox.emptyText') : ''"
        data-testid="inbox-empty"
      />
      <div v-else class="inbox-split" :class="{ 'inbox-split--stacked': stacked }">
        <v-card class="inbox-list" data-testid="inbox-list">
          <div v-if="data.canTriage" class="inbox-list__head">
            <v-checkbox-btn :model-value="allTicked" density="compact" class="flex-grow-0" :aria-label="t('triage.c.bulk.all')" data-testid="inbox-tick-all" @update:model-value="v => tickAll(!!v)" />
            <span class="text-caption text-medium-emphasis">{{ t('triage.c.bulk.all') }}</span>
          </div>
          <div v-for="r in rows" :key="r.id" class="inbox-line" :class="{ 'inbox-line--on': r.id === selectedId && !stacked, 'inbox-line--ticked': ticked.has(r.id) }">
            <v-checkbox-btn
              v-if="data.canTriage"
              :model-value="ticked.has(r.id)"
              :disabled="!tickable(r)"
              density="compact"
              class="inbox-line__tick"
              :aria-label="t('triage.c.bulk.tick', { number: requestLabel(r.number) })"
              data-testid="inbox-tick"
              @update:model-value="v => tick(r.id, !!v)"
            />
            <button type="button" class="inbox-row" :aria-current="r.id === selectedId ? 'true' : undefined" data-testid="inbox-row" @click="select(r.id)">
              <div class="inbox-row__main">
                <div class="inbox-row__title">{{ r.title }}</div>
                <div v-if="r.crossProject" class="text-caption text-primary" data-testid="inbox-row-xp">
                  <v-icon icon="mdi-transit-connection-variant" size="13" aria-hidden="true" /> {{ t('inbox.xp.from', { name: r.crossProject.fromProject.name }) }}
                  <span v-if="r.crossProject.blocks.length" class="text-warning"> · {{ t('xp.panels.blocks', { titles: r.crossProject.blocks.map(b => b.title).join(', ') }) }}</span>
                </div>
                <div class="inbox-row__meta text-caption">
                  <span class="tabular-nums">{{ requestLabel(r.number) }}</span>
                  <span v-if="cross && r.projectName" data-testid="inbox-row-project">· {{ r.projectName }}</span>
                  <span v-else-if="!r.projectId">· {{ t('inbox.unassigned') }}</span>
                  <span>· <v-icon :icon="`mdi-${t(`inbox.sourceIcon.${r.source}`)}`" size="13" aria-hidden="true" /> {{ t(`inbox.source.${r.source}`) }}</span>
                  <span v-if="r.requesters[0]">· {{ r.requesters[0].name }}<span v-if="r.requesters.length > 1" class="tabular-nums"> +{{ r.requesters.length - 1 }}</span></span>
                  <span v-if="r.triager" data-testid="inbox-row-triager">· <v-icon icon="mdi-account-check-outline" size="13" aria-hidden="true" /> {{ r.triager.name }}</span>
                  <span v-if="r.mergedFrom.length" class="tabular-nums">· <v-icon icon="mdi-call-merge" size="13" aria-hidden="true" /> {{ r.mergedFrom.length }}</span>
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
          </div>
        </v-card>
        <TriageRequestDetail
          v-if="selected && !panelInDialog"
          ref="detail"
          :request="selected"
          :labels="data.labels"
          :templates="projectId ? templates : null"
          :items="projectId ? items : null"
          :inbox-project-id="inboxOf(selected)"
          :move-targets="moveTargets"
          @changed="changed"
          @open="openRequest"
          @open-link="openLink"
          @merge="mergeWith"
          @converted="emit('changed')"
        />
      </div>
    </template>

    <AppDialog v-if="panelInDialog" :model-value="panelOpen && !!selected" :title="selected ? requestLabel(selected.number) : ''" scrollable size="editor" data-testid="inbox-panel-dialog" @update:model-value="v => (panelOpen = v)">
      <TriageRequestDetail
        v-if="selected && data"
        ref="detail"
        :request="selected"
        :labels="data.labels"
        :templates="projectId ? templates : null"
        :items="projectId ? items : null"
        :inbox-project-id="inboxOf(selected)"
        :move-targets="moveTargets"
        flat
        dialog
        @changed="changed"
        @open="openRequest"
        @open-link="openLink"
        @merge="mergeWith"
        @converted="emit('changed')"
      />
    </AppDialog>

    <TriageMergeDialog v-model="mergeOpen" :requests="mergeSet" @merged="merged" />
    <TriageConvertManyDialog v-model="convertManyOpen" :requests="tickedRows" @done="changed" @converted="convertedMany" />

    <AppDialog :model-value="!!bulk" :title="bulk ? t('triage.c.bulk.dialogTitle', { action: t(`triage.c.bulk.kind.${bulk}`), n: tickedRows.length }) : ''" :busy="bulkBusy" data-testid="inbox-bulk-dialog" @update:model-value="v => { if (!v) bulk = null }">
      <div class="inbox-form">
        <v-alert v-if="bulkError" type="error" variant="tonal" density="compact">{{ bulkError }}</v-alert>
        <v-alert v-if="bulkFailed.length" type="warning" variant="tonal" density="compact" data-testid="inbox-bulk-failed">
          {{ t('triage.c.bulk.partly', { done: bulkDone ?? 0, failed: bulkFailed.length }) }}
          <div v-for="f in bulkFailed" :key="f.number" class="text-caption">{{ requestLabel(f.number) }}: {{ t(bulkErrorKey(f.error)) }}</div>
        </v-alert>
        <p class="text-body-2 text-medium-emphasis mb-0">{{ t('triage.c.bulk.help') }}</p>
        <template v-if="bulk === 'labels'">
          <v-autocomplete v-model="bulkForm.add" :items="labelItems" :label="t('triage.c.bulk.addLabels')" multiple chips closable-chips hide-details data-testid="inbox-bulk-add-labels" />
          <v-autocomplete v-model="bulkForm.remove" :items="labelItems" :label="t('triage.c.bulk.removeLabels')" multiple chips closable-chips hide-details />
        </template>
        <v-select v-else-if="bulk === 'category'" v-model="bulkForm.requestType" :items="typeItems" :label="t('inbox.category')" clearable hide-details />
        <div v-else-if="bulk === 'levels'" class="inbox-pair">
          <v-select v-model="bulkForm.impact" :items="levelItems" :label="t('triage.impact')" clearable hide-details data-testid="inbox-bulk-impact" />
          <v-select v-model="bulkForm.urgency" :items="levelItems" :label="t('triage.urgency')" clearable hide-details />
        </div>
        <v-select v-else-if="bulk === 'priority'" v-model="bulkForm.priority" :items="priorityItems" :label="t('workItems.priority')" hide-details />
        <template v-else-if="bulk === 'assign'">
          <v-alert v-if="!sameInbox" type="info" variant="tonal" density="compact">{{ t('triage.c.bulk.oneInbox') }}</v-alert>
          <v-select v-else v-model="bulkForm.triagerId" :items="triagers" item-title="name" item-value="id" :label="t('triage.c.triager')" clearable :hint="t('triage.c.bulk.nobodyHint')" persistent-hint />
        </template>
        <v-textarea v-else-if="bulk === 'ask'" v-model="bulkForm.text" :label="t('inbox.decide.ask.label')" rows="3" auto-grow data-testid="inbox-bulk-text" />
        <template v-else-if="bulk === 'defer' || bulk === 'park' || bulk === 'reject'">
          <v-text-field v-if="bulk === 'defer'" v-model="bulkForm.until" type="date" :min="minDefer" :max="maxDefer" :label="t('inbox.deferUntil')" />
          <v-textarea v-model="bulkForm.text" :label="t(`inbox.decide.${bulk}.label`)" rows="3" auto-grow data-testid="inbox-bulk-text" />
          <v-textarea v-model="bulkForm.note" :label="t('inbox.internalNote')" rows="2" auto-grow />
        </template>
        <v-autocomplete v-else-if="bulk === 'move'" v-model="bulkForm.projectId" :items="moveTargets" item-title="name" item-value="id" :label="t('triage.c.moveTo')" hide-details data-testid="inbox-bulk-project" />
        <p v-else-if="bulk === 'accept_suggestion'" class="text-body-2 mb-0">{{ t('triage.c.bulk.acceptHelp') }}</p>
        <p v-else-if="bulk === 'ready'" class="text-body-2 mb-0">{{ t('triage.c.bulk.readyHelp') }}</p>
      </div>
      <template #actions>
        <v-btn variant="text" :disabled="bulkBusy" @click="bulk = null">{{ bulkFailed.length ? t('common.close') : t('common.cancel') }}</v-btn>
        <v-btn :color="bulk === 'reject' ? 'error' : 'primary'" variant="flat" :loading="bulkBusy" :disabled="!bulkReady || !tickedRows.length" data-testid="inbox-bulk-submit" @click="submitBulk">{{ t('triage.c.bulk.apply', { n: tickedRows.length }) }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog v-model="viewOpen" :title="t('triage.c.views.save')" :busy="viewBusy" data-testid="inbox-view-dialog">
      <div class="inbox-form">
        <v-alert v-if="viewError" type="error" variant="tonal" density="compact">{{ viewError }}</v-alert>
        <v-text-field v-model="viewName" :label="t('triage.c.views.name')" maxlength="60" autofocus hide-details="auto" data-testid="inbox-view-name" />
        <v-checkbox v-if="projectId && data?.canDecide" v-model="viewShared" color="primary" density="compact" hide-details :label="t('triage.c.views.share')" data-testid="inbox-view-shared" />
        <p class="text-caption text-medium-emphasis mb-0">{{ t('triage.c.views.saveHelp') }}</p>
      </div>
      <template #actions>
        <v-btn variant="text" :disabled="viewBusy" @click="viewOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="viewBusy" :disabled="!viewName.trim()" data-testid="inbox-view-submit" @click="saveView">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>
  </div>
</template>

<style scoped>
.inbox-kpis { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 8px; }
.inbox-kpi { background: rgb(var(--v-theme-surface)); border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; padding: 8px 12px; }
.inbox-kpi__v { font-size: 1.25rem; font-weight: 600; line-height: 1.3; }
.inbox-kpi__l { font-size: .75rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.inbox-kpi--warn .inbox-kpi__v { color: rgb(var(--v-theme-warning)); }
.inbox-kpi--ok .inbox-kpi__v { color: rgb(var(--v-theme-success)); }
.inbox-filters { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
.inbox-filters__search { flex: 1 1 220px; max-width: 320px; min-width: 180px; }
.inbox-filter-card { display: flex; flex-direction: column; gap: 12px; width: 400px; max-width: 100%; }
.inbox-bulk { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 8px 12px; border-radius: 8px; background: rgb(var(--v-theme-primary-soft)); border: 1px solid rgb(var(--v-theme-primary)); position: sticky; top: 64px; z-index: 2; }
.inbox-split { display: grid; grid-template-columns: minmax(0, 1fr) 420px; gap: 12px; align-items: start; }
.inbox-split--stacked { grid-template-columns: minmax(0, 1fr); }
.inbox-list { overflow: hidden; }
.inbox-list__head { display: flex; align-items: center; gap: 4px; padding: 2px 8px; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.inbox-line { display: flex; align-items: center; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.inbox-line:last-child { border-bottom: 0; }
.inbox-line:hover { background: rgb(var(--v-theme-background)); }
.inbox-line--on { background: rgb(var(--v-theme-primary-soft)); box-shadow: inset 3px 0 0 rgb(var(--v-theme-primary)); }
.inbox-line--ticked { background: rgb(var(--v-theme-primary-soft)); }
.inbox-line__tick { flex: none; margin-left: 8px; }
.inbox-row { display: flex; align-items: center; gap: 12px; flex: 1 1 auto; min-width: 0; padding: 10px 16px 10px 8px; text-align: left; background: none; border: 0; color: inherit; font: inherit; cursor: pointer; }
.inbox-list:not(:has(.inbox-list__head)) .inbox-row { padding-left: 16px; }
.inbox-row__main { flex: 1 1 auto; min-width: 0; }
.inbox-row__title { font-weight: 500; overflow-wrap: anywhere; }
.inbox-row__meta { display: flex; flex-wrap: wrap; gap: 0 4px; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.inbox-row__side { display: flex; flex-direction: column; align-items: flex-end; gap: 2px; flex: none; }
.inbox-row__labels { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin-top: 2px; }
.inbox-form { display: flex; flex-direction: column; gap: 12px; }
.inbox-pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
@media (max-width: 599px) {
  .inbox-kpis { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .inbox-pair { grid-template-columns: minmax(0, 1fr); }
  .inbox-filters__search { max-width: none; flex-basis: 100%; }
}
</style>
