import {
  WORKSPACE_KEPT_MS,
  WORKSPACE_MENTIONS_MAX,
  WORKSPACE_PRESENCE_MS,
  WORKSPACE_SCREEN_LOCK_MS,
  WORKSPACE_TEAM_MAX,
  WorkspaceModel,
  type Me,
  type WorkspaceAccess,
  type WorkspaceCandidate,
  type WorkspacePresence,
  type WorkspacePresenceInput,
  type WorkspaceScreenLock,
  type WorkspaceTeamPart,
} from '@yoda/shared'
import { and, asc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { people, projectMembers, workItems, workspaceAlternatives, workspaceMembers, workspaceScreenLocks, workspaces, workspaceVersions } from '../db/schema.js'
import { notify, staffWhoSee } from '../notifications/service.js'
import { onRecordedEvent, recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { memberRoles } from '../work/engine.js'
import { canAgreeWorkspace, isTeammate, liveTask, lockWorkspace, projectArchived, requireEdit, requireOpenProject, turnBusy, visibleWorkspace, type WorkspaceRow } from './service.js'

/**
 * Teammates in a workspace (1.98.0, docs/design/workspace-teammates.md phase 1): co-editors added by the owner (the
 * live task's assignee), a PM of the project or an admin; who is here (presence, in memory); the soft lock on a screen
 * in the hand editor; the running AI turn (who asked, stopping it); the previous owner kept after a reassignment.
 *
 * Core runs as one process (the live bus and the stream's viewers are in memory too): presence and the turn registry
 * live here. If core ever runs as several processes they move to Postgres LISTEN/NOTIFY with the bus.
 */

type Conn = Db | Tx

const unprocessable = (reason: string) => new HttpError(422, { error: 'bad_request', reason })
const conflict = (reason: string, extra: { holder?: string } = {}) => new HttpError(409, { error: 'invalid_state', reason, ...extra })

// ---------------------------------------------------------------------------------------------------------------
// Who is on the team

/** Active member rows (not removed; a previous owner only within their days). */
async function activeMembers(db: Conn, workspaceId: string) {
  return db
    .select()
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), isNull(workspaceMembers.removedAt), or(isNull(workspaceMembers.keptUntil), gt(workspaceMembers.keptUntil, sql`now()`))))
    .orderBy(asc(workspaceMembers.createdAt))
}

/** Ends the open rows whose days ran out (one person's, or every workspace's with no person: the daily sweep). */
export async function closeExpired(db: Conn, workspaceId?: string, personId?: string): Promise<number> {
  const rows = await db
    .update(workspaceMembers)
    .set({ removedAt: sql`now()`, removedReason: 'expired', updatedAt: sql`now()` })
    .where(
      and(
        isNull(workspaceMembers.removedAt),
        sql`${workspaceMembers.keptUntil} is not null and ${workspaceMembers.keptUntil} <= now()`,
        workspaceId ? eq(workspaceMembers.workspaceId, workspaceId) : undefined,
        personId ? eq(workspaceMembers.personId, personId) : undefined,
      ),
    )
    .returning({ id: workspaceMembers.id })
  return rows.length
}

async function namesOf(db: Conn, ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const set = [...new Set(ids.filter((x): x is string => !!x))]
  if (!set.length) return new Map()
  const rows = await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, set))
  return new Map(rows.map((r) => [r.id, r.name]))
}

/** May `me` add and remove teammates: the owner (the live task's assignee), a PM of the project or an admin (D1). */
export async function canManageTeam(db: Conn, me: Me, ws: WorkspaceRow): Promise<boolean> {
  if (!me.isStaff) return false
  if (await projectArchived(db, ws.projectId)) return false
  const task = await liveTask(db, ws)
  if (!task) return false
  if (me.isAdmin) return true
  if (task.assigneeId === me.id) return true
  return (await memberRoles(db, ws.projectId, me.id))?.includes('PM') ?? false
}

export async function workspaceAccess(db: Conn, me: Me, ws: WorkspaceRow): Promise<WorkspaceAccess> {
  if (await canAgreeWorkspace(db, me, ws)) {
    const task = await liveTask(db, ws)
    return task?.assigneeId === me.id ? 'owner' : 'editor'
  }
  return (await isTeammate(db, me, ws)) ? 'teammate' : 'viewer'
}

