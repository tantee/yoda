import {
  AGENT_PRESETS,
  type Me,
  type QueueItem,
  type QueueRunner,
  type RunnerPoll,
  type RunnerQueue,
  type TemplateTask,
  type WaitReason,
  type WorkflowTemplateDef,
} from '@yoda/shared'
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { forbidden, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { agentRuns, agentTasks, codeHostConnections, discussions, events, people, projectMembers, projectRepos, projects, runners, runnerSettings, tasks, workflowTemplates, workItems } from '../db/schema.js'
import { monthUsage } from '../ai/gateway.js'
import { minutesUse, overBudget } from '../agent-tasks/budget.js'
import { agentRunnerBlock, agentTaskBlock, endAgentRun, lockAgentTask, mockupWaitsForHome, type GateRunner } from '../agent-tasks/runs.js'
import { requireDecider } from '../agent-tasks/service.js'
import { ownerMayWrite } from '../agent-tasks/write.js'
import { runWork, type WorkDeps } from '../work/context.js'
import { isPmOrAdmin } from '../work/engine.js'
import { isHeldPhase, isManualPhase, isWaitingOnProject } from '../coordinator/hold.js'
import { upstreamWait } from '../work/repo-order.js'
import { lockRunTask, notMarkedOutside } from './claims.js'
import { endRun, meFromPerson } from './records.js'
import { withinWorkingHours } from './safeguards.js'
import { taskHasStepFiles } from './step-files.js'
import { waitsForHome } from './sessions.js'

/**
 * The runner queue (งานของ runner / คิว, 1.40): runner work waiting or running, and why each waits, computed with
 * the claim's own gates (agentRunnerBlock / agentTaskBlock, the safeguards), plus the runners and what they last
 * asked core for. Staff see the projects they belong to; admins everything.
 */

/** A runner counts as online when core heard from it this recently (the task panel uses the same window). */
export const ONLINE_MS = 10 * 60_000
/** A poll is recorded at most this often unless what the runner asks for changed. */
const POLL_RECORD_MS = 60_000
/** At most this many items of each kind. */
const ITEM_LIMIT = 200

const RUNNER_CAPS = ['analyze-repo', 'code-change', 'run-tests'] as const

/**
 * Records what the runner asked for in `list_available_tasks` (repo keys, tool tags, write, files), so the queue can
 * explain a wait: when it changed, or once a minute. Best effort: a failed write never fails the poll.
 */
export async function recordPoll(db: Db, runner: { id: string; lastPoll: RunnerPoll | null }, poll: Omit<RunnerPoll, 'at'>, now = new Date()): Promise<void> {
  const prev = runner.lastPoll
  const same =
    prev &&
    prev.write === poll.write &&
    prev.files === poll.files &&
    prev.unanchored === poll.unanchored &&
    JSON.stringify(prev.repos) === JSON.stringify(poll.repos) &&
    JSON.stringify(prev.tools) === JSON.stringify(poll.tools)
  if (same && now.getTime() - new Date(prev.at).getTime() < POLL_RECORD_MS) return
  try {
    await db.update(runners).set({ lastPoll: { ...poll, at: now.toISOString() } }).where(eq(runners.id, runner.id))
  } catch (err) {
    console.warn(`runner-queue: could not record a poll (${err instanceof Error ? err.message : String(err)})`)
  }
}

type RunnerInfo = {
  row: typeof runners.$inferSelect
  owner: Me
  ownerName: string
  online: boolean
  active: number
}

const isOnline = (lastSeenAt: Date | null, now: Date) => !!lastSeenAt && now.getTime() - lastSeenAt.getTime() < ONLINE_MS

const gateOf = (poll: RunnerPoll, r: RunnerInfo['row']): GateRunner => ({
  id: r.id,
  capabilities: r.capabilities,
  version: r.version,
  keys: new Set(poll.repos.map((k) => k.toLowerCase())),
  tools: poll.tools ?? undefined,
  write: poll.write,
  files: poll.files,
  unanchored: poll.unanchored,
})

/**
 * Why each online runner may not claim (the safeguards part, after the task's own gates): its pause, mode, working
 * hours, capacity and a personal subscription unattended. Null when it may.
 */
function safeguardBlock(r: RunnerInfo, allowPersonal: boolean, now: Date): WaitReason | null {
  const name = r.row.name
  if (r.row.mode === 'on-demand') return { code: 'runner_on_demand', runner: name }
  if (r.row.paused) return { code: 'runner_paused', runner: name }
  if (r.row.workingHours && !withinWorkingHours(r.row.workingHours, now)) return { code: 'runner_outside_hours', runner: name }
  if (r.active >= r.row.maxConcurrent) return { code: 'runner_busy', runner: name }
  if (r.row.accountType === 'personal-subscription' && !allowPersonal) return { code: 'runner_personal', runner: name }
  return null
}

/**
 * The reasons a queued item waits on the runners: none registered or online, the global pause, else one reason per
 * online runner (`perRunner` gives the item-specific gate). When some runner may take it, only `ready`.
 */
async function runnerReasons(
  list: RunnerInfo[],
  paused: boolean,
  allowPersonal: boolean,
  now: Date,
  perRunner: (r: RunnerInfo) => Promise<WaitReason | null>,
): Promise<WaitReason[]> {
  if (!list.length) return [{ code: 'no_runner' }]
  const online = list.filter((r) => r.online)
  if (!online.length) return [{ code: 'no_runner_online' }]
  if (paused) return [{ code: 'all_paused' }]
  const out: WaitReason[] = []
  for (const r of online) {
    const reason = (await perRunner(r)) ?? safeguardBlock(r, allowPersonal, now)
    if (!reason) return [{ code: 'ready', runner: r.row.name, runnerId: r.row.id }]
    out.push({ ...reason, runner: r.row.name, runnerId: r.row.id })
  }
  return out
}

/**
 * 1.128.1: what keeps a workflow task of the item from every runner (as `claimTask` refuses it): its phase is held or a
 * person's, the item waits on another project, or its code waits for an earlier repository. `codeTaskId`: a code task.
 */
export async function heldReason(db: Db | Tx, item: typeof workItems.$inferSelect, codeTaskId: string | null, now = new Date()): Promise<WaitReason | null> {
  if (await isManualPhase(db, item.id)) return { code: 'phase_taken_over' }
  if (await isHeldPhase(db, item.id)) return { code: 'phase_on_hold' }
  if (await isWaitingOnProject(db, item)) return { code: 'waiting_on_project' }
  if (codeTaskId && (await upstreamWait(db, item, now, { codeTaskId }))) return { code: 'repos_waiting' }
  return null
}

/** Why no runner could take a workflow task a person still holds, were it sent now; empty when one could. */
export async function runnerOutlook(db: Db, me: Me, t: { taskId: string; projectId: string; capability: string }, now = new Date()): Promise<WaitReason[]> {
  if (t.capability === 'agent' && overBudget(await minutesUse(db, t.projectId))) return [{ code: 'minutes_budget' }]
  const rows = await db.select({ r: runners, p: people }).from(runners).innerJoin(people, eq(people.id, runners.ownerId)).where(isNull(runners.revokedAt))
  const active = new Map(
    (await db.select({ id: agentRuns.runnerId, n: sql<number>`count(*)::int` }).from(agentRuns).where(eq(agentRuns.state, 'running')).groupBy(agentRuns.runnerId)).map((a) => [a.id, Number(a.n)]),
  )
  const members = new Set((await db.select({ id: projectMembers.personId }).from(projectMembers).where(eq(projectMembers.projectId, t.projectId))).map((m) => m.id))
  const list = rows.map(({ r, p }) => ({ row: r, owner: meFromPerson(p), ownerName: p.displayName, online: isOnline(r.lastSeenAt, now), active: active.get(r.id) ?? 0 }))
  const [settings] = await db.select().from(runnerSettings).where(eq(runnerSettings.id, 1))
  const reasons = await runnerReasons(list, settings?.paused ?? false, settings?.allowPersonalUnattended ?? false, now, async (r) => {
    if (!r.row.capabilities.includes(t.capability)) return { code: 'runner_no_capability', capability: t.capability }
    if (!r.owner.isAdmin && !members.has(r.owner.id)) return { code: 'runner_not_member' }
    return null
  })
  // A busy runner takes it next. As the queue does, a runner whose owner is outside the project is not named.
  if (reasons.some((r) => r.code === 'ready' || r.code === 'runner_busy')) return []
  const named = new Set(list.filter((r) => me.isAdmin || r.owner.id === me.id || r.owner.isAdmin || members.has(r.owner.id)).map((r) => r.row.id))
  return reasons.map((r) => (!r.runnerId || named.has(r.runnerId) ? r : { code: r.code, ...(r.capability ? { capability: r.capability } : {}) }))
}

/**
 * `GET /runner-queue`: staff. `only` (1.99.0, the agent task cards): just these agent tasks (no workflow tasks), still
 * only those in projects `me` may see here.
 */
export async function runnerQueue(db: Db, me: Me, now = new Date(), only?: { agentTaskIds: string[] }): Promise<RunnerQueue> {
  if (!me.isStaff) throw forbidden()
  const all = me.isAdmin
  const memberOf = all
    ? null
    : new Set((await db.select({ p: projectMembers.projectId }).from(projectMembers).where(eq(projectMembers.personId, me.id))).map((r) => r.p))
  const visibleProject = (projectId: string) => all || memberOf!.has(projectId)

  // Runners (not revoked), their owners and live runs.
  const runnerRows = await db.select({ r: runners, p: people }).from(runners).innerJoin(people, eq(people.id, runners.ownerId)).where(isNull(runners.revokedAt))
  const activeRows = await db
    .select({ runnerId: agentRuns.runnerId, n: sql<number>`count(*)::int` })
    .from(agentRuns)
    .where(eq(agentRuns.state, 'running'))
    .groupBy(agentRuns.runnerId)
  const activeOf = new Map(activeRows.map((a) => [a.runnerId, Number(a.n)]))
  const list: RunnerInfo[] = runnerRows.map(({ r, p }) => ({
    row: r,
    owner: meFromPerson(p),
    ownerName: p.displayName,
    online: isOnline(r.lastSeenAt, now),
    active: activeOf.get(r.id) ?? 0,
  }))
  const [settings] = await db.select().from(runnerSettings).where(eq(runnerSettings.id, 1))
  const globalPaused = settings?.paused ?? false
  const allowPersonal = settings?.allowPersonalUnattended ?? false

  // Agent tasks: waiting for approval, queued for a runner, running.
  const agentRows = await db
    .select({
      a: agentTasks,
      projectName: projects.name,
      noAi: projects.noAi,
      writeRepos: projects.agentWriteRepoIds,
      itemState: workItems.state,
      requestedBy: people.displayName,
    })
    .from(agentTasks)
    .innerJoin(projects, eq(projects.id, agentTasks.projectId))
    .leftJoin(workItems, eq(workItems.id, agentTasks.workItemId))
    .leftJoin(people, eq(people.id, agentTasks.createdBy))
    .where(
      and(
        eq(agentTasks.route, 'runner'),
        inArray(agentTasks.state, ['approval', 'queued', 'running']),
        only ? inArray(agentTasks.id, only.agentTaskIds.length ? only.agentTaskIds : ['00000000-0000-0000-0000-000000000000']) : undefined,
      ),
    )
    .orderBy(agentTasks.createdAt)
    .limit(ITEM_LIMIT * 2)
  // Security review of PR #194, L2: the queue's own visibility rule holds for `only` too (not left to the caller).
  const agentVisible = agentRows.filter((r) => visibleProject(r.a.projectId)).slice(0, ITEM_LIMIT)

  // Workflow AI tasks for runners: open and unassigned on the current step, or with a running run.
  const flowRows = await db
    .select({
      t: tasks,
      w: workItems,
      projectName: projects.name,
      noAi: projects.noAi,
      definition: workflowTemplates.definition,
      parked: sql<boolean>`((${tasks.parkedDiscussionId} is not null and not exists (select 1 from ${discussions} d where d.id = ${tasks.parkedDiscussionId} and d.state = 'decided')) or ${tasks.parkedApprovalId} is not null)`,
      gaveUp: sql<boolean>`coalesce((select e.type = 'ai.failed' from ${events} e where e.task_id = ${tasks.id} and e.type in ('ai.failed', 'ai.retried') order by e.seq desc limit 1), false)`,
    })
    .from(tasks)
    .innerJoin(workItems, eq(workItems.id, tasks.workItemId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(workflowTemplates, eq(workflowTemplates.id, workItems.templateId))
    .where(
      and(
        eq(tasks.executor, 'ai'),
        isNull(tasks.assigneeId),
        isNull(tasks.supersededAt),
        inArray(tasks.state, ['open', 'in_progress']),
        eq(workItems.state, 'active'),
        eq(tasks.stepKey, workItems.currentStepKey),
        // Work marked to be done outside Yoda is a person's.
        notMarkedOutside,
        // The agent task cards ask about their own tasks only.
        only ? sql`false` : undefined,
      ),
    )
    .orderBy(tasks.createdAt)
    .limit(ITEM_LIMIT * 2)
  const flowVisible = flowRows
    .filter((r) => visibleProject(r.t.projectId))
    .map((r) => ({ ...r, tt: templateTask(r.definition as WorkflowTemplateDef, r.t) }))
    .filter((r): r is typeof r & { tt: TemplateTask & { capability: string } } => !!r.tt?.capability && (RUNNER_CAPS as readonly string[]).includes(r.tt.capability))
    .slice(0, ITEM_LIMIT)

  // Live runs of both kinds, with their runner.
  const agentIds = agentVisible.map((r) => r.a.id)
  const taskIds = flowVisible.map((r) => r.t.id)
  const runs = agentIds.length || taskIds.length
    ? await db
        .select({ agentTaskId: agentRuns.agentTaskId, taskId: agentRuns.taskId, startedAt: agentRuns.startedAt, runnerName: runners.name })
        .from(agentRuns)
        .innerJoin(runners, eq(runners.id, agentRuns.runnerId))
        .where(
          and(
            eq(agentRuns.state, 'running'),
            or(agentIds.length ? inArray(agentRuns.agentTaskId, agentIds) : undefined, taskIds.length ? inArray(agentRuns.taskId, taskIds) : undefined),
          ),
        )
    : []
  const runOf = new Map(runs.map((r) => [(r.agentTaskId ?? r.taskId)!, r]))

  // Project members (for runner owners), the repos the tasks read, the budgets.
  const projectIds = [...new Set([...agentVisible.map((r) => r.a.projectId), ...flowVisible.map((r) => r.t.projectId), ...(memberOf ?? [])])]
  const members = new Map<string, Set<string>>()
  if (projectIds.length) {
    for (const m of await db.select().from(projectMembers).where(inArray(projectMembers.projectId, projectIds))) {
      if (!members.has(m.projectId)) members.set(m.projectId, new Set())
      members.get(m.projectId)!.add(m.personId)
    }
  }
  const ownerSees = (r: RunnerInfo, projectId: string) => r.owner.isAdmin || !!members.get(projectId)?.has(r.owner.id)
  const repoIds = [...new Set(agentVisible.flatMap((r) => r.a.repoIds))]
  const repoRows = repoIds.length
    ? await db
        .select({ id: projectRepos.id, path: projectRepos.pathWithNamespace, webUrl: projectRepos.webUrl, connection: codeHostConnections.slug })
        .from(projectRepos)
        .leftJoin(codeHostConnections, eq(codeHostConnections.id, projectRepos.connectionId))
        .where(inArray(projectRepos.id, repoIds))
    : []
  const repoOf = new Map(repoRows.map((r) => [r.id, r]))
  const minutesSpent = new Map<string, boolean>()
  const aiSpent = new Map<string, boolean>()
  const spentMinutes = async (projectId: string) => {
    if (!minutesSpent.has(projectId)) minutesSpent.set(projectId, overBudget(await minutesUse(db, projectId)))
    return minutesSpent.get(projectId)!
  }
  const spentAi = async (projectId: string) => {
    if (!aiSpent.has(projectId)) {
      const u = await monthUsage(db, projectId)
      aiSpent.set(projectId, u.budgetUsd !== null && u.costUsd >= u.budgetUsd)
    }
    return aiSpent.get(projectId)!
  }
  const writes = new Map<string, boolean>()
  const ownerWrites = async (r: RunnerInfo, projectId: string) => {
    const key = `${r.owner.id}:${projectId}`
    if (!writes.has(key)) writes.set(key, await ownerMayWrite(db, r.owner, projectId))
    return writes.get(key)!
  }
  const pms = new Map<string, boolean>()
  const pmOrAdmin = async (projectId: string) => {
    if (!pms.has(projectId)) pms.set(projectId, await isPmOrAdmin(db as unknown as Tx, me, projectId))
    return pms.get(projectId)!
  }

  const items: QueueItem[] = []
  for (const row of agentVisible) {
    const a = row.a
    const repos = a.repoIds.map((id) => repoOf.get(id)).filter((r): r is NonNullable<typeof r> => !!r)
    const run = a.state === 'running' ? runOf.get(a.id) : undefined
    let reasons: WaitReason[] = []
    if (a.state === 'approval') reasons = [{ code: 'approval' }]
    else if (a.state === 'queued') {
      const own = row.noAi
        ? { code: 'no_ai' as const }
        : a.workItemId && row.itemState !== 'active'
          ? { code: 'work_item_not_active' as const }
          : (agentTaskBlock(a, repos, row.writeRepos) ??
            ((await spentMinutes(a.projectId)) ? { code: 'minutes_budget' as const } : (await spentAi(a.projectId)) ? { code: 'ai_budget' as const } : null))
      // A UI mockup revision waits for the runner that holds the earlier round (1.52).
      const home = own ? null : await mockupWaitsForHome(db, a, null, now)
      reasons = own
        ? [own]
        : home
          ? [{ code: 'waiting_for_home_runner', runner: home.runner, runnerId: home.runnerId, until: home.until.toISOString() }]
          : await runnerReasons(list, globalPaused, allowPersonal, now, async (r) => {
            if (!r.row.capabilities.includes('agent')) return { code: 'runner_no_capability', capability: 'agent' }
            if (!ownerSees(r, a.projectId)) return { code: 'runner_not_member' }
            if (r.row.mode === 'on-demand') return { code: 'runner_on_demand' }
            if (!r.row.lastPoll) return { code: 'runner_not_polled' }
            const write = a.writeRepoId || a.outputs.includes('merge_request') ? await ownerWrites(r, a.projectId) : false
            return agentRunnerBlock(a, repos, gateOf(r.row.lastPoll, r.row), write)
          })
    }
    const pm = await pmOrAdmin(a.projectId)
    const preset = a.presetKey in AGENT_PRESETS ? AGENT_PRESETS[a.presetKey as keyof typeof AGENT_PRESETS] : null
    items.push({
      kind: 'agent',
      id: a.id,
      projectId: a.projectId,
      projectName: row.projectName,
      presetKey: a.presetKey,
      presetTitle: (a.presetTitle as { th: string; en: string } | null) ?? preset?.title ?? null,
      title: null,
      goal: a.goal.slice(0, 300),
      repos: repos.map((r) => r.path),
      requestedByName: row.requestedBy ?? null,
      workItemId: a.workItemId,
      conversationId: a.conversationId,
      state: a.state as QueueItem['state'],
      createdAt: a.createdAt.toISOString(),
      runnerName: run?.runnerName ?? null,
      runStartedAt: run?.startedAt.toISOString() ?? null,
      reasons,
      canCancel: pm || a.createdBy === me.id,
      canRequeue: a.state === 'running' && (pm || a.createdBy === me.id),
    })
  }
  for (const row of flowVisible) {
    const t = row.t
    const cap = row.tt.capability
    const run = runOf.get(t.id)
    // `in_progress` with no live run is a person's (or an ended run's) task, not the queue's.
    if (t.state === 'in_progress' && !run) continue
    let reasons: WaitReason[] = []
    if (!run) {
      const own = row.noAi
        ? { code: 'no_ai' as const }
        : row.parked
          ? { code: 'parked' as const }
          : row.gaveUp
            ? { code: 'ai_gave_up' as const }
            : (await spentAi(t.projectId))
              ? { code: 'ai_budget' as const }
              : await heldReason(db, row.w, cap === 'code-change' ? t.id : null, now)
      // D8: a follow-up waits for the runner that holds its agent session (online, within the window).
      const home = own ? null : await waitsForHome(db, t, null, now)
      const files = !t.textOnly && (await taskHasStepFiles(db, t.id))
      reasons = own
        ? [own]
        : home
          ? [{ code: 'waiting_for_home_runner', runner: home.runner, runnerId: home.runnerId, until: home.until.toISOString() }]
          : await runnerReasons(list, globalPaused, allowPersonal, now, async (r) => {
              if (!r.row.capabilities.includes(cap)) return { code: 'runner_no_capability', capability: cap }
              if (!ownerSees(r, t.projectId)) return { code: 'runner_not_member' }
              if (r.row.mode === 'on-demand') return { code: 'runner_on_demand' }
              if (files && r.row.lastPoll && !r.row.lastPoll.files) return { code: 'runner_version', version: '1.30' }
              return null
            })
    }
    const pm = await pmOrAdmin(t.projectId)
    items.push({
      kind: 'workflow',
      id: t.id,
      projectId: t.projectId,
      projectName: row.projectName,
      presetKey: cap,
      presetTitle: null,
      title: row.tt.title,
      goal: '',
      repos: [],
      requestedByName: null,
      workItemId: t.workItemId,
      conversationId: null,
      state: run ? 'running' : 'queued',
      createdAt: t.createdAt.toISOString(),
      runnerName: run?.runnerName ?? null,
      runStartedAt: run?.startedAt.toISOString() ?? null,
      reasons,
      canCancel: false,
      canRequeue: !!run && pm,
    })
  }
  items.sort((x, y) => (x.state === 'running' ? 0 : 1) - (y.state === 'running' ? 0 : 1) || x.createdAt.localeCompare(y.createdAt))

  // Runners: admins see every one; staff their own and those that serve a project they belong to.
  const shown = all
    ? list
    : list.filter((r) => r.owner.id === me.id || r.owner.isAdmin || ownerInAny(r, memberOf!, members))
  // Security review of PR #194, L1: a runner the viewer is not shown (its owner shares no project with them) is not
  // named in the reasons either; the reason itself stays (e.g. its owner is not a member of the task's project).
  if (!all) {
    const named = new Set(shown.map((r) => r.row.id))
    for (const it of items) {
      it.reasons = it.reasons.map((r) => {
        if (!r.runnerId || named.has(r.runnerId)) return r
        const { runner: _runner, runnerId: _id, ...rest } = r
        return rest
      })
    }
  }
  const runnerViews: QueueRunner[] = shown
    .sort((a, b) => Number(b.online) - Number(a.online) || a.row.name.localeCompare(b.row.name))
    .map((r) => ({
      id: r.row.id,
      name: r.row.name,
      ownerName: r.ownerName,
      kind: r.row.kind,
      mode: r.row.mode,
      capabilities: r.row.capabilities,
      version: r.row.version,
      paused: r.row.paused,
      online: r.online,
      lastSeenAt: r.row.lastSeenAt?.toISOString() ?? null,
      lastPollAt: r.row.lastPoll?.at ?? null,
      repos: r.row.lastPoll?.repos ?? null,
      tools: r.row.lastPoll?.tools ?? null,
      activeRuns: r.active,
      maxConcurrent: r.row.maxConcurrent,
      editable: me.isAdmin || r.row.ownerId === me.id,
    }))
  return { items, runners: runnerViews, all }
}

/** Is the runner's owner a member of any project the viewer belongs to? */
function ownerInAny(r: RunnerInfo, memberOf: Set<string>, members: Map<string, Set<string>>): boolean {
  for (const p of memberOf) if (members.get(p)?.has(r.owner.id)) return true
  return false
}

function templateTask(def: WorkflowTemplateDef, t: { stepKey: string; templateTaskKey: string }): TemplateTask | undefined {
  return def.steps.find((s) => s.key === t.stepKey)?.tasks.find((x) => x.key === t.templateTaskKey)
}

/**
 * Re-queue (the queue page): a running agent task or workflow run goes back to the queue, its run ended `released`
 * (reason `requeued`), so the next poll may take it (a stuck runner's heartbeat is then refused and it stops).
 * Agent tasks: who may cancel it; workflow tasks: a PM or an admin.
 */
export async function requeueRunnerWork(deps: WorkDeps, me: Me, kind: 'agent' | 'workflow', id: string): Promise<void> {
  if (!me.isStaff) throw forbidden()
  const note = `re-queued by ${me.username} from the runner queue`
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    if (kind === 'agent') {
      const [ref] = await ctx.tx.select({ projectId: agentTasks.projectId }).from(agentTasks).where(eq(agentTasks.id, id))
      if (!ref || !(await canSee(ctx.tx, me, ref.projectId))) throw notFound()
      const task = await lockAgentTask(ctx.tx, id)
      await requireDecider(ctx.tx, me, task)
      const [run] = await ctx.tx.select().from(agentRuns).where(and(eq(agentRuns.agentTaskId, id), eq(agentRuns.state, 'running'))).for('update')
      if (!run || task.state !== 'running') throw invalidState('not_running')
      await endAgentRun(ctx, run, task, { state: 'released', reason: 'requeued', note })
      return
    }
    const [ref] = await ctx.tx.select({ projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, id))
    if (!ref || !(await canSee(ctx.tx, me, ref.projectId))) throw notFound()
    if (!(await isPmOrAdmin(ctx.tx, me, ref.projectId))) throw forbidden()
    await lockRunTask(ctx.tx, id)
    const [run] = await ctx.tx.select().from(agentRuns).where(and(eq(agentRuns.taskId, id), eq(agentRuns.state, 'running'))).for('update')
    if (!run) throw invalidState('not_running')
    await endRun(ctx, run.id, { state: 'released', event: 'run.released', reason: 'requeued', payload: { note } })
  })
}

async function canSee(tx: Tx, me: Me, projectId: string): Promise<boolean> {
  if (me.isAdmin) return true
  const [m] = await tx
    .select({ id: projectMembers.personId })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.personId, me.id)))
  return !!m
}
