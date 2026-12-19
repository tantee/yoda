import {
  WORKSPACE_KEPT_MS,
  WORKSPACE_TEAM_MAX,
  type Me,
  type TaskTeam,
  type TaskTeamBlocked,
  type TaskTeammatePatch,
  type TodoTeamInfo,
  type WorkspaceCandidate,
} from '@yoda/shared'
import { and, asc, desc, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { forbidden, HttpError, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { events, people, projectMembers, projects, taskTeammates, taskTeams, tasks, workItems, workspaceScreenLocks, workspaces, workspaceVersions } from '../db/schema.js'
import { notify, staffWhoSee } from '../notifications/service.js'
import { onRecordedEvent, recordEvent, type WorkCtx, type WorkDeps } from './context.js'
import { lockItem, memberRoles } from './engine.js'
import { staffSeesProject } from './queries.js'

/**
 * Teammates on any task (1.106.0; docs/design/workspace-teammates.md, follow-up "teammates in every task"). A task's
 * owner (its assignee), a PM of the project or an admin adds staff members of the project as teammates, with a note
 * (the part given to them). Teammates open the task and its workspace and contribute (edit the workspace, chat with
 * its AI, comment, raise a discussion); only the owner hands the task in (D6 a).
 *
 * The team belongs to the task's slot, the template task of the work item, so every attempt of it shares one team: a
 * send-back or a PM's reopen keeps the teammates. A task's requirements or design workspace uses the same team, so
 * adding someone in the workspace adds them to the task and the other way round. A reassignment keeps the previous
 * owner as a teammate for 7 days unless the new owner keeps them (D12), as 1.98.0 did for workspaces.
 */

type Conn = Db | Tx
type TaskRow = typeof tasks.$inferSelect
type Slot = Pick<TaskRow, 'workItemId' | 'templateTaskKey'>
export type TeamRow = typeof taskTeams.$inferSelect
export type TeammateRow = typeof taskTeammates.$inferSelect

const unprocessable = (reason: string) => new HttpError(422, { error: 'bad_request', reason })
const conflict = (reason: string) => new HttpError(409, { error: 'invalid_state', reason })

const ACTIVE_STATES = ['proposed', 'open', 'in_progress']
/** Kept rows only while their days last: a previous owner whose 7 days ran out is no longer on the team. */
const stillKept = or(isNull(taskTeammates.keptUntil), gt(taskTeammates.keptUntil, sql`now()`))

// ---------------------------------------------------------------------------------------------------------------
// Reading the team

export async function teamOf(db: Conn, slot: Slot): Promise<TeamRow | null> {
  const [row] = await db
    .select()
    .from(taskTeams)
    .where(and(eq(taskTeams.workItemId, slot.workItemId), eq(taskTeams.templateTaskKey, slot.templateTaskKey)))
  return row ?? null
}

/** The slot's team, made when it has none (the owner set to the task's assignee). */
export async function ensureTeam(tx: Tx, task: TaskRow): Promise<TeamRow> {
  await tx
    .insert(taskTeams)
    .values({ projectId: task.projectId, workItemId: task.workItemId, stepKey: task.stepKey, templateTaskKey: task.templateTaskKey, ownerId: task.executor === 'human' ? task.assigneeId : null })
    .onConflictDoNothing()
  return (await teamOf(tx, task))!
}

/** Active teammates of a team (not removed; a previous owner only within their days), oldest first. */
export async function activeTeammates(db: Conn, teamId: string | null | undefined): Promise<TeammateRow[]> {
  if (!teamId) return []
  return db
    .select()
    .from(taskTeammates)
    .where(and(eq(taskTeammates.teamId, teamId), isNull(taskTeammates.removedAt), stillKept))
    .orderBy(asc(taskTeammates.createdAt))
}

/** The active teammates of the task's slot. */
export async function slotTeammates(db: Conn, slot: Slot): Promise<TeammateRow[]> {
  return activeTeammates(db, (await teamOf(db, slot))?.id)
}

/** The workspaces bound to any attempt of the slot (their team is this one). */
export async function slotWorkspaceIds(db: Conn, slot: Slot): Promise<string[]> {
  const rows = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .innerJoin(tasks, eq(tasks.id, workspaces.taskId))
    .where(and(eq(tasks.workItemId, slot.workItemId), eq(tasks.templateTaskKey, slot.templateTaskKey)))
  return rows.map((r) => r.id).sort()
}

/** Ends the open rows whose days ran out (one team's and person's, or all of them with neither: the daily sweep). */
export async function closeExpired(db: Conn, teamId?: string, personId?: string): Promise<number> {
  const rows = await db
    .update(taskTeammates)
    .set({ removedAt: sql`now()`, removedReason: 'expired', updatedAt: sql`now()` })
    .where(
      and(
        isNull(taskTeammates.removedAt),
        sql`${taskTeammates.keptUntil} is not null and ${taskTeammates.keptUntil} <= now()`,
        teamId ? eq(taskTeammates.teamId, teamId) : undefined,
        personId ? eq(taskTeammates.personId, personId) : undefined,
      ),
    )
    .returning({ id: taskTeammates.id })
  return rows.length
}

async function namesOf(db: Conn, ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const set = [...new Set(ids.filter((x): x is string => !!x))]
  if (!set.length) return new Map()
  const rows = await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, set))
  return new Map(rows.map((r) => [r.id, r.name]))
}

