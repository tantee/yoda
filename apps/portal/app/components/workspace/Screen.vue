<script setup lang="ts">
import { computed, inject, ref, useI18n, watch } from '#imports'
import { changeMap, kindOfId, type ChatStep, type WaitingDraft, type WorkspaceAlternative, type WorkspaceAskPreview, type WorkspaceDocument, type WorkspaceView, type WorkspaceScreensPart, type WorkspaceTeamPart, type WorkspaceMockDoc, type WorkspaceModel, type ScreenPinInput, type WsChange, type WsDiffEntry, type WsKind, type WsOp } from '@yoda/shared'
import { useDisplay } from 'vuetify'
import { useChatLayout } from '~/composables/useChatLayout'
import { mentionable, WORKSPACE_TEAM } from '~/utils/workspaceTeam'

/**
 * The requirements workspace (1.89.0, docs/design/requirements-workspace.md §8): the chat on the left, the requirement
 * on the right (story map, tree, diagrams, questions, history), the version and the document on top. On a phone the
 * chat and the pictures are two tabs. Every value comes in as props (the page reads core; the dev mockup gives
 * samples), every action goes out as an event. 1.93.0 adds the mock screens, the data tab, the lifecycles and the
 * alternatives (a named line of versions picked in the top bar; only the main line is agreed).
 */
const props = defineProps<{
  /** 1.98.0: with the team part when the page reads core (the mockup's samples have none). */
  view: WorkspaceView & WorkspaceScreensPart & Partial<WorkspaceTeamPart>
  /** The version looked at (the head unless one is picked in the history) and its model. */
  viewing: number
  model: WorkspaceModel
  /** What changed in the version looked at against the one before (null: still loading, or version 1). */
  diff: WsDiffEntry[] | null
  chat: { busy: boolean; working: ChatStep[]; error: string; stopping?: boolean; undoing?: boolean }
  /** 1.117.7: a taken-back prompt for the chat composer. */
  restored?: { text: string; nonce: number } | null
  saving: boolean
  editError: string
  doc: { open: boolean; loading: boolean; value: WorkspaceDocument | null; busy: boolean; error: string; waiting?: WaitingDraft | null }
  /** The mock screens: a round's page for the sandboxed frame, and the sketch / pin / polish state. */
  loadDoc: (roundId: string, state: string | null) => Promise<WorkspaceMockDoc>
  /** The requester's view of the open questions before sending (1.94.0). */
  loadAskPreview?: () => Promise<WorkspaceAskPreview>
  screens: { busy: boolean; error: string }
  /** Start on this tab (the mockup's screenshots). */
  initialTab?: 'map' | 'tree' | 'screens' | 'data' | 'diagrams' | 'questions' | 'history'
  initialScreen?: string
  initialDevice?: 'desktop' | 'phone'
  initialPane?: 'chat' | 'visual'
  initialDiagram?: string
  /** Open the hand editor of the first screen with this element selected (the mockup's screenshots). */
  initialEdit?: string
  initialDiagramView?: 'canvas' | 'picture'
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
  importAnswers: []
  ask: [body: { questionIds: string[]; baseN: number; note?: string }]
  document: []
  /** 1.121.0: slides of the version looked at. */
  present: []
  closeDocument: []
  handoff: [dropDraft?: string[], outdated?: string]
  /** 1.125.1: bring what is newer into the out-of-date document. */
  updateDocument: [state: string]
  download: [markdown: string]
  sketch: [screen: string, request: string]
  /** Every screen without a picture, in one go (1.117.21). */
  sketchAll: []
  /** A mock page edited by hand (1.96.0); `done` gets '' when it was kept, else the error to show. */
  hand: [input: { screen: string; baseRoundId: string; base: number; rev: string; html: string }, done: (error: string) => void]
  polish: [screens: string[], note: string]
  pin: [input: ScreenPinInput]
  pinAction: [id: string, action: 'resolve' | 'question' | 'reopen']
  image: [attachmentId: string, title: string]
  line: [id: string | null]
  alternative: [input: { name: string; fromN: number }]
  alternativeAction: [id: string, action: 'adopt' | 'park' | 'reopen']
  /** A send-back from the design marked as dealt with (1.92.0). */
  resolve: [pinId: string]
}>()
const { t } = useI18n()
const { width } = useDisplay()
const phone = computed(() => width.value < 1024)
const tab = ref(props.initialTab ?? 'map')
const pane = ref<'chat' | 'visual'>(props.initialPane ?? 'visual')

