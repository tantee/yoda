import { liveWorkflows } from '../workflow/catalog.js'
import {
  ACTIVE_TASK_STATES,
  adaptDefinition,
  findTemplateTask,
  KEY_EVENT_TYPES,
  MyPendingRequest,
  MyRequest,
  MyRequestDetail,
  REQUEST_TIMELINE_LIMIT,
  RequestEvent,
  Task,
  TaskWithContext,
  Todo,
  TodoWorkItem,
  WorkflowTemplateDef,
  type WorkspaceKind,
  WorkflowTemplateSummary,
  WorkItem,
  WorkItemDetail,
  DEFAULT_MAX_SEND_BACKS,
  RunTests,
  type SendBackOption,
  type TaskSendBack,
  type TemplateStep,
  WorkItemEventsPage,
  type Attachment,
  type Me,
  type RequestStatus,
  type TaskInput,
  type TaskRunSummary,
  type WaitReason,
  type TemplateTask,
  type WorkItemStep,
  type StepFilesState,
  isExtensionOnlyTemplate,
  RUNNER_STEP_FILES_VERSION,
  taskInputKeys,
  taskOutput,
  inferTaskView,
} from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm'
import { teammateTodo } from './teammates.js'
import { phaseRef } from './phases.js'
import { giveBackView } from '../runners/give-back.js'
import { alias } from 'drizzle-orm/pg-core'
import { forbidden, notFound } from '../auth/plugin.js'
import { DESIGN_REVIEW_INPUT_KEY, DESIGN_REVIEW_INPUT_TITLE, itemAgreements } from './design-agreements.js'
import { liveCheckRun } from './auto-check.js'
import { attachmentsByTask } from '../attachments/service.js'
import { requestSharesFor } from '../agent-tasks/shares.js'
import type { Db, Tx } from '../db/client.js'
import { pendingForDecider } from '../proposals/service.js'
import { defectView } from '../defects/view.js'
import { reviewSendBack, sendBackCount } from './send-back.js'
import { filesState, stepFilesOfTask } from '../runners/step-files.js'
import { agentRuns, agentTasks, discussions, events, people, projectMembers, projects, proposals, runners, streams, tasks, toolApprovals, workflowTemplates, workItemPhases, workItemRequesters, workItems, workspaceAsks, workspaces } from '../db/schema.js'
import { shaped } from '../response-shape.js'
import { boundWorkspaces, designSupportOf, draftWorkspaceOf, enableKindOf, workspaceKindOf } from '../workspace/enabled.js'

type Conn = Db | Tx
type TaskRow = typeof tasks.$inferSelect

const ACTIVE = ACTIVE_TASK_STATES

const priorityRank = sql`case ${workItems.priority} when 'urgent' then 0 when 'high' then 1 when 'normal' then 2 else 3 end`

/** Requesters are refused before any lookup, so ids are never probed. */
function requireStaffMe(me: Me): void {
  if (!me.isStaff) throw forbidden()
}

/** Admin, or a member of the project. */
export async function canSeeProject(db: Conn, me: Me, projectId: string): Promise<boolean> {
  if (me.isAdmin) return true
  const [row] = await db
    .select({ kind: projects.kind })
    .from(projectMembers)
    .innerJoin(projects, eq(projects.id, projectMembers.projectId))
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.personId, me.id)))
  // The shared space is staff-only: a member row left from before someone stopped being staff does not count.
  return !!row && (row.kind !== 'shared' || me.isStaff)
}

/** Staff who may see the project (admin or member). Requesters never see projects. */
export async function staffSeesProject(db: Conn, me: Me, projectId: string): Promise<boolean> {
  return me.isStaff && (await canSeeProject(db, me, projectId))
}

/** A REQUESTER task assigned to `me`: the only tasks a requester may see. */
const ownRequesterTask = (me: Me, t: { role: string; assigneeId: string | null }) =>
  t.role === 'REQUESTER' && t.assigneeId === me.id

/**
 * 404 unless the task exists and `me` may see its project. With `requesterTask` (the read / start / submit
 * routes), a REQUESTER task assigned to `me` is visible too, for requesters and staff alike; without it
 * requesters are refused before any lookup.
 */