async function projectArchived(db: Conn, projectId: string): Promise<boolean> {
  const [p] = await db.select({ status: projects.status }).from(projects).where(eq(projects.id, projectId))
  return p?.status === 'archived'
}

/**
 * Why the task takes no teammates now (null: it does). The requester's own task is outside the staff; an AI draft or a
 * task an AI runner does has no person to help (a person who takes it over may add them); a closed or older attempt
 * is history; an archived project is read-only.
 */
export async function teamBlocked(db: Conn, task: TaskRow): Promise<TaskTeamBlocked | null> {
  if (task.role === 'REQUESTER') return 'requester_task'
  if (task.executor === 'ai') return 'ai_task'
  if (task.supersededAt || !ACTIVE_STATES.includes(task.state)) return 'closed'
  if (await projectArchived(db, task.projectId)) return 'archived'
  return null
}

/** May `me` add and remove teammates of the task: its owner (assignee), a PM of the project or an admin (D1). */
export async function canManageTaskTeam(db: Conn, me: Me, task: TaskRow): Promise<boolean> {
  if (!me.isStaff) return false
  if (await teamBlocked(db, task)) return false
  if (!(await staffSeesProject(db, me, task.projectId))) return false
  if (me.isAdmin) return true
  if (task.assigneeId === me.id) return true
  return (await memberRoles(db, task.projectId, me.id))?.includes('PM') ?? false
}

/**
 * Security review of #212, L1: may `me` remove someone from the task's team. The managers of `canManageTaskTeam`, also
 * while the team takes nobody new (a closed step, a task an AI does, the requester's): a person no longer trusted can
 * go before a send-back brings the team back. Not in an archived project (read-only).
 */
export async function canRemoveFromTaskTeam(db: Conn, me: Me, task: TaskRow): Promise<boolean> {
  if (!me.isStaff) return false
  if (await projectArchived(db, task.projectId)) return false
  if (!(await staffSeesProject(db, me, task.projectId))) return false
  if (me.isAdmin) return true
  // Re-review of #212, N1: the assignee only of the slot's current attempt; the owner of an older one (before a
  // send-back gave it to someone else) no longer manages the team the attempts share.
  if (task.executor === 'human' && task.assigneeId === me.id && !task.supersededAt) return true
  return (await memberRoles(db, task.projectId, me.id))?.includes('PM') ?? false
}

/**
 * Is `me` a teammate who may work on the task now: an active row on its team, still staff and a member of the project
 * (an admin who is not a member is not a teammate), the project not archived, and the task live (open or in progress,
 * not an older attempt). A teammate's right to work ends when the item moves past the step; a send-back gives it back.
 * Security review of #212, M2: never on a task an AI does or on the requester's own task, the tasks that take no team
 * (`teamBlocked`): a team left there (the task handed to the AI, a 1.98 workspace team moved by the migration) stays
 * dormant, and comes back when a person takes the task over.
 */
export async function isTaskTeammate(db: Conn, me: Me, task: TaskRow): Promise<boolean> {
  if (!me.isStaff) return false
  if (task.executor === 'ai' || task.role === 'REQUESTER') return false
  if (task.supersededAt || (task.state !== 'open' && task.state !== 'in_progress')) return false
  const team = await teamOf(db, task)
  if (!team) return false
  const [m] = await db
    .select({ id: taskTeammates.id })
    .from(taskTeammates)
    .where(and(eq(taskTeammates.teamId, team.id), eq(taskTeammates.personId, me.id), isNull(taskTeammates.removedAt), stillKept))
  if (!m) return false
  if (await projectArchived(db, task.projectId)) return false
  if (!(await staffSeesProject(db, me, task.projectId))) return false
  return !!(await memberRoles(db, task.projectId, me.id))
}