/** What `GET /workspaces/:id` adds (`WorkspaceTeamPart`). */
export async function teamPart(db: Db, me: Me, ws: WorkspaceRow): Promise<WorkspaceTeamPart> {
  const task = await liveTask(db, ws)
  const members = await activeMembers(db, ws.id)
  const canAgree = await canAgreeWorkspace(db, me, ws)
  const access: WorkspaceAccess = canAgree ? (task?.assigneeId === me.id ? 'owner' : 'editor') : (await isTeammate(db, me, ws)) ? 'teammate' : 'viewer'
  const canManage = await canManageTeam(db, me, ws)
  const onTeam = new Set([...members.map((m) => m.personId), ...(task?.assigneeId ? [task.assigneeId] : [])])
  const roleRows = await db
    .select({ personId: projectMembers.personId, name: people.displayName })
    .from(projectMembers)
    .innerJoin(people, eq(people.id, projectMembers.personId))
    .where(and(eq(projectMembers.projectId, ws.projectId), sql`${projectMembers.roles} && array['BA','PM','SA']::text[]`, sql`coalesce(${people.staffOverride}, ${people.lastSeenStaff}) or ${people.isAdmin}`))
    .orderBy(asc(people.displayName))
    .limit(40)
  const byRole = roleRows.filter((r) => !onTeam.has(r.personId)).slice(0, 20)
  const versions = await db
    .select({ n: workspaceVersions.n, authorKind: workspaceVersions.authorKind, authorId: workspaceVersions.authorId })
    .from(workspaceVersions)
    .where(and(eq(workspaceVersions.workspaceId, ws.id), isNull(workspaceVersions.alternativeId), gt(workspaceVersions.n, ws.agreedN ?? 0)))
  const busy = turnBusy(ws)
  const who = await namesOf(db, [task?.assigneeId, ...members.flatMap((m) => [m.personId, m.addedBy]), ...versions.map((v) => v.authorId), busy ? ws.turnPersonId : null])
  const editors = [...new Set(versions.filter((v) => v.authorKind !== 'system' && v.authorId).map((v) => v.authorId!))].map((id) => who.get(id) ?? '').filter(Boolean)
  return {
    access,
    canAgree,
    team: {
      owner: task?.assigneeId ? { personId: task.assigneeId, name: who.get(task.assigneeId) ?? '' } : null,
      members: members.map((m) => ({
        personId: m.personId,
        name: who.get(m.personId) ?? '',
        role: 'editor' as const,
        note: m.note,
        addedByName: m.addedBy ? (who.get(m.addedBy) ?? null) : null,
        addedAt: m.createdAt.toISOString(),
        keptUntil: m.keptUntil?.toISOString() ?? null,
      })),
      byRole,
      canManage,
      max: WORKSPACE_TEAM_MAX,
    },
    present: presentIn(ws.id),
    screenLocks: await screenLocksOf(db, me, ws.id),
    editedSinceAgreed: { names: editors, ai: versions.some((v) => v.authorKind === 'ai') },
    turn: busy
      ? {
          personId: ws.turnPersonId,
          name: ws.turnPersonId ? (who.get(ws.turnPersonId) ?? null) : null,
          canStop: (!!ws.turnPersonId && ws.turnPersonId === me.id) || canManage,
        }
      : null,
  }
}

/** `GET /workspaces/:id/team/candidates`: staff members of the project not on the team yet (the managers only). */
export async function teamCandidates(db: Db, me: Me, id: string): Promise<WorkspaceCandidate[]> {
  const ws = await visibleWorkspace(db, me, id)
  if (!(await canManageTeam(db, me, ws))) throw forbidden()
  const task = await liveTask(db, ws)
  const taken = new Set([...(await activeMembers(db, ws.id)).map((m) => m.personId), ...(task?.assigneeId ? [task.assigneeId] : [])])
  const rows = await db
    .select({ personId: projectMembers.personId, name: people.displayName, roles: projectMembers.roles })
    .from(projectMembers)
    .innerJoin(people, eq(people.id, projectMembers.personId))
    .where(and(eq(projectMembers.projectId, ws.projectId), sql`(coalesce(${people.staffOverride}, ${people.lastSeenStaff}) or ${people.isAdmin})`))
    .orderBy(asc(people.displayName))
    .limit(300)
  return rows.filter((r) => !taken.has(r.personId)).map((r) => ({ personId: r.personId, name: r.name, roles: r.roles }))
}