export async function requireTaskVisible(
  db: Conn,
  me: Me,
  taskId: string,
  opts: { requesterTask?: boolean } = {},
): Promise<void> {
  if (!opts.requesterTask) requireStaffMe(me)
  const [row] = await db
    .select({ projectId: tasks.projectId, role: tasks.role, assigneeId: tasks.assigneeId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
  if (!row) throw notFound()
  if (await staffSeesProject(db, me, row.projectId)) return
  if (opts.requesterTask && ownRequesterTask(me, row)) return
  throw notFound()
}

/** 404 unless the work item exists and `me` may see its project. */
export async function requireWorkItemVisible(db: Conn, me: Me, id: string): Promise<void> {
  requireStaffMe(me)
  const [row] = await db.select({ projectId: workItems.projectId }).from(workItems).where(eq(workItems.id, id))
  if (!row || !(await canSeeProject(db, me, row.projectId))) throw notFound()
}

async function definitions(db: Conn, templateIds: string[]): Promise<Map<string, WorkflowTemplateDef>> {
  const ids = [...new Set(templateIds)]
  if (!ids.length) return new Map()
  const rows = await db.select().from(workflowTemplates).where(inArray(workflowTemplates.id, ids))
  return new Map(rows.map((r) => [r.id, r.definition as WorkflowTemplateDef]))
}

async function names(db: Conn, ids: (string | null)[]): Promise<Map<string, string>> {
  const set = [...new Set(ids.filter((x): x is string => !!x))]
  if (!set.length) return new Map()
  const rows = await db
    .select({ id: people.id, displayName: people.displayName })
    .from(people)
    .where(inArray(people.id, set))
  return new Map(rows.map((r) => [r.id, r.displayName]))
}

function templateTask(def: WorkflowTemplateDef | undefined, row: TaskRow): TemplateTask {
  const t = findTemplateTask(def, row.stepKey, row.templateTaskKey)
  if (!t) throw new Error(`template task ${row.stepKey}/${row.templateTaskKey} missing`)
  // A task keeps the type it was opened with, also when its library step has changed since (1.117.24).
  return t.type === row.type ? t : { ...t, type: row.type as TemplateTask['type'] }
}

type AiState = { status: 'drafting' | 'failed' | null; reason: string | null; runner?: boolean; byHand?: string; tests?: { tests: RunTests; text: string } }

/**
 * AI status of the tasks that still await the AI (open, unassigned, `ai` executor, project not noAi), from the
 * latest `ai.failed` / `ai.retried` event: `draft-text` tasks are 'failed' after a failure, else 'drafting';
 * runner tasks are 'failed' after the runners gave up (three strikes), else null (waiting for a runner).
 */
async function aiStates(db: Conn, items: { row: TaskRow; def: WorkflowTemplateDef | undefined }[]): Promise<Map<string, AiState>> {
  const out = new Map<string, AiState>()
  await byHandReasons(db, items, out)
  const waiting = items.filter(({ row }) => row.state === 'open' && row.executor === 'ai' && !row.assigneeId)
  if (!waiting.length) return out
  const noAi = new Set(
    (
      await db
        .select({ id: projects.id })
        .from(projects)
        .where(and(inArray(projects.id, [...new Set(waiting.map((w) => w.row.projectId))]), eq(projects.noAi, true)))
    ).map((p) => p.id),
  )
  const live = waiting.filter((w) => !noAi.has(w.row.projectId))
  if (!live.length) return out
  const evs = await db
    .select({ taskId: events.taskId, type: events.type, reason: events.reason, payload: events.payload })
    .from(events)
    .where(and(inArray(events.taskId, live.map((w) => w.row.id)), inArray(events.type, ['ai.failed', 'ai.retried'])))
    .orderBy(asc(events.seq))
  const latest = new Map<string, { type: string; reason: string | null; payload: unknown }>()
  for (const e of evs) latest.set(e.taskId!, e)
  const checked = await liveCheckRun(db, live.filter(({ row, def }) => templateTask(def, row).runBy).map(({ row }) => row.id))
  for (const { row, def } of live) {
    // A check a runner does shows as any runner task: waiting for one, or its run.
    if (checked.has(row.id)) {
      out.set(row.id, { status: null, reason: null, runner: true })
      continue
    }
    const e = latest.get(row.id)
    if (e?.type === 'ai.failed') {
      const p = e.payload as { tests?: unknown; text?: unknown }
      const tests = e.reason === 'tests_failing' ? RunTests.safeParse(p.tests) : null
      out.set(row.id, { status: 'failed', reason: e.reason, ...(tests?.success ? { tests: { tests: tests.data, text: String(p.text ?? '') } } : {}) })
    }
    else if (templateTask(def, row).capability === 'draft-text') out.set(row.id, { status: 'drafting', reason: null })
  }
  return out
}

/** Checks that run by themselves (`runBy`) and a person does now: why neither the deep AI nor a runner did (1.117.24). */
async function byHandReasons(db: Conn, items: { row: TaskRow; def: WorkflowTemplateDef | undefined }[], out: Map<string, AiState>): Promise<void> {
  const ids = items.filter(({ row, def }) => row.executor === 'human' && (ACTIVE as readonly string[]).includes(row.state) && templateTask(def, row).runBy).map(({ row }) => row.id)
  if (!ids.length) return
  const evs = await db
    .select({ taskId: events.taskId, type: events.type, reason: events.reason })
    .from(events)
    .where(and(inArray(events.taskId, ids), inArray(events.type, ['ai.failed', 'ai.retried'])))
    .orderBy(asc(events.seq))
  for (const e of evs) {
    if (e.type === 'ai.failed' && e.reason) out.set(e.taskId!, { status: null, reason: null, byHand: e.reason })
    else out.delete(e.taskId!)
  }
}

type ParkedOn = NonNullable<Task['parkedOn']>

/**
 * Tasks waiting on a runner's question: parked on a discussion that has not been decided (as claims see it), or
 * (1.82.0) on a command approval the agent stopped the round for. Staff only, like runs. What each waits on.
 */
async function parkedTasks(db: Conn, taskIds: string[]): Promise<Map<string, ParkedOn>> {
  const out = new Map<string, ParkedOn>()
  if (!taskIds.length) return out
  const rows = await db
    .select({ id: tasks.id, discussionId: discussions.id, question: discussions.question, approvalId: toolApprovals.id, command: toolApprovals.normalized })
    .from(tasks)
    .leftJoin(discussions, eq(discussions.id, tasks.parkedDiscussionId))
    .leftJoin(toolApprovals, eq(toolApprovals.id, tasks.parkedApprovalId))
    .where(
      and(
        inArray(tasks.id, taskIds),
        or(
          and(sql`${tasks.parkedDiscussionId} is not null`, or(isNull(discussions.state), sql`${discussions.state} <> 'decided'`)),
          sql`${tasks.parkedApprovalId} is not null`,
        ),
      ),
    )
  for (const r of rows) {
    if (r.approvalId) out.set(r.id, { kind: 'approval', approvalId: r.approvalId, command: r.command ?? '' })
    else if (r.discussionId) out.set(r.id, { kind: 'question', discussionId: r.discussionId, question: r.question ?? '' })
  }
  return out
}

/**
 * The latest runner run of each task (work item detail, task detail; staff only): the task's own runs, and the runs
 * of the agent tasks a workflow step opened for it (`agent_tasks.task_id`, 1.47.2). A workflow agent step's runner
 * works the agent task, not the step task, so before this the step showed no run and "waiting for a runner" while it
 * ran. `agentTaskId` names the agent task when the run is one of those.
 */
async function latestRuns(db: Conn, taskIds: string[]): Promise<Map<string, TaskRunSummary>> {
  if (!taskIds.length) return new Map()
  const cols = {
    state: agentRuns.state,
    runnerName: runners.name,
    heartbeatAt: agentRuns.heartbeatAt,
    branch: agentRuns.branch,
    error: agentRuns.error,
    runId: agentRuns.id,
    leaseExpiresAt: agentRuns.leaseExpiresAt,
    holdUntil: agentRuns.holdUntil,
    startedAt: agentRuns.startedAt,
    giveBack: agentRuns.giveBack,
    baselineRevision: agentRuns.baselineRevision,
    baselineInfo: agentRuns.baselineInfo,
  }
  const own = await db
    .selectDistinctOn([agentRuns.taskId], { taskId: agentRuns.taskId, agentTaskId: sql<string | null>`null`, ...cols })
    .from(agentRuns)
    .innerJoin(runners, eq(runners.id, agentRuns.runnerId))
    .where(inArray(agentRuns.taskId, taskIds))
    .orderBy(agentRuns.taskId, desc(agentRuns.startedAt), desc(agentRuns.id))
  const viaAgent = await db
    .selectDistinctOn([agentTasks.taskId], { taskId: agentTasks.taskId, agentTaskId: agentTasks.id, ...cols })
    .from(agentRuns)
    .innerJoin(agentTasks, eq(agentTasks.id, agentRuns.agentTaskId))
    .innerJoin(runners, eq(runners.id, agentRuns.runnerId))
    .where(inArray(agentTasks.taskId, taskIds))
    .orderBy(agentTasks.taskId, desc(agentRuns.startedAt), desc(agentRuns.id))
  const latest = new Map<string, (typeof own)[number]>()
  for (const r of [...own, ...viaAgent]) {
    const known = latest.get(r.taskId!)
    if (!known || r.startedAt > known.startedAt) latest.set(r.taskId!, r)
  }
  return new Map(
    [...latest.values()].map((r) => [
      r.taskId!,
      {
        state: r.state as TaskRunSummary['state'],
        runnerName: r.runnerName,
        heartbeatAt: r.heartbeatAt.toISOString(),
        branch: r.branch,
        error: r.state === 'failed' ? r.error : null,
        runId: r.runId,
        leaseExpiresAt: r.leaseExpiresAt.toISOString(),
        holdUntil: r.holdUntil?.toISOString() ?? null,
        ...(r.agentTaskId ? { agentTaskId: r.agentTaskId } : {}),
        // 1.81.0: why the runner gave it back, while that is the task's latest run (give-back.ts).
        ...(r.giveBack && (r.state === 'released' || r.state === 'failed') ? { giveBack: giveBackView(r.giveBack) } : {}),
        // 1.83.0: the agent baseline it worked with (agent-baseline/effective.ts).
        ...(r.baselineRevision && r.baselineInfo ? { baseline: { revision: r.baselineRevision, ...r.baselineInfo } } : {}),
      },
    ]),
  )
}

/**
 * Why each waiting runner task of a work item waits (1.47.2): the runner queue's reasons, as a claim would decide
 * them, for the step tasks that wait for a runner (their own workflow run, or the agent task a step opened). Only
 * computed when some task may be waiting: the queue reads every runner.
 */
async function waitReasonsOf(db: Conn, me: Me, workItemId: string, candidates: string[]): Promise<Map<string, WaitReason[]>> {
  if (!candidates.length || !me.isStaff) return new Map()
  const { runnerQueue } = await import('../runners/queue.js')
  const queue = await runnerQueue(db as Db, me)
  const items = queue.items.filter((i) => i.workItemId === workItemId && i.state !== 'running')
  const agentIds = items.filter((i) => i.kind === 'agent').map((i) => i.id)
  const stepOf = new Map(
    agentIds.length
      ? (await db.select({ id: agentTasks.id, taskId: agentTasks.taskId }).from(agentTasks).where(inArray(agentTasks.id, agentIds))).map((r) => [r.id, r.taskId])
      : [],
  )
  const out = new Map<string, WaitReason[]>()
  const wanted = new Set(candidates)
  for (const i of items) {
    const taskId = i.kind === 'workflow' ? i.id : stepOf.get(i.id)
    if (taskId && wanted.has(taskId) && !out.has(taskId)) out.set(taskId, i.reasons)
  }
  return out
}

/** An open, unassigned AI task with a runner capability and no live run: it may be waiting for a runner. */
const mayWaitForRunner = (t: { executor: string; assigneeId: string | null; state: string; capability: string | null }, run: TaskRunSummary | undefined) =>
  t.executor === 'ai' && !t.assigneeId && t.state === 'open' && !!t.capability && run?.state !== 'running'

function toTask(row: TaskRow, def: WorkflowTemplateDef | undefined, who: Map<string, string>, ai: Map<string, AiState>): Task {
  const tt = templateTask(def, row)
  return shaped(Task, {
    id: row.id,
    workItemId: row.workItemId,
    projectId: row.projectId,
    stepKey: row.stepKey,
    templateTaskKey: row.templateTaskKey,
    attempt: row.attempt,
    type: row.type,
    role: row.role,
    executor: row.executor,
    title: tt.title,
    instructions: tt.instructions,
    feedback: row.feedback,
    state: row.state,
    assigneeId: row.assigneeId,
    assigneeName: row.assigneeId ? (who.get(row.assigneeId) ?? null) : null,
    proposedAssigneeId: row.proposedAssigneeId,
    proposedAssigneeName: row.proposedAssigneeId ? (who.get(row.proposedAssigneeId) ?? null) : null,
    result: row.result ?? null,
    aiStatus: ai.get(row.id)?.status ?? null,
    aiFailReason: ai.get(row.id)?.reason ?? null,
    aiFailTests: ai.get(row.id)?.tests ?? null,
    ...(ai.get(row.id)?.byHand ? { byHandReason: ai.get(row.id)!.byHand } : {}),
    capability: ai.get(row.id)?.runner ? 'agent' : (tt.capability ?? null),
    gate: tt.gate ?? null,
    view: inferTaskView(tt),
    checklist: tt.checklist ?? [],
    example: tt.example ?? null,
    ...(tt.uiMockup ? { uiMockup: true } : {}),
    ...(tt.workspace ? { workspace: tt.workspace } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }, 'Task')
}

/** `TaskInput.templateTaskKey` of the confirmed chat intake summary shown on the intake step's tasks. */
export const INTAKE_INPUT_KEY = 'ai-intake'

/**
 * Tasks joined with their work item / project, in the order the `where`/`orderBy` give.
 * Inputs are the latest accepted results of the tasks `taskInputKeys` names (`dependsOn`, then `inputs`, else the
 * earlier steps' key outputs). With `viewer`, tasks of projects the viewer cannot see as staff (a requester's own
 * REQUESTER tasks) get the requester view: the immediately preceding dependency (the last `dependsOn` key) and those
 * of the template's explicit `inputs` that are the requirements or the test cases (never the fallback, never staff notes).
 */
export async function tasksWithContext(
  db: Conn,
  where: SQL | undefined,
  orderBy: SQL[],
  viewer?: Me,
): Promise<TaskWithContext[]> {
  const rows = await db
    .select({ t: tasks, templateId: workItems.templateId, adaptations: workItems.adaptations, workItemTitle: workItems.title, workItemPriority: workItems.priority, intake: workItems.intake, itemState: workItems.state, parentId: workItems.parentId, currentStepKey: workItems.currentStepKey, projectName: projects.name })
    .from(tasks)
    .innerJoin(workItems, eq(workItems.id, tasks.workItemId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(where)
    .orderBy(...orderBy)
  const defs = await definitions(db, rows.flatMap((r) => [r.templateId, r.t.templateId ?? r.templateId]))
  // The item's own definition, with the steps added to it: an added step's task reads the steps before it.
  const adapted = new Map<string, WorkflowTemplateDef | undefined>()
  const defOf = (r: (typeof rows)[number]): WorkflowTemplateDef | undefined => {
    if (r.t.templateId || !r.adaptations?.added?.length) return defs.get(r.t.templateId ?? r.templateId)
    if (!adapted.has(r.t.workItemId)) {
      const def = defs.get(r.templateId)
      adapted.set(r.t.workItemId, def && adaptDefinition(def, r.adaptations))
    }
    return adapted.get(r.t.workItemId)
  }
  const who = await names(db, rows.flatMap((r) => [r.t.assigneeId, r.t.proposedAssigneeId]))
  const ai = await aiStates(db, rows.map((r) => ({ row: r.t, def: defOf(r) })))

  const restricted = viewer ? await projectsHiddenFrom(db, viewer, rows.map((r) => r.t.projectId)) : new Set<string>()
  // Inputs: for each input key, the latest accepted attempt of that task in the same work item.
  const depsOf = new Map(
    rows.map((r) => {
      const tt = templateTask(defOf(r), r.t)
      const def = defOf(r)
      // A requester reads staff work only through the last dependency, as before; of the template's inputs only the
      // requirements and the test cases (what they confirm and try), never staff notes such as code or test results.
      const forRequester = (k: string) => {
        const src = def?.steps.flatMap((s) => s.tasks).find((x) => x.key === k)
        const o = def && src ? taskOutput(def, src) : null
        return o === 'requirements' || o === 'test-cases'
      }
      const keys = restricted.has(r.t.projectId)
        ? [...new Set([...tt.dependsOn.slice(-1), ...(tt.inputs ?? []).filter(forRequester)])]
        : taskInputKeys(def, r.t.stepKey, r.t.templateTaskKey)
      return [r.t.id, keys]
    }),
  )
  const withDeps = rows.filter((r) => depsOf.get(r.t.id)!.length)
  const accepted = withDeps.length
    ? await db
        .select()
        .from(tasks)
        .where(
          and(
            inArray(tasks.workItemId, [...new Set(withDeps.map((r) => r.t.workItemId))]),
            inArray(tasks.templateTaskKey, [...new Set(withDeps.flatMap((r) => depsOf.get(r.t.id)!))]),
            eq(tasks.state, 'accepted'),
            isNull(tasks.supersededAt),
          ),
        )
    : []
  const latestAccepted = new Map<string, TaskRow>()
  for (const a of accepted) {
    const k = `${a.workItemId}/${a.templateTaskKey}`
    const cur = latestAccepted.get(k)
    if (!cur || a.attempt > cur.attempt) latestAccepted.set(k, a)
  }
  // 1.117.41: what the design review settled, for the staff tasks made after its decision (a phase reads its parent's).
  const agreed = await itemAgreements(db, rows.filter((r) => !restricted.has(r.t.projectId) && r.t.role !== 'REQUESTER').flatMap((r) => [r.t.workItemId, ...(r.parentId ? [r.parentId] : [])]))
  const files = await attachmentsByTask(db, [...rows.map((r) => r.t.id), ...[...latestAccepted.values()].map((a) => a.id)])
  const delivery = await deliveries(db, rows.filter((r) => inferTaskView(templateTask(defOf(r), r.t)) === 'acceptance').map((r) => r.t.workItemId))
  // 1.90.3: the workspace turned on for a task of an item on an older workflow version, and the one a draft seeds.
  const bound = await boundWorkspaces(db, rows.filter((r) => !restricted.has(r.t.projectId)).map((r) => r.t.workItemId))

  /**
   * 1.95.1: the workspace this task may turn on (`POST /tasks/:id/workspace/enable`): its template has none, none is on
   * for it yet, and the item is active in the task's step; a person's task, review or approval while it is open, the
   * design's AI draft in any state. Who may press it (PM, admin, assignee; SA for a design) the page and core check.
   */
  const enableOf = (def: WorkflowTemplateDef | undefined, r: (typeof rows)[number]): WorkspaceKind | null => {
    if (!def || r.itemState !== 'active' || r.currentStepKey !== r.t.stepKey || r.t.supersededAt) return null
    if (r.t.type !== 'ai' && r.t.state !== 'open' && r.t.state !== 'in_progress') return null
    const list = bound.get(r.t.workItemId)
    if (workspaceKindOf(def, r.t.stepKey, r.t.templateTaskKey, list) || draftWorkspaceOf(def, r.t.stepKey, r.t.templateTaskKey, list)) return null
    const tt = findTemplateTask(def, r.t.stepKey, r.t.templateTaskKey)
    return tt ? enableKindOf(def, tt, r.t.stepKey) : null
  }
  return rows.map((r) => {
    const def = defOf(r)
    const inputs: TaskInput[] = []
    const requesterView = restricted.has(r.t.projectId)
    // The intake step's tasks start from the summary the requester confirmed with the secretary (staff only).
    if (r.intake && !requesterView && def?.intake?.step === r.t.stepKey) {
      inputs.push({
        templateTaskKey: INTAKE_INPUT_KEY,
        kind: null,
        title: { th: 'สรุปคำขอจากผู้ช่วย AI (ผู้ขอยืนยันแล้ว)', en: 'AI intake summary (confirmed by the requester)' },
        executor: 'ai',
        byViewer: false,
        result: { text: r.intake.text, attachmentIds: [], confidence: r.intake.confidence, missing: r.intake.missing },
        attachments: [],
      })
    }
    const settled = requesterView || r.t.role === 'REQUESTER' ? undefined : (agreed.get(r.t.workItemId) ?? (r.parentId ? agreed.get(r.parentId) : undefined))
    if (settled && settled.taskId !== r.t.id && r.t.createdAt >= settled.decidedAt) {
      inputs.push({
        templateTaskKey: DESIGN_REVIEW_INPUT_KEY,
        kind: null,
        title: DESIGN_REVIEW_INPUT_TITLE,
        executor: 'human',
        byViewer: false,
        result: { text: settled.text, attachmentIds: [] },
        attachments: [],
      })
    }
    for (const key of depsOf.get(r.t.id)!) {
      const dep = latestAccepted.get(`${r.t.workItemId}/${key}`)
      if (!dep) continue
      const depDef = defs.get(dep.templateId ?? r.templateId)
      const depTask = templateTask(depDef, dep)
      const result = (dep.result ?? { text: '' }) as TaskInput['result']
      const depFiles = requesterView ? forRequester(files.get(dep.id) ?? [], viewer!.id, { onlyOwn: true }) : (files.get(dep.id) ?? [])
      inputs.push({
        templateTaskKey: key,
        kind: depDef ? taskOutput(depDef, depTask) : null,
        title: depTask.title,
        executor: dep.executor as TaskInput['executor'],
        byViewer: !!viewer && dep.assigneeId === viewer.id,
        // A requester never learns the ids of staff files they cannot see.
        result: requesterView ? { ...forRequesterResult(result), attachmentIds: visibleIds(result.attachmentIds, depFiles) } : result,
        attachments: depFiles,
      })
    }
    const task = toTask(r.t, def, who, ai)
    // A person's task with test cases to check is a testing task (the verify view) unless its template says otherwise.
    const view = inferTaskView(templateTask(def, r.t), { testCases: inputs.some((i) => i.kind === 'test-cases' && i.result.text.trim()) })
    return shaped(TaskWithContext, {
      ...task,
      view,
      result: requesterView && task.result ? forRequesterResult(task.result) : task.result,
      // Requesters see no template internals (which tasks run on AI runners).
      capability: requesterView ? null : task.capability,
      uiMockup: requesterView ? undefined : task.uiMockup,
      workspace: requesterView ? undefined : (workspaceKindOf(def, r.t.stepKey, r.t.templateTaskKey, bound.get(r.t.workItemId)) ?? undefined),
      draftWorkspace: requesterView ? undefined : draftWorkspaceOf(def, r.t.stepKey, r.t.templateTaskKey, bound.get(r.t.workItemId))?.kind,
      enableWorkspace: requesterView ? undefined : (enableOf(def, r) ?? undefined),
      workItemTitle: r.workItemTitle,
      workItemPriority: r.workItemPriority,
      projectName: r.projectName,
      inputs,
      viewerIsRequester: requesterView,
      ...(view === 'acceptance' ? { delivery: delivery.get(r.t.workItemId) ?? null } : {}),
      attachments: requesterView ? forRequester(files.get(r.t.id) ?? [], viewer!.id) : (files.get(r.t.id) ?? []),
    }, 'TaskWithContext')
  })
}

/**
 * ส่งมอบ / ตรวจรับ (task views phase C): per work item, what it was agreed to deliver, from the latest accepted
 * requirements form: each story's "I want" (with its role when there is one) and what is out of scope, as plain one-line
 * text. Requesters get this text, never the form's fields (`data` stays staff-only).
 */
async function deliveries(db: Conn, workItemIds: string[]): Promise<Map<string, { items: string[]; outOfScope: string[] }>> {
  const out = new Map<string, { items: string[]; outOfScope: string[] }>()
  const ids = [...new Set(workItemIds)]
  if (!ids.length) return out
  const rows = await db
    .select({ workItemId: tasks.workItemId, result: tasks.result })
    .from(tasks)
    .where(and(inArray(tasks.workItemId, ids), eq(tasks.state, 'accepted'), isNull(tasks.supersededAt), sql`${tasks.result}->'data'->>'view' = 'requirements'`))
    .orderBy(desc(tasks.updatedAt))
  const one = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 300)
  for (const r of rows) {
    if (out.has(r.workItemId)) continue
    const data = r.result?.data
    if (data?.view !== 'requirements') continue
    out.set(r.workItemId, {
      items: data.stories.map((s) => one(s.want)).filter(Boolean).slice(0, 50),
      outOfScope: data.outOfScope.map(one).filter(Boolean).slice(0, 50),
    })
  }
  return out
}

/**
 * Attachments as requester `viewerId` may see them: no staff names or ids (another uploader's `uploadedById`
 * is null), and with `onlyOwn` only files the viewer uploaded, so staff-internal files on earlier tasks never
 * appear.
 */
function forRequester(list: Attachment[], viewerId: string, opts: { onlyOwn?: boolean } = {}): Attachment[] {
  return list
    .filter((a) => !opts.onlyOwn || a.uploadedById === viewerId)
    .map((a) => ({ ...a, uploadedById: a.uploadedById === viewerId ? a.uploadedById : null, uploadedByName: '' }))
}

/**
 * A task result as a requester sees it: without the AI drafter's internal `confidence` / `missing` notes, the test
 * marks and the view's structured fields (`data`); the text, composed from them, is what they read.
 */
function forRequesterResult<T extends { confidence?: unknown; missing?: unknown; cases?: unknown; data?: unknown; agreements?: unknown }>(
  result: T,
): Omit<T, 'confidence' | 'missing' | 'cases' | 'data' | 'agreements'> {
  const { confidence: _confidence, missing: _missing, cases: _cases, data: _data, agreements: _agreements, ...rest } = result
  return rest
}

/** Of `ids`, those among the visible `files`, in order. */
function visibleIds(ids: string[] | undefined, files: Attachment[]): string[] {
  const seen = new Set(files.map((f) => f.id))
  return (ids ?? []).filter((id) => seen.has(id))
}

/** Of `projectIds`, those `me` cannot see as staff (all of them for a requester). */
async function projectsHiddenFrom(db: Conn, me: Me, projectIds: string[]): Promise<Set<string>> {
  const ids = [...new Set(projectIds)]
  if (!ids.length || (me.isStaff && me.isAdmin)) return new Set()
  if (!me.isStaff) return new Set(ids)
  const member = await db
    .select({ id: projectMembers.projectId })
    .from(projectMembers)
    .where(and(eq(projectMembers.personId, me.id), inArray(projectMembers.projectId, ids)))
  const seen = new Set(member.map((m) => m.id))
  return new Set(ids.filter((id) => !seen.has(id)))
}

const requester = alias(people, 'requester')

const workItemCols = {
  w: workItems,
  templateKey: workflowTemplates.key,
  templateVersion: workflowTemplates.version,
  definition: workflowTemplates.definition,
  ownerName: people.displayName,
  requesterName: requester.displayName,
  streamName: streams.nameTh,
}

function workItemQuery(db: Conn) {
  return db
    .select(workItemCols)
    .from(workItems)
    .innerJoin(workflowTemplates, eq(workflowTemplates.id, workItems.templateId))
    .innerJoin(people, eq(people.id, workItems.ownerId))
    .leftJoin(requester, eq(requester.id, workItems.requesterId))
    .leftJoin(streams, eq(streams.id, workItems.streamId))
}

type WorkItemJoined = Awaited<ReturnType<ReturnType<typeof workItemQuery>['execute']>>[number]

type AdvanceState = {
  /** Ids of the items that are `awaitingAdvance`. */
  awaiting: Set<string>
  /** Open / scheduled discussions per item id (absent: none). */
  openDiscussions: Map<string, number>
}

/**
 * Per row: its open / scheduled discussion count, and whether the item is `awaitingAdvance`: active, every
 * task of the current step accepted (latest attempt), a next step exists, no step_advance proposal is
 * pending, and no open discussion holds the step.
 */
async function advanceState(db: Conn, rows: WorkItemJoined[]): Promise<AdvanceState> {
  const openDiscussions = new Map<string, number>()
  const active = rows.filter((r) => r.w.state === 'active').map((r) => r.w.id)
  if (active.length) {
    const counts = await db
      .select({ workItemId: discussions.workItemId, n: sql<number>`count(*)::int` })
      .from(discussions)
      .where(and(inArray(discussions.workItemId, active), inArray(discussions.state, ['open', 'scheduled'])))
      .groupBy(discussions.workItemId)
    for (const c of counts) if (c.workItemId) openDiscussions.set(c.workItemId, c.n)
  }
  const candidates = rows.filter((r) => {
    if (r.w.state !== 'active' || openDiscussions.has(r.w.id)) return false
    const def = adaptDefinition(r.definition as WorkflowTemplateDef, r.w.adaptations)
    const i = def.steps.findIndex((s) => s.key === r.w.currentStepKey)
    return i >= 0 && i < def.steps.length - 1
  })
  if (!candidates.length) return { awaiting: new Set(), openDiscussions }
  const ids = candidates.map((r) => r.w.id)
  const taskRows = await db
    .select({ workItemId: tasks.workItemId, key: tasks.templateTaskKey, attempt: tasks.attempt, state: tasks.state })
    .from(tasks)
    .where(and(inArray(tasks.workItemId, ids), isNull(tasks.supersededAt)))
  const pending = await db
    .select({ workItemId: proposals.workItemId })
    .from(proposals)
    .where(and(inArray(proposals.workItemId, ids), eq(proposals.kind, 'step_advance'), eq(proposals.state, 'pending')))
  const blocked = new Set(pending.map((p) => p.workItemId))
  const latest = new Map<string, { attempt: number; state: string }>()
  for (const t of taskRows) {
    const k = `${t.workItemId}/${t.key}`
    const cur = latest.get(k)
    if (!cur || t.attempt > cur.attempt) latest.set(k, t)
  }
  const out = new Set<string>()
  for (const r of candidates) {
    if (blocked.has(r.w.id)) continue
    const step = adaptDefinition(r.definition as WorkflowTemplateDef, r.w.adaptations).steps.find((s) => s.key === r.w.currentStepKey)!
    if (step.tasks.every((t) => latest.get(`${r.w.id}/${t.key}`)?.state === 'accepted')) out.add(r.w.id)
  }
  return { awaiting: out, openDiscussions }
}

function toWorkItem(r: WorkItemJoined, state: AdvanceState): WorkItem {
  const w = r.w
  return WorkItem.parse({
    id: w.id,
    projectId: w.projectId,
    title: w.title,
    description: w.description,
    templateKey: r.templateKey,
    templateVersion: r.templateVersion,
    currentStepKey: w.currentStepKey,
    priority: w.priority,
    targetDate: w.targetDate,
    ownerId: w.ownerId,
    ownerName: r.ownerName,
    requesterId: w.requesterId,
    requesterName: r.requesterName,
    state: w.state,
    awaitingAdvance: state.awaiting.has(w.id),
    openDiscussions: state.openDiscussions.get(w.id) ?? 0,
    sendBack: w.sendBack ?? null,
    streamId: w.streamId,
    streamName: r.streamName ?? null,
    featureFlag: w.featureFlag,
    breaking: w.breaking,
    parentId: w.parentId,
    ...(w.adaptations?.added?.length
      ? { adaptedSteps: adaptDefinition(r.definition as WorkflowTemplateDef, w.adaptations).steps.map((s) => ({ key: s.key, name: s.name })) }
      : {}),
    createdAt: w.createdAt.toISOString(),
    updatedAt: w.updatedAt.toISOString(),
  })
}

/** The item's step track: steps before the current one (all of them once done) are done. */
function stepsOf(def: WorkflowTemplateDef, w: { state: string; currentStepKey: string | null }): WorkItemStep[] {
  const currentIndex = def.steps.findIndex((s) => s.key === w.currentStepKey)
  return def.steps.map((s, i) => ({
    key: s.key,
    name: s.name,
    ...(s.requesterName ? { requesterName: s.requesterName } : {}),
    status:
      w.state === 'done' || (currentIndex >= 0 && i < currentIndex)
        ? ('done' as const)
        : i === currentIndex
          ? ('current' as const)
          : ('pending' as const),
  }))
}

/**
 * The To-do page's context: work items (title, project, priority, target date, step track) and project names
 * for the given ids, limited to projects `me` sees as staff.
 */
async function todoContext(
  db: Conn,
  me: Me,
  workItemIds: string[],
  projectIds: string[],
): Promise<{ workItems: Record<string, TodoWorkItem>; projectNames: Record<string, string> }> {
  const ids = [...new Set(workItemIds)]
  const parent = alias(workItems, 'todo_parent')
  const rows = ids.length
    ? await db
        .select({
          w: workItems,
          projectName: projects.name,
          definition: workflowTemplates.definition,
          streamName: streams.nameTh,
          parentTitle: parent.title,
        })
        .from(workItems)
        .innerJoin(projects, eq(projects.id, workItems.projectId))
        .innerJoin(workflowTemplates, eq(workflowTemplates.id, workItems.templateId))
        .leftJoin(streams, eq(streams.id, workItems.streamId))
        .leftJoin(parent, eq(parent.id, workItems.parentId))
        .where(inArray(workItems.id, ids))
    : []
  // A phase item's place among its parent's live (not cancelled) phases, so "เฟส n/m" never reads 3/2 after a cancel;
  // a cancelled phase row names no phase. One query per call, never a join (a join could repeat an item's row).
  const parentIds = [...new Set(rows.flatMap((r) => (r.w.parentId ? [r.w.parentId] : [])))]
  const livePhases = parentIds.length
    ? await db
        .select({ parentId: workItemPhases.workItemId, childItemId: workItemPhases.childItemId, position: workItemPhases.position })
        .from(workItemPhases)
        .where(and(inArray(workItemPhases.workItemId, parentIds), ne(workItemPhases.state, 'cancelled')))
        .orderBy(asc(workItemPhases.workItemId), asc(workItemPhases.position))
    : []
  const phaseOf = (childId: string, parentId: string): { position: number; total: number } | null => {
    const siblings = livePhases.filter((x) => x.parentId === parentId)
    const at = siblings.findIndex((x) => x.childItemId === childId)
    return at < 0 ? null : { position: at + 1, total: siblings.length }
  }
  const allProjects = [...new Set([...projectIds, ...rows.map((r) => r.w.projectId)])]
  const hidden = await projectsHiddenFrom(db, me, allProjects)
  const items: Record<string, TodoWorkItem> = {}
  for (const r of rows) {
    if (hidden.has(r.w.projectId)) continue
    const phase = r.w.parentId && r.parentTitle !== null ? phaseOf(r.w.id, r.w.parentId) : null
    items[r.w.id] = TodoWorkItem.parse({
      id: r.w.id,
      title: r.w.title,
      projectId: r.w.projectId,
      projectName: r.projectName,
      priority: r.w.priority,
      targetDate: r.w.targetDate,
      steps: stepsOf(adaptDefinition(r.definition as WorkflowTemplateDef, r.w.adaptations), r.w),
      streamName: r.streamName ?? null,
      phase: phase ? { parentId: r.w.parentId, parentTitle: r.parentTitle, ...phase } : null,
    })
  }
  const visible = allProjects.filter((id) => !hidden.has(id))
  const named = visible.length
    ? await db.select({ id: projects.id, name: projects.name }).from(projects).where(inArray(projects.id, visible))
    : []
  return { workItems: items, projectNames: Object.fromEntries(named.map((p) => [p.id, p.name])) }
}

export async function getWorkItemDetail(db: Conn, me: Me, id: string): Promise<WorkItemDetail> {
  requireStaffMe(me)
  const [r] = await workItemQuery(db).where(eq(workItems.id, id))
  if (!r || !(await canSeeProject(db, me, r.w.projectId))) throw notFound()
  const def = adaptDefinition(r.definition as WorkflowTemplateDef, r.w.adaptations)

  const steps = stepsOf(def, r.w)

  // Attempts left under an earlier workflow (a switch, D9) are history: the timeline keeps them, the steps do not.
  const taskRows = await db.select().from(tasks).where(and(eq(tasks.workItemId, id), isNull(tasks.templateId)))
  const position = (t: TaskRow): [number, number, number] => {
    const si = def.steps.findIndex((s) => s.key === t.stepKey)
    const ti = def.steps[si]?.tasks.findIndex((x) => x.key === t.templateTaskKey) ?? -1
    return [si, ti, t.attempt]
  }
  taskRows.sort((a, b) => {
    const pa = position(a)
    const pb = position(b)
    return pa[0] - pb[0] || pa[1] - pb[1] || pa[2] - pb[2]
  })

  const who = await names(db, taskRows.flatMap((t) => [t.assigneeId, t.proposedAssigneeId]))
  const ai = await aiStates(db, taskRows.map((row) => ({ row, def })))
  const runs = await latestRuns(db, taskRows.map((t) => t.id))
  const parked = await parkedTasks(db, taskRows.map((t) => t.id))
  const built = taskRows.map((t) => toTask(t, def, who, ai))
  const reasons = await waitReasonsOf(db, me, id, built.filter((t) => mayWaitForRunner(t, runs.get(t.id))).map((t) => t.id))
  const files = new Map<string, StepFilesState | null>()
  for (const t of taskRows) files.set(t.id, await taskFilesState(db, t, def))
  return shaped(WorkItemDetail, {
    ...toWorkItem(r, await advanceState(db, [r])),
    steps,
    tasks: built.map((t) => ({
      ...t,
      run: runs.get(t.id) ?? null,
      parked: parked.has(t.id),
      stepFiles: files.get(t.id) ?? null,
      ...(reasons.has(t.id) ? { waitReasons: reasons.get(t.id) } : {}),
    })),
    defect: await defectView(db, id),
    sendBackOptions: await sendBackOptions(db, def, r.w),
    repeatStepKey: r.w.parentId ? null : (def.steps.find((s) => s.repeatPerPhase)?.key ?? null),
    phase: await phaseRef(db, r.w, def),
    workspaces: await itemWorkspaces(db, r.w, def),
    coRequesters: await db
      .select({ id: people.id, name: people.displayName })
      .from(workItemRequesters)
      .innerJoin(people, eq(people.id, workItemRequesters.personId))
      .where(eq(workItemRequesters.workItemId, id))
      .orderBy(asc(workItemRequesters.addedAt), asc(people.displayName)),
  }, 'WorkItemDetail')
}

/** 1.95.1: the item's requirements and design workspaces, and where its workflow has the design workspace. */
async function itemWorkspaces(db: Conn, w: { id: string; currentStepKey: string | null }, def: WorkflowTemplateDef): Promise<WorkItemDetail['workspaces']> {
  const rows = await db.select({ id: workspaces.id, kind: workspaces.kind }).from(workspaces).where(eq(workspaces.workItemId, w.id))
  const support = designSupportOf(def)
  const step = support.stepKey ? def.steps.find((s) => s.key === support.stepKey) : undefined
  return {
    requirements: rows.find((x) => x.kind === 'requirements')?.id ?? null,
    design: rows.find((x) => x.kind === 'design')?.id ?? null,
    designMode: support.mode,
    designStep: step ? { key: step.key, name: { th: step.name.th, en: step.name.en ?? step.name.th }, current: w.currentStepKey === step.key } : null,
  }
}

/** D14: the steps the item's current step may send it back to, each with how often that edge was used. */
async function sendBackOptions(db: Conn, def: WorkflowTemplateDef, w: { id: string; state: string; currentStepKey: string | null }): Promise<SendBackOption[]> {
  if (w.state !== 'active' || !w.currentStepKey) return []
  const step = def.steps.find((s) => s.key === w.currentStepKey)
  if (!step?.sendBackTo?.length) return []
  return sendBackEdges(db, w.id, step, step.sendBackTo.flatMap((key) => def.steps.find((s) => s.key === key) ?? []))
}

async function sendBackEdges(db: Conn, workItemId: string, step: TemplateStep, targets: TemplateStep[]): Promise<SendBackOption[]> {
  const out: SendBackOption[] = []
  for (const to of targets) {
    out.push({ key: to.key, name: to.name, used: await sendBackCount(db, workItemId, step.key, to.key), max: step.maxSendBacks ?? DEFAULT_MAX_SEND_BACKS })
  }
  return out
}

/** Where asking for changes on this open review or approval may send its item; null when it only redoes its own step. */
async function taskSendBack(db: Conn, t: TaskWithContext): Promise<TaskSendBack | null> {
  if ((t.type !== 'review' && t.type !== 'approval') || (t.state !== 'open' && t.state !== 'in_progress')) return null
  const [r] = await workItemQuery(db).where(eq(workItems.id, t.workItemId))
  if (r?.w.state !== 'active' || r.w.currentStepKey !== t.stepKey) return null
  const def = adaptDefinition(r.definition as WorkflowTemplateDef, r.w.adaptations)
  const step = def.steps.find((s) => s.key === t.stepKey)
  const back = reviewSendBack(def, t.stepKey, t.templateTaskKey, !!r.w.parentId)
  return step && back ? { options: await sendBackEdges(db, t.workItemId, step, back.targets), auto: back.auto } : null
}

function eventEntry(e: typeof events.$inferSelect, actorName: string | null) {
  return {
    id: e.id,
    type: e.type,
    actorKind: e.actorKind,
    actorId: e.actorId,
    actorName: actorName ?? null,
    taskId: e.taskId,
    reason: e.reason,
    payload: e.payload,
    createdAt: e.createdAt.toISOString(),
  }
}

/**
 * One page of a work item's timeline, newest first by seq (staff who see the item; 404 otherwise). `before` is
 * the seq cursor from the previous page; `nextBefore` is null once the oldest event is on the page.
 */
export async function listWorkItemEvents(
  db: Conn,
  me: Me,
  id: string,
  { before, limit, kind = 'all' }: { before?: number; limit: number; kind?: 'all' | 'key' },
): Promise<WorkItemEventsPage> {
  await requireWorkItemVisible(db, me, id)
  const rows = await db
    .select({ e: events, actorName: people.displayName })
    .from(events)
    .leftJoin(people, eq(people.id, events.actorId))
    .where(
      and(
        eq(events.workItemId, id),
        before === undefined ? undefined : lt(events.seq, before),
        kind === 'key' ? inArray(events.type, [...KEY_EVENT_TYPES]) : undefined,
      ),
    )
    .orderBy(desc(events.seq))
    .limit(limit + 1)
  const more = rows.length > limit
  const shown = rows.slice(0, limit)
  return WorkItemEventsPage.parse({
    events: shown.map(({ e, actorName }) => ({ ...eventEntry(e, actorName), seq: e.seq })),
    nextBefore: more ? shown.at(-1)!.e.seq : null,
  })
}

export async function listWorkItems(db: Conn, me: Me, projectId: string): Promise<WorkItem[]> {
  requireStaffMe(me)
  const [project] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId))
  if (!project || !(await canSeeProject(db, me, projectId))) throw notFound()
  const rows = await workItemQuery(db)
    .where(eq(workItems.projectId, projectId))
    .orderBy(desc(workItems.createdAt), desc(workItems.id))
  const state = await advanceState(db, rows)
  return rows.map((r) => toWorkItem(r, state))
}

/** Staff see tasks of their projects; anyone sees a REQUESTER task assigned to them (the requester view). */
export async function getTask(db: Conn, me: Me, id: string): Promise<TaskWithContext> {
  const [found] = await tasksWithContext(db, eq(tasks.id, id), [], me)
  if (!found) throw notFound()
  if (!(await staffSeesProject(db, me, found.projectId)) && !ownRequesterTask(me, found)) throw notFound()
  const sendBack = await taskSendBack(db, found)
  const t = sendBack ? { ...found, sendBack } : found
  // Requesters never see runs.
  if (t.viewerIsRequester) return t
  const runs = await latestRuns(db, [t.id])
  const parked = await parkedTasks(db, [t.id])
  const [row] = await db.select().from(tasks).where(eq(tasks.id, t.id))
  const [tpl] = row ? await db.select({ definition: workflowTemplates.definition }).from(workItems).innerJoin(workflowTemplates, eq(workflowTemplates.id, workItems.templateId)).where(eq(workItems.id, row.workItemId)) : []
  const stepFiles = row && tpl ? await taskFilesState(db, row, tpl.definition as WorkflowTemplateDef) : null
  const reasons = mayWaitForRunner(t, runs.get(t.id)) ? await waitReasonsOf(db, me, t.workItemId, [t.id]) : new Map<string, WaitReason[]>()
  return { ...t, run: runs.get(t.id) ?? null, parked: parked.has(t.id), parkedOn: parked.get(t.id) ?? null, stepFiles, ...(reasons.has(t.id) ? { waitReasons: reasons.get(t.id) } : {}) }
}

export async function getTodo(db: Conn, me: Me, opts: { teamNews?: boolean } = {}): Promise<Todo> {
  requireStaffMe(me)
  const order = [priorityRank, asc(tasks.createdAt), asc(tasks.id)]

  // Includes REQUESTER tasks of items this person asked for (requester view when outside the project).
  const mine = await tasksWithContext(
    db,
    and(eq(tasks.assigneeId, me.id), inArray(tasks.state, ['open', 'in_progress'])),
    order,
    me,
  )

  const pmProjects = db
    .select({ id: projectMembers.projectId })
    .from(projectMembers)
    .where(and(eq(projectMembers.personId, me.id), sql`'PM' = any(${projectMembers.roles})`))
  const pmlessProjects = db
    .select({ id: projects.id })
    .from(projects)
    .where(
      sql`not exists (select 1 from ${projectMembers} pm where pm.project_id = ${projects.id} and 'PM' = any(pm.roles))`,
    )
  const inScope = (col: typeof tasks.projectId | typeof workItems.projectId) =>
    me.isAdmin ? or(inArray(col, pmProjects), inArray(col, pmlessProjects)) : inArray(col, pmProjects)
  const scope = inScope(tasks.projectId)

  const confirmations = await tasksWithContext(
    db,
    and(
      scope,
      inArray(tasks.state, [...ACTIVE]),
      or(
        eq(tasks.state, 'proposed'),
        and(isNull(tasks.assigneeId), isNull(tasks.proposedAssigneeId), eq(tasks.executor, 'human')),
        and(isNull(tasks.assigneeId), eq(tasks.executor, 'ai')),
      ),
    ),
    order,
  )
  // Finished steps waiting for a PM to advance them (e.g. after the step_advance proposal was rejected).
  const items = await workItemQuery(db)
    .where(and(inScope(workItems.projectId), eq(workItems.state, 'active')))
    .orderBy(priorityRank, asc(workItems.updatedAt), asc(workItems.id))
  const state = await advanceState(db, items)
  const proposalList = await pendingForDecider(db, me)
  const awaitingAdvance = items.filter((r) => state.awaiting.has(r.w.id)).map((r) => toWorkItem(r, state))
  // 1.106.0: "ทำร่วมกับคนอื่น", the live tasks I am a teammate on (never one I own: that is under my tasks).
  const team = await teammateTodo(db, me, { news: opts.teamNews })
  const withOthers = team.taskIds.length ? await tasksWithContext(db, inArray(tasks.id, team.taskIds), order, me) : []
  // Tasks shown in the requester view get no context: their project stays hidden.
  const staffTasks = [...mine.filter((t) => !t.viewerIsRequester), ...confirmations, ...withOthers]
  const context = await todoContext(
    db,
    me,
    [
      ...staffTasks.map((t) => t.workItemId),
      ...proposalList.flatMap((p) => (p.workItemId ? [p.workItemId] : [])),
      ...awaitingAdvance.map((w) => w.id),
    ],
    [
      ...staffTasks.map((t) => t.projectId),
      ...proposalList.flatMap((p) => (p.projectId ? [p.projectId] : [])),
      ...awaitingAdvance.map((w) => w.projectId),
    ],
  )
  return shaped(Todo, {
    tasks: mine,
    confirmations,
    proposals: proposalList,
    awaitingAdvance,
    ...context,
    withOthers,
    team: Object.fromEntries(team.info),
  }, 'Todo')
}

/** "Things I need to answer": my active REQUESTER tasks, oldest first (any signed-in person). */
export async function getMyAnswers(db: Conn, me: Me): Promise<TaskWithContext[]> {
  return tasksWithContext(
    db,
    and(eq(tasks.assigneeId, me.id), eq(tasks.role, 'REQUESTER'), inArray(tasks.state, [...ACTIVE])),
    [asc(tasks.createdAt), asc(tasks.id)],
    me,
  )
}

/** How long a declined chat request stays on the requester's list (1.62). */
export const DECLINED_REQUEST_DAYS = 30

/**
 * Requests `me` sent through chat that have no work item yet, newest first: the intake proposal still waiting for a
 * PM, or one a PM declined in the last 30 days. An accepted one is a work item (getMyRequests); a superseded one was
 * replaced by another proposal. The PM's note stays with the PM.
 */
export async function getMyPendingRequests(db: Conn, me: Me): Promise<MyPendingRequest[]> {
  const rows = await db
    .select({ p: proposals, projectName: projects.name })
    .from(proposals)
    .leftJoin(projects, eq(projects.id, proposals.projectId))
    .where(
      and(
        eq(proposals.kind, 'create_work_item'),
        eq(proposals.onBehalfOf, me.id),
        // 1.90.0: a declined proposal moved into the request inbox shows there (GET /me/requests/open), not twice.
        sql`not exists (select 1 from requests r where r.source_ref->>'proposalId' = ${proposals.id}::text)`,
        or(
          eq(proposals.state, 'pending'),
          and(eq(proposals.state, 'rejected'), sql`${proposals.decidedAt} > now() - make_interval(days => ${DECLINED_REQUEST_DAYS})`),
        ),
      ),
    )
    .orderBy(desc(proposals.createdAt), desc(proposals.id))
  return rows.map(({ p, projectName }) => {
    const payload = (p.payload ?? {}) as { title?: unknown }
    return MyPendingRequest.parse({
      proposalId: p.id,
      title: typeof payload.title === 'string' && payload.title.trim() ? payload.title : p.summary,
      projectName: projectName ?? null,
      state: p.state === 'pending' ? 'waiting' : 'declined',
      createdAt: p.createdAt.toISOString(),
      decidedAt: p.decidedAt?.toISOString() ?? null,
    })
  })
}

/**
 * Work items `me` asked for (requester_id = me) or follows as a co-requester (request triage phase C, §12.3: a request of
 * theirs was merged into it or added to it), newest first, in plain-language status.
 */
export async function getMyRequests(db: Conn, me: Me): Promise<MyRequest[]> {
  return myRequestRows(db, me, mineOrCo(me))
}

/** I am the work item's requester, or one of its co-requesters. */
const mineOrCo = (me: Me): SQL =>
  or(
    eq(workItems.requesterId, me.id),
    sql`exists (select 1 from ${workItemRequesters} wr where wr.work_item_id = ${workItems.id} and wr.person_id = ${me.id})`,
  )!

async function myRequestRows(db: Conn, me: Me, where: SQL): Promise<MyRequest[]> {
  const rows = await db
    .select({ w: workItems, projectName: projects.name, definition: workflowTemplates.definition })
    .from(workItems)
    .innerJoin(projects, eq(projects.id, workItems.projectId))
    .innerJoin(workflowTemplates, eq(workflowTemplates.id, workItems.templateId))
    .where(where)
    .orderBy(desc(workItems.createdAt), desc(workItems.id))
  if (!rows.length) return []
  const waiting = new Set(
    (
      await db
        .selectDistinct({ id: tasks.workItemId })
        .from(tasks)
        .where(
          and(
            inArray(tasks.workItemId, rows.map((r) => r.w.id)),
            eq(tasks.assigneeId, me.id),
            eq(tasks.role, 'REQUESTER'),
            inArray(tasks.state, [...ACTIVE]),
          ),
        )
    ).map((t) => t.id),
  )
  // 1.94.0: questions the BA sent from the workspace wait for the requester too.
  for (const a of await db
    .selectDistinct({ id: workspaceAsks.workItemId })
    .from(workspaceAsks)
    // Only while the workspace's BA task is live (the same rule as the list and the page: review of PR #182, L2).
    .innerJoin(workspaces, eq(workspaces.id, workspaceAsks.workspaceId))
    .innerJoin(tasks, eq(tasks.id, workspaces.taskId))
    .where(
      and(
        inArray(workspaceAsks.workItemId, rows.map((r) => r.w.id)),
        eq(workspaceAsks.requesterId, me.id),
        eq(workspaceAsks.state, 'open'),
        isNull(tasks.supersededAt),
        inArray(tasks.state, ['open', 'in_progress']),
      ),
    ))
    waiting.add(a.id)
  const contacts = await names(db, rows.map((r) => r.w.ownerId))
  const cos = await db
    .select({ id: workItemRequesters.workItemId, n: sql<number>`count(*)::int` })
    .from(workItemRequesters)
    .where(inArray(workItemRequesters.workItemId, rows.map((r) => r.w.id)))
    .groupBy(workItemRequesters.workItemId)
  return rows.map(({ w, projectName, definition }) => {
    const def = adaptDefinition(definition as WorkflowTemplateDef, w.adaptations)
    const status: RequestStatus =
      w.state === 'cancelled' || w.state === 'done'
        ? w.state
        : waiting.has(w.id)
          ? 'waiting_for_you'
          : w.currentStepKey === def.steps[0]?.key
            ? 'submitted'
            : 'in_progress'
    const step = def.steps.find((s) => s.key === w.currentStepKey)
    return MyRequest.parse({
      workItemId: w.id,
      title: w.title,
      projectName,
      status,
      currentStepName: step?.name ?? null,
      updatedAt: w.updatedAt.toISOString(),
      currentStepKey: step?.key ?? null,
      steps: stepsOf(def, w),
      targetDate: w.targetDate,
      contactName: contacts.get(w.ownerId) ?? null,
      coRequester: w.requesterId !== me.id,
      // The others who asked for it: the co-requesters, and the requester when I am one of the co-requesters.
      coRequesters: Math.max(0, (cos.find((c) => c.id === w.id)?.n ?? 0) + (w.requesterId ? 1 : 0) - 1),
    })
  })
}

/** Work item events a requester may see on their own request; task events only for their own REQUESTER tasks. */
const REQUEST_ITEM_EVENTS = [
  'work_item.created', 'work_item.step_advanced', 'work_item.reopened', 'work_item.target_date_changed',
  'work_item.done', 'work_item.cancelled', 'agent_task.shared', 'work_item.workflow_switched',
] as const
const REQUEST_TASK_EVENTS = ['task.created', 'task.accepted', 'task.rejected'] as const

/**
 * The caller's own request (404 otherwise, staff included: this is the requester view) with its plain-language
 * timeline and the delivery summary. Nothing here carries staff ids, reasons, payloads or internal tasks; the only
 * staff name is the contact person (the owner), as in the list.
 */
export async function getMyRequestDetail(db: Conn, me: Me, id: string): Promise<MyRequestDetail> {
  const [request] = await myRequestRows(db, me, and(eq(workItems.id, id), mineOrCo(me))!)
  if (!request) throw notFound()
  const [item] = await db
    .select({ definition: workflowTemplates.definition, adaptations: workItems.adaptations })
    .from(workItems)
    .innerJoin(workflowTemplates, eq(workflowTemplates.id, workItems.templateId))
    .where(eq(workItems.id, id))
  const def = adaptDefinition(item!.definition as WorkflowTemplateDef, item!.adaptations)
  const stepName = (key: unknown) => def.steps.find((s) => s.key === key)?.name ?? null

  const rows = await db
    .select({ e: events, taskType: tasks.type })
    .from(events)
    .leftJoin(tasks, eq(tasks.id, events.taskId))
    .where(
      and(
        eq(events.workItemId, id),
        or(
          inArray(events.type, [...REQUEST_ITEM_EVENTS]),
          and(inArray(events.type, [...REQUEST_TASK_EVENTS]), eq(tasks.role, 'REQUESTER'), eq(tasks.assigneeId, me.id)),
        ),
      ),
    )
    .orderBy(desc(events.seq))
    .limit(REQUEST_TIMELINE_LIMIT)
  // A long history keeps where it started: the received event replaces the oldest row past the cap.
  if (rows.length === REQUEST_TIMELINE_LIMIT && !rows.some((r) => r.e.type === 'work_item.created')) {
    const [created] = await db
      .select({ e: events, taskType: tasks.type })
      .from(events)
      .leftJoin(tasks, eq(tasks.id, events.taskId))
      .where(and(eq(events.workItemId, id), eq(events.type, 'work_item.created')))
      .orderBy(events.seq)
      .limit(1)
    if (created) rows.splice(rows.length - 1, 1, created)
  }
  // D9: what staff shared, newest first; a share they withdrew leaves no trace in the timeline.
  // What staff shared is for the requester (D9); a co-requester follows the steps only.
  const shared = request.coRequester ? [] : await requestSharesFor(db, id)
  const liveShares = new Set(shared.map((x) => x.id))
  const timeline: RequestEvent[] = []
  for (const { e, taskType } of rows) {
    const payload = (e.payload ?? {}) as Record<string, unknown>
    const approval = taskType === 'approval'
    const byYou = e.actorId === me.id
    let kind: RequestEvent['kind'] | null = null
    let stepKey: string | null = null
    let date: string | null = null
    switch (e.type) {
      case 'work_item.created': kind = 'received'; break
      case 'work_item.step_advanced':
        // The last step's advance is followed by work_item.done.
        if (typeof payload.to === 'string') { kind = 'step'; stepKey = payload.to }
        break
      case 'work_item.reopened':
        if (typeof payload.to === 'string') { kind = 'reopened'; stepKey = payload.to }
        break
      // Another workflow (D9): the requester sees the step the work continues at, in the new workflow's words.
      case 'work_item.workflow_switched':
        if (typeof payload.step === 'string') { kind = 'step'; stepKey = payload.step }
        break
      case 'work_item.target_date_changed':
        kind = 'expected_date'
        date = typeof payload.to === 'string' ? payload.to : null
        break
      case 'work_item.done': kind = 'done'; break
      case 'work_item.cancelled': kind = 'cancelled'; break
      case 'agent_task.shared':
        kind = Array.isArray(payload.shareIds) && payload.shareIds.some((x) => liveShares.has(String(x))) ? 'shared' : null
        break
      case 'task.created': kind = approval ? 'delivery' : 'question'; break
      case 'task.accepted': kind = approval ? 'accepted' : 'answered'; break
      // Only the requester's own "changes" decision; a task closed by a step reopen is not theirs.
      case 'task.rejected': kind = byYou ? 'changes' : null; break
    }
    if (!kind) continue
    timeline.push(
      RequestEvent.parse({ kind, at: e.createdAt.toISOString(), stepKey, stepName: stepKey ? stepName(stepKey) : null, date, byYou }),
    )
  }
  return MyRequestDetail.parse({ ...request, timeline, delivered: await deliveredText(db, me, id, def), shared })
}

/**
 * What the requester already sees as the input of their latest delivery acceptance (a REQUESTER approval task
 * assigned to them): the latest accepted attempt of its last dependency, as text only. Null without one.
 */
async function deliveredText(db: Conn, me: Me, workItemId: string, def: WorkflowTemplateDef): Promise<string | null> {
  const [accept] = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.workItemId, workItemId), eq(tasks.role, 'REQUESTER'), eq(tasks.type, 'approval'), eq(tasks.assigneeId, me.id)))
    .orderBy(desc(tasks.createdAt), desc(tasks.attempt))
    .limit(1)
  if (!accept) return null
  const acceptDef = accept.templateId ? (await definitions(db, [accept.templateId])).get(accept.templateId) : def
  const depKey = templateTask(acceptDef, accept).dependsOn.at(-1)
  if (!depKey) return null
  const [dep] = await db
    .select({ result: tasks.result })
    .from(tasks)
    .where(
      and(eq(tasks.workItemId, workItemId), eq(tasks.templateTaskKey, depKey), eq(tasks.state, 'accepted'), isNull(tasks.supersededAt)),
    )
    .orderBy(desc(tasks.attempt))
    .limit(1)
  const text = (dep?.result as { text?: unknown } | null)?.text
  return typeof text === 'string' && text.trim() ? text : null
}

