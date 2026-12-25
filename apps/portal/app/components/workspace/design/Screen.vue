<script setup lang="ts">
import { computed, inject, ref, useI18n, watch } from '#imports'
import {
  type WaitingDraft,
  API_CHANGES,
  apiBadge,
  apiFilterKind,
  apiSnippet,
  apiTypeIndex,
  componentMermaid,
  isApiType,
  designCompleteness,
  DESIGN_EDIT_KINDS,
  kindOfId,
  sequenceMermaid,
  shown,
  traceability,
  type ChatStep,
  type WorkspaceDocument,
  type WorkspaceModel,
  type WorkspaceView,
  type WorkspaceTeamPart,
  type WsChange,
  type WsDiffEntry,
  type WsKind,
  type WsOp,
} from '@yoda/shared'
import { useDisplay } from 'vuetify'
import { useChatLayout } from '~/composables/useChatLayout'
import { changeClass } from '~/utils/workspace'
import { mentionable, WORKSPACE_TEAM } from '~/utils/workspaceTeam'

/**
 * The SA's design workspace (1.92.0, docs/design/requirements-workspace.md §13 phase 3): the chat on the left, the
 * design on the right (components, sequences, data, API, decisions, impact), the agreed requirement it is based on
 * (read-only, with a send-back to the BA), DEV review pins, versions and the design document. Every value comes in as
 * props, every action goes out as an event (the page talks to core).
 */
const props = defineProps<{
  /** 1.98.0: with the team part when the page reads core (the mockup's samples have none). */
  view: WorkspaceView & Partial<WorkspaceTeamPart>
  viewing: number
  model: WorkspaceModel
  diff: WsDiffEntry[] | null
  chat: { busy: boolean; working: ChatStep[]; error: string; stopping?: boolean; undoing?: boolean }
  /** 1.117.7: a taken-back prompt for the chat composer. */
  restored?: { text: string; nonce: number } | null
  saving: boolean
  editError: string
  doc: { open: boolean; loading: boolean; value: WorkspaceDocument | null; busy: boolean; error: string; waiting?: WaitingDraft | null }
  /** The pin or send-back dialog's state (the page sends it). */
  note: { busy: boolean; error: string }
  initialTab?: DesignTab
  initialPane?: 'chat' | 'visual'
}>()
const emit = defineEmits<{
  send: [text: string, mentions: string[]]
  /** 1.117.7: stop the running turn / take back the latest prompt. */
  stop: []
  undo: []
  view: [n: number]
  restore: [n: number]
  agree: [n: number]
  edit: [ops: WsOp[], done: (ok: boolean) => void]
  document: []
  /** 1.121.0: slides of the version looked at. */
  present: []
  closeDocument: []
  handoff: [dropDraft?: string[], outdated?: string]
  /** 1.125.1: bring what is newer into the out-of-date document. */
  updateDocument: [state: string]
  download: [markdown: string]
  pin: [elementId: string, text: string, done: (ok: boolean) => void]
  resolve: [pinId: string]
  sendBack: [elementId: string, reason: string, done: (ok: boolean) => void]
  rebase: []
}>()
type DesignTab = 'overview' | 'sequences' | 'data' | 'api' | 'decisions' | 'impact' | 'requirement' | 'history'
const { t } = useI18n()
const { width } = useDisplay()
const phone = computed(() => width.value < 1024)
const tab = ref<DesignTab>(props.initialTab ?? 'overview')
const pane = ref<'chat' | 'visual'>(props.initialPane ?? 'visual')

const atHead = computed(() => props.viewing === props.view.headN)
/** Shown while the newest version is the agreed one: otherwise the draft chip or the newer requirements and the agree button say it. */
const documentBehind = computed(() => (atHead.value && !props.view.readOnly && props.view.agreedN === props.view.headN && !props.view.design?.newerAgreedN ? props.view.behind : null))
const behindWhat = computed(() => {
  const ids = (documentBehind.value?.changes ?? []).map((c) => c.id)
  return ids.length > 4 ? `${ids.slice(0, 4).join(', ')} +${(documentBehind.value?.total ?? ids.length) - 4}` : ids.join(', ')
})
const noChat = computed(() => !props.view.ai.available && ['no_ai', 'sensitive', 'restricted'].includes(props.view.ai.reason ?? '') && !props.view.messages.length)
const { canLayout, layout, setLayout, showChat } = useChatLayout(phone, noChat)
/** Hidden, the chat stays mounted: its draft, queued prompts and running turn go on. */
const chatShown = computed(() => (phone.value ? pane.value === 'chat' : layout.value !== 'hidden'))
const canEdit = computed(() => props.view.canEdit && atHead.value)
const changes = computed<Map<string, WsChange> | null>(() => (props.diff ? new Map(props.diff.map((d) => [d.id, d.change])) : null))
const mark = (id: string) => changeClass(changes.value, id)
const viewingAgreed = computed(() => !!props.view.versions.find((v) => v.n === props.viewing)?.agreedAt)
const info = computed(() => props.view.design)
const canPin = computed(() => !!info.value?.canPin && atHead.value)
const openPins = computed(() => props.view.pins.filter((p) => p.kind === 'review' && !p.resolvedAt))
const pinsOf = (id: string) => openPins.value.filter((p) => p.elementId === id).length
const m = computed(() => props.model)
const nameOf = (id: string | null) => {
  if (!id) return ''
  const c = m.value.components.find((x) => x.id === id) ?? m.value.actors.find((x) => x.id === id)
  return c ? `${id} ${shown(c.title)}` : id
}

// The editor: design kinds may be changed, the requirement is read-only here (send it back instead).
const editing = ref(false)
const target = ref<{ kind: WsKind; id: string | null } | null>(null)
const targetEditable = computed(() => canEdit.value && !!target.value && DESIGN_EDIT_KINDS.includes(target.value.kind))
function open(id: string) {
  const kind = kindOfId(id)
  if (!kind) return
  target.value = { kind, id }
  editing.value = true
}
function add(kind: WsKind) {
  target.value = { kind, id: null }
  newApiStyle.value = null
  editing.value = true
}
function save(ops: WsOp[]) {
  if (!ops.length) return void (editing.value = false)
  emit('edit', ops, (ok) => {
    if (ok) editing.value = false
  })
}

