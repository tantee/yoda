import {
  devProfileNeedsFix,
  expectedResultFor,
  HANDOFF_ABSOLUTE_DAYS,
  HANDOFF_CODE_MINUTES,
  HANDOFF_IDLE_HOURS,
  HANDOFF_TOKEN_RE,
  inferTaskView,
  OUTSIDE_LINK_MAX_FILES,
  redactLog,
  skippedCheckLine,
  type AgentKind,
  type ExpectedResult,
  type HandBackInput,
  type HandBackResult,
  type HandoffIssued,
  type HandoffRedeemed,
  type HandoffView,
  type Me,
  type OutsideLinkView,
  type OutsideMark,
  type OutsideMarkInput,
  type OutsideTasks,
  type OutsideView,
  type TemplateTask,
} from '@yoda/shared'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound, notMember } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { agentRuns, agentTasks, mergeRequests, outsideLinks, people, projectRepos, projects, tasks, taskHandoffs, workItems, workSessions } from '../db/schema.js'
import { sensitiveDefectIds } from '../defects/ai-view.js'
import { createEntry } from '../knowledge/service.js'
import { notify } from '../notifications/service.js'
import { gaveUp, lockRunTask } from '../runners/claims.js'
import { meFromPerson, endRun } from '../runners/records.js'
import { redactDigest, setHomeRunner } from '../runners/sessions.js'
import { queueWorkflowAgentTask } from '../agent-tasks/workflow.js'
import { openMrFromRead, readMrTarget, runnerBranchPattern, type MrDeps } from '../runners/merge-requests.js'
import { hostForRepo, repoRef } from '../code-hosts/connections.js'
import { recordEvent, runWork, type WorkCtx } from '../work/context.js'
import { definitionOf, isPmOrLead, lockItem, memberRoles, requireOwnerApprover, submitTask, type WorkItemRow } from '../work/engine.js'
import { draftFilesOf, dropTaskDrafts, outsideDraftOf } from '../work/drafts.js'
import { canSeeProject } from '../work/queries.js'
import { itemRepoLinks, mrListText, putRepoScope } from '../work/repo-plan.js'
import { revokePersonOutsideLinks, revokeTaskOutsideLinks } from './revoke.js'
import { runnerOffer } from './to-runner.js'
import { codeHash, newHandoffCode, newHandoffToken, sha256 } from './tokens.js'

export type HandoffDeps = MrDeps
type TaskRow = typeof tasks.$inferSelect
export type HandoffRow = typeof taskHandoffs.$inferSelect

const MIN = 60_000
const HOUR = 60 * MIN
const nowOf = (deps: { now?: () => Date }) => deps.now?.() ?? new Date()
const ACTIVE = new Set(['open', 'in_progress'])
const LIVE = ['issued', 'open'] as const

/** The core URL the CLI and agents use (`/mcp` below it): `RUNNER_CORE_URL`, else the portal's `/api`. */
export function coreUrlOf(config: { portalUrl: string; runnerCoreUrl?: string }): string {
  return (config.runnerCoreUrl ?? `${config.portalUrl.replace(/\/+$/, '')}/api`).replace(/\/+$/, '')
}

// ---------------------------------------------------------------------------------------------------------------
// Reading a task's place

export type Place = { task: TaskRow; item: WorkItemRow; tt: TemplateTask | null; noAi: boolean; archived: boolean; sensitive: boolean }

export async function placeOf(tx: Tx | Db, task: TaskRow, item: WorkItemRow): Promise<Place> {
  const def = await definitionOf(tx as Tx, item)
  const tt = def.steps.find((s) => s.key === task.stepKey)?.tasks.find((t) => t.key === task.templateTaskKey) ?? null
  const [project] = await tx.select({ noAi: projects.noAi, status: projects.status }).from(projects).where(eq(projects.id, task.projectId))
  const sensitive = (await sensitiveDefectIds(tx, [item.id, ...(item.parentId ? [item.parentId] : [])])).size > 0
  return { task, item, tt, noAi: !!project?.noAi, archived: project?.status === 'archived', sensitive }
}

export const isCode = (p: Place) => p.tt?.capability === 'code-change'
const isDecision = (p: Place) => p.task.type === 'review' || p.task.type === 'approval'
/** Is the task still the current work of its item? */
export const current = (p: Place) => p.item.state === 'active' && !p.task.supersededAt && p.task.stepKey === p.item.currentStepKey && ACTIVE.has(p.task.state)

/** 1.128.1: the current work of its item, its assignment waiting for a planner (sent back again and again, G2). */
export const awaitsPlanner = (p: Place) => p.task.state === 'proposed' && current({ ...p, task: { ...p.task, state: 'open' } })

/**
 * Why the task cannot be taken out in `mode` (null: it can). D10/D18: code to an agent never for no_ai or sensitive work.
 * A proposed task is a planner's to give out, outside as well.
 */
function blockedFor(p: Place, mode: OutsideMark['mode'], planner = false): string | null {
  if (awaitsPlanner(p) ? !planner : !current(p)) return awaitsPlanner(p) ? 'needs_pm' : 'not_active'
  if (mode === 'code_agent') {
    if (!isCode(p)) return 'not_code'
    if (p.noAi) return 'no_ai'
    if (p.sensitive) return 'sensitive'
  }
  return null
}

/** May a non-planner member pick this unassigned task up for themselves (D19, security review M1)? */
function mayPickUp(p: Place, roles: string[] | null): boolean {
  if (!roles || p.task.assigneeId !== null) return false
  if (isDecision(p) || p.task.role === 'OWNER') return false
  return roles.includes(p.task.role)
}

