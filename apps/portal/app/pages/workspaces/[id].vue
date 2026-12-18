<script setup lang="ts">
import { StepProgress, type ChatStep, type WorkspaceAskPreview, type WorkspaceDocument, type WorkspaceFullView, type WorkspaceMockDoc, type WorkspaceModel, type ScreenPinInput, type WsDiffEntry, type WsOp } from '@yoda/shared'
import { workspaceErrorKey } from '~/utils/workspace'

/**
 * The requirements workspace (1.89.0, docs/design/requirements-workspace.md): reads core and wires the screen's
 * events to it. Staff only; opened from the BA's task (เปิดพื้นที่ทำงานข้อกำหนด). 1.93.0: the line looked at (the main
 * line, or an alternative) is kept here and named in every read and write; the screens' pages come as JSON for the
 * sandboxed frame. A design workspace (1.92.0, the SA's) has its own screen, with DEV pins, a send-back to the BA and
 * a move onto a newer agreed requirement.
 */
definePageMeta({ crumbs: [{ key: 'nav.projects', to: '/projects' }] })
const { t } = useI18n()
const route = useRoute()
const api = useApi()
const { download: downloadFile } = useUpload()
const id = route.params.id as string

const view = ref<WorkspaceFullView | null>(null)
/** The alternative looked at (null: the main line). */
const line = ref<string | null>(null)
const screens = reactive({ busy: false, error: '' })
const loadFailure = ref<unknown>(null)
const viewing = ref(0)
const oldModel = ref<WorkspaceModel | null>(null)
const diff = ref<WsDiffEntry[] | null>(null)
const chat = reactive({ busy: false, working: [] as ChatStep[], error: '' })
const saving = ref(false)
const editError = ref('')
const doc = reactive({ open: false, loading: false, value: null as WorkspaceDocument | null, busy: false, error: '' })
/** The design workspace's pin and send-back dialog (1.92.0). */
const note = reactive({ busy: false, error: '' })
const isDesign = computed(() => view.value?.kind === 'design')

useBreadcrumb(() =>
  view.value
    ? [
        { label: view.value.projectName, to: `/projects/${view.value.projectId}` },
        { label: view.value.workItemTitle, to: `/work-items/${view.value.workItemId}` },
        { label: t(view.value.kind === 'design' ? 'workspace.design.crumb' : 'workspace.crumb') },
      ]
    : [],
)

const model = computed(() => (view.value && viewing.value !== view.value.headN ? oldModel.value ?? view.value.model : view.value?.model) ?? null)
const reasonOf = (e: unknown) => {
  const x = e as { data?: { reason?: string; error?: string }; statusCode?: number; status?: number }
  return { reason: x.data?.reason ?? (x.data?.error === 'rate_limited' ? 'rate_limited' : undefined), status: x.statusCode ?? x.status }
}
const messageOf = (e: unknown) => {
  const r = reasonOf(e)
  return t(workspaceErrorKey(r.reason, r.status))
}

async function loadDiff(n: number) {
  diff.value = null
  // The version before it on its own line (numbers have gaps once old versions are pruned, and lines share numbers);
  // an alternative's first version is compared with the version it was made from.
  const at = view.value?.versions.find((v) => v.n === n)
  const alt = at?.alternativeId ? view.value?.alternatives.find((a) => a.id === at.alternativeId) : null
  const prev = view.value?.versions.filter((v) => v.n < n && (v.alternativeId ?? null) === (at?.alternativeId ?? null)).at(-1)?.n ?? alt?.fromN
  if (n <= 1 || !prev) return void (diff.value = [])
  try {
    const r = await api<{ changes: WsDiffEntry[] }>(`/workspaces/${id}/diff`, { query: { from: prev, to: n } })
    if (viewing.value === n) diff.value = r.changes
  } catch {
    if (viewing.value === n) diff.value = []
  }
}
/** A fresh view from core; the screen follows the newest version unless an older one is being looked at (or `jump`). */
function take(v: WorkspaceFullView, jump = false) {
  const follow = jump || !view.value || viewing.value === view.value.headN || v.line !== line.value
  view.value = v
  line.value = v.line ?? null
  if (follow) {
    viewing.value = v.headN
    void loadDiff(v.headN)
  }
}
async function load() {
  loadFailure.value = null
  try {
    take(await api<WorkspaceFullView>(`/workspaces/${id}`, { query: line.value ? { line: line.value } : {} }))
  } catch (e) {
    loadFailure.value = e
  }
}
await load()