async function taskRow(db: Conn, id: string): Promise<TaskRow> {
  const [t] = await db.select().from(tasks).where(eq(tasks.id, id))
  if (!t) throw notFound()
  return t
}

/** 404 unless `me` is staff who sees the task's project. */
async function visibleTask(db: Conn, me: Me, id: string): Promise<TaskRow> {
  if (!me.isStaff) throw notFound()
  const t = await taskRow(db, id)
  if (!(await staffSeesProject(db, me, t.projectId))) throw notFound()
  return t
}

/** Locks the task's item, then the task (the engine's order), and reads it under the lock. */
async function lockTaskRow(tx: Tx, id: string): Promise<TaskRow> {
  const ref = await taskRow(tx, id)
  await lockItem(tx, ref.workItemId)
  const [t] = await tx.select().from(tasks).where(eq(tasks.id, id)).for('update')
  if (!t) throw notFound()
  return t
}

/** `GET /tasks/:id/team`. */
export async function getTaskTeam(db: Db, me: Me, id: string): Promise<TaskTeam> {
  const task = await visibleTask(db, me, id)
  const team = await teamOf(db, task)
  const members = await activeTeammates(db, team?.id)
  const ownerId = task.executor === 'human' ? task.assigneeId : null
  const who = await namesOf(db, [ownerId, ...members.flatMap((m) => [m.personId, m.addedBy])])
  const mine = task.assigneeId === me.id ? 'owner' : members.some((m) => m.personId === me.id) ? 'teammate' : 'other'
  return {
    owner: ownerId ? { personId: ownerId, name: who.get(ownerId) ?? '' } : null,
    members: members.map((m) => teammateView(m, who)),
    canManage: await canManageTaskTeam(db, me, task),
    canRemove: await canRemoveFromTaskTeam(db, me, task),
    blocked: await teamBlocked(db, task),
    me: mine,
    max: WORKSPACE_TEAM_MAX,
    workspaceIds: await slotWorkspaceIds(db, task),
  }
}

export function teammateView(m: TeammateRow, who: Map<string, string>) {
  return {
    personId: m.personId,
    name: who.get(m.personId) ?? '',
    role: 'editor' as const,
    note: m.note,
    addedByName: m.addedBy ? (who.get(m.addedBy) ?? null) : null,
    addedAt: m.createdAt.toISOString(),
    keptUntil: m.keptUntil?.toISOString() ?? null,
  }
}

/** Staff members of the project not on the task's team yet and not its owner (the managers only). */
export async function taskTeamCandidates(db: Db, me: Me, id: string): Promise<WorkspaceCandidate[]> {
  const task = await visibleTask(db, me, id)
  if (!(await canManageTaskTeam(db, me, task))) throw forbidden()
  return candidatesFor(db, task)
}

export async function candidatesFor(db: Conn, task: TaskRow): Promise<WorkspaceCandidate[]> {
  const taken = new Set([...(await slotTeammates(db, task)).map((m) => m.personId), ...(task.assigneeId ? [task.assigneeId] : [])])
  const rows = await db
    .select({ personId: projectMembers.personId, name: people.displayName, roles: projectMembers.roles })
    .from(projectMembers)
    .innerJoin(people, eq(people.id, projectMembers.personId))
    .where(and(eq(projectMembers.projectId, task.projectId), sql`(coalesce(${people.staffOverride}, ${people.lastSeenStaff}) or ${people.isAdmin})`))
    .orderBy(asc(people.displayName))
    .limit(300)
  return rows.filter((r) => !taken.has(r.personId)).map((r) => ({ personId: r.personId, name: r.name, roles: r.roles }))
}

// ---------------------------------------------------------------------------------------------------------------
// Adding, changing and removing

async function itemTitle(db: Conn, workItemId: string): Promise<string> {
  const [row] = await db.select({ title: workItems.title }).from(workItems).where(eq(workItems.id, workItemId))
  return row?.title ?? ''
}

/** Is `personId` staff and a member of the project (an admin is not enough: a teammate is a project member, D2). */
async function staffMember(db: Conn, projectId: string, personId: string): Promise<boolean> {
  if (!(await memberRoles(db, projectId, personId))) return false
  return (await staffWhoSee({ tx: db as Db }, [personId], projectId)).length === 1
}

/** The task's page, where its workspace opens too. */
const taskLink = (taskId: string) => `/todo/${taskId}`

/**
 * Adds a staff member of the project to the task's team (the owner, a PM or an admin). At most 8 at once; not the
 * owner, not someone already on it. Recorded on the task; the person hears about it in Yoda and, by their preferences,
 * on LINE, Telegram or email (the title, who and the note only).
 */