export function markOf(item: Pick<WorkItemRow, 'outsideTasks'>, templateTaskKey: string): OutsideMark | null {
  return (item.outsideTasks as OutsideTasks | null)?.[templateTaskKey] ?? null
}

/** The task's expected result (§14.2), from its template task and the item's repositories. */
export async function contractOf(tx: Tx | Db, p: Place): Promise<ExpectedResult> {
  const links = isCode(p) ? await itemRepoLinks(tx, p.item.id) : []
  const anyPlanned = links.some((l) => l.scope === 'change')
  const repos = links
    .filter((l) => l.scope !== 'no_change')
    .map((l) => ({ repoId: l.repoId, path: l.path, planned: anyPlanned ? l.scope === 'change' : !!l.defaultBranch }))
  const view = p.tt ? inferTaskView({ key: p.tt.key, type: p.tt.type, role: p.tt.role, view: p.tt.view }) : undefined
  return expectedResultFor(
    { type: p.task.type as 'ai' | 'human' | 'review' | 'approval', capability: p.tt?.capability ?? null, view, fileTemplate: p.tt?.fileTemplate ?? null, checklist: p.tt?.checklist ?? null },
    { repos },
  )
}

export async function lockPlace(tx: Tx, taskId: string): Promise<Place> {
  const task = await lockRunTask(tx, taskId)
  const item = await lockItem(tx, task.workItemId)
  return placeOf(tx, task, item)
}

async function liveHandoff(tx: Tx | Db, taskId: string): Promise<HandoffRow | null> {
  const [h] = await tx
    .select()
    .from(taskHandoffs)
    .where(and(eq(taskHandoffs.taskId, taskId), inArray(taskHandoffs.state, [...LIVE])))
  return h ?? null
}

/** A live handoff past its limits is expired first (lazily, wherever it is read). */
function expiredAt(h: HandoffRow, now: Date): boolean {
  if (h.state === 'issued') return !!h.codeExpiresAt && h.codeExpiresAt <= now
  if (h.state === 'open') return (!!h.idleExpiresAt && h.idleExpiresAt <= now) || (!!h.absoluteExpiresAt && h.absoluteExpiresAt <= now)
  return false
}

async function endHandoff(
  ctx: WorkCtx,
  h: HandoffRow,
  state: 'handed_back' | 'released' | 'revoked' | 'expired',
  o: { by?: string | null; reason?: string | null; set?: Partial<typeof taskHandoffs.$inferInsert> } = {},
): Promise<void> {
  await ctx.tx
    .update(taskHandoffs)
    .set({
      state,
      ...(state === 'revoked' || state === 'expired' || state === 'released' ? { revokedAt: new Date(), revokedBy: o.by ?? null, revokeReason: o.reason ?? state } : {}),
      ...o.set,
      updatedAt: sql`now()`,
    })
    .where(and(eq(taskHandoffs.id, h.id), inArray(taskHandoffs.state, [...LIVE])))
  await recordEvent(ctx, {
    type: `handoff.${state}`,
    projectId: h.projectId,
    workItemId: h.workItemId,
    taskId: h.taskId,
    reason: o.reason ?? null,
    payload: { handoffId: h.id, personId: h.personId, agentKind: h.agentKind },
  })
}

/**
 * Ends every live handoff of the person (their account turned off in Admin → People, 1.105.0 security re-review R1):
 * the `yoda_ht_` token stops working at once, not only at its next use. The count, for the audit.
 */
export async function revokePersonHandoffs(ctx: WorkCtx, personId: string, reason: string, by: string | null): Promise<number> {
  const live = await ctx.tx
    .select()
    .from(taskHandoffs)
    .where(and(eq(taskHandoffs.personId, personId), inArray(taskHandoffs.state, [...LIVE])))
    .for('update')
  for (const h of live) await endHandoff(ctx, h, 'revoked', { by, reason })
  return live.length
}

/** Ends every live handoff of the task (a reassignment, the mark taken off, the task gone). */
async function revokeLive(ctx: WorkCtx, taskId: string, reason: string, by: string | null): Promise<void> {
  const h = await liveHandoff(ctx.tx, taskId)
  if (h) await endHandoff(ctx, h, 'revoked', { by, reason })
}

// ---------------------------------------------------------------------------------------------------------------
// The mark (§3, §14.4)

export async function personName(tx: Tx | Db, id: string | null): Promise<string | null> {
  if (!id) return null
  const [p] = await tx.select({ name: people.displayName }).from(people).where(eq(people.id, id))
  return p?.name ?? null
}

/** Releases a runner's live run of the task (its work becomes a person's). */
async function releaseRuns(ctx: WorkCtx, taskId: string): Promise<void> {
  const runs = await ctx.tx.select({ id: agentRuns.id }).from(agentRuns).where(and(eq(agentRuns.taskId, taskId), eq(agentRuns.state, 'running')))
  for (const r of runs) await endRun(ctx, r.id, { state: 'released', event: 'run.released', reason: 'outside_marked', reopen: false })
}

/**
 * PUT /tasks/:id/outside: mark the task to be done outside Yoda (D13, D19). A planner on any task; the assignee on
 * their own (a DEV taking a code task to a code agent picks it up here). The task becomes a person's: its runner run
 * is released and runners never take it while the mark stands, including its later attempts.
 *
 * `take: true` is the task page's รับงานนี้ on an already marked task: it assigns the task to the caller under the same
 * rules as `canTake` (`mayPickUp`: unassigned, current, not a decision or OWNER task, the caller holds the task's role),
 * for a planner too. A planner marking a task outside with no assignee still leaves it waiting for a taker.
 */