async function pick(n: number) {
  if (!view.value) return
  viewing.value = n
  oldModel.value = null
  void loadDiff(n)
  if (n !== view.value.headN) {
    try {
      const r = await api<{ n: number; model: WorkspaceModel }>(`/workspaces/${id}/versions/${n}`)
      if (viewing.value === n) oldModel.value = r.model
    } catch {
      viewing.value = view.value.headN
    }
  }
}

/** The steps of this person's turn, live (core sends a workspace turn's progress to the person who asked). */
let following: string | null = null
useLiveEvents((e) => {
  if (e.type !== 'ai_step.progress' || !chat.busy || !view.value) return
  const p = StepProgress.safeParse(e.payload)
  if (!p.success || p.data.kind !== 'workspace' || p.data.workItemId !== view.value.workItemId) return
  if (p.data.state === 'running' && !following) following = p.data.runId
  if (p.data.runId !== following) return
  chat.working = p.data.steps
})

// 1.94.0: the AI's first draft is running when the BA step just started: look again every few seconds until it is in.
let draftPoll: ReturnType<typeof setInterval> | null = null
watch(
  () => !!view.value?.drafting,
  (on) => {
    if (draftPoll) clearInterval(draftPoll)
    draftPoll = on ? setInterval(() => void load(), 5000) : null
  },
  { immediate: true },
)
onBeforeUnmount(() => {
  if (draftPoll) clearInterval(draftPoll)
})

async function send(text: string) {
  if (!view.value) return
  chat.busy = true
  chat.error = ''
  chat.working = []
  following = null
  // The person's message shows at once; core's answer brings the real list.
  view.value = { ...view.value, messages: [...view.value.messages, { id: crypto.randomUUID(), authorKind: 'person', authorName: null, text, versionN: null, steps: [], alternativeId: line.value, createdAt: new Date().toISOString() }] }
  try {
    const v = await api<WorkspaceFullView>(`/workspaces/${id}/messages`, { method: 'POST', body: { text, alternativeId: line.value } })
    take(v, true)
  } catch (e) {
    chat.error = messageOf(e)
    await load()
  } finally {
    chat.busy = false
  }
}

/**
 * This page's edits go out one after another, each naming the head and its revision as they are when it is sent
 * (1.97.0): this page's own quick edits apply on top of each other, while an edit from another tab still on what the
 * head was before one of these folded into it is checked by core (security re-review of PR #187, N1).
 */
let edits: Promise<void> = Promise.resolve()
function edit(ops: WsOp[], done: (ok: boolean) => void) {
  edits = edits.then(() => sendEdit(ops, done))
}

async function sendEdit(ops: WsOp[], done: (ok: boolean) => void) {
  if (!view.value) return done(false)
  saving.value = true
  editError.value = ''
  try {
    const r = await api<{ n: number | null; problems: string[]; workspace: WorkspaceFullView }>(`/workspaces/${id}/ops`, { method: 'POST', body: { base: view.value.headN, rev: view.value.headRev, ops, alternativeId: line.value } })
    take(r.workspace, true)
    done(true)
  } catch (e) {
    editError.value = messageOf(e)
    if (reasonOf(e).reason === 'changed_since') await load()
    done(false)
  } finally {
    saving.value = false
  }
}

