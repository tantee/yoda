import {
  AgentRun,
  GIVE_BACK_STRIKE_AFTER,
  TRANSIENT_GIVE_BACKS,
  type GiveBackCause,
  AvailableTask,
  MyRun,
  type ListTasksInput,
  type Me,
  type RunnerCapability,
  type TemplateTask,
  type WorkflowTemplateDef,
  runnerReaches,
} from '@yoda/shared'
import { isHeldPhase, isManualPhase, isWaitingOnProject, notHeldPhase, notManualPhase, notWaitingOnProject } from '../coordinator/hold.js'
import { notDecidingRepos, reposDeciding } from '../work/repo-plan.js'
import { upstreamWait } from '../work/repo-order.js'
import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import { invalidState, notFound } from '../auth/plugin.js'
import { draftChanged, waitingDraft } from '../work/drafts.js'
import type { Db, Tx } from '../db/client.js'
import { agentRuns, agentTasks, discussions, events, projectMembers, projects, runners, tasks, workflowTemplates, workItems } from '../db/schema.js'
import { lockProject, requireActiveProject } from '../projects/access.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { definitionOf, failAiTask, isPmOrAdmin, lockItem, type WorkItemRow } from '../work/engine.js'
import { endRun, type RunnerRow } from './records.js'
import { backingOff, causeOf, nextGiveBack, noticeGiveBack, retryAtOf, updateStreakEvent } from './give-back.js'
import { contactAt, deadAt, holdAt, isHeld, isLive, liveAt } from './hold.js'
import { checkSafeguards } from './safeguards.js'
import { aiTitle, sensitiveDefectIds } from '../defects/ai-view.js'
import { endAgentRun, listAvailableAgentTasks, lockAgentTask, sweepAgentTasks } from '../agent-tasks/runs.js'
import { sweepInfraChanges } from '../infra/changes.js'
import { taskHasStepFiles } from './step-files.js'
import { recordPoll } from './queue.js'
import { blockingHomes, homeAllows, waitsForHome } from './sessions.js'
import { baseBranchFor, RUNNER_STREAMS_VERSION } from '../streams/service.js'
import { importBlocksRunner } from '../imports/service.js'

/** An authenticated runner and the staff person it acts for. */
export type RunnerCtx = { runner: RunnerRow; owner: Me }

export type RunnerDeps = WorkDeps & {
  config: WorkDeps['config'] & { runnerLeaseSeconds: number }
  /** Clock for leases and working hours (tests inject one); defaults to the system clock. */
  now?: () => Date
}

type TaskRow = typeof tasks.$inferSelect
type RunRow = typeof agentRuns.$inferSelect
/** A run of a workflow task (not of an agent task). */
export type TaskRunRow = RunRow & { taskId: string }

/** Failed or expired runs on one task row after which the task goes back to people. */
export const RUN_STRIKES = 3
const LIST_LIMIT = 20

export const nowOf = (deps: { now?: () => Date }) => deps.now?.() ?? new Date()
export const leaseFrom = (deps: RunnerDeps, now: Date) => new Date(now.getTime() + deps.config.runnerLeaseSeconds * 1000)
export const asOwner = (rc: RunnerCtx) => ({ id: rc.owner.id, kind: 'ai' as const })

const priorityRank = sql`case ${workItems.priority} when 'urgent' then 0 when 'high' then 1 when 'normal' then 2 else 3 end`

/**
 * Not waiting on a runner's question: no parked discussion, or it has been decided. 1.82.0: nor on a command approval
 * the agent stopped for (`parkedApprovalId`, cleared when a person answers it).
 */
const notParked = and(
  or(isNull(tasks.parkedDiscussionId), sql`exists (select 1 from ${discussions} d where d.id = ${tasks.parkedDiscussionId} and d.state = 'decided')`),
  isNull(tasks.parkedApprovalId),
)

/** The AI gave up on the task (latest `ai.failed` / `ai.retried` is a failure): it waits for people. */
const aiGaveUp = sql`coalesce((
  select e.type = 'ai.failed' from ${events} e
  where e.task_id = ${tasks.id} and e.type in ('ai.failed', 'ai.retried')
  order by e.seq desc limit 1
), false)`