export async function markOutside(deps: HandoffDeps, me: Me, taskId: string, input: OutsideMarkInput): Promise<OutsideView> {
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const p = await lockPlace(ctx.tx, taskId)
    if (!(await canSeeProject(ctx.tx, me, p.task.projectId))) throw notFound()
    const planner = await isPmOrLead(ctx.tx, me, p.item)
    const roles = await memberRoles(ctx.tx, p.task.projectId, me.id)
    const existing = markOf(p.item, p.task.templateTaskKey)
    if (input.take) {
      // The explicit take (1.117.5): only an unassigned task already marked in this mode, by someone `mayPickUp` allows.
      if (!existing || existing.mode !== input.mode) throw invalidState(input.mode === 'code_agent' ? 'not_marked' : 'not_outside')
      if (input.assigneeId && input.assigneeId !== me.id) throw forbidden()
      if (p.task.assigneeId !== null) throw invalidState('already_assigned')
      if (!mayPickUp(p, roles)) throw forbidden()
    } else if (!planner) {
      // D19: the assignee marks their own task; a member may only pick up an unassigned task of their own role, never
      // a review, approval or OWNER task (no self-review), and never name someone else. Only planners (re)assign.
      if (input.assigneeId && input.assigneeId !== me.id) throw forbidden()
      if (p.task.assigneeId !== me.id && !mayPickUp(p, roles)) throw forbidden()
    }
    const blocked = blockedFor(p, input.mode, planner)
    if (blocked) throw invalidState(blocked)
    const assigneeId = input.take ? me.id : input.assigneeId ?? p.task.assigneeId ?? p.task.proposedAssigneeId ?? (planner ? null : me.id)
    if (assigneeId) {
      const theirs = await memberRoles(ctx.tx, p.task.projectId, assigneeId)
      if (!theirs) throw notMember()
      if (p.task.role === 'OWNER') requireOwnerApprover(p.item, theirs, assigneeId)
    }
    const mark: OutsideMark =
      input.take && existing
        ? { ...existing, assigneeId }
        : { mode: input.mode, by: me.id, at: new Date().toISOString(), reason: input.reason?.trim() || null, source: 'person', assigneeId }
    await ctx.tx
      .update(workItems)
      .set({ outsideTasks: sql`${workItems.outsideTasks} || ${JSON.stringify({ [p.task.templateTaskKey]: mark })}::jsonb`, updatedAt: sql`now()` })
      .where(eq(workItems.id, p.item.id))
    await releaseRuns(ctx, p.task.id)
    const changed = p.task.assigneeId !== assigneeId
    // The person it was taken from loses their unsent work on it (as assignTask).
    if (changed) await dropTaskDrafts(ctx.tx, [p.task.id], assigneeId)
    if (mark.mode !== 'outside' || changed) {
      await revokeTaskOutsideLinks(ctx, p.task.id, changed ? 'reassigned' : 'mode_changed', me.id)
    }
    if (changed) {
      const live = await liveHandoff(ctx.tx, p.task.id)
      if (live && live.personId !== assigneeId) await endHandoff(ctx, live, 'revoked', { by: me.id, reason: 'reassigned' })
    }
    await ctx.tx
      .update(tasks)
      .set({ executor: 'human', assigneeId, proposedAssigneeId: null, homeRunnerId: null, homeUntil: null, ...(p.task.state === 'proposed' ? { state: 'open' } : {}), updatedAt: sql`now()` })
      .where(eq(tasks.id, p.task.id))
    if (!input.take) {
      await recordEvent(ctx, {
        type: 'task.outside_marked',
        projectId: p.task.projectId,
        workItemId: p.item.id,
        taskId: p.task.id,
        reason: mark.reason,
        payload: { mode: mark.mode, assigneeId, templateTaskKey: p.task.templateTaskKey },
      })
    }
    if (changed && assigneeId) {
      await recordEvent(ctx, { type: 'task.assigned', projectId: p.task.projectId, workItemId: p.item.id, taskId: p.task.id, payload: { assigneeId, outside: true } })
      if (assigneeId !== me.id) {
        await notify(ctx, {
          personId: assigneeId,
          kind: 'task_assigned',
          title: mark.mode === 'code_agent' ? `ทำในโค้ดเอเจนต์ · ${p.item.title}` : `ทำนอก Yoda · ${p.item.title}`,
          body: mark.reason ? mark.reason.slice(0, 200) : 'งานนี้มอบให้คุณทำนอก Yoda แล้วส่งงานคืน',
          link: `/todo/${p.task.id}`,
          dedupeKey: `outside:${p.task.id}:${assigneeId}:${Date.now()}`,
        })
      }
    }
  })
  return outsideView(deps, me, taskId)
}

/** Takes the task's mark off (when it has one): its live handoff and hand-back links end with it. */
async function dropMark(ctx: WorkCtx, p: Place, by: string, toAi: boolean): Promise<void> {
  const mark = markOf(p.item, p.task.templateTaskKey)
  await revokeLive(ctx, p.task.id, 'given_back', by)
  await revokeTaskOutsideLinks(ctx, p.task.id, 'given_back', by)
  if (!mark) return
  await ctx.tx
    .update(workItems)
    .set({ outsideTasks: sql`${workItems.outsideTasks} - ${p.task.templateTaskKey}::text`, updatedAt: sql`now()` })
    .where(eq(workItems.id, p.item.id))
  await recordEvent(ctx, {
    type: 'task.outside_cleared',
    projectId: p.task.projectId,
    workItemId: p.item.id,
    taskId: p.task.id,
    payload: { mode: mark.mode, toAi, templateTaskKey: p.task.templateTaskKey },
  })
}