async function act(path: string, body?: object, query?: Record<string, string>) {
  saving.value = true
  try {
    const v = await api<WorkspaceFullView>(`/workspaces/${id}/${path}`, { method: 'POST', body: body ?? {}, query })
    take(v, true)
  } catch (e) {
    chat.error = messageOf(e)
  } finally {
    saving.value = false
  }
}

/** Look at the main line (null) or an alternative. */
async function switchLine(to: string | null) {
  if (to === line.value) return
  line.value = to
  oldModel.value = null
  await load()
}
const lineQuery = () => (line.value ? { line: line.value } : undefined)

/** The open questions as the requester will read them, for the send dialog (1.94.0). */
const loadAskPreview = () => api<WorkspaceAskPreview>(`/workspaces/${id}/asks/preview`)
/** A round's page for the sandboxed frame (JSON; never a page served from a portal URL). */
const loadDoc = (roundId: string, state: string | null) => api<WorkspaceMockDoc>(`/workspaces/${id}/screens/${roundId}`, { query: state ? { state } : {} })
async function sketch(screen: string, request: string) {
  screens.busy = true
  screens.error = ''
  try {
    const r = await api<{ workspace: WorkspaceFullView }>(`/workspaces/${id}/screens/sketch`, { method: 'POST', body: { screen, request, alternativeId: line.value } })
    take(r.workspace)
  } catch (e) {
    screens.error = messageOf(e)
    await load()
  } finally {
    screens.busy = false
  }
}
/** A mock page edited by hand (1.96.0): kept as the screen's next round and a version; refused when the page moved on. */
async function handScreen(input: { screen: string; baseRoundId: string; base: number; html: string }, done: (error: string) => void) {
  screens.busy = true
  screens.error = ''
  try {
    const r = await api<{ workspace: WorkspaceFullView }>(`/workspaces/${id}/screens/hand`, { method: 'POST', body: { ...input, alternativeId: line.value } })
    take(r.workspace, true)
    done('')
  } catch (e) {
    const r = reasonOf(e)
    done(t(handErrorKey(r.reason, r.status)))
    // The newer page (or version) is read, so the editor can say the screen moved on; its own edits stay.
    if (r.reason === 'screen_changed' || r.reason === 'screen_busy' || r.reason === 'changed_since') await load()
  } finally {
    screens.busy = false
  }
}
async function polish(list: string[], note: string) {
  screens.busy = true
  screens.error = ''
  try {
    const r = await api<{ workspace: WorkspaceFullView }>(`/workspaces/${id}/polish`, { method: 'POST', body: { screens: list, note }, query: lineQuery() })
    take(r.workspace)
  } catch (e) {
    screens.error = messageOf(e)
  } finally {
    screens.busy = false
  }
}
async function screenPin(input: ScreenPinInput) {
  screens.error = ''
  try {
    await api(`/workspaces/${id}/screen-pins`, { method: 'POST', body: input })
    await load()
  } catch (e) {
    screens.error = messageOf(e)
  }
}
async function pinAction(pinId: string, action: 'resolve' | 'question' | 'reopen') {
  screens.busy = true
  screens.error = ''
  try {
    take(await api<WorkspaceFullView>(`/workspaces/${id}/screen-pins/${pinId}`, { method: 'POST', body: { action }, query: lineQuery() }))
  } catch (e) {
    screens.error = messageOf(e)
  } finally {
    screens.busy = false
  }
}
/** A DEV pin on a design element, its resolve, a requirement gap sent back to the BA, a move onto a newer requirement. */
async function pin(elementId: string, text: string, done: (ok: boolean) => void) {
  note.busy = true
  note.error = ''
  try {
    take(await api<WorkspaceFullView>(`/workspaces/${id}/pins`, { method: 'POST', body: { elementId, text } }))
    done(true)
  } catch (e) {
    note.error = messageOf(e)
    done(false)
  } finally {
    note.busy = false
  }
}
async function sendBack(elementId: string, reason: string, done: (ok: boolean) => void) {
  if (!view.value) return
  note.busy = true
  note.error = ''
  try {
    await api(`/workspaces/${id}/send-back`, { method: 'POST', body: { elementId, reason } })
    done(true)
    await navigateTo(`/work-items/${view.value.workItemId}`)
  } catch (e) {
    note.error = messageOf(e)
    done(false)
  } finally {
    note.busy = false
  }
}