// ---------------------------------------------------------------------------------------------------------------
// Adding, keeping and removing

async function itemTitle(db: Conn, workItemId: string): Promise<string> {
  const [row] = await db.select({ title: workItems.title }).from(workItems).where(eq(workItems.id, workItemId))
  return row?.title ?? ''
}

/** Is `personId` staff and a member of the project (an admin is not enough: a teammate is a project member, D2). */
async function staffMember(db: Conn, projectId: string, personId: string): Promise<boolean> {
  if (!(await memberRoles(db, projectId, personId))) return false
  return (await staffWhoSee({ tx: db as Db }, [personId], projectId)).length === 1
}

/**
 * `POST /workspaces/:id/members`: adds a project member as a co-editor (the owner, a PM or an admin). At most 8 at once;
 * not the owner, not someone already on the team. The person hears about it in Yoda and on their outside channels.
 */
export async function addMember(deps: WorkDeps, me: Me, id: string, input: { personId: string; note?: string }): Promise<void> {
  await visibleWorkspace(deps.db, me, id)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const { tx } = ctx
    const ws = await lockWorkspace(tx, id)
    await requireOpenProject(tx, ws.projectId)
    if (!(await canManageTeam(tx, me, ws))) throw forbidden()
    if (!(await staffMember(tx, ws.projectId, input.personId))) throw unprocessable('not_project_member')
    const task = await liveTask(tx, ws)
    if (task?.assigneeId === input.personId) throw conflict('already_owner')
    const members = await activeMembers(tx, ws.id)
    if (members.some((m) => m.personId === input.personId)) throw conflict('already_member')
    if (members.length >= WORKSPACE_TEAM_MAX) throw conflict('team_full')
    // A previous owner whose days ran out still holds the active row: it ends here, so they can be added again.
    await closeExpired(tx, ws.id, input.personId)
    const note = input.note?.trim() || null
    const [row] = await tx.insert(workspaceMembers).values({ workspaceId: ws.id, personId: input.personId, addedBy: me.id, note }).returning({ id: workspaceMembers.id })
    await recordEvent(ctx, { type: 'workspace.member_added', projectId: ws.projectId, workItemId: ws.workItemId, taskId: ws.taskId, payload: { workspaceId: ws.id, personId: input.personId } })
    const title = await itemTitle(tx, ws.workItemId)
    const [by] = await tx.select({ name: people.displayName }).from(people).where(eq(people.id, me.id))
    await notify(ctx, {
      personId: input.personId,
      kind: 'workspace_team',
      title: `${by?.name ?? 'ทีม'} ชวนคุณมาช่วยทำงาน: ${title}`.slice(0, 300),
      // Only the owner's note and the title: never the model (the outside channels are outside Yoda).
      body: note ?? (ws.kind === 'design' ? 'พื้นที่ออกแบบระบบ' : 'พื้นที่วิเคราะห์ความต้องการ'),
      link: `/workspaces/${ws.id}`,
      dedupeKey: `workspace-team:${row!.id}`,
    })
  })
}

/** `POST /workspaces/:id/members/:personId` `{ action: 'keep' }`: the owner keeps a previous owner with no end. */
export async function keepMember(deps: WorkDeps, me: Me, id: string, personId: string): Promise<void> {
  await visibleWorkspace(deps.db, me, id)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const ws = await lockWorkspace(ctx.tx, id)
    await requireOpenProject(ctx.tx, ws.projectId)
    if (!(await canManageTeam(ctx.tx, me, ws))) throw forbidden()
    const m = (await activeMembers(ctx.tx, ws.id)).find((x) => x.personId === personId)
    if (!m) throw notFound()
    if (!m.keptUntil) return
    await ctx.tx.update(workspaceMembers).set({ keptUntil: null, updatedAt: sql`now()` }).where(eq(workspaceMembers.id, m.id))
    await recordEvent(ctx, { type: 'workspace.member_kept', projectId: ws.projectId, workItemId: ws.workItemId, taskId: ws.taskId, payload: { workspaceId: ws.id, personId } })
  })
}

/**
 * `DELETE /workspaces/:id/members/:personId`: the owner, a PM or an admin removes a teammate; a teammate may leave. Access
 * ends at once: their running AI turn is stopped (D15), their screen locks and presence go; their versions, messages
 * and pins stay under their name.
 */