/** The task is not marked to be done outside Yoda. */
export const notMarkedOutside = sql`not jsonb_exists(${workItems.outsideTasks}, ${tasks.templateTaskKey})`

function templateTaskOf(def: WorkflowTemplateDef, task: TaskRow): TemplateTask | undefined {
  return def.steps.find((s) => s.key === task.stepKey)?.tasks.find((t) => t.key === task.templateTaskKey)
}

/** Capabilities this runner may be offered: its own, narrowed by the request; never `draft-text`. */
function offered(rc: RunnerCtx, input: ListTasksInput): RunnerCapability[] {
  const own = rc.runner.capabilities as RunnerCapability[]
  return input.capabilities ? own.filter((c) => input.capabilities!.includes(c)) : own
}

/**
 * Tasks the runner may claim unattended, urgent first then oldest (at most 20): open, unassigned AI tasks of
 * the current step of an active work item, not superseded or parked, whose capability the runner has, in
 * projects the owner sees that are not no-AI; a step with files only when the runner takes them (`files`). An on-demand runner never polls the queue: 409 `invalid_state`
 * (`on_demand_runner`); it claims a task by id (`yoda-runner work <id>`).
 */
export async function listAvailableTasks(deps: RunnerDeps, rc: RunnerCtx, input: ListTasksInput): Promise<AvailableTask[]> {
  if (rc.runner.mode === 'on-demand') throw invalidState('on_demand_runner')
  // What it asks for, for the runner queue's "why it waits" (1.40).
  await recordPoll(deps.db, rc.runner, {
    repos: (input.agent?.repos ?? []).slice(0, 500),
    tools: input.agent?.tools ?? null,
    write: input.agent?.write === true,
    files: input.files === true,
    unanchored: input.agent?.unanchored === true,
  })
  const { tasks: workflow, followUps } = await listAvailableWorkflowTasks(deps, rc, input)
  // Agent tasks only for runners that ask (older runners cannot parse them) and may take them.
  const wantsAgent = input.agent && (!input.capabilities || input.capabilities.includes('agent'))
  if (!wantsAgent) return workflow
  const agent = await listAvailableAgentTasks(deps, rc, input.agent!.repos, input.agent!.unanchored === true, input.agent!.tools, input.agent!.write === true, input.files === true)
  const rank = { urgent: 0, high: 1, normal: 2, low: 3 } as const
  // D8: within a priority, follow-ups on code first.
  const boost = (t: AvailableTask) => (followUps.has(t.taskId) ? 0 : 1)
  return [...workflow, ...agent]
    .sort((a, b) => rank[a.priority] - rank[b.priority] || boost(a) - boost(b) || a.createdAt.localeCompare(b.createdAt) || a.taskId.localeCompare(b.taskId))
    .slice(0, LIST_LIMIT)
}

/** A follow-up (D8): a later attempt, or a task with a home runner. */
const followUp = sql<boolean>`(${tasks.attempt} > 1 or ${tasks.homeRunnerId} is not null)`