const atHead = computed(() => props.viewing === props.view.headN)
/** Shown while the newest version is the agreed one: otherwise the draft chip and the agree button say it. */
const documentBehind = computed(() => (atHead.value && !props.view.readOnly && props.view.agreedN === props.view.headN ? props.view.behind : null))
const behindWhat = computed(() => {
  const ids = (documentBehind.value?.changes ?? []).map((c) => c.id)
  return ids.length > 4 ? `${ids.slice(0, 4).join(', ')} +${(documentBehind.value?.total ?? ids.length) - 4}` : ids.join(', ')
})
/** A "no AI" project or item with no chat history: no chat column, the visual editor takes the room (§10). */
const noChat = computed(() => !props.view.ai.available && ['no_ai', 'sensitive', 'restricted'].includes(props.view.ai.reason ?? '') && !props.view.messages.length)
const { canLayout, layout, setLayout, showChat } = useChatLayout(phone, noChat)
/** Hidden, the chat stays mounted: its draft, queued prompts and running turn go on. */
const chatShown = computed(() => (phone.value ? pane.value === 'chat' : layout.value !== 'hidden'))
/** The story map's side column; a wide chat takes its room. */
const wide = computed(() => width.value >= 1800 && layout.value !== 'wide')
const canEdit = computed(() => props.view.canEdit && atHead.value)
const changes = computed<Map<string, WsChange> | null>(() => (props.diff ? changeMap(props.diff) : null))
const viewingAgreed = computed(() => !!props.view.versions.find((v) => v.n === props.viewing)?.agreedAt)
const openCount = computed(() => props.model.questions.filter((q) => !q.answer || !q.answer.team.trim()).length)
/** What the SA sent back from the design (1.92.0): the element and why, until the BA marks it dealt with. */
const sentBack = computed(() => (props.view.pins ?? []).filter((p) => p.kind === 'sendback' && !p.resolvedAt))
const diagramCount = computed(() => props.model.flows.length + (props.model.useCases.length ? 1 : 0) + (props.model.entities.length ? 1 : 0) + props.model.stateMachines.length)
const line = computed<WorkspaceAlternative | null>(() => props.view.alternatives.find((a) => a.id === props.view.line) ?? null)
const openAlts = computed(() => props.view.alternatives.filter((a) => a.state === 'open'))
const closedAlts = computed(() => props.view.alternatives.filter((a) => a.state !== 'open'))
const altNames = computed(() => Object.fromEntries(props.view.alternatives.map((a) => [a.id, a.name])))
const altOpen = ref(false)
const altName = ref('')
function createAlternative() {
  const name = altName.value.trim()
  if (!name) return
  emit('alternative', { name, fromN: props.viewing })
  altOpen.value = false
  altName.value = ''
}