export async function removeMember(deps: WorkDeps, me: Me, id: string, personId: string): Promise<void> {
  await visibleWorkspace(deps.db, me, id)
  const self = personId === me.id
  const ws = await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const { tx } = ctx
    const ws = await lockWorkspace(tx, id)
    if (!self && !(await canManageTeam(tx, me, ws))) throw forbidden()
    const m = (await activeMembers(tx, ws.id)).find((x) => x.personId === personId)
    if (!m) throw notFound()
    await tx
      .update(workspaceMembers)
      .set({ removedAt: sql`now()`, removedBy: me.id, removedReason: self ? 'left' : 'removed', updatedAt: sql`now()` })
      .where(eq(workspaceMembers.id, m.id))
    await tx.delete(workspaceScreenLocks).where(and(eq(workspaceScreenLocks.workspaceId, ws.id), eq(workspaceScreenLocks.personId, personId)))
    await recordEvent(ctx, { type: self ? 'workspace.member_left' : 'workspace.member_removed', projectId: ws.projectId, workItemId: ws.workItemId, taskId: ws.taskId, payload: { workspaceId: ws.id, personId } })
    if (!self) {
      await notify(ctx, {
        personId,
        kind: 'workspace_team',
        title: `คุณไม่ได้อยู่ในทีมของงานนี้แล้ว: ${await itemTitle(tx, ws.workItemId)}`.slice(0, 300),
        body: '',
        link: null,
        dedupeKey: `workspace-team-removed:${m.id}`,
        inAppOnly: true,
      })
    }
    return ws
  })
  dropPresence(deps, ws, personId)
  // D15: their turn would change a model they can no longer change (the turn checks the right again before keeping
  // anything, so a turn in another process keeps nothing either).
  stopTurns(ws.id, personId)
}

// ---------------------------------------------------------------------------------------------------------------
// The owner changes (D12)

/**
 * After a task of a workspace gets a new assignee (any path: assign, take over, confirm, the coordinator), or the
 * workspace moves to another task: the previous owner stays as a teammate for 7 days unless the new owner keeps them,
 * the new owner stops being a teammate (they own it now), and the teammates hear about it in Yoda.
 */
async function syncOwner(ctx: WorkCtx, ws: WorkspaceRow): Promise<void> {
  const { tx } = ctx
  const task = await liveTask(tx, ws)
  const next = task?.assigneeId ?? null
  if (!next || next === ws.ownerId) return
  const prev = ws.ownerId
  await tx.update(workspaces).set({ ownerId: next }).where(eq(workspaces.id, ws.id))
  const members = await activeMembers(tx, ws.id)
  const mine = members.find((m) => m.personId === next)
  // The new owner's rows end, an expired one too (security review of #193, B1: no open row may linger under them).
  await tx
    .update(workspaceMembers)
    .set({ removedAt: sql`now()`, removedReason: 'owner', updatedAt: sql`now()` })
    .where(and(eq(workspaceMembers.workspaceId, ws.id), eq(workspaceMembers.personId, next), isNull(workspaceMembers.removedAt)))
  let kept = false
  if (prev && !members.some((m) => m.personId === prev) && members.length - (mine ? 1 : 0) < WORKSPACE_TEAM_MAX && !(await projectArchived(tx, ws.projectId)) && (await staffMember(tx, ws.projectId, prev))) {
    // B1: a previous owner whose days ran out still holds an open row; it ends before the new one (one open row each).
    await closeExpired(tx, ws.id, prev)
    const [row] = await tx
      .insert(workspaceMembers)
      .values({ workspaceId: ws.id, personId: prev, keptUntil: new Date(Date.now() + WORKSPACE_KEPT_MS) })
      .onConflictDoNothing()
      .returning({ id: workspaceMembers.id })
    kept = !!row
  }
  await recordEvent(ctx, { type: 'workspace.owner_changed', projectId: ws.projectId, workItemId: ws.workItemId, taskId: task!.id, payload: { workspaceId: ws.id, from: prev, to: next, kept } })
  const who = await namesOf(tx, [next])
  const title = await itemTitle(tx, ws.workItemId)
  for (const m of members) {
    if (m.personId === next) continue
    await notify(ctx, {
      personId: m.personId,
      kind: 'workspace_team',
      title: `งานที่คุณช่วยอยู่มีเจ้าของใหม่: ${who.get(next) ?? ''}`.slice(0, 300),
      body: title,
      link: `/workspaces/${ws.id}`,
      dedupeKey: `workspace-owner:${ws.id}:${task!.id}:${next}`,
      inAppOnly: true,
    })
  }
}