export async function addTaskTeammate(ctx: WorkCtx, me: Me, taskId: string, input: { personId: string; note?: string }): Promise<void> {
  const { tx } = ctx
  const task = await lockTaskRow(tx, taskId)
  if (!(await staffSeesProject(tx, me, task.projectId))) throw notFound()
  const blocked = await teamBlocked(tx, task)
  if (blocked === 'archived') throw conflict('project_archived')
  if (blocked) throw conflict(blocked)
  if (!(await canManageTaskTeam(tx, me, task))) throw forbidden()
  if (!(await staffMember(tx, task.projectId, input.personId))) throw unprocessable('not_project_member')
  if (task.assigneeId === input.personId) throw conflict('already_owner')
  const team = await ensureTeam(tx, task)
  const members = await activeTeammates(tx, team.id)
  if (members.some((m) => m.personId === input.personId)) throw conflict('already_member')
  if (members.length >= WORKSPACE_TEAM_MAX) throw conflict('team_full')
  // A previous owner whose days ran out still holds the open row: it ends here, so they can be added again.
  await closeExpired(tx, team.id, input.personId)
  const note = input.note?.trim() || null
  const [row] = await tx.insert(taskTeammates).values({ teamId: team.id, personId: input.personId, addedBy: me.id, note }).returning({ id: taskTeammates.id })
  const workspaceIds = await slotWorkspaceIds(tx, task)
  await recordEvent(ctx, { type: 'task.teammate_added', projectId: task.projectId, workItemId: task.workItemId, taskId: task.id, payload: { personId: input.personId, workspaceIds } })
  const title = await itemTitle(tx, task.workItemId)
  const [by] = await tx.select({ name: people.displayName }).from(people).where(eq(people.id, me.id))
  await notify(ctx, {
    personId: input.personId,
    kind: 'workspace_team',
    title: `${by?.name ?? 'ทีม'} ชวนคุณมาช่วยทำงาน: ${title}`.slice(0, 300),
    // Only the owner's note: never the work's content (the outside channels are outside Yoda).
    body: note ?? '',
    link: taskLink(task.id),
    dedupeKey: `task-team:${row!.id}`,
  })
}

/** Keeps a previous owner with no end (`keep`), or changes the part given to a teammate (`note`). */
export async function changeTaskTeammate(ctx: WorkCtx, me: Me, taskId: string, personId: string, input: TaskTeammatePatch): Promise<void> {
  const { tx } = ctx
  const task = await lockTaskRow(tx, taskId)
  if (!(await staffSeesProject(tx, me, task.projectId))) throw notFound()
  if (!(await canManageTaskTeam(tx, me, task))) throw forbidden()
  const m = (await slotTeammates(tx, task)).find((x) => x.personId === personId)
  if (!m) throw notFound()
  const workspaceIds = await slotWorkspaceIds(tx, task)
  if ('action' in input) {
    if (!m.keptUntil) return
    await tx.update(taskTeammates).set({ keptUntil: null, updatedAt: sql`now()` }).where(eq(taskTeammates.id, m.id))
    await recordEvent(ctx, { type: 'task.teammate_kept', projectId: task.projectId, workItemId: task.workItemId, taskId: task.id, payload: { personId, workspaceIds } })
    return
  }
  const note = input.note.trim() || null
  if (note === m.note) return
  await tx.update(taskTeammates).set({ note, updatedAt: sql`now()` }).where(eq(taskTeammates.id, m.id))
  await recordEvent(ctx, { type: 'task.teammate_noted', projectId: task.projectId, workItemId: task.workItemId, taskId: task.id, payload: { personId, workspaceIds } })
  if (note && personId !== me.id) {
    await notify(ctx, {
      personId,
      kind: 'workspace_team',
      title: `ส่วนที่คุณรับผิดชอบเปลี่ยน: ${await itemTitle(tx, task.workItemId)}`.slice(0, 300),
      body: note,
      link: taskLink(task.id),
      dedupeKey: `task-team-note:${m.id}:${Date.now()}`,
      inAppOnly: true,
    })
  }
}

type GoneHook = (deps: Pick<WorkDeps, 'bus'>, workspaceIds: string[], personId: string) => void
const goneHooks: GoneHook[] = []
/** After a teammate is removed or leaves (committed): the workspace drops their presence and stops their AI turn. */
export function onTeammateGone(fn: GoneHook): void {
  goneHooks.push(fn)
}
export function teammateGone(deps: Pick<WorkDeps, 'bus'>, workspaceIds: string[], personId: string): void {
  for (const fn of goneHooks) fn(deps, workspaceIds, personId)
}