/**
 * 1.128.1: a current AI task a person holds goes (back) to the AI, whatever its state: unassigned, open (runners take
 * only an open task, and a code agent had started it), on the runner that has its session first, and its work asked for
 * again: a draft, or the step's runner task. A runner that takes code tasks finds it by itself. The caller holds the
 * locks and has checked who asks and that no run is live.
 */
export async function giveToAi(ctx: WorkCtx, p: Place, by: string): Promise<void> {
  const { tx } = ctx
  const marked = !!markOf(p.item, p.task.templateTaskKey)
  const failed = await gaveUp(tx, p.task.id)
  await dropMark(ctx, p, by, true)
  await tx
    .update(tasks)
    .set({ executor: 'ai', assigneeId: null, proposedAssigneeId: null, state: 'open', homeRunnerId: null, homeUntil: null, updatedAt: sql`now()` })
    .where(eq(tasks.id, p.task.id))
  await setHomeRunner(tx, p.task.id, p.item.id, p.task.templateTaskKey)
  const base = { projectId: p.task.projectId, workItemId: p.item.id, taskId: p.task.id }
  if (!marked) await recordEvent(ctx, { type: 'task.unassigned', ...base, reason: 'sent_to_runner', payload: { personId: p.task.assigneeId ?? p.task.proposedAssigneeId } })
  // The runners gave up on it before a person took it: they may try again.
  if (failed) await recordEvent(ctx, { type: 'ai.retried', ...base })
  if (p.noAi || !p.tt) return
  if (p.tt.capability === 'draft-text' || p.tt.runBy) ctx.jobs.push({ name: 'draft-task', id: p.task.id })
  else if (p.tt.capability === 'agent') {
    const [live] = await tx.select({ id: agentTasks.id }).from(agentTasks).where(and(eq(agentTasks.taskId, p.task.id), eq(agentTasks.origin, 'workflow'), inArray(agentTasks.state, ['queued', 'running', 'submitted']))).limit(1)
    const skipped = live ? null : await queueWorkflowAgentTask(ctx, { taskId: p.task.id, workItemId: p.item.id, projectId: p.task.projectId, task: p.tt, feedback: p.task.feedback })
    // Nothing is handed over that no runner can take (the step would be passed over as skipped).
    if (skipped) throw invalidState(skipped)
  }
}

/**
 * DELETE /tasks/:id/outside: give the task back (คืนให้ runner). The mark goes; a live handoff is revoked; an AI task
 * goes back to the runner queue (`giveToAi`), any other task stays with its person.
 */
export async function clearOutside(deps: HandoffDeps, me: Me, taskId: string): Promise<OutsideView> {
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const p = await lockPlace(ctx.tx, taskId)
    if (!(await canSeeProject(ctx.tx, me, p.task.projectId))) throw notFound()
    const mark = markOf(p.item, p.task.templateTaskKey)
    if (!mark) throw invalidState('not_outside')
    if (!(await isPmOrLead(ctx.tx, me, p.item)) && p.task.assigneeId !== me.id) throw forbidden()
    const toAi = p.task.type === 'ai' && (current(p) || awaitsPlanner(p))
    if (toAi) return giveToAi(ctx, p, me.id)
    await dropMark(ctx, p, me.id, false)
  })
  return outsideView(deps, me, taskId)
}

// ---------------------------------------------------------------------------------------------------------------
// The task page's panel

function handoffView(h: HandoffRow, name: string | null): HandoffView {
  const iso = (d: Date | null) => (d ? d.toISOString() : null)
  return {
    id: h.id,
    kind: h.kind as HandoffView['kind'],
    state: h.state as HandoffView['state'],
    personId: h.personId,
    personName: name ?? '',
    agentKind: (h.agentKind as AgentKind | null) ?? null,
    createdAt: h.createdAt.toISOString(),
    startedAt: iso(h.startedAt),
    lastSeenAt: iso(h.lastSeenAt),
    idleExpiresAt: iso(h.idleExpiresAt),
    absoluteExpiresAt: iso(h.absoluteExpiresAt),
    codeExpiresAt: h.state === 'issued' ? iso(h.codeExpiresAt) : null,
    handedBackAt: iso(h.handedBackAt),
    revokeReason: h.revokeReason,
    summary: h.bundle?.summary ?? null,
  }
}