onRecordedEvent(['task.assigned', 'task.unassigned', 'task.outside_cleared', 'workspace.opened', 'workspace.task_changed', 'workspace.enabled'], async (ctx, e) => {
  // Security review of #193, M2: a task taken from its assignee (a role or membership removed, the item moved, handed
  // to the AI) leaves its workspaces with no owner, so the next assignee does not bring the removed person back as a
  // kept teammate. The owner is kept as a teammate only when an assignment replaces them.
  if (e.taskId && (e.type === 'task.unassigned' || (e.type === 'task.outside_cleared' && e.payload?.toAi === true))) {
    await ctx.tx.update(workspaces).set({ ownerId: null }).where(eq(workspaces.taskId, e.taskId))
    return
  }
  if (e.type === 'task.assigned' && e.taskId) {
    const rows = await ctx.tx.select().from(workspaces).where(eq(workspaces.taskId, e.taskId)).for('update')
    for (const ws of rows) await syncOwner(ctx, ws)
    return
  }
  if (e.type === 'workspace.opened' || e.type === 'workspace.task_changed' || e.type === 'workspace.enabled') {
    const wsId = typeof e.payload?.workspaceId === 'string' ? e.payload.workspaceId : null
    if (!wsId) return
    const [ws] = await ctx.tx.select().from(workspaces).where(eq(workspaces.id, wsId)).for('update')
    if (ws) await syncOwner(ctx, ws)
  }
})

// ---------------------------------------------------------------------------------------------------------------
// Presence (in memory)

type Here = { name: string; tab: WorkspacePresence['tab']; elementId: string | null; editing: boolean; at: number }
const presence = new Map<string, Map<string, Here>>()

export function presentIn(workspaceId: string, now = Date.now()): WorkspacePresence[] {
  const m = presence.get(workspaceId)
  if (!m) return []
  for (const [k, v] of m) if (now - v.at > WORKSPACE_PRESENCE_MS) m.delete(k)
  if (!m.size) presence.delete(workspaceId)
  return [...m.entries()].map(([personId, v]) => ({ personId, name: v.name, tab: v.tab, elementId: v.elementId, editing: v.editing, at: new Date(v.at).toISOString() }))
}

let swept = 0
/** At most once a minute, drops the people gone from every workspace (one nobody opens again keeps nothing; L4). */
export function sweepPresence(now = Date.now()): void {
  if (now - swept < 60_000) return
  swept = now
  for (const id of [...presence.keys()]) presentIn(id, now)
}

function publishPresence(deps: Pick<WorkDeps, 'bus'>, ws: WorkspaceRow): void {
  // To the project's staff (who may see the workspace): ids, names, tabs and element ids, never model text.
  deps.bus.publish({ type: 'workspace.presence', projectId: ws.projectId, workItemId: null, taskId: null, conversationId: null, personId: null, payload: { workspaceId: ws.id, present: presentIn(ws.id) } })
}

/** `POST /workspaces/:id/presence`: the page's heartbeat. Anyone who may see the workspace is shown as here. */
export async function heartbeat(deps: Pick<WorkDeps, 'db' | 'bus'>, me: Me, id: string, input: WorkspacePresenceInput): Promise<WorkspacePresence[]> {
  const ws = await visibleWorkspace(deps.db, me, id)
  sweepPresence()
  let m = presence.get(ws.id)
  if (!m) presence.set(ws.id, (m = new Map()))
  const before = m.get(me.id)
  const fresh = !!before && Date.now() - before.at <= WORKSPACE_PRESENCE_MS
  const name = before?.name ?? (await namesOf(deps.db, [me.id])).get(me.id) ?? ''
  m.set(me.id, { name, tab: input.tab, elementId: input.elementId, editing: input.editing, at: Date.now() })
  // Only a change is sent (someone new, or a tab, element or editing change); a plain heartbeat keeps them here.
  if (!fresh || before.tab !== input.tab || before.elementId !== input.elementId || before.editing !== input.editing) publishPresence(deps, ws)
  return presentIn(ws.id)
}