/**
 * Removes a teammate (the owner, a PM or an admin), or a teammate leaves. Access ends at once: their screen locks in
 * the task's workspaces go (the caller then runs `teammateGone`: presence, a running AI turn, D15); their versions,
 * messages and comments stay under their name. Returns the task's workspace ids.
 */
export async function removeTaskTeammate(ctx: WorkCtx, me: Me, taskId: string, personId: string): Promise<string[]> {
  const { tx } = ctx
  const self = personId === me.id
  const task = await lockTaskRow(tx, taskId)
  if (!(await staffSeesProject(tx, me, task.projectId))) throw notFound()
  if (!self && !(await canRemoveFromTaskTeam(tx, me, task))) throw forbidden()
  const m = (await slotTeammates(tx, task)).find((x) => x.personId === personId)
  if (!m) throw notFound()
  await tx
    .update(taskTeammates)
    .set({ removedAt: sql`now()`, removedBy: me.id, removedReason: self ? 'left' : 'removed', updatedAt: sql`now()` })
    .where(eq(taskTeammates.id, m.id))
  const workspaceIds = await slotWorkspaceIds(tx, task)
  if (workspaceIds.length) await tx.delete(workspaceScreenLocks).where(and(inArray(workspaceScreenLocks.workspaceId, workspaceIds), eq(workspaceScreenLocks.personId, personId)))
  await recordEvent(ctx, { type: self ? 'task.teammate_left' : 'task.teammate_removed', projectId: task.projectId, workItemId: task.workItemId, taskId: task.id, payload: { personId, workspaceIds } })
  if (!self) {
    await notify(ctx, {
      personId,
      kind: 'workspace_team',
      title: `คุณไม่ได้อยู่ในทีมของงานนี้แล้ว: ${await itemTitle(tx, task.workItemId)}`.slice(0, 300),
      body: '',
      link: null,
      dedupeKey: `task-team-removed:${m.id}`,
      inAppOnly: true,
    })
  }
  return workspaceIds
}

/** `POST /tasks/:id/team/seen`: a teammate opened the task or its workspace ("what changed since I last looked"). */
export async function markTeamSeen(db: Db, me: Me, taskId: string): Promise<void> {
  if (!me.isStaff) return
  const task = await taskRow(db, taskId)
  const team = await teamOf(db, task)
  if (!team) return
  await db
    .update(taskTeammates)
    .set({ seenAt: sql`now()` })
    .where(and(eq(taskTeammates.teamId, team.id), eq(taskTeammates.personId, me.id), isNull(taskTeammates.removedAt)))
}

// ---------------------------------------------------------------------------------------------------------------
// The owner changes (D12), a send-back, a workspace moving

/**
 * After the slot's live task gets a new assignee (any path: assign, take over, confirm, the coordinator) or a workspace
 * binds to it: the previous owner stays as a teammate for 7 days unless the new owner keeps them, the new owner stops
 * being a teammate (they own it now), and the teammates hear about it in Yoda.
 */
async function syncOwner(ctx: WorkCtx, task: TaskRow, team: TeamRow): Promise<void> {
  const { tx } = ctx
  if (task.supersededAt || !ACTIVE_STATES.includes(task.state) || task.executor !== 'human') return
  const next = task.assigneeId
  if (!next || next === team.ownerId) return
  const prev = team.ownerId
  await tx.update(taskTeams).set({ ownerId: next, updatedAt: sql`now()` }).where(eq(taskTeams.id, team.id))
  const members = await activeTeammates(tx, team.id)
  const mine = members.find((m) => m.personId === next)
  // The new owner's rows end, an expired one too (security review of #193, B1: no open row may linger under them).
  await tx
    .update(taskTeammates)
    .set({ removedAt: sql`now()`, removedReason: 'owner', updatedAt: sql`now()` })
    .where(and(eq(taskTeammates.teamId, team.id), eq(taskTeammates.personId, next), isNull(taskTeammates.removedAt)))
  let kept = false
  if (prev && !members.some((m) => m.personId === prev) && members.length - (mine ? 1 : 0) < WORKSPACE_TEAM_MAX && !(await projectArchived(tx, task.projectId)) && (await staffMember(tx, task.projectId, prev))) {
    await closeExpired(tx, team.id, prev)
    const [row] = await tx
      .insert(taskTeammates)
      .values({ teamId: team.id, personId: prev, keptUntil: new Date(Date.now() + WORKSPACE_KEPT_MS) })
      .onConflictDoNothing()
      .returning({ id: taskTeammates.id })
    kept = !!row
  }
  const workspaceIds = await slotWorkspaceIds(tx, task)
  await recordEvent(ctx, { type: 'task.team_owner_changed', projectId: task.projectId, workItemId: task.workItemId, taskId: task.id, payload: { from: prev, to: next, kept, workspaceIds } })
  if (!prev) return
  const who = await namesOf(tx, [next])
  const title = await itemTitle(tx, task.workItemId)
  // Security review of #212, L2: only teammates who still see the project hear about it (as a send-back's notice).
  for (const personId of await staffWhoSee(ctx, members.map((m) => m.personId).filter((id) => id !== next), task.projectId)) {
    await notify(ctx, {
      personId,
      kind: 'workspace_team',
      title: `งานที่คุณช่วยอยู่มีเจ้าของใหม่: ${who.get(next) ?? ''}`.slice(0, 300),
      body: title,
      link: taskLink(task.id),
      dedupeKey: `task-team-owner:${team.id}:${task.id}:${next}`,
      inAppOnly: true,
    })
  }
}