async function listAvailableWorkflowTasks(deps: RunnerDeps, rc: RunnerCtx, input: ListTasksInput): Promise<{ tasks: AvailableTask[]; followUps: Set<string> }> {
  const caps = offered(rc, input).filter((c) => c !== 'agent' && c !== 'agent-write')
  if (caps.length === 0) return { tasks: [], followUps: new Set() }
  const capList = sql.join(caps.map((c) => sql`${c}`), sql`, `)
  // D8: follow-ups whose home runner (another one) could take them now wait for it, in its window.
  const blocking = await blockingHomes(deps.db, rc.runner.id, nowOf(deps))
  const visible = rc.owner.isAdmin
    ? undefined
    : sql`exists (select 1 from ${projectMembers} pm where pm.project_id = ${tasks.projectId} and pm.person_id = ${rc.owner.id})`
  const rows = await deps.db
    .select({ t: tasks, w: workItems, projectName: projects.name, definition: workflowTemplates.definition })
    .from(tasks)
    .innerJoin(workItems, eq(workItems.id, tasks.workItemId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(workflowTemplates, eq(workflowTemplates.id, workItems.templateId))
    .where(
      and(
        eq(tasks.executor, 'ai'),
        eq(tasks.state, 'open'),
        isNull(tasks.assigneeId),
        isNull(tasks.supersededAt),
        eq(workItems.state, 'active'),
        eq(tasks.stepKey, workItems.currentStepKey),
        eq(projects.noAi, false),
        eq(projects.status, 'active'),
        visible,
        notParked,
        sql`not ${aiGaveUp}`,
        // Coordinator phase B: a held phase waits for a person.
        notHeldPhase,
        // 1.109.0: work waiting on another project as a whole.
        notWaitingOnProject,
        // ... and a phase a person took over is theirs.
        notManualPhase,
        // 1.85.0: so is work marked to be done outside Yoda (a claim refuses it).
        notMarkedOutside,
        // 1.67.0: the AI is deciding which repositories the change needs: wait for it (not past the hold).
        notDecidingRepos(nowOf(deps)),
        // D8: a follow-up waits for the runner holding its session while that one is online, for the window.
        homeAllows(nowOf(deps), blocking),
        // 1.81.0: a give-back's backoff (give-back.ts).
        sql`not ${backingOff(nowOf(deps), rc.runner.id)}`,
        sql`exists (
          select 1 from jsonb_array_elements(${workflowTemplates.definition} -> 'steps') s,
            jsonb_array_elements(s -> 'tasks') tt
          where s ->> 'key' = ${tasks.stepKey} and tt ->> 'key' = ${tasks.templateTaskKey}
            and tt ->> 'capability' in (${capList})
        )`,
      ),
    )
    .orderBy(priorityRank, sql`case when ${followUp} then 0 else 1 end`, asc(tasks.createdAt), asc(tasks.id))
    .limit(LIST_LIMIT * 5)
  // A step with files for in/ only to runners that take them (runner-step-files §4), unless run text only.
  const offerable: typeof rows = []
  for (const r of rows) {
    if (offerable.length >= LIST_LIMIT) break
    if (!input.files && !r.t.textOnly && (await taskHasStepFiles(deps.db, r.t.id))) continue
    // D3: code of a stream-mode item needs a runner that branches from the stream branch (1.45+).
    if (r.w.streamId && !runnerReaches(rc.runner.version, RUNNER_STREAMS_VERSION) && templateTaskOf(r.definition as WorkflowTemplateDef, r.t)?.capability === 'code-change' && (await baseBranchFor(deps.db, r.w))) continue
    // 1.47.0: code on an imported branch needs a runner that pushes it (1.47+), and a repo the AI may write.
    if (templateTaskOf(r.definition as WorkflowTemplateDef, r.t)?.capability === 'code-change' && (await importBlocksRunner(deps.db, r.w, rc.runner.version))) continue
    // 1.79.0: nor while the repositories it waits for are not ready.
    if (templateTaskOf(r.definition as WorkflowTemplateDef, r.t)?.capability === 'code-change' && (await upstreamWait(deps.db, r.w, nowOf(deps), { codeTaskId: r.t.id }))) continue
    offerable.push(r)
  }
  const hidden = await sensitiveDefectIds(deps.db, offerable.map((r) => r.w.id))
  const followUps = new Set(offerable.filter((r) => r.t.attempt > 1 || r.t.homeRunnerId !== null).map((r) => r.t.id))
  const list = offerable.map(({ t, w, projectName, definition }) => {
    const tt = templateTaskOf(definition as WorkflowTemplateDef, t)!
    return AvailableTask.parse({
      taskId: t.id,
      title: tt.title,
      workItemId: w.id,
      workItemTitle: aiTitle(w, hidden, 'en'),
      projectName,
      capability: tt.capability,
      stepKey: t.stepKey,
      priority: w.priority,
      createdAt: t.createdAt.toISOString(),
    })
  })
  return { tasks: list, followUps }
}

function toAgentRun(run: RunRow, runnerName: string): AgentRun {
  return AgentRun.parse({
    id: run.id,
    taskId: run.taskId,
    runnerId: run.runnerId,
    runnerName,
    state: run.state,
    startedAt: run.startedAt.toISOString(),
    heartbeatAt: run.heartbeatAt.toISOString(),
    leaseExpiresAt: run.leaseExpiresAt.toISOString(),
    holdUntil: run.holdUntil?.toISOString() ?? null,
    endedAt: run.endedAt?.toISOString() ?? null,
    branch: run.branch,
    error: run.error,
    usage: run.usage ?? null,
  })
}

async function ownerSeesProject(tx: Tx, owner: Me, projectId: string): Promise<boolean> {
  if (owner.isAdmin) return true
  const [m] = await tx
    .select({ id: projectMembers.personId })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.personId, owner.id)))
  return !!m
}