/** The page closed (best effort; presence also fades after 30 seconds). */
export async function leavePresence(deps: Pick<WorkDeps, 'db' | 'bus'>, me: Me, id: string): Promise<void> {
  const ws = await visibleWorkspace(deps.db, me, id)
  dropPresence(deps, ws, me.id)
}

function dropPresence(deps: Pick<WorkDeps, 'bus'>, ws: WorkspaceRow, personId: string): void {
  if (presence.get(ws.id)?.delete(personId)) publishPresence(deps, ws)
}

/** Tests only. */
export function resetPresence(): void {
  presence.clear()
}

// ---------------------------------------------------------------------------------------------------------------
// The soft lock on a screen in the hand editor (D10)

const lockFresh = () => sql`now() - ${WORKSPACE_SCREEN_LOCK_MS / 1000} * interval '1 second'`

async function screenLocksOf(db: Conn, me: Me, workspaceId: string): Promise<WorkspaceScreenLock[]> {
  const rows = await db
    .select({ screenKey: workspaceScreenLocks.screenKey, personId: workspaceScreenLocks.personId, name: people.displayName })
    .from(workspaceScreenLocks)
    .innerJoin(people, eq(people.id, workspaceScreenLocks.personId))
    .where(and(eq(workspaceScreenLocks.workspaceId, workspaceId), gt(workspaceScreenLocks.heartbeatAt, lockFresh())))
  return rows.map((r) => ({ ...r, mine: r.personId === me.id }))
}

/** Someone else's fresh lock on the screen (null: free, or mine). Under the workspace lock for a save. */
export async function screenHeldByOther(db: Conn, me: Me, workspaceId: string, screenKey: string): Promise<{ personId: string; name: string } | null> {
  const [row] = await db
    .select({ personId: workspaceScreenLocks.personId, name: people.displayName })
    .from(workspaceScreenLocks)
    .innerJoin(people, eq(people.id, workspaceScreenLocks.personId))
    .where(and(eq(workspaceScreenLocks.workspaceId, workspaceId), eq(workspaceScreenLocks.screenKey, screenKey), gt(workspaceScreenLocks.heartbeatAt, lockFresh())))
  return row && row.personId !== me.id ? row : null
}

function publishLocks(deps: Pick<WorkDeps, 'bus'>, ws: WorkspaceRow): void {
  deps.bus.publish({ type: 'workspace.screen_lock', projectId: ws.projectId, workItemId: null, taskId: null, conversationId: null, personId: null, payload: { workspaceId: ws.id } })
}

/**
 * `POST /workspaces/:id/screens/:key/lock`: takes the screen for the hand editor, or refreshes the caller's lock (the
 * editor's heartbeat). Held by someone else (heartbeat within two minutes): 409 `screen_locked` with their name, unless
 * `takeOver` by the owner, a PM or an admin (recorded; the holder's page is told).
 */
export async function lockScreen(deps: WorkDeps, me: Me, id: string, screenKey: string, takeOver: boolean): Promise<WorkspaceScreenLock[]> {
  await visibleWorkspace(deps.db, me, id)
  let changed = false
  const ws = await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const { tx } = ctx
    const ws = await lockWorkspace(tx, id)
    await requireEdit(tx, me, ws)
    // Only a screen the workspace has (security review of #193, L1): on the main line or an open alternative. A lock
    // is per screen, whichever line it is edited on: the screen's page is the same screen's on every line.
    if (!(await hasScreen(tx, ws, screenKey))) throw unprocessable('unknown_screen')
    const held = await screenHeldByOther(tx, me, ws.id, screenKey)
    if (held) {
      if (!takeOver) throw conflict('screen_locked', { holder: held.name })
      // The owner, a PM, an admin, or the role editors who may agree (review of #193, L2); always recorded.
      if (!(await canManageTeam(tx, me, ws)) && !(await canAgreeWorkspace(tx, me, ws))) throw forbidden()
      await recordEvent(ctx, { type: 'workspace.screen_taken_over', projectId: ws.projectId, workItemId: ws.workItemId, taskId: ws.taskId, payload: { workspaceId: ws.id, screenKey, from: held.personId } })
    }
    const [had] = await tx.select({ personId: workspaceScreenLocks.personId }).from(workspaceScreenLocks).where(and(eq(workspaceScreenLocks.workspaceId, ws.id), eq(workspaceScreenLocks.screenKey, screenKey)))
    changed = !had || had.personId !== me.id || !!held
    await tx
      .insert(workspaceScreenLocks)
      .values({ workspaceId: ws.id, screenKey, personId: me.id })
      .onConflictDoUpdate({
        target: [workspaceScreenLocks.workspaceId, workspaceScreenLocks.screenKey],
        set: { personId: me.id, heartbeatAt: sql`now()`, takenAt: sql`case when ${workspaceScreenLocks.personId} = ${me.id} then ${workspaceScreenLocks.takenAt} else now() end` },
      })
    return ws
  })
  if (changed) publishLocks(deps, ws)
  return screenLocksOf(deps.db, me, ws.id)
}