/** The live attempt of the slot holding `taskId` gets its owner synced, when the slot has a team. */
async function syncTaskOwner(ctx: WorkCtx, taskId: string, opts: { create?: boolean } = {}): Promise<void> {
  const [task] = await ctx.tx.select().from(tasks).where(eq(tasks.id, taskId))
  if (!task) return
  const team = opts.create ? await ensureTeam(ctx.tx, task) : await teamOf(ctx.tx, task)
  if (team) await syncOwner(ctx, task, team)
}

/**
 * A workspace moved to a task of another slot within the same step (a design held by a review or an approval moving
 * to the step's person's design task, §14): the teammates of the slot it came from join the new one, so the list
 * carries on.
 *
 * Security review of #212, M1: only onto a person's working task of the same step (`type` human) that takes a team
 * now (`teamBlocked`): never across steps (a closed step's workspace re-enabled from a later step's task), never onto a
 * review, an approval, the requester's task or an AI's. Each person carried must still be staff and a member of the
 * project; a kept previous owner is not carried (their days belong to the old slot). Each one is recorded as added
 * (`carriedFrom`), and the new owner hears about it in Yoda.
 */
async function carryTeam(ctx: WorkCtx, fromTaskId: string, to: TaskRow): Promise<void> {
  const { tx } = ctx
  const [from] = await tx.select().from(tasks).where(eq(tasks.id, fromTaskId))
  if (!from || from.workItemId !== to.workItemId || from.stepKey !== to.stepKey || from.templateTaskKey === to.templateTaskKey) return
  if (to.type !== 'human' || (await teamBlocked(tx, to))) return
  const old = (await slotTeammates(tx, from)).filter((m) => !m.keptUntil)
  if (!old.length) return
  const team = await ensureTeam(tx, to)
  const have = await activeTeammates(tx, team.id)
  let room = WORKSPACE_TEAM_MAX - have.length
  const carried: string[] = []
  for (const m of old) {
    if (room <= 0) break
    if (m.personId === to.assigneeId || have.some((h) => h.personId === m.personId)) continue
    if (!(await staffMember(tx, to.projectId, m.personId))) continue
    const [row] = await tx
      .insert(taskTeammates)
      .values({ teamId: team.id, personId: m.personId, addedBy: m.addedBy, note: m.note })
      .onConflictDoNothing()
      .returning({ id: taskTeammates.id })
    if (!row) continue
    room--
    carried.push(m.personId)
  }
  if (!carried.length) return
  const workspaceIds = await slotWorkspaceIds(tx, to)
  for (const personId of carried) {
    await recordEvent(ctx, { type: 'task.teammate_added', projectId: to.projectId, workItemId: to.workItemId, taskId: to.id, payload: { personId, workspaceIds, carriedFrom: from.id } })
  }
  if (to.executor === 'human' && to.assigneeId) {
    const who = await namesOf(tx, carried)
    await notify(ctx, {
      personId: to.assigneeId,
      kind: 'workspace_team',
      title: `ทีมของพื้นที่ทำงานย้ายมาที่งานของคุณ: ${await itemTitle(tx, to.workItemId)}`.slice(0, 300),
      body: carried.map((id) => who.get(id) ?? '').filter(Boolean).join(', ').slice(0, 300),
      link: taskLink(to.id),
      dedupeKey: `task-team-carried:${team.id}:${from.id}:${to.id}`,
      inAppOnly: true,
    })
  }
}