// 1.98.0, teammates: tell the team where the viewer is (the tab, the element open in the editor); who may agree.
const teamCtx = inject(WORKSPACE_TEAM, null)
const canAgree = computed(() => props.view.canAgree ?? props.view.canEdit)
const people = computed(() => mentionable(teamCtx?.part.value, teamCtx?.meId.value ?? null))
const meId = computed(() => teamCtx?.meId.value ?? null)
const canStop = computed(() => props.chat.busy || !!props.view.turn?.canStop)
const canUndo = computed(() => {
  if (!props.view.canEdit || !meId.value) return false
  const last = [...props.view.messages].reverse().find((m) => m.authorKind === 'person')
  return !!last && last.authorId === meId.value
})
const editedSince = computed(() => {
  const e = props.view.editedSinceAgreed
  if (!e) return ''
  return [...e.names, ...(e.ai ? [t('workspace.team.ai')] : [])].join(', ')
})
watch(
  [tab, pane, editing, target],
  () =>
    teamCtx?.report({
      tab: phone.value && pane.value === 'chat' ? 'chat' : tab.value,
      elementId: editing.value && target.value?.id && /^[A-Z]{1,4}-\d{1,5}$/.test(target.value.id) ? target.value.id : null,
      editing: editing.value && !!target.value?.id,
    }),
  { immediate: true },
)
defineExpose({ open, pinFor: (id: string) => pinFor(id), sendBackFor: (id: string) => sendBackFor(id) })

// The pin and send-back dialog.
const noteOpen = ref(false)
const noteFor = ref<{ mode: 'pin' | 'sendback'; id: string; title: string }>({ mode: 'pin', id: '', title: '' })
function titleOf(id: string): string {
  for (const list of Object.values(m.value)) {
    if (!Array.isArray(list)) continue
    const el = (list as { id?: string; title?: { team: string; en: string | null } }[]).find((x) => x?.id === id)
    if (el?.title) return shown(el.title)
  }
  return ''
}
function pinFor(id: string) {
  noteFor.value = { mode: 'pin', id, title: titleOf(id) }
  noteOpen.value = true
}
function sendBackFor(id: string) {
  noteFor.value = { mode: 'sendback', id, title: titleOf(id) }
  noteOpen.value = true
}
function submitNote(text: string) {
  const done = (ok: boolean) => {
    if (ok) noteOpen.value = false
  }
  if (noteFor.value.mode === 'pin') emit('pin', noteFor.value.id, text, done)
  else emit('sendBack', noteFor.value.id, text, done)
}

// The pictures and the lists.
const componentCode = computed(() => componentMermaid(m.value, changes.value ?? undefined))
const seqPick = ref('')
watch(
  () => m.value.sequences.map((s) => s.id),
  (list) => {
    if (!list.includes(seqPick.value)) seqPick.value = list[0] ?? ''
  },
  { immediate: true },
)
const sequence = computed(() => m.value.sequences.find((s) => s.id === seqPick.value) ?? null)
const sequenceCode = computed(() => (sequence.value ? sequenceMermaid(m.value, sequence.value.id, changes.value ?? undefined) : ''))
const trace = computed(() => traceability(m.value))
const bars = computed(() => designCompleteness(m.value).map((b) => ({ ...b, pct: b.total ? Math.round((b.done / b.total) * 100) : 0 })))
const barColor = (pct: number) => (pct >= 80 ? 'success-dot' : pct >= 50 ? 'primary' : 'warning-dot')
const storiesLine = (ids: string[]) => (ids.length ? t('workspace.design.serves', { ids: ids.join(', ') }) : t('workspace.design.servesNone'))
const reqLists = computed(() =>
  (
    [
      ['story', m.value.stories],
      ['rule', m.value.rules],
      ['nfr', m.value.nfrs],
      ['flow', m.value.flows],
      ['useCase', m.value.useCases],
    ] as const
  ).filter(([, list]) => list.length),
)
const openQuestions = computed(() => m.value.questions.filter((q) => !q.answer || !shown(q.answer).trim()))