async function hasScreen(tx: Tx, ws: WorkspaceRow, screenKey: string): Promise<boolean> {
  const heads = [ws.headN, ...(await tx.select({ n: workspaceAlternatives.headN }).from(workspaceAlternatives).where(and(eq(workspaceAlternatives.workspaceId, ws.id), eq(workspaceAlternatives.state, 'open')))).map((a) => a.n)]
  const rows = await tx.select({ model: workspaceVersions.model }).from(workspaceVersions).where(and(eq(workspaceVersions.workspaceId, ws.id), inArray(workspaceVersions.n, heads)))
  return rows.some((r) => WorkspaceModel.parse(r.model).screens.some((sc) => sc.id === screenKey))
}

/** `DELETE /workspaces/:id/screens/:key/lock`: the holder lets the screen go (save, close). */
export async function unlockScreen(deps: WorkDeps, me: Me, id: string, screenKey: string): Promise<void> {
  const ws = await visibleWorkspace(deps.db, me, id)
  const gone = await deps.db
    .delete(workspaceScreenLocks)
    .where(and(eq(workspaceScreenLocks.workspaceId, ws.id), eq(workspaceScreenLocks.screenKey, screenKey), eq(workspaceScreenLocks.personId, me.id)))
    .returning({ k: workspaceScreenLocks.screenKey })
  if (gone.length) publishLocks(deps, ws)
}

/** Old locks go when a lock is read stale anyway; this keeps the table small (the daily cleanup). */
export async function pruneScreenLocks(db: Db): Promise<number> {
  const gone = await db.delete(workspaceScreenLocks).where(lt(workspaceScreenLocks.heartbeatAt, sql`now() - interval '1 day'`)).returning({ k: workspaceScreenLocks.screenKey })
  return gone.length
}

// ---------------------------------------------------------------------------------------------------------------
// The running AI turn: who asked, stopping it

/** A slot younger than this with no turn here is a turn about to register, not a lost one (re-review N4). */
export const TURN_STARTING_MS = 10_000

const turns = new Map<string, Set<{ personId: string | null; ctl: AbortController }>>()

/**
 * A turn about to run (registered before it starts; the workspace's turn slot still decides whether it may). The signal
 * ends the turn when the asker goes away, when someone with the right stops it, or when the asker is removed. The
 * system's drafts are tracked too, with no person (security review of #193, M1): stopping one stops it.
 */
export function trackTurn(workspaceId: string, personId: string | null, outer?: AbortSignal): { signal: AbortSignal; done: () => void } {
  const ctl = new AbortController()
  const entry = { personId, ctl }
  let set = turns.get(workspaceId)
  if (!set) turns.set(workspaceId, (set = new Set()))
  set.add(entry)
  const onOuter = () => ctl.abort()
  outer?.addEventListener('abort', onOuter)
  return {
    signal: ctl.signal,
    done: () => {
      outer?.removeEventListener('abort', onOuter)
      const s = turns.get(workspaceId)
      s?.delete(entry)
      if (s && !s.size) turns.delete(workspaceId)
    },
  }
}

/** Aborts the workspace's running turns (only `personId`'s when given). Returns how many. */
export function stopTurns(workspaceId: string, personId?: string): number {
  let n = 0
  for (const e of turns.get(workspaceId) ?? []) {
    if (personId && e.personId !== personId) continue
    e.ctl.abort()
    n++
  }
  return n
}