/** A send-back made a new attempt of a slot with a team: its teammates hear the work came back (in Yoda only). */
async function noticeSentBack(ctx: WorkCtx, taskId: string): Promise<void> {
  const { tx } = ctx
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId))
  if (!task || task.attempt <= 1) return
  const team = await teamOf(tx, task)
  const members = await activeTeammates(tx, team?.id)
  if (!members.length) return
  const title = await itemTitle(tx, task.workItemId)
  for (const personId of await staffWhoSee(ctx, members.map((m) => m.personId), task.projectId)) {
    await notify(ctx, {
      personId,
      kind: 'workspace_team',
      title: `งานที่คุณช่วยอยู่กลับมาให้ทำอีกครั้ง: ${title}`.slice(0, 300),
      body: '',
      link: taskLink(task.id),
      dedupeKey: `task-team-again:${task.id}:${personId}`,
      inAppOnly: true,
    })
  }
}

onRecordedEvent(['task.created', 'task.assigned', 'task.unassigned', 'task.outside_cleared', 'workspace.opened', 'workspace.task_changed', 'workspace.enabled'], async (ctx, e) => {
  if (e.type === 'task.created') {
    if (e.taskId) await noticeSentBack(ctx, e.taskId)
    return
  }
  // Security review of #193, M2: a task taken from its assignee (a role or membership removed, the item moved, handed
  // to the AI) leaves its team with no owner, so the next assignee does not bring the removed person back as a kept
  // teammate. The owner is kept as a teammate only when an assignment replaces them.
  if (e.taskId && (e.type === 'task.unassigned' || (e.type === 'task.outside_cleared' && e.payload?.toAi === true))) {
    const [t] = await ctx.tx.select({ workItemId: tasks.workItemId, templateTaskKey: tasks.templateTaskKey }).from(tasks).where(eq(tasks.id, e.taskId))
    if (t) await ctx.tx.update(taskTeams).set({ ownerId: null, updatedAt: sql`now()` }).where(and(eq(taskTeams.workItemId, t.workItemId), eq(taskTeams.templateTaskKey, t.templateTaskKey)))
    return
  }
  if (e.type === 'task.assigned' && e.taskId) {
    await syncTaskOwner(ctx, e.taskId)
    return
  }
  if (e.type === 'workspace.opened' || e.type === 'workspace.task_changed' || e.type === 'workspace.enabled') {
    const wsId = typeof e.payload?.workspaceId === 'string' ? e.payload.workspaceId : null
    if (!wsId) return
    const [ws] = await ctx.tx.select({ taskId: workspaces.taskId }).from(workspaces).where(eq(workspaces.id, wsId))
    if (!ws?.taskId) return
    if (e.type === 'workspace.task_changed' && typeof e.payload?.from === 'string') {
      const [to] = await ctx.tx.select().from(tasks).where(eq(tasks.id, ws.taskId))
      if (to) await carryTeam(ctx, e.payload.from, to)
    }
    await syncTaskOwner(ctx, ws.taskId, { create: true })
  }
})

// ---------------------------------------------------------------------------------------------------------------
// The to-do list: "ทำร่วมกับคนอื่น"

/** At most this many tasks under "ทำร่วมกับคนอื่น" (security review of #212, L4: the news is one query for all of them). */
export const TEAMMATE_TODO_MAX = 50

/**
 * The live tasks `me` is a teammate on (the newest live attempt of each slot, open or in progress, done by a person
 * and not the requester's own, in a project they still see as a member), with the owner, the part given to them and
 * what changed since they last looked. `news: false` (the rail's badge) skips what changed.
 *
 * Security review of #212, L4: what changed is about the slot only (the events of its attempts and the versions of
 * its workspaces, not the whole work item), counted for every slot in one grouped query each.
 */