/** GET /tasks/:id/outside: the mark, the expected result, what the caller may do, and the latest handoff. */
export async function outsideView(deps: HandoffDeps, me: Me, taskId: string): Promise<OutsideView> {
  const db = deps.db
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId))
  if (!task || !(await canSeeProject(db, me, task.projectId))) throw notFound()
  const [item] = await db.select().from(workItems).where(eq(workItems.id, task.workItemId))
  if (!item) throw notFound()
  const p = await placeOf(db, task, item)
  const mark = markOf(item, task.templateTaskKey)
  const planner = await isPmOrLead(db, me, item)
  const roles = await memberRoles(db, task.projectId, me.id)
  const [latest] = await db.select().from(taskHandoffs).where(eq(taskHandoffs.taskId, task.id)).orderBy(desc(taskHandoffs.createdAt)).limit(1)
  const now = nowOf(deps)
  const shown = latest && expiredAt(latest, now) ? { ...latest, state: 'expired' } : latest
  const mode = mark?.mode ?? (isCode(p) ? 'code_agent' : 'outside')
  const blocked = blockedFor(p, mode, planner)
  const canPaste = mark?.mode === 'outside' && current(p) && task.assigneeId === me.id && !isCode(p)
  const mine = task.assigneeId === me.id ? await outsideDraftOf(db, task.id, me.id) : null
  const [linkRow] = await db.select().from(outsideLinks).where(eq(outsideLinks.taskId, task.id)).orderBy(desc(outsideLinks.createdAt)).limit(1)
  return {
    taskId: task.id,
    templateTaskKey: task.templateTaskKey,
    mark: mark ? { ...mark, byName: await personName(db, mark.by), assigneeName: await personName(db, task.assigneeId) } : null,
    expected: await contractOf(db, p),
    blocked,
    noAi: p.noAi,
    canMark: !blocked && (planner || task.assigneeId === me.id || mayPickUp(p, roles)),
    canTake: !!mark && !blocked && mayPickUp(p, roles),
    canIssue: !!mark && mark.mode === 'code_agent' && !blocked && task.assigneeId === me.id,
    canBrief: mark?.mode === 'outside' && current(p) && (planner || task.assigneeId === me.id),
    canPaste,
    canLink: canPaste && !p.noAi && !p.archived,
    link: linkRow ? outsideLinkViewOf(linkRow, now) : null,
    canRevokeLink: !!linkRow && !linkRow.revokedAt && linkRow.expiresAt > now && (planner || me.isAdmin || task.assigneeId === me.id),
    proposal: canPaste ? (mine?.proposal ?? null) : null,
    canRestore: canPaste && !!mine?.canRestore,
    draftFiles: task.assigneeId === me.id ? await draftFilesOf(db, task.id, me.id) : [],
    handoff: shown ? handoffView(shown as HandoffRow, await personName(db, shown.personId)) : null,
    runner: await runnerOffer(deps, me, p, planner),
  }
}

/** The portal's read of a hand-back link: never the token or its hash. */
export function outsideLinkViewOf(row: typeof outsideLinks.$inferSelect, now: Date): OutsideLinkView {
  const iso = (d: Date | null) => (d ? d.toISOString() : null)
  return {
    id: row.id,
    state: row.revokedAt ? 'revoked' : row.expiresAt <= now ? 'expired' : 'active',
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    revokedAt: iso(row.revokedAt),
    revokedReason: row.revokeReason,
    resultPostedAt: iso(row.resultPostedAt),
    fileCount: row.uploadCount,
    maxFiles: OUTSIDE_LINK_MAX_FILES,
  }
}

/** 1.117.11: hand-back link revocation (also used by `assignTask` in `work/engine.ts`). */
export { revokePersonOutsideLinks, revokeTaskOutsideLinks }

// ---------------------------------------------------------------------------------------------------------------
// The code handoff (§4)

/**
 * POST /tasks/:id/handoffs: the assignee opens a marked code task in their code agent. Returns a one-time code (15
 * minutes) and the command; a live handoff of theirs is re-issued (its token stops working), anyone else's revoked.
 */
export async function issueHandoff(deps: HandoffDeps, me: Me, taskId: string, agentKind: AgentKind): Promise<HandoffIssued> {
  const now = nowOf(deps)
  const { code, hash } = newHandoffCode()
  const codeExpiresAt = new Date(now.getTime() + HANDOFF_CODE_MINUTES * MIN)
  const handoffId = await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const p = await lockPlace(ctx.tx, taskId)
    if (!(await canSeeProject(ctx.tx, me, p.task.projectId))) throw notFound()
    const mark = markOf(p.item, p.task.templateTaskKey)
    if (!mark || mark.mode !== 'code_agent') throw invalidState('not_marked')
    const blocked = blockedFor(p, 'code_agent')
    if (blocked) throw invalidState(blocked)
    if (p.task.assigneeId !== me.id) throw forbidden()
    const contract = await contractOf(ctx.tx, p)
    const live = await liveHandoff(ctx.tx, p.task.id)
    if (live && (live.personId !== me.id || expiredAt(live, now))) await endHandoff(ctx, live, live.personId !== me.id ? 'revoked' : 'expired', { by: me.id, reason: live.personId !== me.id ? 'reassigned' : 'expired' })
    const reuse = live && live.personId === me.id && !expiredAt(live, now) ? live : null
    const values = {
      state: 'issued',
      agentKind,
      contract,
      codeHash: hash,
      codeExpiresAt,
      codeUsedAt: null,
      tokenHash: null,
      tokenPrefix: null,
      idleExpiresAt: null,
      absoluteExpiresAt: null,
      updatedAt: sql`now()`,
    } as const
    let id: string
    if (reuse) {
      await ctx.tx.update(taskHandoffs).set(values).where(eq(taskHandoffs.id, reuse.id))
      id = reuse.id
    } else {
      const [row] = await ctx.tx
        .insert(taskHandoffs)
        .values({ ...values, taskId: p.task.id, workItemId: p.item.id, projectId: p.task.projectId, personId: me.id, kind: 'code', channel: 'cli', createdBy: me.id })
        .returning({ id: taskHandoffs.id })
      id = row!.id
    }
    await recordEvent(ctx, {
      type: 'handoff.issued',
      projectId: p.task.projectId,
      workItemId: p.item.id,
      taskId: p.task.id,
      payload: { handoffId: id, agentKind, reissued: !!reuse },
    })
    return id
  })
  const agentFlag = agentKind === 'other' ? '' : ` --agent ${agentKind === 'claude-code' ? 'claude' : agentKind}`
  return { handoffId, code, codeExpiresAt: codeExpiresAt.toISOString(), command: `yoda-runner take ${code} --url ${coreUrlOf(deps.config)}${agentFlag}` }
}

