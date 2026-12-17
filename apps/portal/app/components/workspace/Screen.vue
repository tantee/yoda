<script setup lang="ts">
import { computed, ref, useI18n } from '#imports'
import { kindOfId, type ChatStep, type WorkspaceDocument, type WorkspaceModel, type WorkspaceView, type WsChange, type WsDiffEntry, type WsKind, type WsOp } from '@yoda/shared'
import { useDisplay } from 'vuetify'

/**
 * The requirements workspace (1.89.0, docs/design/requirements-workspace.md §8): the chat on the left, the requirement
 * on the right (story map, tree, diagrams, questions, history), the version and the document on top. On a phone the
 * chat and the pictures are two tabs. Every value comes in as props (the page reads core; the dev mockup gives
 * samples), every action goes out as an event.
 */
const props = defineProps<{
  view: WorkspaceView
  /** The version looked at (the head unless one is picked in the history) and its model. */
  viewing: number
  model: WorkspaceModel
  /** What changed in the version looked at against the one before (null: still loading, or version 1). */
  diff: WsDiffEntry[] | null
  chat: { busy: boolean; working: ChatStep[]; error: string }
  saving: boolean
  editError: string
  doc: { open: boolean; loading: boolean; value: WorkspaceDocument | null; busy: boolean; error: string }
  /** Start on this tab (the mockup's screenshots). */
  initialTab?: 'map' | 'tree' | 'diagrams' | 'questions' | 'history'
  initialPane?: 'chat' | 'visual'
  initialDiagram?: string
}>()
const emit = defineEmits<{
  send: [text: string]
  view: [n: number]
  restore: [n: number]
  agree: [n: number]
  edit: [ops: WsOp[], done: (ok: boolean) => void]
  importAnswers: []
  document: []
  closeDocument: []
  handoff: []
  download: []
  /** A send-back from the design marked as dealt with (1.92.0). */
  resolve: [pinId: string]
}>()
const { t } = useI18n()
const { width } = useDisplay()
const phone = computed(() => width.value < 1024)
const wide = computed(() => width.value >= 1800)
const tab = ref(props.initialTab ?? 'map')
const pane = ref<'chat' | 'visual'>(props.initialPane ?? 'visual')