export async function teammateTodo(db: Conn, me: Me, opts: { news?: boolean } = {}): Promise<{ taskIds: string[]; info: Map<string, TodoTeamInfo> }> {
  if (!me.isStaff) return { taskIds: [], info: new Map() }
  const rows = await db
    .select({ m: taskTeammates, team: taskTeams, task: tasks })
    .from(taskTeammates)
    .innerJoin(taskTeams, eq(taskTeams.id, taskTeammates.teamId))
    .innerJoin(
      tasks,
      and(
        eq(tasks.workItemId, taskTeams.workItemId),
        eq(tasks.templateTaskKey, taskTeams.templateTaskKey),
        isNull(tasks.supersededAt),
        inArray(tasks.state, ['open', 'in_progress']),
      ),
    )
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(projectMembers, and(eq(projectMembers.projectId, tasks.projectId), eq(projectMembers.personId, me.id)))
    .where(
      and(
        eq(taskTeammates.personId, me.id),
        isNull(taskTeammates.removedAt),
        stillKept,
        ne(projects.status, 'archived'),
        // Security review of #212, M2: a team left on a task an AI does or on the requester's own is dormant.
        ne(tasks.executor, 'ai'),
        ne(tasks.role, 'REQUESTER'),
        // Never a task they own (an owner sees it under "my tasks").
        or(isNull(tasks.assigneeId), ne(tasks.assigneeId, me.id)),
      ),
    )
    .orderBy(desc(tasks.attempt))
  const bySlot = new Map<string, (typeof rows)[number]>()
  for (const r of rows) if (!bySlot.has(r.team.id)) bySlot.set(r.team.id, r)
  const list = [...bySlot.values()].sort((a, b) => b.task.updatedAt.getTime() - a.task.updatedAt.getTime()).slice(0, TEAMMATE_TODO_MAX)
  if (!list.length) return { taskIds: [], info: new Map() }
  const taskIds = list.map((r) => r.task.id)
  if (opts.news === false) return { taskIds, info: new Map() }
  type News = { team_id: string; n: number; last_at: string | null; actors: string[] }
  const slots = sql.join(
    list.map((r) => sql`(${r.team.id}::uuid, ${(r.m.seenAt ?? r.m.createdAt).toISOString()}::timestamptz)`),
    sql`, `,
  )
  const evs = (await db.execute(sql`
    select v.team_id, count(e.id)::int as n, max(e.created_at) as last_at,
      coalesce(array_agg(distinct e.actor_id) filter (where e.actor_id is not null), '{}') as actors
    from (values ${slots}) as v(team_id, since)
    join ${taskTeams} tt on tt.id = v.team_id
    join ${tasks} t on t.work_item_id = tt.work_item_id and t.template_task_key = tt.template_task_key
    join ${events} e on e.task_id = t.id and e.created_at > v.since and (e.actor_id is null or e.actor_id <> ${me.id})
      and e.type not like 'task.team%'
    group by v.team_id`)) as unknown as News[]
  const vs = (await db.execute(sql`
    select v.team_id, count(wv.id)::int as n, max(wv.created_at) as last_at,
      coalesce(array_agg(distinct wv.author_id) filter (where wv.author_id is not null), '{}') as actors
    from (values ${slots}) as v(team_id, since)
    join ${taskTeams} tt on tt.id = v.team_id
    join ${tasks} t on t.work_item_id = tt.work_item_id and t.template_task_key = tt.template_task_key
    join ${workspaces} w on w.task_id = t.id
    join ${workspaceVersions} wv on wv.workspace_id = w.id and wv.created_at > v.since and (wv.author_id is null or wv.author_id <> ${me.id})
    group by v.team_id`)) as unknown as News[]
  const evBy = new Map(evs.map((x) => [x.team_id, x]))
  const vBy = new Map(vs.map((x) => [x.team_id, x]))
  const actorsOf = (teamId: string) => [...new Set([...(evBy.get(teamId)?.actors ?? []), ...(vBy.get(teamId)?.actors ?? [])])].filter((x) => x !== me.id).slice(0, 5)
  const who = await namesOf(db, [...list.flatMap((r) => [r.task.assigneeId, r.m.addedBy]), ...list.flatMap((r) => actorsOf(r.team.id))])
  const info = new Map<string, TodoTeamInfo>()
  for (const r of list) {
    const e0 = evBy.get(r.team.id)
    const v0 = vBy.get(r.team.id)
    const actorIds = actorsOf(r.team.id)
    const last = [e0?.last_at, v0?.last_at].filter((x): x is string => !!x).map((x) => new Date(x).toISOString()).sort().at(-1) ?? null
    info.set(r.task.id, {
      ownerId: r.task.executor === 'human' ? r.task.assigneeId : null,
      ownerName: r.task.executor === 'human' && r.task.assigneeId ? (who.get(r.task.assigneeId) ?? null) : null,
      note: r.m.note,
      addedByName: r.m.addedBy ? (who.get(r.m.addedBy) ?? null) : null,
      keptUntil: r.m.keptUntil?.toISOString() ?? null,
      seenAt: r.m.seenAt?.toISOString() ?? null,
      news: { events: e0?.n ?? 0, versions: v0?.n ?? 0, names: actorIds.map((id) => who.get(id) ?? '').filter(Boolean), lastAt: last },
    })
  }
  return { taskIds, info }
}