const editing = ref(false)
const target = ref<{ kind: WsKind; id: string | null } | null>(null)
function open(id: string) {
  const kind = kindOfId(id)
  if (!kind) return
  target.value = { kind, id }
  editing.value = true
}
function add(kind: WsKind) {
  target.value = { kind, id: null }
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
defineExpose({ open })
function pickVersion(n: number) {
  emit('view', n)
  if (phone.value) pane.value = 'visual'
  tab.value = 'map'
}
const tabs = computed(() => [
  { key: 'map', icon: 'mdi-map-outline', label: t('workspace.tab.map'), n: props.model.stories.length },
  { key: 'tree', icon: 'mdi-file-tree-outline', label: t('workspace.tab.tree'), n: null },
  { key: 'screens', icon: 'mdi-monitor-cellphone', label: t('workspace.tab.screens'), n: props.model.screens.length },
  { key: 'data', icon: 'mdi-database-outline', label: t('workspace.tab.data'), n: props.model.entities.length },
  { key: 'diagrams', icon: 'mdi-sitemap-outline', label: t('workspace.tab.diagrams'), n: diagramCount.value },
  { key: 'questions', icon: 'mdi-help-circle-outline', label: t('workspace.tab.questions'), n: openCount.value },
  { key: 'history', icon: 'mdi-history', label: t('workspace.tab.history'), n: props.view.versions.length },
] as const)
</script>

<template>
  <div class="ws" :class="{ 'ws--phone': phone }" data-testid="workspace">
    <header class="ws-top">
      <div class="ws-top__title">
        <h1 class="text-h6">{{ t('workspace.title', { title: view.workItemTitle }) }}</h1>
        <div class="ws-top__chips">
          <v-chip size="small" color="primary" variant="tonal" prepend-icon="mdi-source-branch" data-testid="ws-version-chip">
            {{ atHead ? t('workspace.versionDraft', { n: view.headN }) : t('workspace.versionViewing', { n: viewing }) }}
          </v-chip>
          <v-chip v-if="view.agreedN" size="small" color="success" variant="tonal" prepend-icon="mdi-check-decagram" data-testid="ws-agreed-chip">{{ t('workspace.agreedLatest', { n: view.agreedN }) }}</v-chip>
          <v-chip v-if="line" size="small" color="secondary" variant="tonal" prepend-icon="mdi-source-branch" data-testid="ws-line-chip">{{ t('workspace.alt.on', { name: line.name }) }}</v-chip>
          <v-chip v-if="!view.ai.available && view.ai.reason === 'no_ai'" size="small" variant="tonal" prepend-icon="mdi-robot-off-outline">{{ t('workspace.noAiChip') }}</v-chip>
        </div>
      </div>
      <div class="ws-top__actions">
        <WorkspaceChatLayoutControl v-if="canLayout" :layout="layout" :busy="chat.busy || !!view.turn" :error="!!chat.error" @pick="setLayout" @show="showChat" />
        <v-menu v-if="view.canEdit || view.alternatives.length" location="bottom end">
          <template #activator="{ props: p }">
            <v-btn v-bind="p" variant="text" prepend-icon="mdi-source-branch" append-icon="mdi-menu-down" data-testid="ws-alt-menu">{{ line ? line.name : t('workspace.alt.main') }}</v-btn>
          </template>
          <v-list density="compact" min-width="280" data-testid="ws-alt-list">
            <v-list-subheader>{{ t('workspace.alt.title') }}</v-list-subheader>
            <v-list-item :active="!line" prepend-icon="mdi-source-commit" :title="t('workspace.alt.main')" :subtitle="t('workspace.alt.mainHint')" @click="emit('line', null)" />
            <v-list-item v-for="a in openAlts" :key="a.id" :active="line?.id === a.id" prepend-icon="mdi-source-branch" :title="a.name" :subtitle="t('workspace.alt.from', { n: a.fromN, head: a.headN })" data-testid="ws-alt-item" @click="emit('line', a.id)">
              <template v-if="view.canEdit" #append>
                <v-btn size="x-small" variant="text" color="primary" data-testid="ws-alt-adopt" :disabled="saving" @click.stop="emit('alternativeAction', a.id, 'adopt')">{{ t('workspace.alt.adopt') }}</v-btn>
                <v-btn size="x-small" variant="text" :disabled="saving" @click.stop="emit('alternativeAction', a.id, 'park')">{{ t('workspace.alt.park') }}</v-btn>
              </template>
            </v-list-item>
            <template v-if="closedAlts.length">
              <v-list-subheader>{{ t('workspace.alt.closed') }}</v-list-subheader>
              <v-list-item v-for="a in closedAlts" :key="a.id" prepend-icon="mdi-archive-outline" :title="a.name" :subtitle="t(`workspace.alt.state.${a.state}`)">
                <template v-if="view.canEdit && a.state === 'parked'" #append>
                  <v-btn size="x-small" variant="text" :disabled="saving" @click.stop="emit('alternativeAction', a.id, 'reopen')">{{ t('workspace.alt.reopen') }}</v-btn>
                </template>
              </v-list-item>
            </template>
            <template v-if="view.canEdit">
              <v-divider class="my-1" />
              <v-list-item prepend-icon="mdi-plus" :title="t('workspace.alt.create', { n: viewing })" :disabled="openAlts.length >= 3" data-testid="ws-alt-create" @click="altOpen = true" />
            </template>
          </v-list>
        </v-menu>
        <v-btn variant="text" prepend-icon="mdi-presentation" data-testid="ws-present" @click="emit('present')">{{ t('presentation.open') }}</v-btn>
        <span v-if="canAgree && atHead && !viewingAgreed && editedSince" class="text-caption text-medium-emphasis ws-edited-since" data-testid="ws-edited-since">{{ t('workspace.team.editedSince', { names: editedSince }) }}</span>
        <v-btn v-if="canAgree && atHead && !viewingAgreed && !line" variant="outlined" prepend-icon="mdi-check-decagram" :loading="saving" data-testid="ws-agree" @click="emit('agree', view.headN)">{{ t('workspace.agree') }}</v-btn>
        <v-btn color="primary" variant="flat" prepend-icon="mdi-file-document-outline" data-testid="ws-make-doc" @click="emit('document')">{{ t('workspace.makeDoc') }}</v-btn>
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
    <v-alert v-if="noChat" type="info" variant="tonal" density="compact" icon="mdi-robot-off-outline" data-testid="ws-no-ai">{{ t(view.ai.reason === 'no_ai' ? 'workspace.chat.closed.noAi' : 'workspace.chat.closed.restricted') }}</v-alert>

    <v-alert v-if="sentBack.length" type="warning" variant="tonal" density="compact" icon="mdi-undo-variant" data-testid="ws-sent-back">
      <div class="text-body-2 font-weight-medium mb-1">{{ t('workspace.sentBack.title', { n: sentBack.length }) }}</div>
      <div v-for="p in sentBack" :key="p.id" class="ws-sent-back">
        <button type="button" class="ws-sent-back__id" @click="open(p.elementId)">{{ p.elementId }}</button>
        <span class="text-body-2 ws-sent-back__text">{{ p.text }} <span class="text-caption text-medium-emphasis">· {{ p.authorName ?? '' }}</span></span>
        <v-btn v-if="view.canEdit" size="x-small" variant="text" prepend-icon="mdi-check" :disabled="saving" :data-testid="`ws-sent-back-done-${p.elementId}`" @click="emit('resolve', p.id)">{{ t('workspace.sentBack.done') }}</v-btn>
      </div>
    </v-alert>

    <v-tabs v-if="phone && !noChat" v-model="pane" grow density="compact" class="ws-panes" data-testid="ws-panes">
      <v-tab value="chat" prepend-icon="mdi-creation-outline">{{ t('workspace.pane.chat') }}</v-tab>
      <v-tab value="visual" prepend-icon="mdi-map-outline">{{ t('workspace.pane.visual') }}</v-tab>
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
        :alt-names="altNames"
        :can-stop="canStop"
        :can-undo="canUndo"
        :stopping="chat.stopping ?? false"
        :undoing="chat.undoing ?? false"
        :restored="restored ?? null"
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

        <div v-if="tab === 'map'" class="ws-map-tab" :class="{ 'ws-map-tab--wide': wide }">
          <WorkspaceStoryMap :model="model" :changes="changes" :can-edit="canEdit" :busy="saving" :error="editError" @open="open" @add="add" @edit="(ops: WsOp[], done: (ok: boolean) => void) => emit('edit', ops, done)" />
          <div class="ws-side">
            <WorkspaceCompleteness :model="model" />
            <WorkspaceTree :model="model" :changes="changes" :can-edit="canEdit" compact @open="open" @add="add" />
            <WorkspaceQuestions :model="model" :questions-task="view.questionsTask" :asking="view.asking" :can-edit="canEdit" :busy="saving" @open="open" @add="add('question')" @import-answers="emit('importAnswers')" @ask="(b: { questionIds: string[]; baseN: number; note?: string }) => emit('ask', b)" :load-ask-preview="loadAskPreview" />
          </div>
        </div>
        <WorkspaceTree v-else-if="tab === 'tree'" :model="model" :changes="changes" :can-edit="canEdit" @open="open" @add="add" />
        <WorkspaceScreens
          v-else-if="tab === 'screens'"
          :project-id="view.projectId"
          :model="model"
          :rounds="view.screens"
          :pins="view.screenPins ?? []"
          :load-doc="loadDoc"
          :can-edit="canEdit"
          :can-pin="view.canEdit"
          :sketches-left="view.sketchesLeft"
          :auto-sketch="view.autoSketch ?? null"
          :can-sketch-all="canEdit && !view.line && view.ai.available"
          :polish="view.polish"
          :busy="screens.busy"
          :error="screens.error"
          :initial-screen="initialScreen"
          :initial-device="initialDevice"
          :initial-edit="initialEdit"
          :base="view.headN"
          :rev="view.headRev"
          :changes="changes"
          @hand="(i: { screen: string; baseRoundId: string; base: number; rev: string; html: string }, done: (error: string) => void) => emit('hand', i, done)"
          @sketch="(s: string, r: string) => emit('sketch', s, r)"
          @sketch-all="emit('sketchAll')"
          @polish="(s: string[], n: string) => emit('polish', s, n)"
          @pin="(p: ScreenPinInput) => emit('pin', p)"
          @pin-action="(id: string, a: 'resolve' | 'question' | 'reopen') => emit('pinAction', id, a)"
          @image="(id: string, title: string) => emit('image', id, title)"
          @open="open"
          @add="add('screen')"
        />
        <WorkspaceData v-else-if="tab === 'data'" :model="model" :changes="changes" :can-edit="canEdit" @open="open" @add="add" />
        <WorkspaceDiagrams
          v-else-if="tab === 'diagrams'"
          :model="model"
          :changes="changes"
          :can-edit="canEdit"
          :system-name="view.projectName"
          :initial="initialDiagram"
          :initial-view="initialDiagramView"
          :busy="saving"
          :error="editing ? '' : editError"
          @open="open"
          @add="add"
          @edit="(ops: WsOp[], done: (ok: boolean) => void) => emit('edit', ops, done)"
        />
        <WorkspaceQuestions v-else-if="tab === 'questions'" :model="model" :questions-task="view.questionsTask" :asking="view.asking" :can-edit="canEdit" :busy="saving" full @open="open" @add="add('question')" @import-answers="emit('importAnswers')" @ask="(b: { questionIds: string[]; baseN: number; note?: string }) => emit('ask', b)" :load-ask-preview="loadAskPreview" />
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
          :alt-names="altNames"
          @view="(n: number) => emit('view', n)"
          @restore="(n: number) => emit('restore', n)"
          @agree="(n: number) => emit('agree', n)"
        />
      </div>
    </div>

    <AppDialog v-model="altOpen" :title="t('workspace.alt.createTitle', { n: viewing })" size="form" data-testid="ws-alt-dialog">
      <p class="text-body-2 text-medium-emphasis mb-3">{{ t('workspace.alt.createHint') }}</p>
      <v-text-field v-model="altName" :label="t('workspace.alt.name')" maxlength="60" counter autofocus data-testid="ws-alt-name" @keydown.enter="createAlternative" />
      <template #actions>
        <v-btn variant="text" @click="altOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :disabled="!altName.trim()" :loading="saving" data-testid="ws-alt-save" @click="createAlternative">{{ t('workspace.alt.createButton') }}</v-btn>
      </template>
    </AppDialog>
    <WorkspaceEditDialog v-model="editing" :model="model" :target="target" :can-edit="canEdit" :busy="saving" :error="editError" @save="save" />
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
.ws-map-tab { display: grid; gap: 16px; grid-template-columns: minmax(0, 1fr); }
.ws-map-tab > * { min-width: 0; }
.ws-map-tab--wide { grid-template-columns: minmax(0, 1fr) 320px; align-items: start; }
.ws-side { display: grid; gap: 16px; }
.ws-map-tab:not(.ws-map-tab--wide) .ws-side { grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); align-items: start; }
.ws--phone .ws-body, .ws-body--solo { grid-template-columns: minmax(0, 1fr); }
.ws--phone .ws-body__chat { position: static; height: calc(100vh - 300px); min-height: 420px; }
.ws--phone .ws-top__actions { width: 100%; }
/* Each button is at least as wide as its words: one that has no room goes to the next row. */
.ws--phone .ws-top__actions .v-btn { flex: 1 1 auto; }
/* The slides are optional: below the main action. */
.ws--phone .ws-top__actions [data-testid='ws-present'] { order: 1; }
.ws--phone .ws-top__actions .ws-edited-since { flex-basis: 100%; max-width: none; }
.ws--phone .ws-top__actions [data-testid='ws-alt-menu'] { flex-basis: 100%; justify-content: flex-start; }
.ws-sent-back { display: flex; align-items: baseline; gap: 8px; margin-top: 4px; }
.ws-sent-back__id { font-family: ui-monospace, monospace; font-size: 12px; background: rgba(176, 120, 0, 0.14); border: 0; border-radius: 6px; padding: 1px 6px; cursor: pointer; flex: none; }
.ws-sent-back__text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
</style>