const atHead = computed(() => props.viewing === props.view.headN)
/** A "no AI" project or item with no chat history: no chat column, the visual editor takes the room (§10). */
const noChat = computed(() => !props.view.ai.available && ['no_ai', 'sensitive', 'restricted'].includes(props.view.ai.reason ?? '') && !props.view.messages.length)
const canEdit = computed(() => props.view.canEdit && atHead.value)
const changes = computed<Map<string, WsChange> | null>(() => (props.diff ? new Map(props.diff.map((d) => [d.id, d.change])) : null))
const viewingAgreed = computed(() => !!props.view.versions.find((v) => v.n === props.viewing)?.agreedAt)
const openCount = computed(() => props.model.questions.filter((q) => !q.answer || !q.answer.team.trim()).length)
/** What the SA sent back from the design (1.92.0): the element and why, until the BA marks it dealt with. */
const sentBack = computed(() => (props.view.pins ?? []).filter((p) => p.kind === 'sendback' && !p.resolvedAt))
const diagramCount = computed(() => props.model.flows.length + (props.model.useCases.length ? 1 : 0))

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
defineExpose({ open })
function pickVersion(n: number) {
  emit('view', n)
  if (phone.value) pane.value = 'visual'
  tab.value = 'map'
}
const tabs = computed(() => [
  { key: 'map', icon: 'mdi-map-outline', label: t('workspace.tab.map'), n: props.model.stories.length },
  { key: 'tree', icon: 'mdi-file-tree-outline', label: t('workspace.tab.tree'), n: null },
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
          <v-chip v-if="!view.ai.available && view.ai.reason === 'no_ai'" size="small" variant="tonal" prepend-icon="mdi-robot-off-outline">{{ t('workspace.noAiChip') }}</v-chip>
        </div>
      </div>
      <div class="ws-top__actions">
        <v-btn v-if="view.canEdit && atHead && !viewingAgreed" variant="outlined" prepend-icon="mdi-check-decagram" :loading="saving" data-testid="ws-agree" @click="emit('agree', view.headN)">{{ t('workspace.agree') }}</v-btn>
        <v-btn color="primary" variant="flat" prepend-icon="mdi-file-document-outline" data-testid="ws-make-doc" @click="emit('document')">{{ t('workspace.makeDoc') }}</v-btn>
      </div>
    </header>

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

    <div class="ws-body" :class="{ 'ws-body--solo': noChat }">
      <WorkspaceChat
        v-if="!noChat"
        v-show="!phone || pane === 'chat'"
        class="ws-body__chat"
        :messages="view.messages"
        :ai="{ ...view.ai, busy: chat.busy || view.ai.busy }"
        :busy="chat.busy"
        :working="chat.working"
        :error="chat.error"
        @send="(s: string) => emit('send', s)"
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
          <WorkspaceStoryMap :model="model" :changes="changes" :can-edit="canEdit" @open="open" @add="add" />
          <div class="ws-side">
            <WorkspaceCompleteness :model="model" />
            <WorkspaceTree :model="model" :changes="changes" :can-edit="canEdit" compact @open="open" @add="add" />
            <WorkspaceQuestions :model="model" :questions-task="view.questionsTask" :can-edit="canEdit" :busy="saving" @open="open" @add="add('question')" @import-answers="emit('importAnswers')" />
          </div>
        </div>
        <WorkspaceTree v-else-if="tab === 'tree'" :model="model" :changes="changes" :can-edit="canEdit" @open="open" @add="add" />
        <WorkspaceDiagrams v-else-if="tab === 'diagrams'" :model="model" :changes="changes" :can-edit="canEdit" :system-name="view.projectName" :initial="initialDiagram" @open="open" @add="add" />
        <WorkspaceQuestions v-else-if="tab === 'questions'" :model="model" :questions-task="view.questionsTask" :can-edit="canEdit" :busy="saving" full @open="open" @add="add('question')" @import-answers="emit('importAnswers')" />
        <WorkspaceHistory
          v-else
          :versions="view.versions"
          :head-n="view.headN"
          :agreed-n="view.agreedN"
          :viewing="viewing"
          :diff="diff"
          :can-edit="view.canEdit"
          :busy="saving"
          @view="(n: number) => emit('view', n)"
          @restore="(n: number) => emit('restore', n)"
          @agree="(n: number) => emit('agree', n)"
        />
      </div>
    </div>

    <WorkspaceEditDialog v-model="editing" :model="model" :target="target" :can-edit="canEdit" :busy="saving" :error="editError" @save="save" />
    <WorkspaceDocumentDialog
      :model-value="doc.open"
      :doc="doc.value"
      :loading="doc.loading"
      :can-hand-off="view.canHandOff"
      :agreed="!!view.agreedN && doc.value?.n === view.agreedN"
      :busy="doc.busy"
      :error="doc.error"
      @update:model-value="(v: boolean) => !v && emit('closeDocument')"
      @handoff="emit('handoff')"
      @download="emit('download')"
    />
  </div>
</template>

<style scoped>
.ws { display: flex; flex-direction: column; gap: 12px; min-height: 0; }
.ws-top { display: flex; align-items: flex-start; gap: 12px; flex-wrap: wrap; }
.ws-top__title { flex: 1; min-width: 260px; }
.ws-top__title h1 { margin: 0 0 6px; font-weight: 600; }
.ws-top__chips { display: flex; gap: 6px; flex-wrap: wrap; }
.ws-top__actions { display: flex; gap: 8px; flex-wrap: wrap; }
.ws-body { display: grid; grid-template-columns: 360px minmax(0, 1fr); gap: 16px; align-items: start; }
.ws-body__chat { position: sticky; top: 76px; height: calc(100vh - 200px); min-height: 480px; border: 1px solid rgb(var(--v-theme-on-surface), 0.1); border-radius: 10px; overflow: hidden; }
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
.ws--phone .ws-top__actions .v-btn { flex: 1; }
.ws-sent-back { display: flex; align-items: baseline; gap: 8px; margin-top: 4px; }
.ws-sent-back__id { font-family: ui-monospace, monospace; font-size: 12px; background: rgba(176, 120, 0, 0.14); border: 0; border-radius: 6px; padding: 1px 6px; cursor: pointer; flex: none; }
.ws-sent-back__text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
</style>