/**
 * Claims a task for the runner (as `{ owner, ai }`). Locks project (share) → work item → task, then the
 * runner row, re-checking revoke / pause on that fresh row. Unattended claims take open, unassigned AI tasks
 * (as listed); the owner's own assigned task (any executor) may be claimed on demand. Refusals are 409
 * `invalid_state` with a `reason`.
 */
export async function claimTask(deps: RunnerDeps, rc: RunnerCtx, taskId: string, opts: { files?: boolean } = {}): Promise<{ run: AgentRun }> {
  const now = nowOf(deps)
  return runWork(deps, asOwner(rc), async (ctx) => {
    const { tx } = ctx
    // project_id / work_item_id never change, so an unlocked read finds what to lock.
    const [ref] = await tx.select({ projectId: tasks.projectId, workItemId: tasks.workItemId }).from(tasks).where(eq(tasks.id, taskId))
    if (!ref) throw notFound()
    await lockProject(tx, ref.projectId, 'share')
    const item = await lockItem(tx, ref.workItemId)
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for('update')
    if (!task) throw notFound()
    // NO KEY UPDATE (not just SHARE): also serialises this runner's claims, so max_concurrent holds under
    // concurrency. The revoke's update waits for it, and a revoke that committed first is seen here.
    const [runner] = await tx.select().from(runners).where(eq(runners.id, rc.runner.id)).for('no key update')
    if (!runner || runner.revokedAt) throw invalidState('runner_revoked')
    if (!(await ownerSeesProject(tx, rc.owner, task.projectId))) throw notFound()
    await requireActiveProject(tx, task.projectId)

    const def = await definitionOf(tx, item)
    const tt = templateTaskOf(def, task)
    const own = task.assigneeId === rc.owner.id
    const [parked] = task.parkedDiscussionId
      ? await tx.select({ state: discussions.state }).from(discussions).where(eq(discussions.id, task.parkedDiscussionId))
      : []
    const current = item.state === 'active' && !task.supersededAt && task.stepKey === item.currentStepKey && (!parked || parked.state === 'decided') && !task.parkedApprovalId
    const eligible =
      current &&
      (own
        ? task.state === 'open' || task.state === 'in_progress'
        : task.executor === 'ai' &&
          task.state === 'open' &&
          task.assigneeId === null &&
          !!tt?.capability &&
          tt.capability !== 'draft-text' &&
          tt.capability !== 'agent' &&
          runner.capabilities.includes(tt.capability) &&
          !(await gaveUp(tx, task.id)))
    if (!eligible) throw invalidState('task_unavailable')
    // 1.85.0: work marked to be done outside Yoda is a person's, even for their own runner.
    if (Object.hasOwn(item.outsideTasks ?? {}, task.templateTaskKey)) throw invalidState('done_outside')
    // 1.117.15: files or an AI's result still wait in their draft: its result would be refused, so do not start.
    if (own && (await waitingDraft(tx, task.id, rc.owner.id))) throw draftChanged()
    // Coordinator phase B: nobody takes work of a held phase (it waits for a person's answer or a resume).
    if (!own && (await isHeldPhase(tx, item.id))) throw invalidState('phase_on_hold')
    if (!own && (await isWaitingOnProject(tx, item))) throw invalidState('waiting_on_project')
    if (!own && (await isManualPhase(tx, item.id))) throw invalidState('phase_taken_over')
    // 1.67.0: a runner never starts on the wrong repository while the AI decides which ones the change needs.
    if (!own && reposDeciding(item.reposDecidingAt, nowOf(deps))) throw invalidState('repos_deciding')
    // 1.79.0: the next repository waits until the ones before it are ready (merge request without conflicts, pipeline
    // green, or merged), unless a PM let it go on (docs/design/repo-order-and-mr-watch.md).
    if (!own && tt?.capability === 'code-change' && (await upstreamWait(tx, item, nowOf(deps), { codeTaskId: task.id }))) throw invalidState('repos_waiting')
    // D3: a runner older than 1.45 would branch from the default branch: stream-mode code waits for a newer one.
    if (tt?.capability === 'code-change' && !runnerReaches(runner.version, RUNNER_STREAMS_VERSION) && (await baseBranchFor(tx, item))) throw invalidState('runner_too_old')
    if (tt?.capability === 'code-change') {
      const blocked = await importBlocksRunner(tx, item, runner.version)
      if (blocked) throw invalidState(blocked)
    }
    // D8: within its window a follow-up is for the runner that holds the agent session (while that one is online).
    if (!own && (await waitsForHome(tx, task, runner.id, now))) throw invalidState('waiting_for_home_runner')
    // 1.81.0: the task's last run was given back for a cause: no runner takes it before its backoff passes.
    if (!own && (await retryAtOf(tx, task.id, now, runner.id))) throw invalidState('retry_later')
    // A runner's result carries no approve / changes decision: review and approval tasks stay with people.
    if (task.type === 'review' || task.type === 'approval') throw invalidState('needs_decision')
    // Its files need a runner that copies them into in/ (1.30+), unless a person chose to run it text only.
    if (!opts.files && !task.textOnly && (await taskHasStepFiles(tx, task.id))) throw invalidState('runner_no_files')
    const [running] = await tx
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(and(eq(agentRuns.taskId, task.id), eq(agentRuns.state, 'running')))
    if (running) throw invalidState('already_claimed')

    // Claiming the owner's own assigned task is on demand, whatever the runner's mode.
    const unattended = runner.mode === 'unattended' && task.assigneeId === null
    const refusal = await checkSafeguards(tx, { runner, owner: rc.owner }, { unattended, projectId: task.projectId, now })
    if (refusal) throw invalidState(refusal)

    if (task.state === 'open') {
      // The window ends with the claim: should this run fail, any runner may take the task.
      await tx.update(tasks).set({ state: 'in_progress', homeUntil: null, updatedAt: sql`now()` }).where(eq(tasks.id, task.id))
    }
    const [run] = await tx
      .insert(agentRuns)
      .values({ taskId: task.id, runnerId: runner.id, ownerId: rc.owner.id, heartbeatAt: now, leaseExpiresAt: leaseFrom(deps, now), holdUntil: holdAt(deps, now) })
      .returning()
    await recordEvent(ctx, {
      type: 'run.claimed',
      projectId: task.projectId,
      workItemId: task.workItemId,
      taskId: task.id,
      payload: { runId: run!.id, runnerId: runner.id },
    })
    return { run: toAgentRun(run!, runner.name) }
  })
}