/** POST /handoff/redeem: the CLI trades the one-time code for the token (once; 401 `invalid_code` otherwise). */
export async function redeemHandoff(deps: HandoffDeps, code: string, client: { ip: string | null; version: string | null }): Promise<HandoffRedeemed | null> {
  const now = nowOf(deps)
  const { token, hash, prefix } = newHandoffToken()
  const idle = new Date(now.getTime() + HANDOFF_IDLE_HOURS * HOUR)
  const absolute = new Date(now.getTime() + HANDOFF_ABSOLUTE_DAYS * 24 * HOUR)
  const h = await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const [row] = await ctx.tx.select().from(taskHandoffs).where(eq(taskHandoffs.codeHash, codeHash(code))).for('update')
    if (!row || row.state !== 'issued' || row.codeUsedAt || !row.codeExpiresAt || row.codeExpiresAt <= now) return null
    const as = { ...ctx, actorId: row.personId, actorKind: 'person' as const }
    // The task may have moved on since the code was shown.
    if (!(await stillHolds(ctx.tx, row))) {
      await endHandoff(as, row, 'revoked', { reason: 'task_unavailable' })
      return null
    }
    await ctx.tx
      .update(taskHandoffs)
      .set({
        state: 'open',
        codeUsedAt: now,
        tokenHash: hash,
        tokenPrefix: prefix,
        idleExpiresAt: idle,
        absoluteExpiresAt: absolute,
        startedAt: row.startedAt ?? now,
        lastSeenAt: now,
        lastIp: client.ip,
        cliVersion: client.version?.slice(0, 40) ?? null,
        updatedAt: sql`now()`,
      })
      .where(eq(taskHandoffs.id, row.id))
    await ctx.tx.update(tasks).set({ state: 'in_progress', updatedAt: sql`now()` }).where(and(eq(tasks.id, row.taskId), eq(tasks.state, 'open')))
    await recordEvent(as, {
      type: 'handoff.started',
      projectId: row.projectId,
      workItemId: row.workItemId,
      taskId: row.taskId,
      payload: { handoffId: row.id, agentKind: row.agentKind, cliVersion: client.version?.slice(0, 40) ?? null },
    })
    return row
  })
  if (!h) return null
  return { token, handoffId: h.id, idleExpiresAt: idle.toISOString(), absoluteExpiresAt: absolute.toISOString() }
}

/** Does the handoff still hold its task: the task current, the person its assignee and a member, the mark there, AI allowed. */
async function stillHolds(tx: Tx | Db, h: HandoffRow): Promise<boolean> {
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, h.taskId))
  if (!task) return false
  const [item] = await tx.select().from(workItems).where(eq(workItems.id, task.workItemId))
  if (!item) return false
  const p = await placeOf(tx, task, item)
  if (blockedFor(p, 'code_agent')) return false
  if (markOf(item, task.templateTaskKey)?.mode !== 'code_agent') return false
  if (task.assigneeId !== h.personId) return false
  // Someone who is no longer staff loses the token at once, even while still a project member (security review L9).
  const [person] = await tx.select().from(people).where(eq(people.id, h.personId))
  if (!person || !meFromPerson(person).isStaff) return false
  // Turned off in Admin → People (1.105.0 re-review R1): the token is revoked even if the disable missed it.
  if (person.accountDisabledAt) return false
  return !!(await memberRoles(tx, task.projectId, h.personId))
}

export type HandoffCtx = { handoff: HandoffRow; me: Me }

/**
 * The handoff behind a `Bearer yoda_ht_…` (the CLI's `/handoff/*` calls and `/mcp`), or null (401). A live one that
 * no longer holds its task (reassigned, given back, the item moved on or closed, the person left the project, the
 * project marked "do not send to AI") is revoked here; one past its limits expires. Use renews the idle limit.
 */
export async function authenticateHandoff(deps: HandoffDeps, authorization: string | undefined): Promise<HandoffCtx | null> {
  const m = /^Bearer (\S+)$/.exec(authorization ?? '')
  if (!m || !HANDOFF_TOKEN_RE.test(m[1]!)) return null
  const now = nowOf(deps)
  const [h] = await deps.db.select().from(taskHandoffs).where(eq(taskHandoffs.tokenHash, sha256(m[1]!)))
  if (!h || h.state !== 'open') return null
  const ending = expiredAt(h, now) ? 'expired' : !(await stillHolds(deps.db, h)) ? 'revoked' : null
  if (ending) {
    await runWork(deps, { id: h.personId, kind: 'person' }, async (ctx) => {
      const [locked] = await ctx.tx.select().from(taskHandoffs).where(eq(taskHandoffs.id, h.id)).for('update')
      if (locked?.state === 'open') await endHandoff(ctx, locked, ending, { reason: ending === 'expired' ? 'expired' : 'task_unavailable' })
    })
    return null
  }
  const [person] = await deps.db.select().from(people).where(eq(people.id, h.personId))
  if (!person) return null
  // Renew the idle limit at most once a minute (never past the absolute one).
  if (!h.lastSeenAt || now.getTime() - h.lastSeenAt.getTime() > MIN) {
    const idle = new Date(Math.min(now.getTime() + HANDOFF_IDLE_HOURS * HOUR, h.absoluteExpiresAt!.getTime()))
    await deps.db.update(taskHandoffs).set({ lastSeenAt: now, idleExpiresAt: idle }).where(eq(taskHandoffs.id, h.id))
  }
  return { handoff: h, me: meFromPerson(person) }
}