/** Live-only: a turn started or ended, and who asked (the pages show "the AI is working on X's request"). */
export function publishTurn(deps: Pick<WorkDeps, 'bus'>, ws: Pick<WorkspaceRow, 'id' | 'projectId'>, state: 'started' | 'ended', personId: string | null): void {
  deps.bus.publish({ type: 'workspace.turn', projectId: ws.projectId, workItemId: null, taskId: null, conversationId: null, personId: null, payload: { workspaceId: ws.id, state, personId } })
}

/**
 * `POST /workspaces/:id/turn/stop`: the asker, the owner, a PM or an admin stops the running turn. A turn this process
 * does not run (lost in a crash) has its slot freed.
 */
export async function stopTurn(deps: WorkDeps, me: Me, id: string): Promise<void> {
  const ws0 = await visibleWorkspace(deps.db, me, id)
  if (!turnBusy(ws0)) throw invalidState('no_turn')
  if (ws0.turnPersonId !== me.id && !(await canManageTeam(deps.db, me, ws0))) throw forbidden()
  const n = stopTurns(ws0.id)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    // No turn here (lost in a crash): its slot is freed, only if it is still the slot read above (M1: a turn that
    // started meanwhile keeps its own) and older than a few seconds (re-review N4: a draft that has just taken the
    // slot registers right after; a lost turn's slot is from before the restart).
    if (!n) {
      const freed = await ctx.tx
        .update(workspaces)
        .set({ turnStartedAt: null, turnPersonId: null })
        .where(and(eq(workspaces.id, ws0.id), sql`date_trunc('milliseconds', ${workspaces.turnStartedAt}) = ${ws0.turnStartedAt!.toISOString()}::timestamptz`, sql`${workspaces.turnStartedAt} < now() - make_interval(secs => ${TURN_STARTING_MS / 1000})`))
        .returning({ id: workspaces.id })
      if (!freed.length) throw invalidState('turn_starting')
    }
    await recordEvent(ctx, { type: 'workspace.turn_stopped', projectId: ws0.projectId, workItemId: ws0.workItemId, taskId: ws0.taskId, payload: { workspaceId: ws0.id, personId: ws0.turnPersonId } })
  })
  if (!n) publishTurn(deps, ws0, 'ended', ws0.turnPersonId)
}

// ---------------------------------------------------------------------------------------------------------------
// @mentions in the chat (D11)

/**
 * Notifies the people a chat message mentions: only the owner, the teammates and the role editors of the workspace
 * (anyone else in the list is dropped), never the writer. Title and the item's name only, never the message (it may
 * hold requirement details; the outside channels are outside Yoda).
 */
export async function notifyMentions(deps: WorkDeps, me: Me, ws: WorkspaceRow, messageId: string, mentions: readonly string[]): Promise<void> {
  const ids = [...new Set(mentions)].filter((x) => x !== me.id).slice(0, WORKSPACE_MENTIONS_MAX)
  if (!ids.length) return
  const part = await teamPart(deps.db, me, ws)
  const allowed = new Set([...(part.team.owner ? [part.team.owner.personId] : []), ...part.team.members.map((m) => m.personId), ...part.team.byRole.map((r) => r.personId)])
  const to = ids.filter((x) => allowed.has(x))
  if (!to.length) return
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const title = await itemTitle(ctx.tx, ws.workItemId)
    const [by] = await ctx.tx.select({ name: people.displayName }).from(people).where(eq(people.id, me.id))
    for (const personId of await staffWhoSee(ctx, to, ws.projectId)) {
      await notify(ctx, {
        personId,
        kind: 'workspace_team',
        title: `${by?.name ?? ''} กล่าวถึงคุณในแชทของงาน: ${title}`.slice(0, 300),
        body: '',
        link: `/workspaces/${ws.id}`,
        dedupeKey: `workspace-mention:${messageId}:${personId}`,
      })
    }
  })
}

/** 1.98.0: notifies the people a message mentions (D11). A failure here never stops the turn (it is logged). */
export async function mentioned(deps: WorkDeps, me: Me, ws: WorkspaceRow, messageId: string, mentions: readonly string[] | undefined): Promise<void> {
  if (!mentions?.length) return
  try {
    await notifyMentions(deps, me, ws, messageId, mentions)
  } catch (err) {
    console.error('workspace: mention notifications failed', err)
  }
}