export async function gaveUp(tx: Db | Tx, taskId: string): Promise<boolean> {
  const [row] = await tx.select({ v: sql<boolean>`${aiGaveUp}` }).from(tasks).where(eq(tasks.id, taskId))
  return !!row?.v
}

/**
 * The run (of a workflow task or an agent task), when it is `running`, belongs to this runner and is live (its
 * lease, or its hold, has not passed: see hold.ts); else 409 `invalid_state` (`run_not_active`). Takes no lock.
 */
export async function requireAnyLiveRun(tx: Db | Tx, rc: RunnerCtx, runId: string, now: Date = new Date()): Promise<RunRow> {
  const [run] = await tx.select().from(agentRuns).where(eq(agentRuns.id, runId))
  if (!run || run.runnerId !== rc.runner.id || run.state !== 'running' || !isLive(run, now)) {
    throw invalidState('run_not_active')
  }
  return run
}

/**
 * A live run of a workflow task (see `requireAnyLiveRun`). An agent task's run is refused 409 `read_only_task`:
 * the tools that need a workflow task (merge request, ask a person, write knowledge) are not open to it.
 * Takes no lock: callers lock the task (global order) before writing.
 */
export async function requireLiveRun(tx: Db | Tx, rc: RunnerCtx, runId: string, now: Date = new Date()): Promise<TaskRunRow> {
  const run = await requireAnyLiveRun(tx, rc, runId, now)
  if (!run.taskId) throw invalidState('read_only_task')
  return run as TaskRunRow
}