async function makeDocument() {
  if (!view.value) return
  doc.open = true
  doc.loading = true
  doc.error = ''
  doc.value = null
  try {
    doc.value = await api<WorkspaceDocument>(`/workspaces/${id}/document`, { method: 'POST', body: { n: view.value.agreedN ?? view.value.headN, intro: true } })
  } catch (e) {
    doc.error = messageOf(e)
  } finally {
    doc.loading = false
  }
}
async function handoff() {
  if (!view.value || !doc.value) return
  doc.busy = true
  doc.error = ''
  try {
    await api(`/workspaces/${id}/handoff`, { method: 'POST', body: { n: doc.value.n } })
    const taskId = view.value.taskId
    doc.open = false
    await navigateTo(taskId ? `/todo/${taskId}` : `/work-items/${view.value.workItemId}`)
  } catch (e) {
    doc.error = messageOf(e)
  } finally {
    doc.busy = false
  }
}
function download() {
  if (!doc.value || !view.value) return
  const blob = new Blob([doc.value.markdown], { type: 'text/markdown;charset=utf-8' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = `${isDesign.value ? 'Design' : 'SRS'}-${view.value.workItemTitle.replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 60)}-v${doc.value.n}.md`
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}
</script>

<template>
  <div>
    <v-alert v-if="view?.drafting" type="info" variant="tonal" density="compact" class="mb-3" icon="mdi-creation-outline" data-testid="ws-drafting">{{ t('workspace.drafting') }}</v-alert>
    <ErrorState v-if="loadFailure && !view" :error="loadFailure" data-testid="load-error" @retry="load" />
    <SkeletonDetail v-else-if="!view || !model" />
    <WorkspaceDesignScreen
      v-else-if="isDesign"
      :view="view"
      :viewing="viewing"
      :model="model"
      :diff="diff"
      :chat="chat"
      :saving="saving"
      :edit-error="editError"
      :doc="doc"
      :note="note"
      @send="send"
      @view="pick"
      @restore="(n: number) => act('restore', { n })"
      @agree="(n: number) => act('agree', { n })"
      @edit="edit"
      @document="makeDocument"
      @close-document="doc.open = false"
      @handoff="handoff"
      @download="download"
      @pin="pin"
      @resolve="(pinId: string) => act(`pins/${pinId}/resolve`)"
      @send-back="sendBack"
      @rebase="act('rebase')"
    />
    <WorkspaceScreen
      v-else
      :view="view"
      :viewing="viewing"
      :model="model"
      :diff="diff"
      :chat="chat"
      :saving="saving"
      :edit-error="editError"
      :doc="doc"
      :load-doc="loadDoc"
      :screens="screens"
      @send="send"
      @view="pick"
      @restore="(n: number) => act('restore', { n, alternativeId: line })"
      @agree="(n: number) => act('agree', { n })"
      @edit="edit"
      @import-answers="act('answers')"
      :load-ask-preview="loadAskPreview"
      @ask="(b: { questionIds: string[]; baseN: number; note?: string }) => act('asks', b)"
      @document="makeDocument"
      @close-document="doc.open = false"
      @handoff="handoff"
      @download="download"
      @sketch="sketch"
      @hand="handScreen"
      @polish="polish"
      @pin="screenPin"
      @pin-action="pinAction"
      @image="(a: string, title: string) => downloadFile(a, title)"
      @line="switchLine"
      @alternative="(b: { name: string; fromN: number }) => act('alternatives', b)"
      @alternative-action="(altId: string, action: string) => act(`alternatives/${altId}`, { action })"
      @resolve="(pinId: string) => act(`pins/${pinId}/resolve`)"
    />
  </div>
</template>
