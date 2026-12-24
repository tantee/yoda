import {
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
import { forbidden, HttpError, invalidState } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { people, projectMembers, workItems, workspaceAlternatives, workspaceScreenLocks, workspaces, workspaceVersions } from '../db/schema.js'
import { notify, staffWhoSee } from '../notifications/service.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { lockItem } from '../work/engine.js'
import { addTaskTeammate, canManageTaskTeam, candidatesFor, changeTaskTeammate, onTeammateGone, removeTaskTeammate, slotTeammates, teammateGone, teammateView } from '../work/teammates.js'
import { canAgreeWorkspace, isTeammate, liveTask, lockWorkspace, requireEdit, turnBusy, visibleWorkspace, type WorkspaceRow } from './service.js'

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

async function itemTitle(db: Conn, workItemId: string): Promise<string> {
  const [row] = await db.select({ title: workItems.title }).from(workItems).where(eq(workItems.id, workItemId))
  return row?.title ?? ''
}

/** 1.106.0: the workspace's team is the team of its live task (one list); none while it is bound to no live task. */
async function activeMembers(db: Conn, ws: WorkspaceRow) {
  const task = await liveTask(db, ws)
  return task ? slotTeammates(db, task) : []
}

async function namesOf(db: Conn, ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const set = [...new Set(ids.filter((x): x is string => !!x))]
  if (!set.length) return new Map()
  const rows = await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, set))
  return new Map(rows.map((r) => [r.id, r.name]))
}

/** May `me` add and remove teammates: the owner (the live task's assignee), a PM of the project or an admin (D1). */
export async function canManageTeam(db: Conn, me: Me, ws: WorkspaceRow): Promise<boolean> {
  const task = await liveTask(db, ws)
  return !!task && (await canManageTaskTeam(db, me, task))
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
  const members = await activeMembers(db, ws)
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
      members: members.map((m) => teammateView(m, who)),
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
  const task = await liveTask(db, ws)
  if (!task || !(await canManageTaskTeam(db, me, task))) throw forbidden()
  return candidatesFor(db, task)
}

// ---------------------------------------------------------------------------------------------------------------
// Adding, keeping and removing: the task's team (1.106.0), from the workspace page

/**
 * Runs a team change from the workspace on its live task, resolved inside the change's transaction (security review
 * of #212, L5): the work item is locked first (the engine's order: item, task, workspace), so a move of the workspace
 * to another task cannot slip in between; 403 when it is bound to no live task (nobody may manage it).
 */
async function onTeamTask<T>(deps: WorkDeps, me: Me, id: string, fn: (ctx: WorkCtx, taskId: string) => Promise<T>): Promise<T> {
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const seen = await visibleWorkspace(ctx.tx, me, id)
    await lockItem(ctx.tx, seen.workItemId)
    const ws = await visibleWorkspace(ctx.tx, me, id)
    const task = await liveTask(ctx.tx, ws)
    if (!task) throw forbidden()
    return fn(ctx, task.id)
  })
}

/** `POST /workspaces/:id/members`: adds a project member to the team of the workspace's task (the task's rules). */
export async function addMember(deps: WorkDeps, me: Me, id: string, input: { personId: string; note?: string }): Promise<void> {
  await onTeamTask(deps, me, id, (ctx, taskId) => addTaskTeammate(ctx, me, taskId, input))
}

/** `POST /workspaces/:id/members/:personId` `{ action: 'keep' }`: the owner keeps a previous owner with no end. */
export async function keepMember(deps: WorkDeps, me: Me, id: string, personId: string): Promise<void> {
  await onTeamTask(deps, me, id, (ctx, taskId) => changeTaskTeammate(ctx, me, taskId, personId, { action: 'keep' }))
}

/**
 * `DELETE /workspaces/:id/members/:personId`: the owner, a PM or an admin removes a teammate; a teammate may leave. Access
 * ends at once: their running AI turn is stopped (D15), their screen locks and presence go; their versions, messages
 * and pins stay under their name.
 */
export async function removeMember(deps: WorkDeps, me: Me, id: string, personId: string): Promise<void> {
  const workspaceIds = await onTeamTask(deps, me, id, (ctx, taskId) => removeTaskTeammate(ctx, me, taskId, personId))
  teammateGone(deps, workspaceIds, personId)
}

// A teammate removed from the task (here or on the task page): gone from its workspaces' presence, and their AI turn
// stopped (D15: it would change a model they can no longer change; the turn checks the right again before keeping
// anything, so a turn in another process keeps nothing either).
onTeammateGone((deps, workspaceIds, personId) => {
  for (const wsId of workspaceIds) {
    const m = presence.get(wsId)
    const here = m?.get(personId)
    if (here && m!.delete(personId)) publishPresence(deps, { id: wsId, projectId: here.projectId })
    stopTurns(wsId, personId)
  }
})

// ---------------------------------------------------------------------------------------------------------------
// Presence (in memory)

type Here = { name: string; projectId: string; tab: WorkspacePresence['tab']; elementId: string | null; editing: boolean; at: number }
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

function publishPresence(deps: Pick<WorkDeps, 'bus'>, ws: Pick<WorkspaceRow, 'id' | 'projectId'>): void {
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
  m.set(me.id, { name, projectId: ws.projectId, tab: input.tab, elementId: input.elementId, editing: input.editing, at: Date.now() })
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

type TrackedTurn = { personId: string | null; ctl: AbortController; settled: Promise<void>; finish: () => void }
const turns = new Map<string, Set<TrackedTurn>>()

/**
 * A turn about to run (registered before it starts; the workspace's turn slot still decides whether it may). The signal
 * ends the turn when someone with the right stops it or when the asker is removed; the asker leaving the page does not
 * (1.117.22). The system's drafts are tracked too, with no person (security review of #193, M1): stopping one stops it;
 * `outer` is their job's own signal.
 */
export function trackTurn(workspaceId: string, personId: string | null, outer?: AbortSignal): { signal: AbortSignal; done: () => void } {
  const ctl = new AbortController()
  let settled!: () => void
  const donePromise = new Promise<void>((r) => (settled = r))
  const entry: TrackedTurn = { personId, ctl, settled: donePromise, finish: settled }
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
      if (s?.delete(entry) && !s.size) turns.delete(workspaceId)
      entry.finish()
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

/**
 * Aborts the matching running turns and waits until their routes have ended their turn (the slot freed, no reply or
 * version kept). Undo uses it before removing the prompt: after this no commit of the stopped turn can land on top.
 */
export async function stopTurnsAndWait(workspaceId: string, personId?: string): Promise<number> {
  const entries = [...(turns.get(workspaceId) ?? [])].filter((e) => !personId || e.personId === personId)
  for (const e of entries) e.ctl.abort()
  await Promise.all(entries.map((e) => e.settled))
  return entries.length
}

/** Core is shutting down: stops the people's turns still running and waits (briefly) until they have freed their slots. */
export async function stopPersonTurns(waitMs = 5000): Promise<void> {
  const entries = [...turns.values()].flatMap((set) => [...set]).filter((e) => e.personId)
  if (!entries.length) return
  for (const e of entries) e.ctl.abort()
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([Promise.all(entries.map((e) => e.settled)), new Promise((r) => (timer = setTimeout(r, waitMs)))])
  clearTimeout(timer)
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