/** POST /handoffs/:id/revoke (portal): the developer, a planner of the item, or an admin. */
export async function revokeHandoff(deps: HandoffDeps, me: Me, handoffId: string): Promise<void> {
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const [h] = await ctx.tx.select().from(taskHandoffs).where(eq(taskHandoffs.id, handoffId))
    if (!h || !(await canSeeProject(ctx.tx, me, h.projectId))) throw notFound()
    const item = await lockItem(ctx.tx, h.workItemId)
    if (h.personId !== me.id && !me.isAdmin && !(await isPmOrLead(ctx.tx, me, item))) throw forbidden()
    const [locked] = await ctx.tx.select().from(taskHandoffs).where(eq(taskHandoffs.id, h.id)).for('update')
    if (!locked || !LIVE.includes(locked.state as (typeof LIVE)[number])) throw invalidState('not_live')
    await endHandoff(ctx, locked, 'revoked', { by: me.id, reason: h.personId === me.id ? 'by_developer' : 'by_planner' })
  })
}

/** POST /handoff/release (CLI): the developer gives the task back without a result; the mark stays (§4.2). */
export async function releaseHandoff(deps: HandoffDeps, hc: HandoffCtx): Promise<void> {
  await runWork(deps, { id: hc.me.id, kind: 'person' }, async (ctx) => {
    await lockRunTask(ctx.tx, hc.handoff.taskId)
    const [locked] = await ctx.tx.select().from(taskHandoffs).where(eq(taskHandoffs.id, hc.handoff.id)).for('update')
    if (locked?.state !== 'open') throw invalidState('not_live')
    await endHandoff(ctx, locked, 'released', { by: hc.me.id, reason: 'released' })
  })
}

// ---------------------------------------------------------------------------------------------------------------
// Hand back (§4.4)

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s)

/**
 * Dev profile commands left out per repository because the stored value needs a fix (security re-review 4, G1): named
 * in the bundle and on the task, so a shorter list of checks is never read as a passing one.
 */
export async function leftOutChecks(db: Db | Tx, repoIds: string[]): Promise<Map<string, string[]>> {
  if (!repoIds.length) return new Map()
  const rows = await db.select({ id: projectRepos.id, devProfile: projectRepos.devProfile }).from(projectRepos).where(inArray(projectRepos.id, repoIds))
  return new Map(rows.map((r) => [r.id, devProfileNeedsFix(r.devProfile).map((f) => f.command)]))
}

export function handBackText(input: HandBackInput, agentKind: string | null, mrs: string, unverified: string[], skipped: { path: string; command: string }[] = []): string {
  const lines = [input.summary.trim(), '']
  if (input.checks.length || skipped.length) {
    // What the developer's machine says it ran (security review L1): Yoda ran none of it.
    lines.push('## Checks (รายงานจากเครื่องของผู้พัฒนา / reported by the developer\'s machine, not run by Yoda)', '')
    for (const c of input.checks) lines.push(`- ${c.exitCode === 0 ? 'reported pass' : 'reported FAIL'} ${c.name}: \`${cut(c.command, 200)}\` (exit ${c.exitCode ?? '?'}${c.sandboxed ? ', sandbox' : ', host'})`)
    if (!input.checks.length) lines.push('- none ran')
    for (const s of skipped) lines.push(`- ⚠ ${skippedCheckLine(s.command, s.path)}`)
    if (input.confirmFailing) lines.push('', '_ผู้พัฒนายืนยันส่งคืนทั้งที่การตรวจไม่ผ่าน / handed back with failing checks, confirmed_')
    lines.push('')
  }
  if (unverified.length) lines.push(`⚠ ยังไม่ได้ยืนยัน commit บน code host / head not verified on the code host: ${unverified.join(', ')}`, '')
  for (const r of input.repos) if ('noChange' in r) lines.push(`YODA-NO-CHANGE: ${r.noChange}`)
  if (mrs) lines.push('', mrs)
  lines.push('', `_ทำในโค้ดเอเจนต์ (${agentKind ?? 'other'}) แล้วส่งงานคืนด้วย yoda-runner hand-back_`)
  return lines.join('\n').slice(0, 50000)
}

/**
 * POST /handoff/hand-back (CLI): the developer pushed each repository's branch with their own access; core checks
 * each branch head on the host, records "no change" repositories, opens the merge requests with its own bot account
 * (the runner's path, `openMrFromRead`), then submits the task as the developer (`submitTask`). The token ends.
 * `repos_pending` when a planned repository still has neither: the handoff stays open.
 */