// The API tab (1.100.0): filters, groups by style (the project's main style first), type links, copy.
const apiKindFilter = ref<string | null>(null)
const apiChangeFilter = ref<(typeof API_CHANGES)[number] | null>(null)
const apiCodeOpen = ref(false)
const apiFlash = ref<string | null>(null)
const apiTypes = computed(() => apiTypeIndex(m.value.apis))
const apiKindsPresent = computed(() => {
  const counts = new Map<string, { key: string; label: string; n: number }>()
  for (const a of m.value.apis) {
    const key = apiFilterKind(a)
    const x = counts.get(key) ?? { key, label: apiBadge(a), n: 0 }
    x.n++
    counts.set(key, x)
  }
  return [...counts.values()]
})
const apiShown = computed(() => m.value.apis.filter((a) => (!apiKindFilter.value || apiFilterKind(a) === apiKindFilter.value) && (!apiChangeFilter.value || a.change === apiChangeFilter.value)))
const apiStyleCounts = computed(() => {
  const n = new Map<string, number>()
  for (const a of m.value.apis) n.set(a.style, (n.get(a.style) ?? 0) + 1)
  return [...n.entries()].sort((a, b) => b[1] - a[1]).map(([style, k]) => ({ style, n: k }))
})
const apiGroups = computed(() =>
  apiStyleCounts.value
    .map(({ style }) => ({ style, list: apiShown.value.filter((a) => a.style === style).sort((x, y) => Number(isApiType(x)) - Number(isApiType(y))) }))
    .filter((g) => g.list.length),
)
function gotoApi(id: string) {
  if (!apiShown.value.some((a) => a.id === id)) {
    apiKindFilter.value = null
    apiChangeFilter.value = null
  }
  apiFlash.value = id
  setTimeout(() => {
    document.getElementById(`wd-api-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }, 50)
  setTimeout(() => {
    if (apiFlash.value === id) apiFlash.value = null
  }, 1800)
}
const copiedAll = ref(false)
async function copyAll() {
  const text = apiShown.value.map((a) => `# ${a.id}\n${apiSnippet(a).text}`).join('\n\n')
  try {
    await navigator.clipboard.writeText(text)
    copiedAll.value = true
    setTimeout(() => (copiedAll.value = false), 2000)
  } catch {
    apiCodeOpen.value = true
  }
}
/** A new API starts in the style the design uses most (the project's, read from the code by the AI's draft). */
function addApi() {
  target.value = { kind: 'api', id: null }
  newApiStyle.value = apiStyleCounts.value[0]?.style ?? null
  editing.value = true
}
const newApiStyle = ref<string | null>(null)

const tabs = computed(() => [
  { key: 'overview', icon: 'mdi-view-dashboard-outline', label: t('workspace.design.tab.overview'), n: openPins.value.length || null },
  { key: 'sequences', icon: 'mdi-swap-horizontal', label: t('workspace.design.tab.sequences'), n: m.value.sequences.length },
  { key: 'data', icon: 'mdi-database-outline', label: t('workspace.design.tab.data'), n: m.value.tables.length },
  { key: 'api', icon: 'mdi-api', label: t('workspace.design.tab.api'), n: m.value.apis.length },
  { key: 'decisions', icon: 'mdi-scale-balance', label: t('workspace.design.tab.decisions'), n: m.value.decisions.length + m.value.risks.length },
  { key: 'impact', icon: 'mdi-file-tree-outline', label: t('workspace.design.tab.impact'), n: m.value.impacts.length },
  { key: 'requirement', icon: 'mdi-clipboard-text-outline', label: t('workspace.design.tab.requirement'), n: m.value.stories.length },
  { key: 'history', icon: 'mdi-history', label: t('workspace.tab.history'), n: props.view.versions.length },
] as const)
function pickVersion(n: number) {
  emit('view', n)
  if (phone.value) pane.value = 'visual'
}
</script>

<template>
  <div class="ws" :class="{ 'ws--phone': phone }" data-testid="design-workspace">
    <header class="ws-top">
      <div class="ws-top__title">
        <h1 class="text-h6">{{ t('workspace.design.title', { title: view.workItemTitle }) }}</h1>
        <div class="ws-top__chips">
          <v-chip size="small" color="primary" variant="tonal" prepend-icon="mdi-source-branch" data-testid="ws-version-chip">
            {{ atHead ? t('workspace.versionDraft', { n: view.headN }) : t('workspace.versionViewing', { n: viewing }) }}
          </v-chip>
          <v-chip v-if="view.agreedN" size="small" color="success" variant="tonal" prepend-icon="mdi-check-decagram" data-testid="ws-agreed-chip">{{ t('workspace.agreedLatest', { n: view.agreedN }) }}</v-chip>
          <v-chip
            v-if="m.basedOn"
            size="small"
            variant="tonal"
            prepend-icon="mdi-clipboard-check-outline"
            :to="info?.requirementsId ? `/workspaces/${info.requirementsId}` : undefined"
            data-testid="wd-based-on"
            >{{ t('workspace.design.basedOn', { n: m.basedOn.n }) }}</v-chip
          >
          <v-chip v-if="!view.ai.available && view.ai.reason === 'no_ai'" size="small" variant="tonal" prepend-icon="mdi-robot-off-outline">{{ t('workspace.noAiChip') }}</v-chip>
        </div>
      </div>
      <div class="ws-top__actions">
        <WorkspaceChatLayoutControl v-if="canLayout" :layout="layout" :busy="chat.busy || !!view.turn" :error="!!chat.error" @pick="setLayout" @show="showChat" />
        <v-btn variant="text" prepend-icon="mdi-presentation" data-testid="ws-present" @click="emit('present')">{{ t('presentation.open') }}</v-btn>
        <span v-if="canAgree && atHead && !viewingAgreed && editedSince" class="text-caption text-medium-emphasis ws-edited-since" data-testid="ws-edited-since">{{ t('workspace.team.editedSince', { names: editedSince }) }}</span>
        <v-btn v-if="canAgree && atHead && !viewingAgreed" variant="outlined" prepend-icon="mdi-check-decagram" :loading="saving" data-testid="ws-agree" @click="emit('agree', view.headN)">{{ t('workspace.design.agree') }}</v-btn>
        <v-btn color="primary" variant="flat" prepend-icon="mdi-file-document-outline" data-testid="ws-make-doc" @click="emit('document')">{{ t('workspace.design.makeDoc') }}</v-btn>
      </div>
    </header>

    <WorkspaceReadOnlyNote :can-edit="view.canEdit" :read-only="view.readOnly" />
    <!-- 1.125.1: a mock drawn again makes no version, so nothing else here says the agreed document is behind. -->
    <v-alert v-if="documentBehind" type="warning" variant="tonal" density="compact" icon="mdi-file-clock-outline" data-testid="ws-behind-note">
      <div class="d-flex align-center ga-2 flex-wrap">
        <span class="ws-behind-text">{{ t('workspace.behind.note', { n: view.agreedN, what: behindWhat }) }}</span>
        <v-btn size="small" variant="flat" color="primary" class="ml-auto" data-testid="ws-behind-open" @click="emit('document')">{{ t('workspace.behind.open') }}</v-btn>
      </div>
    </v-alert>
    <v-alert v-if="info?.newerAgreedN" type="info" variant="tonal" density="compact" icon="mdi-update" data-testid="wd-newer">
      <div class="d-flex align-center ga-2 flex-wrap">
        <span>{{ t('workspace.design.newer', { n: info.newerAgreedN, was: m.basedOn?.n ?? 0 }) }}</span>
        <v-btn v-if="canAgree" size="small" variant="flat" color="primary" class="ml-auto" :loading="saving" data-testid="wd-rebase" @click="emit('rebase')">{{ t('workspace.design.rebase') }}</v-btn>
      </div>
    </v-alert>
    <v-alert v-if="noChat" type="info" variant="tonal" density="compact" icon="mdi-robot-off-outline" data-testid="ws-no-ai">{{ t(view.ai.reason === 'no_ai' ? 'workspace.design.closedNoAi' : 'workspace.chat.closed.restricted') }}</v-alert>

    <v-tabs v-if="phone && !noChat" v-model="pane" grow density="compact" class="ws-panes" data-testid="ws-panes">
      <v-tab value="chat" prepend-icon="mdi-creation-outline">{{ t('workspace.pane.chat') }}</v-tab>
      <v-tab value="visual" prepend-icon="mdi-sitemap-outline">{{ t('workspace.design.pane') }}</v-tab>
    </v-tabs>

    <div class="ws-body" :class="[`ws-body--chat-${layout}`, { 'ws-body--solo': noChat }]">
      <WorkspaceChat
        v-if="!noChat"
        v-show="chatShown"
        :shown="chatShown"
        class="ws-body__chat"
        :messages="view.messages"
        :ai="{ ...view.ai, busy: chat.busy || view.ai.busy }"
        :busy="chat.busy || !!view.turn"
        :working="chat.working"
        :people="people"
        :error="chat.error"
        :can-stop="canStop"
        :can-undo="canUndo"
        :stopping="chat.stopping ?? false"
        :undoing="chat.undoing ?? false"
        :restored="restored ?? null"
        design
        @send="(s: string, m: string[]) => emit('send', s, m)"
        @stop="emit('stop')"
        @undo="emit('undo')"
        @version="pickVersion"
      />
      <div v-show="noChat || !phone || pane === 'visual'" class="ws-body__main">
        <v-tabs v-model="tab" density="compact" show-arrows class="ws-tabs" data-testid="ws-tabs">
          <v-tab v-for="x in tabs" :key="x.key" :value="x.key" :prepend-icon="x.icon">
            {{ x.label }}<span v-if="x.n" class="ws-tabs__n">{{ x.n }}</span>
          </v-tab>
        </v-tabs>
        <v-alert v-if="!atHead" type="info" variant="tonal" density="compact" class="mb-3" data-testid="ws-old-version">
          <div class="d-flex align-center ga-2 flex-wrap">
            <span>{{ t('workspace.oldVersion', { n: viewing, head: view.headN }) }}</span>
            <v-btn size="small" variant="text" color="primary" class="ml-auto" @click="emit('view', view.headN)">{{ t('workspace.backToLatest') }}</v-btn>
          </div>
        </v-alert>

        <!-- Overview: the component picture, what carries each story, the DEV pins. -->
        <div v-if="tab === 'overview'" class="wd-grid">
          <section class="ws-card wd-wide" data-testid="wd-components">
            <header class="ws-card__head">
              <v-icon icon="mdi-sitemap-outline" size="18" aria-hidden="true" /><h2 class="text-subtitle-2">{{ t('workspace.design.components') }}</h2>
              <div class="ws-legend text-caption">
                <span><i class="ws-dot ws-dot--new" />{{ t('workspace.legend.new') }}</span>
                <span><i class="ws-dot ws-dot--changed" />{{ t('workspace.legend.changed') }}</span>
              </div>
              <v-btn v-if="canEdit" size="small" variant="text" color="primary" prepend-icon="mdi-plus" data-testid="wd-add-component" @click="add('component')">{{ t('workspace.tree.add') }}</v-btn>
            </header>
            <div class="ws-card__body">
              <p v-if="!m.components.length" class="text-body-2 text-medium-emphasis mb-0">{{ t('workspace.design.empty.components') }}</p>
              <template v-else>
                <WorkspaceMermaid :code="componentCode" :label="t('workspace.design.components')" />
                <div class="wd-list mt-3">
                  <WorkspaceDesignElement
                    v-for="c in m.components"
                    :key="c.id"
                    :id="c.id"
                    :title="shown(c.title)"
                    :sub="[t(`workspace.design.componentType.${c.type}`), c.tech].filter(Boolean).join(' · ')"
                    :mark="mark(c.id)"
                    :pins="pinsOf(c.id)"
                    :can-pin="canPin"
                    @open="open(c.id)"
                    @pin="pinFor(c.id)"
                  />
                </div>
              </template>
            </div>
          </section>
          <section class="ws-card" data-testid="wd-completeness">
            <header class="ws-card__head"><v-icon icon="mdi-chart-box-outline" size="18" aria-hidden="true" /><h2 class="text-subtitle-2">{{ t('workspace.completeness.title') }}</h2></header>
            <div class="ws-card__body wd-bars">
              <template v-for="b in bars" :key="b.key">
                <span class="text-body-2">{{ t(`workspace.design.completeness.${b.key}`) }}</span>
                <v-progress-linear :model-value="b.pct" :color="barColor(b.pct)" bg-color="surface-light" height="8" rounded :aria-label="t(`workspace.design.completeness.${b.key}`)" />
                <span class="text-body-2 wd-n">{{ b.done }}/{{ b.total }}</span>
              </template>
            </div>
          </section>
          <section class="ws-card" data-testid="wd-pins">
            <header class="ws-card__head"><v-icon icon="mdi-pin-outline" size="18" aria-hidden="true" /><h2 class="text-subtitle-2">{{ t('workspace.design.pin.list', { n: openPins.length }) }}</h2></header>
            <div class="ws-card__body">
              <p v-if="!openPins.length" class="text-body-2 text-medium-emphasis mb-0">{{ t('workspace.design.pin.none') }}</p>
              <div v-for="p in openPins" :key="p.id" class="wd-pin" :data-testid="`wd-pin-row-${p.elementId}`">
                <button type="button" class="wd-pin__el" @click="open(p.elementId)">{{ p.elementId }}</button>
                <div class="wd-pin__text">
                  <div class="text-body-2">{{ p.text }}</div>
                  <div class="text-caption text-medium-emphasis">{{ p.authorName ?? t('workspace.history.system') }} · {{ t('workspace.version', { n: p.versionN ?? '?' }) }}</div>
                </div>
                <v-btn v-if="view.canEdit || canPin" size="small" variant="text" prepend-icon="mdi-check" :disabled="saving" :data-testid="`wd-resolve-${p.elementId}`" @click="emit('resolve', p.id)">{{ t('workspace.design.pin.resolve') }}</v-btn>
              </div>
            </div>
          </section>
          <section class="ws-card wd-wide" data-testid="wd-trace">
            <header class="ws-card__head"><v-icon icon="mdi-link-variant" size="18" aria-hidden="true" /><h2 class="text-subtitle-2">{{ t('workspace.design.trace.title') }}</h2></header>
            <div class="ws-card__body wd-scroll">
              <p v-if="!trace.length" class="text-body-2 text-medium-emphasis mb-0">{{ t('workspace.map.noStories') }}</p>
              <table v-else class="wd-table">
                <thead>
                  <tr>
                    <th>{{ t('workspace.kind.story') }}</th>
                    <th>{{ t('workspace.design.tab.api') }}</th>
                    <th>{{ t('workspace.design.tab.data') }}</th>
                    <th>{{ t('workspace.design.tab.sequences') }}</th>
                    <th>{{ t('workspace.design.trace.screens') }}</th>
                    <th class="wd-c">{{ t('workspace.design.trace.carried') }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="r in trace" :key="r.story" :class="{ 'wd-gap': !r.carried }">
                    <td><span class="wd-mono">{{ r.story }}</span> {{ r.title }}</td>
                    <td class="wd-mono">{{ r.apis.join(', ') || '—' }}</td>
                    <td class="wd-mono">{{ r.tables.join(', ') || '—' }}</td>
                    <td class="wd-mono">{{ r.sequences.join(', ') || '—' }}</td>
                    <td class="wd-mono">{{ r.screens.join(', ') || '—' }}</td>
                    <td class="wd-c">
                      <v-icon :icon="r.carried ? 'mdi-check-circle' : 'mdi-alert-circle-outline'" :color="r.carried ? 'success' : 'warning-dot'" size="18" :aria-label="t(r.carried ? 'workspace.design.trace.yes' : 'workspace.design.trace.no')" />
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>
        </div>

        <!-- Sequences: one picture at a time, the list under it. -->
        <section v-else-if="tab === 'sequences'" class="ws-card" data-testid="wd-sequences">
          <header class="ws-card__head">
            <v-icon icon="mdi-swap-horizontal" size="18" aria-hidden="true" /><h2 class="text-subtitle-2">{{ t('workspace.design.tab.sequences') }}</h2>
            <div class="ws-legend text-caption">
              <span><i class="ws-dot ws-dot--new" />{{ t('workspace.legend.new') }}</span>
              <span><i class="ws-dot ws-dot--changed" />{{ t('workspace.legend.changed') }}</span>
            </div>
            <v-btn v-if="canEdit" size="small" variant="text" color="primary" prepend-icon="mdi-plus" @click="add('sequence')">{{ t('workspace.tree.add') }}</v-btn>
          </header>
          <div class="ws-card__body">
            <p v-if="!m.sequences.length" class="text-body-2 text-medium-emphasis mb-0">{{ t('workspace.design.empty.sequences') }}</p>
            <template v-else>
              <div class="wd-bar">
                <v-select v-model="seqPick" :items="m.sequences.map((s) => ({ value: s.id, title: `${s.id} ${shown(s.title)}` }))" hide-details :label="t('workspace.diagram.pick')" class="wd-pick" data-testid="wd-seq-pick" />
                <v-btn v-if="sequence" variant="text" prepend-icon="mdi-pencil-outline" @click="open(sequence.id)">{{ canEdit ? t('workspace.design.editSeq') : t('workspace.diagram.viewFlow') }}</v-btn>
                <v-btn v-if="sequence && canPin" variant="text" prepend-icon="mdi-pin-outline" @click="pinFor(sequence.id)">{{ t('workspace.design.pin.short') }}</v-btn>
              </div>
              <p v-if="sequence && shown(sequence.detail)" class="text-body-2 text-medium-emphasis">{{ shown(sequence.detail) }}</p>
              <p v-if="sequence" class="text-caption text-medium-emphasis">{{ storiesLine(sequence.stories) }}</p>
              <p v-if="sequence && !sequence.messages.length" class="text-body-2 text-medium-emphasis">{{ t('workspace.design.empty.messages') }}</p>
              <WorkspaceMermaid v-else-if="sequenceCode" :code="sequenceCode" :label="t('workspace.design.seqLabel', { title: sequence ? shown(sequence.title) : '' })" />
            </template>
          </div>
        </section>

        <!-- Data: the tables, their columns marked against what is there. -->
        <section v-else-if="tab === 'data'" class="ws-card" data-testid="wd-tables">
          <header class="ws-card__head">
            <v-icon icon="mdi-database-outline" size="18" aria-hidden="true" /><h2 class="text-subtitle-2">{{ t('workspace.design.tab.data') }}</h2>
            <v-spacer />
            <v-btn v-if="canEdit" size="small" variant="text" color="primary" prepend-icon="mdi-plus" @click="add('table')">{{ t('workspace.tree.add') }}</v-btn>
          </header>
          <div class="ws-card__body">
            <p v-if="!m.tables.length" class="text-body-2 text-medium-emphasis mb-0">{{ t('workspace.design.empty.tables') }}</p>
            <div v-for="tb in m.tables" :key="tb.id" class="wd-tb">
              <WorkspaceDesignElement
                :id="tb.id"
                :title="shown(tb.title)"
                :sub="`${tb.existing ? t('workspace.design.existing') : t('workspace.design.newTable')} · ${storiesLine(tb.stories)}`"
                :mark="mark(tb.id)"
                :pins="pinsOf(tb.id)"
                :can-pin="canPin"
                mono
                @open="open(tb.id)"
                @pin="pinFor(tb.id)"
              />
              <div v-if="tb.columns.length" class="wd-scroll">
                <table class="wd-table wd-table--cols">
                  <tbody>
                    <tr v-for="c in tb.columns" :key="c.name" :class="`wd-col--${c.mark}`">
                      <td class="wd-mono">{{ c.name }}</td>
                      <td class="wd-mono">{{ c.type }}</td>
                      <td class="wd-mono">{{ c.key ?? '' }}{{ c.nullable ? '' : ' not null' }}</td>
                      <td><span class="wd-mark">{{ t(`workspace.design.mark.${c.mark}`) }}</span></td>
                      <td class="text-medium-emphasis">{{ shown(c.note) }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </section>

        <!-- API (1.100.0): one card per operation or type, grouped by style, filtered by kind and by new, changed or reused. -->
        <section v-else-if="tab === 'api'" class="ws-card" data-testid="wd-apis">
          <header class="ws-card__head">
            <v-icon icon="mdi-api" size="18" aria-hidden="true" /><h2 class="text-subtitle-2">{{ t('workspace.design.tab.api') }}</h2>
            <span v-for="g in apiStyleCounts" :key="g.style" class="wd-style-chip text-caption" :data-testid="`wd-api-style-${g.style}`">{{ t(`workspace.design.api.style.${g.style}`) }} {{ g.n }}</span>
            <v-spacer />
            <v-btn v-if="apiShown.length" size="small" variant="text" prepend-icon="mdi-content-copy" data-testid="wd-api-copy-all" @click="copyAll">{{ copiedAll ? t('workspace.design.api.copied') : t('workspace.design.api.copyAll') }}</v-btn>
            <v-btn v-if="canEdit" size="small" variant="text" color="primary" prepend-icon="mdi-plus" data-testid="wd-add-api" @click="addApi">{{ t('workspace.tree.add') }}</v-btn>
          </header>
          <div class="ws-card__body">
            <p v-if="!m.apis.length" class="text-body-2 text-medium-emphasis mb-0">{{ t('workspace.design.empty.apis') }}</p>
            <template v-else>
              <div class="wd-api-filters" data-testid="wd-api-filters">
                <div class="wd-api-filters__group" role="group" :aria-label="t('workspace.design.api.filterKind')">
                  <button type="button" class="wd-filter" :class="{ 'wd-filter--on': !apiKindFilter }" :aria-pressed="!apiKindFilter" @click="apiKindFilter = null">{{ t('workspace.design.api.all') }}</button>
                  <button v-for="k in apiKindsPresent" :key="k.key" type="button" class="wd-filter wd-filter--mono" :class="{ 'wd-filter--on': apiKindFilter === k.key }" :aria-pressed="apiKindFilter === k.key" :data-testid="`wd-api-filter-${k.key}`" @click="apiKindFilter = apiKindFilter === k.key ? null : k.key">{{ k.label }} <span class="wd-filter__n">{{ k.n }}</span></button>
                </div>
                <div class="wd-api-filters__group" role="group" :aria-label="t('workspace.design.api.filterChange')">
                  <button v-for="c in API_CHANGES" :key="c" type="button" class="wd-filter" :class="[`wd-filter--${c}`, { 'wd-filter--on': apiChangeFilter === c }]" :aria-pressed="apiChangeFilter === c" :data-testid="`wd-api-filter-${c}`" @click="apiChangeFilter = apiChangeFilter === c ? null : c">{{ t(`workspace.design.apiChange.${c}`) }} <span class="wd-filter__n">{{ m.apis.filter((a) => a.change === c).length }}</span></button>
                </div>
                <v-switch v-model="apiCodeOpen" :label="t('workspace.design.api.showCode')" color="primary" density="compact" hide-details inset class="wd-api-filters__code" data-testid="wd-api-show-code" />
              </div>
              <p v-if="!apiShown.length" class="text-body-2 text-medium-emphasis my-3">{{ t('workspace.design.api.noneShown') }}</p>
              <div v-for="g in apiGroups" :key="g.style" class="wd-api-group" :data-testid="`wd-api-group-${g.style}`">
                <h3 class="wd-api-group__title text-overline">{{ t(`workspace.design.api.style.${g.style}`) }}</h3>
                <WorkspaceDesignApiCard
                  v-for="a in g.list"
                  :key="a.id"
                  :api="a"
                  :types="apiTypes"
                  :name-of="nameOf"
                  :mark="mark(a.id)"
                  :pins="pinsOf(a.id)"
                  :can-pin="canPin"
                  :code-open="apiCodeOpen"
                  :flash="apiFlash === a.id"
                  @open="open(a.id)"
                  @pin="pinFor(a.id)"
                  @goto="gotoApi"
                />
              </div>
            </template>
          </div>
        </section>

        <!-- Decisions and risks -->
        <div v-else-if="tab === 'decisions'" class="wd-grid">
          <section class="ws-card" data-testid="wd-decisions">
            <header class="ws-card__head">
              <v-icon icon="mdi-scale-balance" size="18" aria-hidden="true" /><h2 class="text-subtitle-2">{{ t('workspace.design.decisions') }}</h2>
              <v-spacer />
              <v-btn v-if="canEdit" size="small" variant="text" color="primary" prepend-icon="mdi-plus" @click="add('decision')">{{ t('workspace.tree.add') }}</v-btn>
            </header>
            <div class="ws-card__body">
              <p v-if="!m.decisions.length" class="text-body-2 text-medium-emphasis mb-0">{{ t('workspace.design.empty.decisions') }}</p>
              <WorkspaceDesignElement
                v-for="d in m.decisions"
                :key="d.id"
                :id="d.id"
                :title="shown(d.title)"
                :sub="[t(`workspace.design.status.${d.status}`), shown(d.context)].filter(Boolean).join(' · ')"
                :mark="mark(d.id)"
                :pins="pinsOf(d.id)"
                :can-pin="canPin"
                @open="open(d.id)"
                @pin="pinFor(d.id)"
              />
            </div>
          </section>
          <section class="ws-card" data-testid="wd-risks">
            <header class="ws-card__head">
              <v-icon icon="mdi-alert-outline" size="18" aria-hidden="true" /><h2 class="text-subtitle-2">{{ t('workspace.design.risks') }}</h2>
              <v-spacer />
              <v-btn v-if="canEdit" size="small" variant="text" color="primary" prepend-icon="mdi-plus" @click="add('risk')">{{ t('workspace.tree.add') }}</v-btn>
            </header>
            <div class="ws-card__body">
              <p v-if="!m.risks.length" class="text-body-2 text-medium-emphasis mb-0">{{ t('workspace.design.empty.risks') }}</p>
              <WorkspaceDesignElement
                v-for="r in m.risks"
                :key="r.id"
                :id="r.id"
                :title="shown(r.title)"
                :sub="[t(`workspace.design.level.${r.level}`), shown(r.mitigation)].filter(Boolean).join(' · ')"
                :mark="mark(r.id)"
                :pins="pinsOf(r.id)"
                :can-pin="canPin"
                @open="open(r.id)"
                @pin="pinFor(r.id)"
              />
            </div>
          </section>
        </div>

        <!-- Impact on the existing system (seeded from the exploration report) -->
        <section v-else-if="tab === 'impact'" class="ws-card" data-testid="wd-impact">
          <header class="ws-card__head">
            <v-icon icon="mdi-file-tree-outline" size="18" aria-hidden="true" /><h2 class="text-subtitle-2">{{ t('workspace.design.tab.impact') }}</h2>
            <v-spacer />
            <v-btn v-if="canEdit" size="small" variant="text" color="primary" prepend-icon="mdi-plus" @click="add('impact')">{{ t('workspace.tree.add') }}</v-btn>
          </header>
          <div class="ws-card__body">
            <p v-if="!m.impacts.length" class="text-body-2 text-medium-emphasis mb-0">{{ t('workspace.design.empty.impacts') }}</p>
            <WorkspaceDesignElement
              v-for="x in m.impacts"
              :key="x.id"
              :id="x.id"
              :title="shown(x.title)"
              :sub="`${t(`workspace.design.area.${x.area}`)} · ${t(`workspace.design.change.${x.change}`)}${shown(x.detail) ? ` · ${shown(x.detail)}` : ''}`"
              :mark="mark(x.id)"
              :pins="pinsOf(x.id)"
              :can-pin="canPin"
              mono
              @open="open(x.id)"
              @pin="pinFor(x.id)"
            />
          </div>
        </section>

        <!-- The agreed requirement this design is based on: read-only; a gap goes back to the BA. -->
        <div v-else-if="tab === 'requirement'" class="wd-grid">
          <v-alert type="info" variant="tonal" density="compact" class="wd-wide" icon="mdi-lock-outline" data-testid="wd-req-readonly">
            {{ t('workspace.design.reqReadOnly', { n: m.basedOn?.n ?? 0 }) }}
            <span v-if="info?.sendBackTo"> {{ t('workspace.design.reqSendBack', { to: info.sendBackTo.name }) }}</span>
          </v-alert>
          <section v-for="[kind, list] in reqLists" :key="kind" class="ws-card" :data-testid="`wd-req-${kind}`">
            <header class="ws-card__head"><h2 class="text-subtitle-2">{{ t(`workspace.kind.${kind}`) }} ({{ list.length }})</h2></header>
            <div class="ws-card__body">
              <WorkspaceDesignElement v-for="x in list" :key="x.id" :id="x.id" :title="shown(x.title)" :mark="null" :pins="0" :can-pin="false" @open="open(x.id)">
                <v-btn
                  v-if="info?.sendBackTo && atHead"
                  size="x-small"
                  variant="text"
                  color="warning"
                  prepend-icon="mdi-undo-variant"
                  :data-testid="`wd-send-back-${x.id}`"
                  @click="sendBackFor(x.id)"
                  >{{ t('workspace.design.sendBack.short') }}</v-btn
                >
              </WorkspaceDesignElement>
            </div>
          </section>
          <section v-if="openQuestions.length" class="ws-card wd-wide" data-testid="wd-questions">
            <header class="ws-card__head"><h2 class="text-subtitle-2">{{ t('workspace.questions.title', { n: openQuestions.length }) }}</h2></header>
            <div class="ws-card__body">
              <WorkspaceDesignElement v-for="q in openQuestions" :key="q.id" :id="q.id" :title="shown(q.title)" :mark="mark(q.id)" :pins="0" :can-pin="false" @open="open(q.id)" />
            </div>
          </section>
        </div>

        <WorkspaceHistory
          v-else
          :versions="view.versions"
          :head-n="view.headN"
          :agreed-n="view.agreedN"
          :viewing="viewing"
          :diff="diff"
          :can-edit="view.canEdit"
          :can-agree="canAgree"
          :busy="saving"
          @view="(n: number) => emit('view', n)"
          @restore="(n: number) => emit('restore', n)"
          @agree="(n: number) => emit('agree', n)"
        />
      </div>
    </div>

    <WorkspaceEditDialog v-model="editing" :model="model" :target="target" :new-api-style="newApiStyle" :can-edit="targetEditable" :busy="saving" :error="editError" @save="save" />
    <WorkspaceDesignNoteDialog
      v-model="noteOpen"
      :mode="noteFor.mode"
      :element-id="noteFor.id"
      :element-title="noteFor.title"
      :to="info?.sendBackTo?.name ?? null"
      :busy="note.busy"
      :error="note.error"
      @submit="submitNote"
    />
    <WorkspaceDocumentDialog
      :workspace-id="view.id"
      :model-value="doc.open"
      :doc="doc.value"
      :loading="doc.loading"
      :can-hand-off="view.canHandOff"
      :agreed="!!view.agreedN && doc.value?.n === view.agreedN"
      :busy="doc.busy"
      :error="doc.error"
      :waiting="doc.waiting"
      kind="design"
      @update:model-value="(v: boolean) => !v && emit('closeDocument')"
      @handoff="(d?: string[], o?: string) => emit('handoff', d, o)"
      @update="(s: string) => emit('updateDocument', s)"
      @download="emit('download', $event)"
    />
  </div>
</template>

<style scoped>
.ws { display: flex; flex-direction: column; gap: 12px; min-height: 0; }
.ws-behind-text { flex: 1 1 240px; min-width: 0; overflow-wrap: anywhere; }
.ws-top { display: flex; align-items: flex-start; gap: 12px; flex-wrap: wrap; }
.ws-top__title { flex: 1; min-width: 260px; }
.ws-top__title h1 { margin: 0 0 6px; font-weight: 600; }
.ws-top__chips { display: flex; gap: 6px; flex-wrap: wrap; }
.ws-top__actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.ws-edited-since { max-width: 280px; }
.ws-body { display: grid; grid-template-columns: 360px minmax(0, 1fr); gap: 16px; align-items: start; }
/* The visual pane keeps 320px (its cards' narrowest); the chat never gets narrower than its normal 360px. */
.ws-body--chat-wide { grid-template-columns: clamp(360px, 58%, calc(100% - 336px)) minmax(0, 1fr); }
.ws-body__chat { position: sticky; top: 76px; height: calc(100vh - 200px); min-height: 480px; border: 1px solid rgb(var(--v-theme-on-surface), 0.1); border-radius: 10px; overflow: hidden; }
.ws-body--chat-bottom, .ws-body--chat-hidden { grid-template-columns: minmax(0, 1fr); }
/* Below the work: moved by order, not in the DOM, so the chat keeps its draft and queue. */
.ws-body--chat-bottom .ws-body__chat { order: 1; position: static; height: clamp(360px, 50vh, 520px); min-height: 360px; }
.ws-body__main { min-width: 0; }
.ws-tabs { margin-bottom: 12px; border-bottom: 1px solid rgb(var(--v-theme-on-surface), 0.08); }
.ws-tabs__n { margin-left: 6px; font-size: 12px; padding: 0 6px; border-radius: 999px; background: rgb(var(--v-theme-surface-light)); }
.ws--phone .ws-body, .ws-body--solo { grid-template-columns: minmax(0, 1fr); }
.ws--phone .ws-body__chat { position: static; height: calc(100vh - 300px); min-height: 420px; }
.ws--phone .ws-top__actions { width: 100%; }
/* Each button is at least as wide as its words: one that has no room goes to the next row. */
.ws--phone .ws-top__actions .v-btn { flex: 1 1 auto; }
/* The slides are optional: below the main action. */
.ws--phone .ws-top__actions [data-testid='ws-present'] { order: 1; }
.ws--phone .ws-top__actions .ws-edited-since { flex-basis: 100%; max-width: none; }
.wd-grid { display: grid; gap: 16px; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); align-items: start; }
.wd-grid > * { min-width: 0; }
.wd-wide { grid-column: 1 / -1; }
.wd-bars { display: grid; grid-template-columns: auto 1fr auto; gap: 10px 12px; align-items: center; }
.wd-n { font-variant-numeric: tabular-nums; }
.wd-bar { display: flex; align-items: center; gap: 12px; margin-bottom: 12px; flex-wrap: wrap; }
.wd-pick { max-width: 420px; min-width: 220px; }
.wd-scroll { overflow-x: auto; }
.wd-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.wd-table th, .wd-table td { text-align: left; padding: 6px 8px; border-bottom: 1px solid rgba(26, 36, 51, 0.08); vertical-align: top; }
.wd-table th { font-weight: 600; color: rgba(26, 36, 51, 0.7); white-space: nowrap; }
.wd-table--cols { margin: 6px 0 4px; }
.wd-c { text-align: center !important; }
.wd-gap td { background: #FDF3E1; }
.wd-mono { font-family: ui-monospace, monospace; font-size: 12px; }
.wd-tb + .wd-tb { margin-top: 14px; }
.wd-mark { font-size: 11px; padding: 1px 6px; border-radius: 999px; background: rgba(26, 36, 51, 0.06); white-space: nowrap; }
.wd-col--new .wd-mark { background: #E5F3EA; color: #1D6B3A; }
.wd-col--changed .wd-mark { background: #FCF0D7; color: #7A5300; }
.wd-col--removed td { text-decoration: line-through; color: rgba(26, 36, 51, 0.72); }
.wd-pin { display: flex; align-items: flex-start; gap: 10px; padding: 8px 0; border-bottom: 1px solid rgba(26, 36, 51, 0.06); }
.wd-pin:last-child { border-bottom: 0; }
.wd-pin__el { font-family: ui-monospace, monospace; font-size: 12px; background: rgba(176, 120, 0, 0.12); border: 0; border-radius: 6px; padding: 2px 6px; cursor: pointer; flex: none; }
.wd-pin__text { flex: 1; min-width: 0; overflow-wrap: anywhere; white-space: pre-line; }
.wd-style-chip { padding: 1px 8px; border-radius: 999px; background: #E8F0FB; color: #1A3A6B; font-weight: 500; }
.wd-api-filters { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; padding-bottom: 10px; margin-bottom: 6px; border-bottom: 1px solid rgba(26, 36, 51, 0.07); }
.wd-api-filters__group { display: flex; flex-wrap: wrap; gap: 6px; }
.wd-api-filters__code { flex: none; margin-left: auto; }
.wd-filter { font-size: 12.5px; padding: 3px 10px; border-radius: 999px; border: 1px solid rgba(26, 36, 51, 0.16); background: #fff; color: #3D4A5C; cursor: pointer; }
.wd-filter--mono { font-family: 'IBM Plex Mono', ui-monospace, monospace; font-size: 11.5px; font-weight: 600; letter-spacing: 0.03em; }
.wd-filter--on { background: #1A3A6B; border-color: #1A3A6B; color: #fff; }
.wd-filter__n { opacity: 0.7; font-weight: 400; margin-left: 2px; }
.wd-api-group + .wd-api-group { margin-top: 18px; }
.wd-api-group__title { color: rgba(26, 36, 51, 0.72); margin: 8px 0 6px; line-height: 1.4; }
</style>