/** May the run still finish (or ask about) its task: an unassigned AI task or the owner's own, on the current step. */
export function workable(rc: RunnerCtx, item: WorkItemRow, task: TaskRow): { ai: boolean } | null {
  const current =
    item.state === 'active' &&
    !task.supersededAt &&
    task.stepKey === item.currentStepKey &&
    (task.state === 'open' || task.state === 'in_progress')
  if (!current) return null
  // 1.85.0: a task marked to be done outside Yoda (a code agent, by hand) is no runner's, not even its owner's.
  if (Object.hasOwn(item.outsideTasks ?? {}, task.templateTaskKey)) return null
  if (task.executor === 'ai' && task.assigneeId === null) return { ai: true }
  if (task.assigneeId === rc.owner.id) {
    // Claims refuse these already; a result has no decision to give them.
    if (task.type === 'review' || task.type === 'approval') throw invalidState('needs_decision')
    return { ai: false }
  }
  return null
}

const stillWorkable = (rc: RunnerCtx, item: WorkItemRow | undefined, task: TaskRow | undefined) => {
  if (!item || !task) return false
  try {
    return !!workable(rc, item, task)
  } catch {
    return false
  }
}

/**
 * Extends a live run's lease and hold from now; a held run (its runner was silent) is revived, the silent time
 * counted as held. When its task is no longer workable (cancelled, reassigned, superseded,
 * accepted, the work item moved on), the run ends `released` (reason `task_unavailable`) and the heartbeat is
 * refused `run_not_active`, so the runner stops.
 */
export async function heartbeat(deps: RunnerDeps, rc: RunnerCtx, runId: string): Promise<{ leaseExpiresAt: string; holdUntil: string }> {
  const now = nowOf(deps)
  const live = await requireLiveRun(deps.db, rc, runId, now)
  const [row] = await deps.db
    .select({ task: tasks, item: workItems })
    .from(tasks)
    .innerJoin(workItems, eq(workItems.id, tasks.workItemId))
    .where(eq(tasks.id, live.taskId))
  if (!stillWorkable(rc, row?.item, row?.task)) {
    // Locked in the global order, then checked again: the task may have become workable meanwhile.
    const released = await runWork(deps, asOwner(rc), async (ctx) => {
      const task = await lockRunTask(ctx.tx, live.taskId)
      const item = await lockItem(ctx.tx, task.workItemId)
      if (stillWorkable(rc, item, task)) return false
      const ended = await endRun(ctx, live.id, {
        state: 'released',
        event: 'run.released',
        reason: 'task_unavailable',
        where: and(eq(agentRuns.runnerId, rc.runner.id), liveAt(now)),
      })
      return !!ended
    })
    if (released) throw invalidState('run_not_active')
  }
  // One conditional update: a run that expired (or was swept) meanwhile is never revived; a held one is.
  const [run] = await deps.db
    .update(agentRuns)
    .set(contactAt(deps, now))
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.runnerId, rc.runner.id), eq(agentRuns.state, 'running'), liveAt(now)))
    .returning()
  if (!run?.taskId) throw invalidState('run_not_active')
  await publishHeartbeat(deps, run.id, run.taskId, now)
  return { leaseExpiresAt: run.leaseExpiresAt.toISOString(), holdUntil: (run.holdUntil ?? run.leaseExpiresAt).toISOString() }
}

const HEARTBEAT_LIVE_MS = 60_000
/** When each run last told the live stream about a heartbeat (in-process; at most once a minute per run). */
const heartbeatPublished = new Map<string, number>()

/** A live-only `run.heartbeat`, addressed to the project, so staff pages showing the run refresh its age. */
async function publishHeartbeat(deps: RunnerDeps, runId: string, taskId: string, now: Date): Promise<void> {
  const last = heartbeatPublished.get(runId)
  if (last !== undefined && now.getTime() - last < HEARTBEAT_LIVE_MS) return
  for (const [id, at] of heartbeatPublished) if (now.getTime() - at > 10 * HEARTBEAT_LIVE_MS) heartbeatPublished.delete(id)
  heartbeatPublished.set(runId, now.getTime())
  const [t] = await deps.db.select({ projectId: tasks.projectId, workItemId: tasks.workItemId }).from(tasks).where(eq(tasks.id, taskId))
  if (!t) return
  // Project-addressed: only staff who can see the project receive it (see `deliverable`); never requesters.
  deps.bus.publish({ type: 'run.heartbeat', projectId: t.projectId, workItemId: t.workItemId, taskId, conversationId: null, personId: null })
}

