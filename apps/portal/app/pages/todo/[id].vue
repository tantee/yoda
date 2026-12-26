<script setup lang="ts">
import { APPROVAL_REASONS, approvalReasonLabel, composeResultText, isDesignApproval, type ApprovalReason, type Attachment, type Conversation, type ProjectDetail, type RequirementsData, type TaskDraftResponse, type TaskInput, type TaskTeam, type TaskViewData, type TaskWithContext, type VerifyData, type WorkItemDetail, type WorkspaceCandidate } from '@yoda/shared'
import { workspaceErrorKey } from '~/utils/workspace'
import { localized } from '~/utils/localized'
import { requesterTaskKind, taskViewFor } from '~/utils/requests'
import { shownTaskState, waitingFor, workingRunner } from '~/utils/runners'
import { closestReason, waitFix, waitSummary } from '~/utils/runnerQueue'
import { errorKind, lostAccess } from '~/utils/stateView'
import { taskCrumbs } from '~/utils/todo'
import { pickedStep, reviewSteps } from '~/utils/stepReview'
import { checklistCases } from '~/utils/testCases'
import { applyAiDraft, checkItems, draftInForm, formViewOf, galleryImages, implementerIsPerson, initialViewData, inputAnchor, mergeDraft, nextAction, plainBriefing, type ViewStart } from '~/utils/taskView'
import { kudosPayload as kudosToSend, mayPraise, type KudosDraft } from '~/utils/motivation'

// The trail comes from the task itself (staff: project › work item; requesters: their request).
definePageMeta({ crumbs: [] })

const { t, te, locale } = useI18n()
const { me } = useMe()
const route = useRoute()
const api = useApi()
const { dateTime, date, relative } = useDateFormat()
const { refresh: refreshCounts } = useCounts()
const id = route.params.id as string

const task = ref<TaskWithContext | null>(null)
/** The requirements workspace of this task (1.89.0): opened (created on first open) and shown on its own page. */
const openingWorkspace = ref(false)
const workspaceError = ref('')
async function openWorkspace() {
  openingWorkspace.value = true
  workspaceError.value = ''
  try {
    const r = await api<{ id: string }>(`/tasks/${id}/workspace`, { method: 'POST' })
    await navigateTo(`/workspaces/${r.id}`)
  } catch (e) {
    // A review of a design that has not been drafted yet (1.92.0) says so; anything else is a retry.
    const reason = (e as { data?: { reason?: string } }).data?.reason
    workspaceError.value = t(reason === 'no_workspace' ? 'workspace.error.noWorkspace' : 'workspace.taskCard.failed')
  } finally {
    openingWorkspace.value = false
  }
}
/**
 * 1.90.3: a BA's requirements task of an item on a workflow version from before 1.89.0 has no workspace; its PM, an
 * admin or its assignee turns it on (recorded as `workspace.enabled`), then it opens as on a new item.
 */
async function enableWorkspace() {
  openingWorkspace.value = true
  workspaceError.value = ''
  try {
    const r = await api<{ id: string }>(`/tasks/${id}/workspace/enable`, { method: 'POST' })
    await navigateTo(`/workspaces/${r.id}`)
  } catch (e) {
    // 1.95.1: the design's AI draft before its review is open, or a design another live task holds, says so.
    const reason = (e as { data?: { reason?: string } }).data?.reason
    const design = workspaceKind.value === 'design'
    workspaceError.value = t(
      design && reason === 'no_design_task' ? 'workspace.design.taskCard.noDesignTask'
        : design && reason === 'workspace_bound' ? 'workspace.design.taskCard.workspaceBound'
          : design ? 'workspace.design.taskCard.enableFailed' : 'workspace.taskCard.enableFailed',
    )
  } finally {
    openingWorkspace.value = false
  }
}
const project = ref<ProjectDetail | null>(null)
const workItem = ref<WorkItemDetail | null>(null)
const loadError = ref('')
const loadFailure = ref<unknown>(null)
/** The side panels' own requests: a failure shows in that panel, never on the whole page. */
const projectFailure = ref<unknown>(null)
const workItemFailure = ref<unknown>(null)
const notFound = ref(false)
const error = ref('')
const busy = ref(false)
const text = ref('')
const attached = ref<Attachment[]>([])
const attachOpen = ref(false)
const intakeId = ref<string | null>(null)
const raiseOpen = ref(false)
const presentOpen = ref(false)
const assignOpen = ref(false)
const changesOpen = ref(false)
const changesReason = ref('')
const changesError = ref('')
const changesKind = ref<ApprovalReason | null>(null)
/** The earlier step the item goes back to; '' redoes the work in this step. */
const changesStep = ref('')

/**
 * Requesters, and staff who see this task only as its requester (outside the project), get a trimmed view:
 * no project, work item or staff controls; uploads go to their own conversation.
 */
const view = computed(() => taskViewFor(me.value, task.value))
const staff = computed(() => !view.value.requesterView)
const title = computed(() => (task.value ? localized(task.value.title, locale.value) : ''))
/** Requester view (proposal §8.3): what the task asks of them, in plain words; no type, state or priority. */
const askKind = computed(() => (task.value ? requesterTaskKind(task.value) : 'question'))
const pageTitle = computed(() => (staff.value ? title.value : t(`requests.kind.${askKind.value}`)))
useBreadcrumb(() =>
  task.value
    ? taskCrumbs({ ...task.value, title: title.value }, { requesterView: view.value.requesterView, isStaff: !!me.value?.isStaff }, t)
    : [],
)

const isAssignee = computed(() => !!task.value?.assigneeId && task.value.assigneeId === me.value?.id)
const isPm = computed(() => !!project.value?.members.some(m => m.personId === me.value?.id && m.roles.includes('PM')))
const isDev = computed(() => !!project.value?.members.some(m => m.personId === me.value?.id && m.roles.includes('DEV')))
const isProjectMember = computed(() => !!project.value?.members.some(m => m.personId === me.value?.id))
const agentPanel = ref<{ reload: () => Promise<void> } | null>(null)
const canManage = computed(() => staff.value && (!!me.value?.isAdmin || isPm.value))
const active = computed(() => ['proposed', 'open', 'in_progress', 'submitted'].includes(task.value?.state ?? ''))
const workable = computed(() => task.value?.state === 'open' || task.value?.state === 'in_progress')
/** What to do about the closest runner's reason to wait (1.128.1): a runner set to work by hand needs its command. */
const runnerFix = computed(() => {
  const reasons = task.value?.waitReasons ?? []
  const r = reasons.some(x => x.code === 'ready') ? null : closestReason(reasons)
  return r && task.value ? waitFix(r, t, task.value.id) : null
})
const designApproval = computed(() => staff.value && !!task.value && isDesignApproval({ ...task.value, key: task.value.templateTaskKey }))
const isDecision = computed(() => task.value?.type === 'review' || task.value?.type === 'approval')
/**
 * 1.106.0: the task's people (owner and teammates). A teammate contributes (the workspace, the chat, discussions,
 * comments) but only the owner hands the task in.
 */
const team = ref<TaskTeam | null>(null)
const teamBusy = ref(false)
const teamError = ref('')
const isTeammate = computed(() => team.value?.me === 'teammate')
let seenSent = false
async function loadTeam() {
  try {
    team.value = await api<TaskTeam>(`/tasks/${id}/team`)
    // "What changed since I last looked" on the to-do list starts again from this visit.
    if (team.value.me === 'teammate' && !seenSent) {
      seenSent = true
      void api(`/tasks/${id}/team/seen`, { method: 'POST' }).then(() => refreshCounts()).catch(() => {})
    }
  } catch {
    team.value = null
  }
}
async function teamAct(fn: () => Promise<TaskTeam | unknown>) {
  teamBusy.value = true
  teamError.value = ''
  try {
    const r = await fn()
    if (r && typeof r === 'object' && 'members' in r) team.value = r as TaskTeam
    else await loadTeam()
  } catch (e) {
    const x = e as { data?: { reason?: string }; statusCode?: number }
    teamError.value = t(workspaceErrorKey(x.data?.reason, x.statusCode))
  } finally {
    teamBusy.value = false
  }
}
const loadCandidates = () => api<WorkspaceCandidate[]>(`/tasks/${id}/team/candidates`)
const addTeammate = (personId: string, note: string) => teamAct(() => api<TaskTeam>(`/tasks/${id}/team`, { method: 'POST', body: { personId, ...(note ? { note } : {}) } }))
const keepTeammate = (personId: string) => teamAct(() => api<TaskTeam>(`/tasks/${id}/team/${personId}`, { method: 'PATCH', body: { action: 'keep' } }))
const noteTeammate = (personId: string, note: string) => teamAct(() => api<TaskTeam>(`/tasks/${id}/team/${personId}`, { method: 'PATCH', body: { note } }))
const removeTeammate = (personId: string) => teamAct(async () => {
  await api(`/tasks/${id}/team/${personId}`, { method: 'DELETE' })
  if (personId === me.value?.id) void refreshCounts()
})
const myPart = computed(() => team.value?.members.find(m => m.personId === me.value?.id)?.note ?? null)