export async function handBack(deps: HandoffDeps, hc: HandoffCtx, input: HandBackInput): Promise<HandBackResult> {
  const { handoff: h, me } = hc
  const failing = input.checks.filter((c) => c.exitCode !== 0)
  if (failing.length && !input.confirmFailing) throw invalidState('checks_failing')
  // 1. Read and check, in one transaction.
  const plan = await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const p = await lockPlace(ctx.tx, h.taskId)
    if (p.task.assigneeId !== me.id || blockedFor(p, 'code_agent')) throw invalidState('task_unavailable')
    const links = await itemRepoLinks(ctx.tx, p.item.id)
    const targets = []
    for (const r of input.repos) {
      if (!links.some((l) => l.repoId === r.repoId)) throw new HttpError(422, { error: 'repo_not_found' })
      if ('branch' in r) {
        const t = await readMrTarget(ctx.tx, p.item, p.task.id, r.repoId)
        if (t.imported ? r.branch !== t.imported : !runnerBranchPattern(p.item.id).test(r.branch)) throw new HttpError(422, { error: 'invalid_branch', reason: 'not_item_branch' })
        targets.push({ ...r, target: t })
      }
    }
    return { item: p.item, task: p.task, targets }
  })
  // 2. Each branch is on the host at the head the CLI pushed.
  const unverified: string[] = []
  for (const t of plan.targets) {
    const host = await hostForRepo(deps, t.target.repo)
    if (!host) throw new HttpError(422, { error: 'gitlab_not_connected' })
    if (host.branchHead) {
      const head = await host.branchHead(repoRef(t.target.repo), t.branch).catch(() => null)
      if (!head) throw new HttpError(409, { error: 'invalid_state', reason: 'branch_not_pushed', repos: [t.target.repo.pathWithNamespace] })
      if (head.toLowerCase() !== t.headSha.toLowerCase()) throw new HttpError(409, { error: 'invalid_state', reason: 'head_mismatch', repos: [t.target.repo.pathWithNamespace] })
    } else {
      // A host that cannot read a branch head (security review L4): said on the task, never silently.
      unverified.push(t.target.repo.pathWithNamespace)
    }
  }
  // 3. Repositories that need no change.
  for (const r of input.repos) {
    if (!('noChange' in r)) continue
    await runWork(deps, { id: me.id, kind: 'person' }, (ctx) => putRepoScope(ctx, me, plan.item.id, r.repoId, { scope: 'no_change', reason: r.noChange }))
  }
  // 4. The merge requests (an open one from the same branch is kept).
  const mergeRequestsOut: HandBackResult['mergeRequests'] = []
  for (const t of plan.targets) {
    const [open] = await deps.db
      .select({ mrIid: mergeRequests.mrIid, url: mergeRequests.url })
      .from(mergeRequests)
      .where(and(eq(mergeRequests.repoId, t.repoId), eq(mergeRequests.sourceBranch, t.branch), eq(mergeRequests.state, 'opened')))
      .limit(1)
    const mr =
      open ??
      (await openMrFromRead(deps, { id: me.id, kind: 'person' }, { ...t.target, by: { handoffId: h.id } }, { sourceBranch: t.branch, title: plan.item.title, description: input.summary }))
    mergeRequestsOut.push({ repoId: t.repoId, path: t.target.repo.pathWithNamespace, url: mr.url, mrIid: mr.mrIid })
  }
  // 5. Submit as the developer; the merge request effect may have accepted the task already (then the summary is kept).
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const task = await lockRunTask(ctx.tx, h.taskId)
    const item = await lockItem(ctx.tx, task.workItemId)
    const [locked] = await ctx.tx.select().from(taskHandoffs).where(eq(taskHandoffs.id, h.id)).for('update')
    if (locked?.state !== 'open') throw invalidState('not_live')
    // G1: the checks a stored dev profile left out, for every repository handed back with commits.
    const leftOut = await leftOutChecks(ctx.tx, plan.targets.map((t) => t.repoId))
    const skipped = plan.targets.flatMap((t) => (leftOut.get(t.repoId) ?? []).map((command) => ({ path: t.target.repo.pathWithNamespace, command })))
    const text = handBackText(input, h.agentKind, await mrListText(ctx.tx, item.id), unverified, skipped)
    let outcome: HandBackResult['outcome'] = 'submitted'
    if (ACTIVE.has(task.state) && task.assigneeId === me.id && !task.supersededAt) {
      try {
        await submitTask(ctx, me, task.id, { text, attachmentIds: [] })
      } catch (err) {
        if (err instanceof HttpError && err.body.reason === 'repos_pending') {
          const pending = err.body.repos ?? []
          await recordEvent(ctx, { type: 'handoff.repos_pending', projectId: task.projectId, workItemId: item.id, taskId: task.id, payload: { handoffId: h.id, repos: pending } })
          outcome = 'repos_pending'
          return { outcome, mergeRequests: mergeRequestsOut, pending }
        }
        throw err
      }
    } else {
      await createEntry(ctx, me, {
        scope: 'work_item',
        projectId: task.projectId,
        workItemId: item.id,
        type: 'progress',
        title: 'ผลงานจากโค้ดเอเจนต์ / Code agent result',
        body: text,
        noAi: false,
        status: 'draft',
        sourceKind: 'ai',
        sourceRef: task.id,
      })
    }
    if (input.digest) await recordDigest(ctx.tx, task, h, plan.targets[0]?.branch ?? null, input.digest)
    await endHandoff(ctx, locked, 'handed_back', {
      set: {
        handedBackAt: new Date(),
        repos: input.repos.map((r) => ('branch' in r ? { repoId: r.repoId, branch: r.branch, headSha: r.headSha } : { repoId: r.repoId, branch: '', noChange: r.noChange })),
        bundle: { summary: input.summary, checks: input.checks.map((c) => ({ ...c, output: redactLog(cut(c.output, 4000)) })) },
      },
    })
    return { outcome, mergeRequests: mergeRequestsOut }
  })
}

/** D8/D9: the session's digest, so the next round (a runner's or a person's) continues from it. Never for a sensitive item. */
async function recordDigest(tx: Tx, task: TaskRow, h: HandoffRow, branch: string | null, digest: NonNullable<HandBackInput['digest']>): Promise<void> {
  if ((await sensitiveDefectIds(tx, [task.workItemId])).size) return
  await tx
    .insert(workSessions)
    .values({ workItemId: task.workItemId, templateTaskKey: task.templateTaskKey, runnerId: null, sessionId: `handoff:${h.id}`, branch, digest: redactDigest(digest) })
    .onConflictDoUpdate({
      target: [workSessions.workItemId, workSessions.templateTaskKey],
      set: { runnerId: null, sessionId: `handoff:${h.id}`, branch, digest: redactDigest(digest), lastUsedAt: sql`now()` },
    })
}