/** The runner's own live runs (running or held), oldest first: what it may continue after a restart (`my_runs`). */
export async function myRuns(deps: RunnerDeps, rc: RunnerCtx): Promise<MyRun[]> {
  const now = nowOf(deps)
  const rows = await deps.db
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.runnerId, rc.runner.id), eq(agentRuns.state, 'running'), liveAt(now)))
    .orderBy(asc(agentRuns.startedAt), asc(agentRuns.id))
  return rows.map((r) =>
    MyRun.parse({
      runId: r.id,
      kind: r.taskId ? 'task' : 'agent',
      taskId: r.taskId ?? r.agentTaskId,
      startedAt: r.startedAt.toISOString(),
      leaseExpiresAt: r.leaseExpiresAt.toISOString(),
      holdUntil: (r.holdUntil ?? r.leaseExpiresAt).toISOString(),
      held: isHeld(r, now),
    }),
  )
}

/**
 * A person gives up waiting for a held run's runner: the run ends `released` (reason `hold_released`, not a
 * strike) and its task goes back to the queue for any runner, which gets this run's progress and knowledge in
 * its context pack. The project's PM or an admin, or the runner's owner, may; others get 404. A run that is not
 * held (its runner is in contact, or it already ended) is 409 `invalid_state` (`not_held`).
 */
export async function releaseHeldRun(deps: RunnerDeps, me: Me, runId: string): Promise<void> {
  const now = nowOf(deps)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const [ref] = await ctx.tx.select().from(agentRuns).where(eq(agentRuns.id, runId))
    if (!ref) throw notFound()
    const projectId = ref.taskId
      ? (await ctx.tx.select({ p: tasks.projectId }).from(tasks).where(eq(tasks.id, ref.taskId)))[0]?.p
      : (await ctx.tx.select({ p: agentTasks.projectId }).from(agentTasks).where(eq(agentTasks.id, ref.agentTaskId!)))[0]?.p
    if (!projectId) throw notFound()
    if (ref.ownerId !== me.id && !(await isPmOrAdmin(ctx.tx, me, projectId))) throw notFound()
    const note = `released by ${me.username} while waiting for the runner`
    if (ref.agentTaskId) {
      const task = await lockAgentTask(ctx.tx, ref.agentTaskId)
      const [run] = await ctx.tx.select().from(agentRuns).where(eq(agentRuns.id, runId)).for('update')
      if (!run || !isHeld(run, now)) throw invalidState('not_held')
      await endAgentRun(ctx, run, task, { state: 'released', reason: 'hold_released', note, now })
      return
    }
    await lockRunTask(ctx.tx, ref.taskId!)
    const [run] = await ctx.tx.select().from(agentRuns).where(eq(agentRuns.id, runId)).for('update')
    if (!run || !isHeld(run, now)) throw invalidState('not_held')
    await endRun(ctx, run.id, { state: 'released', event: 'run.released', reason: 'hold_released', payload: { note } })
  })
}

/** Locks the task's project (share), work item and task, in the global order. */
export async function lockRunTask(tx: Tx, taskId: string): Promise<TaskRow> {
  const [ref] = await tx.select({ projectId: tasks.projectId, workItemId: tasks.workItemId }).from(tasks).where(eq(tasks.id, taskId))
  if (!ref) throw notFound()
  await lockProject(tx, ref.projectId, 'share')
  await lockItem(tx, ref.workItemId)
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for('update')
  if (!task) throw notFound()
  return task
}

/**
 * Three strikes: once the task row has `RUN_STRIKES` failed or expired runs (since the last `ai.retried`),
 * an AI task goes back to people through `failAiTask` (reason `runner_failed`). The task must be locked.
 */
async function applyStrikes(ctx: WorkCtx, taskId: string): Promise<void> {
  const [row] = await ctx.tx
    .select({ n: sql<number>`count(*)::int` })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.taskId, taskId),
        inArray(agentRuns.state, ['failed', 'expired']),
        sql`${agentRuns.endedAt} > coalesce((
          select max(e.created_at) from ${events} e where e.task_id = ${taskId} and e.type = 'ai.retried'
        ), '-infinity'::timestamptz)`,
      ),
    )
  if ((row?.n ?? 0) >= RUN_STRIKES) await failAiTask(ctx, taskId, 'runner_failed')
}