const canRaise = computed(() => staff.value && active.value && (isAssignee.value || canManage.value || isTeammate.value))
const isSa = computed(() => !!project.value?.members.some(m => m.personId === me.value?.id && m.roles.includes('SA')))
/**
 * 1.90.3 / 1.95.1: core says which workspace this task may turn on (`enableWorkspace`: the requirements workspace on an
 * item from before 1.89.0, the design workspace on one from before 1.92.0); its PM, an admin or its assignee, and for a
 * design an SA of the project too, may press it.
 */
const canEnableWorkspace = computed(() => {
  const kind = task.value?.enableWorkspace
  if (!staff.value || !task.value || !kind || task.value.workspace || task.value.draftWorkspace) return false
  return isAssignee.value || isPm.value || !!me.value?.isAdmin || (kind === 'design' && isSa.value)
})
/** The workspace the card is about: the task's own, the one its draft seeds, or the one it may turn on. */
const workspaceKind = computed(() => task.value?.workspace ?? task.value?.draftWorkspace ?? (canEnableWorkspace.value ? task.value?.enableWorkspace : undefined) ?? null)
/**
 * 1.102.0: the work item's steps for the stepper, and the step whose output shows beside the task (`?step=`, so the
 * browser's back closes it and a link opens it).
 */
const stepList = computed(() => (workItem.value ? reviewSteps(workItem.value.steps, workItem.value.tasks) : []))
const reviewing = computed(() => {
  const key = pickedStep(stepList.value, route.query.step)
  return key && key !== task.value?.stepKey ? key : null
})
function reviewStep(key: string | null) {
  const query = { ...route.query }
  if (key) query.step = key
  else delete query.step
  void navigateTo({ path: route.path, query }, { replace: true })
}
const showConfirm = computed(() => canManage.value && task.value?.state === 'proposed' && !!task.value.proposedAssigneeId)

let seq = 0
async function load() {
  const mine = ++seq
  try {
    const loaded = await api<TaskWithContext>(`/tasks/${id}`)
    if (mine !== seq) return
    task.value = loaded
    loadError.value = ''
    loadFailure.value = null
    notFound.value = false
    if (designApproval.value) void designReview.load()
    else if (loaded.type !== 'ai' && workable.value) void aiDraft.load()
    if (!staff.value) void loadIntake()
    else {
      // Staff only: the project (members, PM role) and the work item (steps, dates) for the side panel.
      let pFail: unknown = null
      let wFail: unknown = null
      const [p, w] = await Promise.all([
        project.value
          ? Promise.resolve(project.value)
          : api<ProjectDetail>(`/projects/${loaded.projectId}`).catch((e: unknown) => {
              pFail = e
              return null
            }),
        api<WorkItemDetail>(`/work-items/${loaded.workItemId}`).catch((e: unknown) => {
          wFail = e
          return null
        }),
      ])
      if (mine !== seq) return
      project.value = p
      // A reload that fails keeps what the panel showed and says so, unless access is gone (403/404, security review L2):
      // then the item, and the step review that reads it, go.
      if (w || !workItem.value || lostAccess(wFail)) workItem.value = w
      projectFailure.value = pFail
      workItemFailure.value = wFail
      void agentPanel.value?.reload()
      void loadTeam()
    }
  } catch (e) {
    if (mine === seq) {
      // Access gone (403/404): nothing of the task stays on screen; the page shows the not-found / no-access state.
      if (lostAccess(e)) {
        task.value = null
        workItem.value = null
      }
      notFound.value = errorKind(e).status === 404
      loadError.value = t(errorKey(e))
      loadFailure.value = e
    }
  }
}

let timer: ReturnType<typeof setTimeout> | null = null
function loadSoon() {
  if (timer) clearTimeout(timer)
  timer = setTimeout(load, 200)
}
onBeforeUnmount(() => {
  if (timer) clearTimeout(timer)
})

/** Runs a task action; true when it went through. */
async function act(path: string, body?: Record<string, unknown>): Promise<boolean> {
  error.value = ''
  busy.value = true
  try {
    const updated = await api<TaskWithContext>(`/tasks/${id}/${path}`, { method: 'POST', body })
    seq++ // drop any in-flight older load
    task.value = updated
    if (path !== 'start') {
      // Starting keeps the draft text and uploads; only a submit consumes them.
      text.value = ''
      attached.value = []
      draftFileIds.value = []
      attachOpen.value = false
    }
    void refreshCounts()
    return true
  } catch (e) {
    error.value = t(errorKey(e), errorParams(e, t))
    // Files reached the draft after this page last looked: show them, so the next submit sends what the person sees.
    // 404: one of them is gone (removed in another tab), and its id must not go with the next submit either.
    const gone = path === 'submit' && errorKind(e).status === 404
    if (gone || (e as { data?: { reason?: string } })?.data?.reason === 'draft_changed') {
      const before = attachmentIds()
      await refreshDraftFiles()
      if (gone && before.some(x => !attachmentIds().includes(x))) error.value = t('errors.draftFileGone')
    }
    await load() // drop stale action buttons
    return false
  } finally {
    busy.value = false
  }
}

const start = () => act('start')
const attachmentIds = () => attached.value.map(a => a.id)

/** 1.117.11: draft files from the outside panel / hand-back link join the task page's attachments and submit. */
const draftFileIds = ref<string[]>([])
const { removeDraftFile } = useUpload()
function syncDraftFiles(files: Attachment[]) {
  const ids = new Set(files.map(f => f.id))
  for (const old of draftFileIds.value) if (!ids.has(old)) attached.value = attached.value.filter(a => a.id !== old)
  for (const f of files) if (!attached.value.some(a => a.id === f.id)) attached.value.push(f)
  draftFileIds.value = [...ids]
}
const outsidePanel = ref<{ refresh: () => Promise<void> } | null>(null)
async function refreshDraftFiles() {
  try {
    const { draft: now } = await api<TaskDraftResponse>(`/tasks/${id}/draft`)
    syncDraftFiles(now?.attachments ?? [])
  } catch {
    // The files on screen stay; the server still refuses a submit that leaves one out.
  }
  void outsidePanel.value?.refresh()
}
async function removeFromDraft(a: Attachment) {
  try {
    await removeDraftFile(id, a.id)
  } catch (e) {
    error.value = t((e as { key?: string }).key ?? 'errors.generic')
  }
  await refreshDraftFiles()
}

/**
 * Task views phase A (docs/design/task-views-proposal.md): the task's form (requirements, questions, test cases), the
 * done-when items, the one next action and the plain briefing. The form's fields go back as `result.data`; the server
 * composes `result.text` from them and the person's own text (D1). What is typed is saved as a draft (D12).
 */