/**
 * Latest version of every workflow offered in `projectId` (null: department-wide, without any project's own), sorted
 * by key: built-in ones the department does not hide, department ones, the project's own; never archived ones.
 */
export async function listTemplates(db: Conn, projectId: string | null = null, opts: { includeHidden?: boolean } = {}): Promise<WorkflowTemplateSummary[]> {
  const out: WorkflowTemplateSummary[] = []
  for (const r of await liveWorkflows(db, projectId, opts)) {
    // Extension-only templates (defect) are never offered for manual creation.
    if (isExtensionOnlyTemplate(r.key)) continue
    const def = r.def
    out.push(
      WorkflowTemplateSummary.parse({
        key: r.key,
        version: r.version,
        name: def.name,
        description: def.description ?? null,
        weight: def.weight ?? 3,
        policyTags: def.policyTags ?? [],
        requestTypes: def.intake?.types.map((t) => t.type) ?? [],
        fastTrack: !!def.fastTrack,
        scope: r.scope,
        steps: def.steps.map((s) => ({ key: s.key, name: s.name })),
      }),
    )
  }
  return out
}

/** Template capabilities a runner works (a workflow task run, not an agent task). */
const RUNNER_TASK_CAPABILITIES = ['analyze-repo', 'code-change', 'run-tests']

/**
 * A runner-backed task's files for `in/` and the old-runner warning (runner-step-files §4), while it waits for or is
 * worked by a runner; null for any other task.
 */
async function taskFilesState(db: Conn, t: TaskRow, def: WorkflowTemplateDef): Promise<StepFilesState | null> {
  const tt = def.steps.find((s) => s.key === t.stepKey)?.tasks.find((x) => x.key === t.templateTaskKey)
  if (t.executor !== 'ai' || t.supersededAt || !['open', 'in_progress'].includes(t.state) || !tt?.capability || !RUNNER_TASK_CAPABILITIES.includes(tt.capability)) return null
  const { files } = await stepFilesOfTask(db, t.id, { ignoreTextOnly: true })
  if (!files.length) return null
  return filesState(db, { projectId: t.projectId, count: files.length, textOnly: t.textOnly, capability: tt.capability, min: RUNNER_STEP_FILES_VERSION })
}