/**
 * The runner gives a live run back: `failed` (a strike) or `released`. The task returns to the queue when it
 * is an unassigned AI task.
 */
export async function releaseRun(
  deps: RunnerDeps,
  rc: RunnerCtx,
  input: { runId: string; reason: string; failed: boolean; cause?: GiveBackCause | undefined },
): Promise<{ retryAt?: string }> {
  const now = nowOf(deps)
  return runWork(deps, asOwner(rc), async (ctx) => {
    const run = await requireLiveRun(ctx.tx, rc, input.runId, now)
    const task = await lockRunTask(ctx.tx, run.taskId)
    // 1.81.0: why the runner gave it back (give-back.ts): kept on the run, one timeline entry per cause in a row,
    // retried after a backoff, and people told when it needs them.
    const cause = causeOf(input, now)
    const giveBack = cause ? await nextGiveBack(ctx.tx, run.taskId, run.id, rc.runner.id, cause, now) : null
    const repeat = !!giveBack && giveBack.count > 1 && (await updateStreakEvent(ctx, task, giveBack))
    // Security review of 1.81.0 (M2): a code-host cause that keeps coming back ends as strikes (three of them hand the
    // task to people), not retries without end. Security re-review (R2): a machine's own cause (its access, disk,
    // agent) never strikes the task: that runner is held off longer (nextGiveBack) and its people were told.
    const failed = input.failed || (!!giveBack && TRANSIENT_GIVE_BACKS.has(giveBack.category) && giveBack.count > GIVE_BACK_STRIKE_AFTER)
    // (L1) The reason as stored and shown: redacted like the cause when there is one.
    const note = giveBack ? `runner_environment: ${giveBack.message}` : input.reason
    const ended = await endRun(ctx, run.id, {
      state: failed ? 'failed' : 'released',
      event: failed ? 'run.failed' : 'run.released',
      reason: failed ? 'runner_failed' : 'runner_released',
      error: failed ? note : null,
      where: and(eq(agentRuns.runnerId, rc.runner.id), liveAt(now)),
      payload: { note, ...(giveBack ? { giveBack: { ...giveBack, lastAt: giveBack.at } } : {}) },
      ...(giveBack ? { set: { giveBack } } : {}),
      noEvent: repeat,
    })
    if (!ended) throw invalidState('run_not_active')
    if (failed) await applyStrikes(ctx, run.taskId)
    if (giveBack) await noticeGiveBack(ctx, task, giveBack, now)
    return giveBack?.retryAt ? { retryAt: giveBack.retryAt } : {}
  })
}

/**
 * The `runner-lease-sweep` job: running runs whose lease and hold have passed become `expired`, one transaction
 * each (a held run waits for its runner until its hold passes, see hold.ts).
 * Unassigned AI tasks go back to the queue; a task assigned to a person stays with them. Expiries are strikes.
 */
export async function expireLeases(deps: RunnerDeps): Promise<void> {
  const now = nowOf(deps)
  const due = await deps.db
    .select({ id: agentRuns.id, taskId: agentRuns.taskId })
    .from(agentRuns)
    .where(and(eq(agentRuns.state, 'running'), deadAt(now), isNotNull(agentRuns.taskId)))
    .orderBy(asc(agentRuns.leaseExpiresAt))
  for (const { id, taskId } of due) {
    const r = { id, taskId: taskId! }
    // One run's failure (e.g. a deadlock victim) must not stop the sweep; the next sweep retries it.
    try {
      await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
        await lockRunTask(ctx.tx, r.taskId)
        // A heartbeat that landed meanwhile keeps the run alive.
        const ended = await endRun(ctx, r.id, { state: 'expired', event: 'run.expired', reason: 'lease_expired', where: deadAt(now) })
        if (ended) await applyStrikes(ctx, r.taskId)
      })
    } catch (err) {
      console.error(`runner-lease-sweep: failed to expire run ${r.id}`, err)
    }
  }
  await sweepAgentTasks(deps)
  try {
    await sweepInfraChanges(deps, nowOf(deps))
  } catch (err) {
    console.error('runner-lease-sweep: infra change sweep failed', err)
  }
}