const lang = computed(() => (locale.value === 'en' ? 'en' : 'th'))
const formView = computed(() => (task.value ? formViewOf(task.value, !staff.value) : null))
const viewData = ref<TaskViewData | null>(null)
const ticked = ref<number[]>([])
const workTab = ref<'form' | 'text'>('form')
/** AI drafts whose prose the person chose to read although its fields fill the form below (1.62). */
const shownDrafts = reactive(new Set<string>())
/** The requirements step shows the draft's fields in the form, and its prose only when the fields did not validate. */
function foldedDraft(input: TaskInput): boolean {
  return staff.value && isAssignee.value && workable.value && draftInForm(input, formView.value)
}
const items = computed(() => (task.value && task.value.type !== 'ai' ? checkItems(task.value, viewData.value, ticked.value, locale.value) : []))
const nextText = computed(() => {
  const n = task.value && task.value.type !== 'ai' ? nextAction(task.value, items.value, { assignee: isAssignee.value, requester: !staff.value }) : null
  return n ? t(n.key, n.params ?? {}) : null
})
/** The how-to steps of the task's view, from i18n (`taskView.how.<view>.s1…`). */
const howSteps = computed(() => {
  const v = formView.value ?? (task.value && (task.value.type === 'review' || task.value.type === 'approval') ? 'approval' : 'text')
  const who = staff.value ? '' : '.requester'
  return [1, 2, 3, 4].map(n => `taskView.how.${v}${who}.s${n}`).filter(k => te(k)).map(k => t(k))
})
const briefing = computed(() =>
  task.value
    ? plainBriefing(task.value, { description: staff.value ? workItem.value?.description : null, items: items.value, how: howSteps.value, locale: locale.value, withheldWhy: t('taskView.briefing.withheldWhy') })
    : null,
)
const exampleText = computed(() => {
  if (!task.value) return ''
  if (task.value.example) return localized(task.value.example, locale.value)
  const k = `taskView.example.${formView.value ?? 'none'}.text`
  return te(k) ? t(k) : ''
})
const exampleTips = computed(() => [1, 2, 3].map(n => `taskView.example.${formView.value ?? 'none'}.tip${n}`).filter(k => te(k)).map(k => t(k)))

