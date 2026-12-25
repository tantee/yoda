<script setup lang="ts">
import { StepProgress, WORKSPACE_HEARTBEAT_MS, WORKSPACE_POLL_MS, WorkspacePresence, type ChatStep, type WaitingDraft, type WorkspaceAskPreview, type WorkspaceBehind, type WorkspaceCandidate, type WorkspaceDocument, type WorkspaceFullView, type WorkspaceMockDoc, type WorkspaceModel, type WorkspacePresenceInput, type WorkspaceTeamPart, type WorkspaceUndoResult, type ScreenPinInput, type WsDiffEntry, type WsOp } from '@yoda/shared'
import { z } from 'zod'
import { waitingDraftOf } from '~/utils/waitingDraft'
import { promptTaken, workspaceErrorKey } from '~/utils/workspace'
import { liveAction, WORKSPACE_TEAM, type ScreenLockResult } from '~/utils/workspaceTeam'
import { afterEdit, editBase, type EditBase, type OwnEdit } from '~/utils/editQueue'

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
const presentOpen = ref(false)
const oldModel = ref<WorkspaceModel | null>(null)
const diff = ref<WsDiffEntry[] | null>(null)
const chat = reactive({ busy: false, working: [] as ChatStep[], error: '', stopping: false, undoing: false })
/** 1.117.7: a prompt taken back from the chat, put in the composer by the screen. */
const restored = ref<{ text: string; nonce: number } | null>(null)
let restoreNonce = 0
/** The optimistic message while its request runs; it has no server id yet. */
let optimisticId: string | null = null
/** Only the newest chat request may apply its response (undo cancels a running send's stale view). */
let chatSeq = 0
const saving = ref(false)
const editError = ref('')
const doc = reactive({ open: false, loading: false, value: null as WorkspaceDocument | null, busy: false, error: '', waiting: null as WaitingDraft | null })
/** The design workspace's pin and send-back dialog (1.92.0). */
const note = reactive({ busy: false, error: '' })
const isDesign = computed(() => view.value?.kind === 'design')
// 1.98.0: who the viewer is, who is here, and a newer version by someone else (a short note).
const { me } = useMe()
const meId = computed(() => me.value?.id ?? null)
const present = ref<WorkspacePresence[]>([])
const news = ref<{ n: number; name: string; summary: string } | null>(null)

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
let seenSent = false
function take(v: WorkspaceFullView, jump = false) {
  const follow = jump || !view.value || viewing.value === view.value.headN || v.line !== line.value
  // 1.98.0: a newer version made by someone else says so (the changes are marked as every new version's are).
  const before = view.value?.headN
  if (before && v.headN > before && !jump) {
    const head = v.versions.find((x) => x.n === v.headN)
    if (head && head.authorId !== meId.value) news.value = { n: v.headN, name: head.authorName ?? (head.authorKind === 'ai' ? t('workspace.team.ai') : ''), summary: head.summary }
  }
  view.value = v
  present.value = v.present ?? []
  line.value = v.line ?? null
  // 1.106.0: a teammate looked at the task's work: the to-do list's "new since" starts again from here (once a visit).
  if (v.access === 'teammate' && v.taskId && !seenSent) {
    seenSent = true
    void api(`/tasks/${v.taskId}/team/seen`, { method: 'POST' }).catch(() => {})
  }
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

/**
 * The steps of the running turn, live. 1.98.0: core sends a workspace turn's progress to the project's staff, so the
 * whole team watches whoever's turn it is.
 */
let following: string | null = null
function onProgress(payload: unknown) {
  if (!view.value || (!chat.busy && !view.value.turn)) return
  const p = StepProgress.safeParse(payload)
  if (!p.success || p.data.kind !== 'workspace' || p.data.workItemId !== view.value.workItemId) return
  if (p.data.state === 'running' && !following) following = p.data.runId
  if (p.data.runId !== following) return
  chat.working = p.data.steps
}

// ---- 1.98.0: teammates (docs/design/workspace-teammates.md phase 1) ----
const teamPart = computed<WorkspaceTeamPart | null>(() =>
  view.value ? { access: view.value.access, canAgree: view.value.canAgree, team: view.value.team, present: present.value, screenLocks: view.value.screenLocks, editedSinceAgreed: view.value.editedSinceAgreed, turn: view.value.turn } : null,
)
const team = reactive({ busy: false, error: '' })
const streamUp = ref(true)
const here = reactive<WorkspacePresenceInput>({ tab: null, elementId: null, editing: false })
let sent = ''
async function beat(force = false) {
  if (!view.value || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return
  const body = JSON.stringify(here)
  if (!force && body === sent) return
  sent = body
  try {
    present.value = z.array(WorkspacePresence).parse(await api(`/workspaces/${id}/presence`, { method: 'POST', body: { ...here } }))
  } catch {
    // Presence is best effort.
  }
}
function report(p: Partial<WorkspacePresenceInput>) {
  Object.assign(here, p)
  void beat()
}
let readTimer: ReturnType<typeof setTimeout> | null = null
/** Reads the workspace again soon (several events in a burst make one read); not under an open edit. */
function readSoon() {
  if (readTimer) return
  readTimer = setTimeout(() => {
    readTimer = null
    if (here.editing && view.value) {
      // Nothing moves under the person's open edit: the note says a newer version is in; their save is checked.
      void api<WorkspaceFullView>(`/workspaces/${id}`, { query: line.value ? { line: line.value } : {} })
        .then((v) => {
          if (!view.value || v.headN === view.value.headN) return take(v)
          const head = v.versions.find((x) => x.n === v.headN)
          pendingView.value = v
          if (head && head.authorId !== meId.value) news.value = { n: v.headN, name: head.authorName ?? '', summary: head.summary }
        })
        .catch(() => {})
      return
    }
    void load()
  }, 600)
}
const pendingView = ref<WorkspaceFullView | null>(null)
watch(
  () => here.editing,
  (on) => {
    if (!on && pendingView.value) {
      pendingView.value = null
      void load()
    }
  },
)
useLiveEvents(
  (e) => {
    if (e.type === 'ai_step.progress') return onProgress(e.payload)
    if (!view.value) return
    const a = liveAction(e, view.value)
    if (a === 'presence') {
      const r = z.array(WorkspacePresence).safeParse(e.payload?.present)
      if (r.success) present.value = r.data
      return
    }
    if (a === 'turn') {
      if (e.payload?.state === 'ended' && !chat.busy) {
        chat.working = []
        following = null
      }
      return readSoon()
    }
    if (a === 'read') readSoon()
  },
  () => void load(),
  (up) => (streamUp.value = up),
)
let beatTimer: ReturnType<typeof setInterval> | null = null
let pollTimer: ReturnType<typeof setInterval> | null = null
const onVisible = () => {
  if (document.visibilityState === 'visible') void beat(true)
}
onMounted(() => {
  void beat(true)
  beatTimer = setInterval(() => void beat(true), WORKSPACE_HEARTBEAT_MS)
  // While the live stream is down the page looks again every 20 seconds (never under an open edit).
  pollTimer = setInterval(() => {
    if (!streamUp.value && !here.editing && document.visibilityState === 'visible') void load()
  }, WORKSPACE_POLL_MS)
  document.addEventListener('visibilitychange', onVisible)
})
onBeforeUnmount(() => {
  if (beatTimer) clearInterval(beatTimer)
  if (pollTimer) clearInterval(pollTimer)
  if (readTimer) clearTimeout(readTimer)
  document.removeEventListener('visibilitychange', onVisible)
  void api(`/workspaces/${id}/presence`, { method: 'DELETE' }).catch(() => {})
})

async function teamAct(fn: () => Promise<unknown>) {
  team.busy = true
  team.error = ''
  try {
    const v = await fn()
    if (v && typeof v === 'object' && 'id' in v) take(v as WorkspaceFullView)
    else await load()
  } catch (e) {
    team.error = messageOf(e)
  } finally {
    team.busy = false
  }
}
const loadCandidates = () => api<WorkspaceCandidate[]>(`/workspaces/${id}/team/candidates`)
const addTeammate = (personId: string, note: string) => teamAct(() => api<WorkspaceFullView>(`/workspaces/${id}/members`, { method: 'POST', body: { personId, ...(note ? { note } : {}) } }))
const keepTeammate = (personId: string) => teamAct(() => api<WorkspaceFullView>(`/workspaces/${id}/members/${personId}`, { method: 'POST', body: { action: 'keep' } }))
const removeTeammate = (personId: string) => teamAct(() => api(`/workspaces/${id}/members/${personId}`, { method: 'DELETE' }))
const stopTurn = async () => {
  if (chat.stopping) return
  chat.stopping = true
  team.error = ''
  chat.error = ''
  try {
    const v = await api<WorkspaceFullView>(`/workspaces/${id}/turn/stop`, { method: 'POST', query: lineQuery() })
    take(v)
    chat.working = []
    following = null
  } catch (e) {
    team.error = messageOf(e)
    chat.error = messageOf(e)
  } finally {
    chat.stopping = false
  }
}
/** 1.117.7: take back the latest prompt (stopping it if it runs) and put it back in the composer to edit. */
async function undoTurn() {
  if (chat.undoing || !view.value) return
  const latest = [...view.value.messages].reverse().find((m) => m.authorKind === 'person')
  const targetId = latest && latest.authorId === meId.value && latest.id !== optimisticId ? latest.id : undefined
  const mine = ++chatSeq
  chat.undoing = true
  chat.error = ''
  try {
    const r = await api<WorkspaceUndoResult>(`/workspaces/${id}/turn/undo`, { method: 'POST', body: targetId ? { messageId: targetId } : {}, query: lineQuery() })
    if (mine !== chatSeq) return
    take(r.workspace, true)
    chat.busy = false
    chat.working = []
    following = null
    restored.value = { text: r.text, nonce: ++restoreNonce }
  } catch (e) {
    if (mine === chatSeq) chat.error = messageOf(e)
  } finally {
    chat.undoing = false
  }
}

async function lockScreen(screenKey: string, takeOver = false): Promise<ScreenLockResult> {
  try {
    await api(`/workspaces/${id}/screens/${screenKey}/lock`, { method: 'POST', body: { takeOver } })
    return { ok: true }
  } catch (e) {
    const x = e as { data?: { reason?: string; holder?: string } }
    return { ok: false, holder: x.data?.holder ?? '', canTakeOver: x.data?.reason === 'screen_locked' && !!(view.value?.team.canManage || view.value?.canAgree) }
  }
}
function unlockScreen(screenKey: string) {
  void api(`/workspaces/${id}/screens/${screenKey}/lock`, { method: 'DELETE' }).catch(() => {})
}
provide(WORKSPACE_TEAM, { meId, part: teamPart, present, report, lockScreen, unlockScreen })

// 1.94.0: the AI's first draft is running when the BA step just started: look again every few seconds until it is in.
// 1.117.22: the same for a turn this page did not send, or lost the connection to: it goes on in core without the page,
// and its end may fall between the first read and the live stream.
const turnRunning = computed(() => !!view.value && (!!view.value.turn || view.value.ai.busy))
usePollWhile(() => !!view.value?.drafting || (turnRunning.value && !chat.busy), readSoon)
// However the end was learnt (event, poll or answer), the next turn's steps start clean.
watch(
  () => chat.busy || turnRunning.value,
  (on) => {
    if (on) return
    chat.working = []
    following = null
  },
)
// 1.117.21: its mockups come one by one after it. Each one's event has the page read again; this look every few seconds
// is for the last one and for a page without the live stream (never under an open edit).
usePollWhile(() => !!view.value?.autoSketch?.running, () => {
  if (!here.editing) void load()
}, 8000)

async function send(text: string, mentions: string[] = []) {
  if (!view.value) return
  const mine = ++chatSeq
  chat.busy = true
  chat.error = ''
  chat.working = []
  following = null
  // The person's message shows at once; core's answer brings the real list.
  const known = new Set(view.value.messages.map((m) => m.id))
  const tempId = crypto.randomUUID()
  optimisticId = tempId
  view.value = { ...view.value, messages: [...view.value.messages, { id: tempId, authorKind: 'person', authorName: me.value?.displayName ?? null, authorId: meId.value, text, versionN: null, steps: [], alternativeId: line.value, createdAt: new Date().toISOString() }] }
  try {
    const v = await api<WorkspaceFullView>(`/workspaces/${id}/messages`, { method: 'POST', body: { text, alternativeId: line.value, mentions } })
    // Undo took the prompt back meanwhile: its view is newer; drop this stale one.
    if (mine === chatSeq) take(v, true)
  } catch (e) {
    if (mine === chatSeq) {
      await load()
      // Only the connection was lost: core has the prompt and works on (1.117.22), so it is not an error to send again.
      const r = reasonOf(e)
      if (mine === chatSeq && !promptTaken(r.reason, r.status, known, view.value?.messages, meId.value, tempId)) chat.error = messageOf(e)
    }
  } finally {
    // Clear the busy state unless a newer send already owns it (an undo cleared the stale response but the busy).
    if (optimisticId === tempId) {
      optimisticId = null
      chat.busy = false
    }
  }
}

/** This page's edits go out one after another, each on the state it was made on (`utils/editQueue.ts`). */
let edits: Promise<void> = Promise.resolve()
let lastOwn: OwnEdit | null = null
function edit(ops: WsOp[], done: (ok: boolean) => void) {
  const at: EditBase | null = view.value ? { base: view.value.headN, rev: view.value.headRev, line: line.value ?? null } : null
  edits = edits.then(() => sendEdit(ops, done, at))
}

async function sendEdit(ops: WsOp[], done: (ok: boolean) => void, at: EditBase | null) {
  if (!view.value || !at) return done(false)
  const use = editBase(lastOwn, at)
  saving.value = true
  editError.value = ''
  try {
    const r = await api<{ n: number | null; problems: string[]; onBase?: boolean; rev?: string | null; workspace: WorkspaceFullView }>(`/workspaces/${id}/ops`, { method: 'POST', body: { base: use.base, rev: use.rev, ops, alternativeId: use.line } })
    lastOwn = afterEdit(at, use, r)
    take(r.workspace, true)
    done(true)
  } catch (e) {
    lastOwn = null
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
/** 1.117.21: every screen without a picture, sketched in the background; and stopping a run (the pictures so far stay). */
async function sketchRun(path: 'sketch-missing' | 'sketch-stop') {
  screens.busy = true
  screens.error = ''
  try {
    take(await api<WorkspaceFullView>(`/workspaces/${id}/screens/${path}`, { method: 'POST' }))
  } catch (e) {
    screens.error = messageOf(e)
    await load()
  } finally {
    screens.busy = false
  }
}
/** A mock page edited by hand (1.96.0): kept as the screen's next round and a version; refused when the page moved on. */
async function handScreen(input: { screen: string; baseRoundId: string; base: number; rev: string; html: string }, done: (error: string) => void) {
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
    if (r.reason === 'screen_changed' || r.reason === 'screen_busy' || r.reason === 'changed_since' || r.reason === 'screen_locked') await load()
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
  doc.waiting = null
  doc.value = null
  try {
    doc.value = await api<WorkspaceDocument>(`/workspaces/${id}/document`, { method: 'POST', body: { n: view.value.agreedN ?? view.value.headN, intro: true } })
  } catch (e) {
    doc.error = messageOf(e)
  } finally {
    doc.loading = false
  }
}
/** `dropDraft`: what waits in the person's task draft, once they agreed to lose it (409 `draft_changed` lists it). */
async function handoff(dropDraft: string[] = [], outdated?: string) {
  if (!view.value || !doc.value) return
  doc.busy = true
  doc.error = ''
  doc.waiting = null
  try {
    await api(`/workspaces/${id}/handoff`, { method: 'POST', body: { n: doc.value.n, ...(dropDraft.length ? { dropDraft } : {}), ...(outdated ? { outdated } : {}) } })
    const taskId = view.value.taskId
    doc.open = false
    await navigateTo(taskId ? `/todo/${taskId}` : `/work-items/${view.value.workItemId}`)
  } catch (e) {
    doc.waiting = waitingDraftOf(e)
    if (!doc.waiting) doc.error = messageOf(e)
    // It went out of date while it was open: the document now says with what.
    const behind = (e as { data?: { behind?: WorkspaceBehind } }).data?.behind
    if (behind && doc.value) doc.value = { ...doc.value, behind }
  } finally {
    doc.busy = false
  }
}
/** 1.125.1: agrees what is newer than the open document, as it was shown, and makes the document again. */
async function updateDocument(state: string) {
  doc.busy = true
  doc.error = ''
  try {
    take(await api<WorkspaceFullView>(`/workspaces/${id}/document/update`, { method: 'POST', body: { state } }), true)
    await makeDocument()
  } catch (e) {
    const failed = messageOf(e)
    // The workspace moved on since it was shown: the document says again what is newer.
    if (reasonOf(e).reason === 'changed_since') await makeDocument()
    doc.error = failed
  } finally {
    doc.busy = false
  }
}
function download(markdown: string) {
  if (!doc.value || !view.value) return
  const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = `${isDesign.value ? 'Design' : 'SRS'}-${view.value.workItemTitle.replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 60)}-v${doc.value.n}.md`
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}
</script>

<template>
  <div>
    <v-alert v-if="view?.drafting" type="info" variant="tonal" density="compact" class="mb-3" icon="mdi-creation-outline" data-testid="ws-drafting">{{ t(view?.kind === 'design' ? 'workspace.design.drafting' : 'workspace.drafting') }}</v-alert>
    <v-alert v-if="view?.autoSketch?.running" type="info" variant="tonal" density="compact" class="mb-3" icon="mdi-image-multiple-outline" data-testid="ws-sketching">
      <div class="d-flex align-center ga-2 flex-wrap">
        <span>{{ t('workspace.sketchingRun', { n: view.autoSketch.screens.length }) }}</span>
        <v-btn v-if="view.canEdit" size="small" variant="outlined" color="error" prepend-icon="mdi-stop" class="ml-auto" :disabled="screens.busy" data-testid="ws-sketching-stop" @click="sketchRun('sketch-stop')">{{ t('workspace.team.stop') }}</v-btn>
      </div>
    </v-alert>
    <ErrorState v-if="loadFailure && !view" :error="loadFailure" data-testid="load-error" @retry="load" />
    <template v-if="view && teamPart">
      <WorkspaceTeamBar
        class="mb-3"
        :part="teamPart"
        :present="present"
        :me-id="meId"
        :busy="team.busy"
        :error="team.error"
        :offline="!streamUp"
        :load-candidates="loadCandidates"
        @add="addTeammate"
        @remove="removeTeammate"
        @keep="keepTeammate"
        @stop="stopTurn"
      />
      <v-alert v-if="news" type="info" variant="tonal" density="compact" class="mb-3" closable icon="mdi-account-edit-outline" data-testid="ws-news" @click:close="news = null">
        <div class="d-flex align-center ga-2 flex-wrap">
          <span>{{ pendingView ? t('workspace.team.newVersionEditing', { n: news.n, name: news.name }) : t('workspace.team.newVersion', { n: news.n, name: news.name, summary: news.summary }) }}</span>
          <v-btn v-if="!pendingView && viewing === view.headN" size="small" variant="text" color="primary" class="ml-auto" @click="pick(news.n); news = null">{{ t('workspace.team.showChanges') }}</v-btn>
        </div>
      </v-alert>
    </template>
    <!-- Its own chain (1.99.2): chained onto the team bar above, the workspace rendered only when there was no team. -->
    <SkeletonDetail v-if="!view || !model" />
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
      :restored="restored"
      @send="send"
      @stop="stopTurn"
      @undo="undoTurn"
      @view="pick"
      @restore="(n: number) => act('restore', { n })"
      @agree="(n: number) => act('agree', { n })"
      @edit="edit"
      @document="makeDocument"
      @present="presentOpen = true"
      @close-document="doc.open = false"
      @handoff="handoff"
      @update-document="updateDocument"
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
      :restored="restored"
      @send="send"
      @stop="stopTurn"
      @undo="undoTurn"
      @view="pick"
      @restore="(n: number) => act('restore', { n, alternativeId: line })"
      @agree="(n: number) => act('agree', { n })"
      @edit="edit"
      @import-answers="act('answers')"
      :load-ask-preview="loadAskPreview"
      @ask="(b: { questionIds: string[]; baseN: number; note?: string }) => act('asks', b)"
      @document="makeDocument"
      @present="presentOpen = true"
      @close-document="doc.open = false"
      @handoff="handoff"
      @update-document="updateDocument"
      @download="download"
      @sketch="sketch"
      @sketch-all="sketchRun('sketch-missing')"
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
    <PresentationDialog v-if="viewing" v-model="presentOpen" :path="`/workspaces/${id}`" :n="viewing" />
  </div>
</template>