/** The AI briefing and ถาม AI (phase B): asked for once the task is loaded; the plain briefing shows meanwhile. */
const aiBrief = useTaskBriefing(id)
const briefingContext = computed(() => (task.value && staff.value ? { workItemId: task.value.workItemId, projectId: task.value.projectId } : undefined))
watch(() => task.value?.id, (v) => {
  if (v && task.value?.type !== 'ai') void aiBrief.load()
})
/** A question that needs the code or a long look: the agent task panel below the page. */
function toAgentPanel() {
  document.querySelector('[data-testid="agent-panel"]')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

const draft = useTaskDraft(id, () => (isAssignee.value && workable.value ? { data: viewData.value, text: text.value, checks: ticked.value } : null))
let setUpFor = '' // the task (and its round) the work card was filled for
let armed = false // draft saving starts once the card is filled
async function setUpWork() {
  const tk = task.value
  if (!tk || !isAssignee.value || !workable.value) return
  const round = `${tk.id}:${tk.feedback ?? ''}`
  if (setUpFor === round) return
  setUpFor = round
  armed = false
  workReady.value = false
  const saved = await draft.load()
  if (task.value?.id !== tk.id) return
  // A task sent back starts from what was sent last time; a saved draft wins over both.
  viewData.value = mergeDraft(mergeDraft(initialViewData(tk, !staff.value, viewStart()), tk.result?.data), saved?.data)
  if (saved) {
    if (!text.value.trim()) text.value = saved.text
    ticked.value = saved.checks.filter(i => i < tk.checklist.length)
    syncDraftFiles(saved.attachments ?? [])
  }
  workTab.value = formView.value ? 'form' : 'text'
  pristine.value = saved || tk.result?.data ? null : work()
  beforeAi.value = null
  workReady.value = true
  await nextTick()
  armed = true
}

/**
 * The AI's draft of this task (docs/design/task-ai-draft.md), in its own card. It fills the form by itself only when
 * the person first opens a form task they have not touched; a decision, and a plain text result (sent without a
 * preview), wait for their click. The person always submits.
 */
const aiDraft = useTaskAiDraft(id)
/** The approval of a design has the deep review with its questions instead of a draft (docs/design/design-review-qa.md). */
const designReview = useDesignReview(id)
/** Said beside the decision, never in its way: what the design review still has open. */
const designOpen = computed(() => {
  const r = designApproval.value ? designReview.data.value : null
  if (!r) return ''
  const say = (key: string, n?: number) => t(`taskView.designReview.beforeApprove.${key}`, { n })
  return [
    r.state === 'pending' ? say('pending') : r.openCount ? say('open', r.openCount) : r.stale ? say('stale') : '',
    ['queued', 'running'].includes(r.runner.state) ? say('runner') : '',
  ].filter(Boolean).join(' ')
})
const workReady = ref(false) // the work card is filled: what the person had saved is known
type Work = { data: TaskViewData | null; text: string }
/** The work card as it stood when set up empty; null once there was something of the person's in it. */
const pristine = ref<string | null>(null)
/** What the AI's draft replaced, until the person changes something again. */
const beforeAi = ref<{ was: Work; now: string } | null>(null)
const work = () => JSON.stringify({ data: viewData.value, text: text.value })
const typed = computed(() => work() !== pristine.value)
const aiFields = computed(() => (task.value ? applyAiDraft(initialViewData(task.value, !staff.value, viewStart()), aiDraft.data.value?.draft?.data) : null))
const canUndoAi = computed(() => !!beforeAi.value && beforeAi.value.now === work())
function useAiDraft() {
  const d = aiDraft.data.value?.draft
  if (!d || !task.value) return
  const was: Work = JSON.parse(work())
  // The fields fill the form; the words beside them stay in the card to read. Without fields, the words are the draft.
  if (aiFields.value) {
    viewData.value = aiFields.value
    workTab.value = 'form'
  }
  else {
    text.value = d.text || composeResultText(d.data, '', lang.value)
    if (formView.value && formView.value !== 'approval') workTab.value = 'text'
  }
  beforeAi.value = { was, now: work() }
}
function undoAiDraft() {
  if (!beforeAi.value || !canUndoAi.value) return
  viewData.value = beforeAi.value.was.data
  text.value = beforeAi.value.was.text
  beforeAi.value = null
}
let firstAnswer = true // only the answer the page opened with may fill the form: nothing appears under the person's hands later
// A runner's reading of the code ended (or began): the card that offers it follows (1.128.1).
watch(() => aiDraft.data.value?.state, (_, before) => {
  if (before && task.value?.type === 'review') void outsidePanel.value?.refresh()
})
watch([() => aiDraft.data.value, workReady], ([d, ready]) => {
  if (!d || !ready || !firstAnswer) return
  firstAnswer = false
  if (d.state === 'ready' && d.mine && staff.value && !isDecision.value && aiFields.value && !typed.value) useAiDraft()
})
watch(() => [task.value?.id, task.value?.state, isAssignee.value, staff.value], () => void setUpWork())
watch([viewData, text, ticked], () => {
  if (armed) draft.schedule()
}, { deep: true })
/** วางผลงาน (1.86) put a result made outside Yoda in the draft: fill the form from it. */
function takePasted() {
  text.value = ''
  resetWork()
  void setUpWork()
}
function resetWork() {
  draft.reset()
  setUpFor = ''
  armed = false
  viewData.value = null
  ticked.value = []
  workReady.value = false
  pristine.value = null
  beforeAi.value = null
}
function toggleCheck(i: number) {
  ticked.value = ticked.value.includes(i) ? ticked.value.filter(x => x !== i) : [...ticked.value, i].sort((a, b) => a - b)
}

/** What a form starts from in the reader's language: the intake chips to fill and the runbook's default steps. */
function viewStart(): ViewStart {
  const keys = ['type', 'system', 'requester', 'urgency', 'users', 'wantedBy']
  return {
    lang: lang.value,
    intakeChips: keys.map(key => ({ key, label: t(`taskView.intake.chip.${key}`) })),
    deploySteps: [1, 2, 3, 4, 5].map(n => `taskView.deploy.default.s${n}`).filter(k => te(k)).map(k => t(k)),
  }
}

/** Phase C views: what each form shows beside its fields, all read from the task as the viewer sees it. */
const designInput = computed(() => {
  const inputs = task.value?.inputs ?? []
  return inputs.find(i => i.kind === 'design') ?? inputs[inputs.length - 1] ?? null
})
const designText = computed(() => designInput.value?.result.text ?? '')
/** 1.95.1: a document handed in from a workspace (the hand-off alone sets `result.workspace`) shows its diagrams drawn. */
const designDiagrams = computed(() => !!designInput.value?.result.workspace)
const images = computed(() => (task.value ? galleryImages(task.value.inputs, attached.value) : []))
const requirementsInput = computed(() => (task.value?.inputs ?? []).map(i => i.result.data).find((d): d is RequirementsData => d?.view === 'requirements') ?? null)
/** ตรวจโค้ด: the comments the reviewer wrote, sent to the AI with "request changes". */
const toDeveloper = computed(() => implementerIsPerson(task.value?.inputs ?? []))
const reviewComments = computed(() => (viewData.value?.view === 'code-review' ? viewData.value.comments.filter(c => c.text.trim()).length : 0))
/** A decision view's fields go with the decision (approve and request changes alike); the อนุมัติ view sends its reason chip only. */
const decisionData = computed(() => (viewData.value && viewData.value.view !== 'approval' ? viewData.value : null))

/** Verify: the checklist edits the view's cases. */
const cases = computed(() => (formView.value === 'verify' && task.value ? checklistCases(task.value.inputs, !staff.value) : []))
const verifyMarks = computed({
  get: () => (viewData.value?.view === 'verify' ? viewData.value.cases : []),
  set: (marks) => {
    viewData.value = { ...(viewData.value as VerifyData), cases: marks }
  },
})

const previewOpen = ref(false)
/** The preview is of an approval (a decision view's fields go with it) rather than a submit. */
const previewApprove = ref(false)
const previewText = computed(() => composeResultText(viewData.value, text.value, lang.value, previewApprove.value ? 'approve' : undefined))
const unmet = computed(() => items.value.filter(i => !i.done))
/** A form, or any done-when item, shows what will be sent first; plain text goes straight away. */
function submit() {
  previewApprove.value = false
  if (viewData.value || items.value.length) previewOpen.value = true
  else void send()
}
async function send() {
  if (previewApprove.value) return void approveNow()
  const body: Record<string, unknown> = { text: text.value, attachmentIds: attachmentIds() }
  if (decisionData.value) Object.assign(body, { data: decisionData.value, lang: lang.value })
  const ok = await act('submit', body)
  previewOpen.value = false
  if (ok) resetWork()
}
/** A decision view (design, code review, intake, acceptance) shows what goes with the approval first; unmet items warn (D7). */
function approve() {
  if (decisionData.value) {
    previewApprove.value = true
    previewOpen.value = true
  }
  else void approveNow()
}
async function approveNow() {
  const body: Record<string, unknown> = { text: text.value, decision: 'approve', attachmentIds: attachmentIds() }
  if (decisionData.value) Object.assign(body, { data: decisionData.value, lang: lang.value })
  if (kudosPayload.value) body.kudos = kudosPayload.value
  const ok = await act('submit', body)
  previewOpen.value = false
  if (ok) resetWork()
}
/**
 * ทำได้ดี / ขอบคุณทีม (task views §6.2, D9): offered with an approval when there is someone to praise (an earlier task
 * done by a person; the requester thanks the team), sent only when switched on with a tag or a note.
 */
const kudos = ref<KudosDraft>({ on: false, tags: [], note: '' })
const kudosKind = computed<'kudos' | 'thanks'>(() => (staff.value ? 'kudos' : 'thanks'))
const canPraise = computed(() => isDecision.value && mayPraise(staff.value, task.value?.inputs ?? []))
const kudosPayload = computed(() => (canPraise.value ? kudosToSend(kudos.value) : null))
watch(() => task.value?.id, () => {
  kudos.value = { on: false, tags: [], note: '' }
})
const reasonChips = computed(() => (staff.value && isDecision.value && !decisionData.value ? APPROVAL_REASONS.map(r => ({ value: r, label: approvalReasonLabel(r, lang.value) })) : []))
const copyInput = (input: TaskInput) => {
  text.value = input.result.text
}
const confirmTask = () => act('confirm')

const changesSteps = computed(() => {
  const options = task.value?.sendBack?.options ?? []
  return options.length ? [...options.map(o => ({ value: o.key, title: localized(o.name, locale.value) })), { value: '', title: t('task.redoInStep') }] : []
})
const changesStepUsed = computed(() => task.value?.sendBack?.options.find(o => o.key === changesStep.value) ?? null)

function openChanges() {
  // ตรวจโค้ด: the comments go as the change request; a short line of the reviewer's own leads them.
  changesReason.value = text.value || (reviewComments.value ? t('taskView.codeReview.sendReason', { n: reviewComments.value }) : '')
  changesKind.value = null
  changesStep.value = task.value?.sendBack?.auto ?? ''
  changesError.value = ''
  changesOpen.value = true
}
async function sendChanges() {
  if (!changesReason.value.trim()) {
    changesError.value = t('task.changesReasonRequired')
    return
  }
  changesError.value = ''
  text.value = changesReason.value
  const body: Record<string, unknown> = { text: changesReason.value, decision: 'changes', attachmentIds: attachmentIds() }
  // อนุมัติ view: the reason chosen goes with it, and leads the text the requester of the change reads (D1). Another
  // decision view sends its fields (the design's verdicts, the review's comments for the AI…).
  if (decisionData.value) Object.assign(body, { data: decisionData.value, lang: lang.value })
  else if (changesKind.value) Object.assign(body, { data: { view: 'approval', version: 1, reason: changesKind.value }, lang: lang.value })
  if (changesSteps.value.length) body.sendBackToStep = changesStep.value || null
  const ok = await act('submit', body)
  if (ok) {
    changesOpen.value = false
    resetWork()
  }
  else {
    // Shown once, in the dialog the person is looking at.
    changesError.value = error.value
    error.value = ''
  }
}

function onAssigned(updated: TaskWithContext) {
  seq++
  task.value = updated
  void refreshCounts()
}

async function loadIntake() {
  if (intakeId.value) return
  try {
    intakeId.value = (await api<Conversation>('/conversations/personal')).id
  } catch {
    intakeId.value = null // upload is hidden; the answer can still be sent as text
  }
}

onMounted(load)
useLiveEvents((e) => {
  if (e.taskId === id || e.workItemId === task.value?.workItemId) loadSoon()
}, loadSoon)
</script>

<template>
  <div>
    <template v-if="loadError && !task">
      <EmptyState v-if="notFound" wisdom="notFound" :title="t('todo.notFound')" :text="t('todo.notFoundText')" icon="mdi-clipboard-remove-outline" data-testid="load-error">
        <v-btn v-if="me?.isStaff" color="primary" variant="flat" to="/todo">{{ t('todo.back') }}</v-btn>
        <v-btn v-else color="primary" variant="flat" to="/requests">{{ t('requests.back') }}</v-btn>
      </EmptyState>
      <ErrorState v-else :error="loadFailure" class="mb-4" data-testid="load-error" @retry="load" />
    </template>
    <v-alert v-else-if="loadError" type="error" class="mb-4" data-testid="load-error">{{ loadError }}</v-alert>
    <SkeletonDetail v-else-if="!task" />

    <template v-if="task">
      <PageHeader :title="pageTitle">
        <template v-if="staff" #context>
          <StatusChip kind="task" :value="shownTaskState(task)" data-testid="state-chip" />
          <StatusChip kind="taskType" :value="task.type" />
          <PriorityMark :priority="task.workItemPriority" data-testid="priority-chip" />
        </template>
        <template v-if="canRaise || isDecision" #actions>
          <v-btn v-if="isDecision" variant="text" prepend-icon="mdi-presentation" data-testid="task-present" @click="presentOpen = true">{{ t('presentation.open') }}</v-btn>
          <v-btn v-if="canRaise" variant="outlined" prepend-icon="mdi-forum-outline" data-testid="raise-btn" @click="raiseOpen = true">
            {{ t('workItems.raiseDiscussion') }}
          </v-btn>
        </template>
        <template #meta>
          <template v-if="!staff">
            <span v-if="askKind === 'question'" class="font-weight-medium" data-testid="requester-task-title">{{ title }}</span>
            <NuxtLink :to="`/requests/${task.workItemId}`" class="d-inline-flex align-center ga-1" data-testid="requester-context">
              <v-icon icon="mdi-clipboard-text-outline" size="16" aria-hidden="true" />{{ task.workItemTitle }}
            </NuxtLink>
          </template>
          <template v-else>
            <span class="task-origin" data-testid="task-origin">
              <ProjectMark :id="task.projectId" :name="task.projectName" :to="`/projects/${task.projectId}`" />
              <v-icon icon="mdi-chevron-right" size="14" aria-hidden="true" class="task-origin__sep" />
              <template v-if="workItem?.phase">
                <NuxtLink :to="`/work-items/${workItem.phase.parentId}`" class="task-origin__link" :title="workItem.phase.parentTitle">{{ workItem.phase.parentTitle }}</NuxtLink>
                <v-icon icon="mdi-chevron-right" size="14" aria-hidden="true" class="task-origin__sep" />
              </template>
              <NuxtLink :to="`/work-items/${task.workItemId}`" class="task-origin__link task-origin__work" data-testid="task-origin-work">{{ task.workItemTitle }}</NuxtLink>
            </span>
            <span class="d-inline-flex align-center ga-1">
              <v-icon :icon="workingRunner(task) ? 'mdi-server-network-outline' : 'mdi-account-outline'" size="16" aria-hidden="true" /><span data-testid="task-assignee">{{ task.assigneeName ?? (workingRunner(task) ? t('workItems.workingRunner', { name: workingRunner(task) }) : t('task.unassigned')) }}</span>
            </span>
            <span v-if="workItem?.targetDate" class="d-inline-flex align-center ga-1">
              <v-icon icon="mdi-calendar-outline" size="16" aria-hidden="true" />{{ t('todo.due', { date: date(workItem.targetDate) }) }}
            </span>
            <span class="d-inline-flex align-center ga-1" :title="dateTime(task.updatedAt)">
              <v-icon icon="mdi-update" size="16" aria-hidden="true" />{{ t('task.updatedAgo', { time: relative(task.updatedAt) }) }}
            </span>
          </template>
        </template>
      </PageHeader>
      <PresentationDialog v-if="isDecision" v-model="presentOpen" :path="`/tasks/${task.id}`" />

      <DiscussionsRaiseDiscussionDialog
        v-if="canRaise"
        v-model="raiseOpen"
        :project-id="task.projectId"
        :work-item-id="task.workItemId"
        :task-id="task.id"
        :work-item-title="task.workItemTitle"
        :no-ai="project?.noAi"
        @raised="(did: string) => navigateTo(`/discussions/${did}`)"
      />

      <TaskStepNav v-if="staff && stepList.length" :steps="stepList" :own="task.stepKey" :selected="reviewing" @select="reviewStep" />
      <TaskStepReview v-if="staff && workItem" :step-key="reviewing" :steps="stepList" :own="task.stepKey" :item="workItem" :staff="staff" @select="reviewStep" />

      <div class="task-layout" :class="{ 'task-layout--side': staff }">
        <div class="task-main">
          <v-alert v-if="task.feedback" type="warning" class="mb-4" :title="t('task.changesRequested')" data-testid="feedback">
            <span style="white-space: pre-wrap">{{ task.feedback }}</span>
          </v-alert>

          <v-alert
            v-if="staff && isTeammate && task.assigneeId !== me?.id"
            type="info"
            variant="tonal"
            density="compact"
            icon="mdi-account-multiple-outline"
            class="mb-4"
            data-testid="teammate-banner"
          >
            <div class="font-weight-medium">{{ t('task.team.bannerTitle', { owner: team?.owner?.name ?? t('task.unassigned') }) }}</div>
            <div class="text-body-2">{{ t('task.team.bannerText') }}</div>
            <div v-if="myPart" class="text-body-2 mt-1" data-testid="teammate-part"><strong>{{ t('task.team.yourPart') }}</strong> {{ myPart }}</div>
          </v-alert>

          <v-alert v-if="!staff && !active" type="success" variant="tonal" class="mb-4" data-testid="requester-done">{{ t('task.requester.done') }}</v-alert>

          <v-alert v-if="error" type="error" class="mb-4" closable data-testid="action-error" @click:close="error = ''">{{ error }}</v-alert>

          <v-alert v-if="staff && active && task.byHandReason" type="info" variant="tonal" density="compact" class="mb-4" data-testid="by-hand">
            {{ t('task.byHand', { reason: te(`events.reason.${task.byHandReason}`) ? t(`events.reason.${task.byHandReason}`) : task.byHandReason }) }}
          </v-alert>

          <PanelBoundary v-if="staff && (task.aiStatus || task.run || waitingFor(task) === 'runner')" :title="t('task.panelError.status')">
          <div class="task-status mb-4">
            <div v-if="task.aiStatus" class="task-status__part" data-testid="ai-status">
              <AiStatus :task="task" :can-retry="canManage" :can-override="canManage || (staff && isDev)" @retried="load" />
            </div>
            <div v-if="task.run || waitingFor(task) === 'runner'" class="task-status__part" data-testid="run-status">
              <RunnerRunChip v-if="task.run" :run="task.run" />
              <StatusChip v-if="waitingFor(task) === 'runner'" kind="waiting" value="runner" data-testid="waiting-runner" />
              <StatusChip v-else-if="waitingFor(task) === 'result'" kind="waiting" value="result" data-testid="waiting-result" />
              <span v-if="waitingFor(task) === 'runner' && task.waitReasons?.length" class="text-body-2 text-medium-emphasis" data-testid="waiting-reason">{{ waitSummary({ reasons: task.waitReasons, state: 'queued' }, t) }}
                <span v-if="runnerFix" data-testid="waiting-fix">{{ runnerFix.text }} <code v-if="runnerFix.command">{{ runnerFix.command }}</code></span>
              </span>
            </div>
          </div>
          </PanelBoundary>

          <PanelBoundary v-if="staff && task.executor === 'ai'" :title="t('task.panelError.status')">
            <AiWorkLog :task-id="task.id" :can-stop="canManage" class="mb-4" @ended="load" />
          </PanelBoundary>

          <!-- 1.82.0: a round stopped for a person never shows only "waiting": the question, and the way to answer it. -->
          <v-alert v-if="staff && task.parkedOn?.kind === 'question'" type="warning" variant="tonal" class="mb-4" data-testid="parked-question">
            <p class="mb-1 font-weight-medium">{{ t('task.parked.questionTitle') }}</p>
            <p class="mb-2" style="white-space: pre-wrap">{{ task.parkedOn.question }}</p>
            <v-btn size="small" color="primary" variant="flat" :to="`/discussions/${task.parkedOn.discussionId}`" data-testid="parked-question-answer">{{ t('task.parked.answer') }}</v-btn>
          </v-alert>
          <v-alert v-else-if="staff && task.parkedOn?.kind === 'approval'" type="warning" variant="tonal" class="mb-4" data-testid="parked-approval">
            {{ t('task.parked.approval', { command: task.parkedOn.command }) }}
          </v-alert>

          <PanelBoundary v-if="staff && task.executor === 'ai'" :title="t('task.panelError.status')">
            <RunnerToolApprovals :task-id="task.id" class="mb-4" @answered="load" />
          </PanelBoundary>

          <PanelBoundary v-if="staff && task.stepFiles" :title="t('task.panelError.files')">
            <RunnerStepFilesNote
              class="mb-4"
              :state="task.stepFiles"
              :endpoint="`/tasks/${task.id}/text-only`"
              :can-choose="canManage && active && task.state === 'open'"
              @changed="load"
            />
          </PanelBoundary>

          <TaskOutsideWork v-if="staff && active" ref="outsidePanel" :key="task.id" :flush="draft.flush" :task-id="task.id" :seed="isAssignee && workable ? initialViewData(task, false, viewStart()) : null" @changed="load" @pasted="takePasted" @files="syncDraftFiles" />
          <v-alert v-if="staff && task.gate && active" type="info" variant="tonal" density="compact" class="mb-4" data-testid="task-gate">{{ t('testEnv.gateHint') }}</v-alert>

          <TaskProgress
            v-if="task.type !== 'ai'"
            :steps="staff ? workItem?.steps : undefined"
            :done="items.filter(i => i.done).length"
            :total="items.length"
            :next="nextText"
            :requester="!staff"
          />

          <!-- 1.93.0: the requester's plain view of the requirement (answer-questions, signoff-scope); hidden when none. -->
          <WorkspacePlainTask v-if="!staff" :key="`plain-${task.id}`" :task-id="task.id" />

          <TaskWorkspaceCard v-if="staff && workspaceKind" :task="task" :kind="workspaceKind" :busy="openingWorkspace" :error="workspaceError" @open="openWorkspace" @enable="enableWorkspace" />

          <TaskBriefing
            v-if="briefing && task.type !== 'ai'"
            id="task-instructions"
            :briefing="briefing"
            :requester="!staff"
            :ai="aiBrief.data.value"
            :refreshing="aiBrief.refreshing.value"
            :context="briefingContext"
            data-testid="task-instructions"
            @refresh="aiBrief.refresh"
          />
          <v-card v-else class="mb-4" data-testid="task-instructions">
            <div class="task-card-head"><h2 class="text-subtitle-1">{{ t('task.instructions') }}</h2></div>
            <div class="task-card-body text-body-1" style="white-space: pre-wrap">{{ localized(task.instructions, locale) }}</div>
          </v-card>

          <PanelBoundary v-if="task.inputs.length" :title="t('task.panelError.inputs')">
          <section id="task-inputs" class="mb-4">
            <h2 class="text-subtitle-1 task-section-title">
              {{ staff ? t('task.fromPrevious') : askKind === 'delivery' ? t('task.requester.delivered') : t('task.requester.question') }}
            </h2>
            <v-card v-for="input in task.inputs" :id="inputAnchor(input.templateTaskKey)" :key="input.templateTaskKey" class="mb-3 task-input" data-testid="task-input">
              <div class="task-card-head">
                <h3 class="text-subtitle-2">
                  {{ localized(input.title, locale) }}
                  <v-chip v-if="input.kind" size="x-small" variant="tonal" class="ms-1" data-testid="input-kind">{{ t(`task.inputKind.${input.kind}`) }}</v-chip>
                </h3>
                <v-btn
                  v-if="isAssignee && workable && input.result.text"
                  size="small"
                  variant="text"
                  color="primary"
                  prepend-icon="mdi-content-copy"
                  data-testid="copy-input-btn"
                  @click="copyInput(input)"
                >{{ t('task.copyIntoResult') }}</v-btn>
              </div>
              <div class="task-card-body">
                <div v-if="foldedDraft(input) && !shownDrafts.has(input.templateTaskKey)" class="task-input__folded text-body-2" data-testid="draft-in-form">
                  <v-icon icon="mdi-form-select" size="18" color="primary" aria-hidden="true" />
                  <span>{{ t('task.draftInForm') }}</span>
                  <v-btn size="small" variant="text" color="primary" data-testid="show-draft-text" @click="shownDrafts.add(input.templateTaskKey)">{{ t('task.showDraftText') }}</v-btn>
                </div>
                <AiDraft
                  v-else-if="staff && input.executor === 'ai' && input.result.text"
                  :confidence="input.result.confidence"
                  :missing="input.result.missing"
                  data-testid="ai-draft-chip"
                >
                  <MarkdownView :source="input.result.text" :diagrams="!!input.result.workspace" :screens="input.result.workspace?.screens" :task-id="task.id" :links="!input.result.workspace" />
                </AiDraft>
                <MarkdownView v-else-if="input.result.text" :source="input.result.text" :diagrams="!!input.result.workspace" :screens="input.result.workspace?.screens" :task-id="task.id" :links="!input.result.workspace" />
                <p v-else class="text-medium-emphasis">{{ t('task.noPreviousText') }}</p>
                <AttachmentList :attachments="input.attachments" class="mt-2" />
                <TestsResult v-if="staff && input.result.tests" :tests="input.result.tests" class="mt-2" />
              </div>
            </v-card>
          </section>
          </PanelBoundary>

          <section v-if="!task.inputs.length && !staff && askKind === 'delivery' && active" class="mb-4">
            <h2 class="text-subtitle-1 task-section-title">{{ t('task.requester.delivered') }}</h2>
            <v-card class="task-card-body text-body-2 text-medium-emphasis" data-testid="no-delivery">{{ t('task.requester.noDelivery') }}</v-card>
          </section>

          <PanelBoundary v-if="!active && task.result" :title="t('task.panelError.result')">
          <v-card class="mb-4 task-result" data-testid="task-result">
            <div class="task-card-head">
              <h2 class="text-subtitle-1">{{ staff ? t('task.result') : t('task.requester.answerLabel') }}</h2>
              <v-chip
                v-if="task.result.decision"
                :color="task.result.decision === 'approve' ? 'success' : 'warning'"
                :prepend-icon="task.result.decision === 'approve' ? 'mdi-check-circle-outline' : 'mdi-undo-variant'"
                data-testid="result-decision"
              >
                <template v-if="staff">{{ t('task.decision') }}: {{ task.result.decision === 'approve' ? t('task.approve') : t('task.requestChanges') }}</template>
                <template v-else>{{ task.result.decision === 'approve' ? t('requests.event.accepted') : t('requests.event.changes') }}</template>
              </v-chip>
            </div>
            <div class="task-card-body">
              <TaskResultBody :result="task.result" :task-id="task.id" :executor="task.executor" :staff="staff" />
              <AttachmentList :attachments="task.attachments" class="mt-2" />
            </div>
          </v-card>
          </PanelBoundary>
          <TaskKudosList v-if="!active" :task-id="task.id" />

          <PanelBoundary v-if="designApproval && designReview.data.value" :title="t('taskView.designReview.title')">
            <TaskDesignReview
              :help="designReview.data.value"
              :project-id="task.projectId"
              :busy="designReview.busy.value"
              :error="designReview.error.value"
              class="mb-4"
              @redo="designReview.redo"
              @stop="designReview.stop"
              @answer="designReview.answer"
              @settle="designReview.settle"
              @runner-send="designReview.sendToRunner"
              @runner-stop="designReview.stopRunner"
              @runner-add="designReview.addRunner"
            />
          </PanelBoundary>

          <PanelBoundary v-if="task.type !== 'ai' && !designApproval && workable && aiDraft.data.value" :title="t('taskView.aiDraft.title')">
            <TaskAiDraft
              :help="aiDraft.data.value"
              :decision="isDecision"
              :requester="!staff"
              :typed="typed && !canUndoAi"
              :used="canUndoAi"
              :busy="aiDraft.busy.value || busy"
              :failed="aiDraft.failed.value"
              class="mb-4"
              @use="useAiDraft"
              @undo="undoAiDraft"
              @redraft="aiDraft.redraft"
              @discard="aiDraft.discard"
            />
          </PanelBoundary>

          <v-card v-if="isAssignee && workable" class="mb-4 task-work" data-testid="task-work">
            <div class="task-card-head">
              <h2 class="text-subtitle-1">
                <template v-if="staff">{{ isDecision ? t('task.yourDecision') : t('task.yourWork') }}</template>
                <template v-else>{{ isDecision ? t('task.requester.deliveryAsk') : t('task.requester.answerLabel') }}</template>
              </h2>
            </div>
            <v-tabs v-if="formView && formView !== 'approval'" v-model="workTab" class="task-work__tabs" data-testid="work-tabs">
              <v-tab value="form" prepend-icon="mdi-form-select" data-testid="work-tab-form">{{ t(`taskView.tab.${formView}`) }}</v-tab>
              <v-tab value="text" prepend-icon="mdi-text" data-testid="work-tab-text">{{ staff ? t('taskView.tab.text') : t('taskView.tab.requesterText') }}</v-tab>
            </v-tabs>
            <div class="task-card-body">
              <template v-if="formView && formView !== 'approval' && viewData">
                <div v-show="workTab === 'form'">
                  <TaskRequirementsForm v-if="viewData.view === 'requirements'" v-model="viewData" :disabled="busy" />
                  <TaskQuestionsForm v-else-if="viewData.view === 'questions'" v-model="viewData" :disabled="busy" />
                  <TodoTestChecklist
                    v-else-if="viewData.view === 'verify'"
                    v-model="verifyMarks"
                    :cases="cases"
                    :disabled="busy"
                    :staff="staff"
                    :work-item-id="task.workItemId"
                    :files="attached"
                    evidence
                  />
                  <TaskIntakeForm v-else-if="viewData.view === 'intake'" v-model="viewData" :disabled="busy" />
                  <TaskDesignForm v-else-if="viewData.view === 'design'" v-model="viewData" :design-text="designText" :design-diagrams="designDiagrams" :images="images" :disabled="busy" />
                  <TaskTestCasesForm v-else-if="viewData.view === 'test-cases'" v-model="viewData" :requirements="requirementsInput" :disabled="busy" />
                  <TaskCodeReviewForm v-else-if="viewData.view === 'code-review'" v-model="viewData" :work-item-id="task.workItemId" :to-person="toDeveloper" :disabled="busy" />
                  <TaskDeployForm v-else-if="viewData.view === 'deploy'" v-model="viewData" :inputs="task.inputs" :disabled="busy" />
                  <TaskAcceptanceForm v-else-if="viewData.view === 'acceptance'" v-model="viewData" :title="task.workItemTitle" :out-of-scope="task.delivery?.outOfScope" :disabled="busy" />
                </div>
                <p v-show="workTab === 'text'" class="text-body-2 text-medium-emphasis mb-3" data-testid="text-tab-hint">{{ t('taskView.tab.textHint') }}</p>
              </template>
              <TaskApprovalSummary v-if="formView === 'approval'" :inputs="task.inputs" :requester="!staff" class="mb-4" />
              <v-textarea
                v-show="!formView || formView === 'approval' || workTab === 'text'"
                v-model="text"
                :label="staff ? t('task.comment') : t('task.requester.answerLabel')"
                rows="3"
                auto-grow
                data-testid="result-input"
              />
              <AttachmentList :attachments="attached" :removable="draftFileIds" class="mt-2" @remove="removeFromDraft" />
              <v-alert v-if="draft.stale.value" type="warning" variant="tonal" density="compact" class="mt-2" data-testid="draft-stale">
                {{ t('taskView.draft.stale') }}
                <template #append><v-btn size="small" variant="outlined" data-testid="draft-stale-load" @click="takePasted">{{ t('taskView.draft.loadNew') }}</v-btn></template>
              </v-alert>
              <template v-if="staff || intakeId">
                <v-btn
                  v-if="!attachOpen"
                  variant="text"
                  color="primary"
                  size="small"
                  prepend-icon="mdi-paperclip"
                  class="mt-2"
                  data-testid="attach-open-btn"
                  @click="attachOpen = true"
                >{{ t('task.attachFile') }}</v-btn>
                <div v-else class="mt-2">
                  <h3 class="text-subtitle-2 mb-1">{{ t('task.resultAttachments') }}</h3>
                  <AttachmentUpload v-if="staff" :project-id="task.projectId" :work-item-id="task.workItemId" :task-id="task.id" @uploaded="a => attached.push(a)" />
                  <AttachmentUpload v-else-if="intakeId" :conversation-id="intakeId" @uploaded="a => attached.push(a)" />
                </div>
              </template>
            </div>
            <TaskKudosForm v-if="canPraise" v-model="kudos" :kind="kudosKind" :disabled="busy" class="mx-4" />
            <v-alert v-if="designOpen" type="info" variant="tonal" density="compact" class="mx-4 mb-4" data-testid="design-open-questions">{{ designOpen }}</v-alert>
            <div class="task-card-actions">
              <span v-if="draft.savedAt.value || draft.failed.value" class="task-work__saved me-auto" role="status" data-testid="draft-saved">
                <template v-if="draft.failed.value">{{ t('taskView.draft.failed') }}</template>
                <template v-else>{{ t('taskView.draft.saved', { time: relative(draft.savedAt.value!) }) }}</template>
              </span>
              <template v-if="isDecision">
                <v-btn v-if="reviewComments" variant="outlined" color="warning" :prepend-icon="toDeveloper ? 'mdi-account-arrow-left-outline' : 'mdi-robot-outline'" :disabled="busy" data-testid="send-to-ai-btn" @click="openChanges">
                  {{ t(toDeveloper ? 'taskView.codeReview.sendToDev' : 'taskView.codeReview.sendToAi', { n: reviewComments }) }}
                </v-btn>
                <v-btn v-else variant="outlined" :disabled="busy" data-testid="changes-btn" @click="openChanges">
                  {{ staff ? t('task.requestChangesEllipsis') : t('task.requester.notYet') }}
                </v-btn>
                <v-btn color="primary" prepend-icon="mdi-check" :loading="busy" data-testid="approve-btn" @click="approve">
                  {{ staff ? t('task.approve') : t('task.requester.accept') }}
                </v-btn>
              </template>
              <v-btn v-else-if="!staff" color="primary" :loading="busy" data-testid="submit-btn" @click="submit">{{ t('task.requester.send') }}</v-btn>
              <template v-else-if="task.state === 'open'">
                <v-btn variant="outlined" :disabled="busy" data-testid="submit-btn" @click="submit">{{ t('task.submit') }}</v-btn>
                <v-btn color="primary" :loading="busy" data-testid="start-btn" @click="start">{{ t('task.start') }}</v-btn>
              </template>
              <v-btn v-else color="primary" :loading="busy" data-testid="submit-btn" @click="submit">{{ t('task.submit') }}</v-btn>
            </div>
          </v-card>
          <template v-if="!staff && isAssignee && workable">
            <TaskChecks v-if="items.length" :items="items" editable requester @toggle="toggleCheck" />
            <TaskExample v-if="exampleText" :example="exampleText" :tips="exampleTips" />
          </template>
          <PanelBoundary v-if="staff && me?.isStaff && task.workItemId" :title="t('task.panelError.knowledge')">
            <KnowledgeCapturePanel class="mt-6" :work-item-id="task.workItemId" :task-id="task.id" />
          </PanelBoundary>
          <PanelBoundary v-if="staff && me?.isStaff && task.workItemId" :title="t('task.panelError.agent')">
          <AgentTaskPanel
            ref="agentPanel"
            class="mt-6"
            :work-item-id="task.workItemId"
            :project-id="task.projectId"
            :task-id="task.id"
            :active="workItem?.state === 'active'"
            :no-ai="project?.noAi"
            :can-ask="!!me?.isAdmin || isProjectMember"
            :can-manage="canManage"
            @applied="load"
            :ui-mockup="task.uiMockup"
          />
          </PanelBoundary>
        </div>

        <aside v-if="staff" class="task-side" :aria-label="t('task.side.label')">
          <TaskChecks v-if="items.length && active" :items="items" :editable="isAssignee && workable" @toggle="toggleCheck" />
          <TaskExample v-if="exampleText && isAssignee && workable" :example="exampleText" :tips="exampleTips" />
          <TaskTipsCard v-if="isAssignee && workable" :task-id="task.id" :project-id="task.projectId" :sent-back="!!task.feedback" />
          <TaskAskAi
            v-if="me?.isStaff && active && briefingContext && aiBrief.data.value?.canAsk"
            :task-id="task.id"
            :suggestions="aiBrief.data.value.briefing?.questions"
            :context="briefingContext"
            @handoff="toAgentPanel"
          />
          <PanelBoundary v-if="task.type !== 'ai'" :title="t('task.panelError.testEnv')">
            <WorkItemTestEnvPanel :work-item-id="task.workItemId" compact />
          </PanelBoundary>
          <PanelBoundary :error="workItemFailure && !workItem ? workItemFailure : null" :title="t('task.panelError.workItem')" @retry="load">
          <v-card class="mb-4" data-testid="side-work-item">
            <div class="task-card-head"><h2 class="text-subtitle-2">{{ t('todo.workItem') }}</h2></div>
            <div class="task-card-body task-facts">
              <NuxtLink :to="`/work-items/${task.workItemId}`" class="task-facts__title">{{ task.workItemTitle }}</NuxtLink>
              <StepTrack v-if="workItem?.steps.length" :steps="workItem.steps" />
              <dl>
                <dt>{{ t('todo.project') }}</dt>
                <dd><NuxtLink :to="`/projects/${task.projectId}`">{{ task.projectName }}</NuxtLink></dd>
                <template v-if="workItem">
                  <dt>{{ t('task.side.owner') }}</dt>
                  <dd>{{ workItem.ownerName }}</dd>
                  <template v-if="workItem.requesterName">
                    <dt>{{ t('task.side.requester') }}</dt>
                    <dd>{{ workItem.requesterName }}</dd>
                  </template>
                  <dt>{{ t('task.side.target') }}</dt>
                  <dd class="tabular-nums">{{ workItem.targetDate ? date(workItem.targetDate) : t('todo.noDue') }}</dd>
                </template>
              </dl>
            </div>
          </v-card>
          </PanelBoundary>

          <v-card class="mb-4" data-testid="side-people">
            <div class="task-card-head"><h2 class="text-subtitle-2">{{ t('task.assignee') }}</h2></div>
            <div class="task-card-body task-facts">
              <div class="d-flex align-center ga-2" data-testid="assignee-name">
                <v-icon icon="mdi-account-outline" size="18" aria-hidden="true" />
                <span>{{ task.assigneeName ?? t('task.unassigned') }}</span>
              </div>
              <div v-if="task.proposedAssigneeName && task.state === 'proposed'" class="text-body-2 text-medium-emphasis" data-testid="proposed-assignee">
                {{ t('task.proposedAssignee') }}: {{ task.proposedAssigneeName }}
              </div>
              <ErrorState
                v-if="projectFailure && !project"
                :error="projectFailure"
                :title="t('task.panelError.project')"
                compact
                data-testid="side-project-error"
                @retry="load"
              />
              <div v-if="canManage && active" class="task-side__actions">
                <v-btn v-if="project" variant="outlined" size="small" data-testid="assign-open-btn" @click="assignOpen = true">
                  {{ task.assigneeId || task.proposedAssigneeId ? t('todo.changePerson') : t('todo.assignPerson') }}
                </v-btn>
                <v-btn v-if="showConfirm" color="primary" size="small" :loading="busy" data-testid="confirm-btn" @click="confirmTask">{{ t('task.confirm') }}</v-btn>
              </div>
            </div>
          </v-card>

          <TaskTeamCard
            v-if="team"
            :team="team"
            :me-id="me?.id ?? null"
            :busy="teamBusy"
            :error="teamError"
            :load-candidates="loadCandidates"
            @add="addTeammate"
            @remove="removeTeammate"
            @keep="keepTeammate"
            @note="noteTeammate"
          />

          <v-card data-testid="side-dates">
            <div class="task-card-head"><h2 class="text-subtitle-2">{{ t('task.side.dates') }}</h2></div>
            <div class="task-card-body task-facts">
              <dl>
                <dt>{{ t('task.side.created') }}</dt>
                <dd class="tabular-nums">{{ dateTime(task.createdAt) }}</dd>
                <dt>{{ t('task.side.updated') }}</dt>
                <dd class="tabular-nums">{{ dateTime(task.updatedAt) }}</dd>
              </dl>
            </div>
          </v-card>
        </aside>
      </div>

      <TaskSubmitPreview v-model="previewOpen" :text="previewText" :unmet="unmet" :busy="busy" :requester="!staff" :approve="previewApprove" @send="send" />

      <TaskAssignDialog v-if="canManage && project" v-model="assignOpen" :task="task" :members="project.members" @assigned="onAssigned" />

      <AppDialog
        v-model="changesOpen"
        :title="staff ? t('task.changesTitle', { title }) : t('task.requester.changesTitle', { title: task.workItemTitle })"
        :busy="busy"
        :dirty="!!changesReason.trim()"
        data-testid="changes-dialog"
      >
        <p class="text-body-2 text-medium-emphasis mb-3">{{ staff ? t('task.changesHint') : t('task.requester.changesHint') }}</p>
        <div v-if="reasonChips.length" class="mb-3" data-testid="changes-kinds">
          <div class="text-subtitle-2 mb-1">{{ t('taskView.approval.reason') }}</div>
          <v-chip-group v-model="changesKind" color="primary" column>
            <v-chip v-for="r in reasonChips" :key="r.value" :value="r.value" filter :data-testid="`changes-kind-${r.value}`">{{ r.label }}</v-chip>
          </v-chip-group>
        </div>
        <v-textarea
          v-model="changesReason"
          :label="staff ? t('task.changesReason') : t('task.requester.changesReason')"
          :error-messages="changesError ? [changesError] : []"
          rows="4"
          auto-grow
          autofocus
          data-testid="changes-reason"
        />
        <template v-if="changesSteps.length">
          <v-select
            v-model="changesStep"
            :items="changesSteps"
            :label="t('task.sendBackToStep')"
            :hint="changesStepUsed ? t('sendBack.used', { used: changesStepUsed.used, max: changesStepUsed.max }) : t('task.redoInStepHint')"
            persistent-hint
            class="mt-3"
            data-testid="changes-step"
          />
          <v-alert v-if="changesStepUsed && changesStepUsed.used >= changesStepUsed.max" type="warning" variant="tonal" density="compact" class="mt-3" data-testid="changes-limit">
            {{ t('task.sendBackLimit') }}
          </v-alert>
        </template>
        <template #actions>
          <v-btn variant="text" :disabled="busy" data-testid="changes-cancel" @click="changesOpen = false">{{ t('common.cancel') }}</v-btn>
          <v-btn color="primary" variant="flat" :loading="busy" data-testid="changes-submit" @click="sendChanges">{{ staff ? t('task.sendBack') : t('task.requester.sendChanges') }}</v-btn>
        </template>
      </AppDialog>
    </template>
  </div>
</template>

<style scoped>
.task-layout { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; align-items: start; }
@media (min-width: 1280px) { .task-layout--side { grid-template-columns: minmax(0, 1fr) 340px; } }
.task-main, .task-side { min-width: 0; }
.task-section-title { font-weight: 600; margin-bottom: 8px; }
.task-card-head {
  display: flex; align-items: center; flex-wrap: wrap; gap: 8px; justify-content: space-between;
  min-height: 48px; padding: 8px 16px; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
}
.task-card-head h2, .task-card-head h3 { margin: 0; font-weight: 600; overflow-wrap: anywhere; }
.task-card-body { padding: 16px; min-width: 0; overflow-wrap: anywhere; }
.task-card-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px; padding: 0 16px 16px; }
.task-work__tabs { border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.task-work__saved { font-size: .8125rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.task-input { scroll-margin-top: 72px; }
.task-input__folded { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.task-status { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 10px 16px; font-size: .875rem; line-height: 1.5; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; background: rgb(var(--v-theme-surface)); }
/* One row for both parts, so the AI's failure and its runner's chip share a line and centre on it. */
.task-status__part { display: contents; }
.task-facts { display: flex; flex-direction: column; gap: 12px; }
.task-facts__title { font-weight: 500; color: inherit; }
.task-facts dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 12px; margin: 0; font-size: .875rem; }
.task-facts dt { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.task-facts dd { margin: 0; overflow-wrap: anywhere; }
.task-origin { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 2px 6px; min-width: 0; max-width: 100%; }
.task-origin__sep { color: rgba(var(--v-theme-on-surface), .38); }
.task-origin__link { color: inherit; text-decoration: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 420px; }
.task-origin__link:hover { text-decoration: underline; }
.task-origin__work { font-weight: 600; color: rgb(var(--v-theme-on-surface)); }
.task-side__actions { display: flex; flex-wrap: wrap; gap: 8px; }
</style>
