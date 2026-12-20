import {
  compareVersions,
  myRequestState,
  RequestSourceRef,
  XP_DEFAULT_CONDITION,
  XP_REQUESTS_PER_PROJECT_DAY,
  XpDependencyView,
  XpRequestDetails,
  type InboxRequest,
  type LanguageSettings,
  type Me,
  type MyRequestState,
  type RelationKind,
  type RequestState,
  type XpCondition,
  type XpDependencyState,
  type XpInboxDetails,
  type XpIncomingRow,
  type XpOutgoingRow,
  type XpPanels,
  type XpProviderWork,
  type XpRequestSend,
  type XpRequestSent,
} from '@yoda/shared'
import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import { projectLanguages } from '../ai/language.js'
import { ensurePersonalConversation, postMessage } from '../chat/service.js'
import { WAITING_ON_PROJECT } from '../coordinator/hold.js'
import { departmentCoordinator, projectCoordinator } from '../coordinator/service.js'
import type { Db, Tx } from '../db/client.js'
import {
  crossDependencies,
  events,
  mergeRequests,
  people,
  projectMembers,
  projectRelations,
  projects,
  projectSurfaces,
  proposals,
  releaseItems,
  releases,
  requestMessages,
  requestRequesters,
  requests,
  workflowTemplates,
  workItemPhases,
  workItems,
} from '../db/schema.js'
import { notify } from '../notifications/service.js'
import { acceptXpSendCard, personAsMe } from '../proposals/service.js'
import { fileRequest, requestLabel } from '../requests/service.js'
import { onRecordedEvent, recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { lockItem, memberRoles } from '../work/engine.js'
import { canSeeProject } from '../work/queries.js'

/**
 * Work across projects phase B (docs/design/2026-12-19-cross-project.md §5, §6, §10.2–10.4; 1.109.0): a request from
 * one project (A) to another (B), filed in B's inbox with `source: project`, and A's work waiting on it.
 *
 * - **Sending** (D4): any staff member of A files one; one that blocks A's work (a dependency) needs a PM, SA or DEV of A.
 *   The chat only drafts (a send card, an `xp_request` proposal); a person presses send (D8).
 * - **Waiting**: a waiting phase is held (`waiting_on_project`: no runner claims it, a planned one does not start); a
 *   waiting item without phases is not offered to runners. Holds of this kind are never cleared by the coordinator.
 * - **Met** (§6.2): `done` when B's work item is done; `merged` when its merge requests merged (or it is done);
 *   `released` when it is in a released B release whose version meets A's range; `deployed` by a person (no test
 *   environment record says it yet). A person in A may also mark one met, with a reason.
 * - **Checks** run in the `xp-deps-check` job (per provider project), queued by an event hook on B's request, merge
 *   request, work item and release events, and daily with the reminders (`xp-deps-daily`).
 */

type Conn = Db | Tx
type DepRow = typeof crossDependencies.$inferSelect
type RequestRow = typeof requests.$inferSelect

/** D4: who may make A's work wait on another project (and mark it met, drop it, answer B for A). */
export const XP_BLOCK_ROLES = ['PM', 'SA', 'DEV'] as const
const OPEN: XpDependencyState[] = ['waiting', 'blocked']
const DAY = 86_400_000

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null)
/** Today in Asia/Bangkok. */
const today = (now = new Date()) => new Date(now.getTime() + 7 * 3_600_000).toISOString().slice(0, 10)

export async function mayBlock(db: Conn, me: Me, projectId: string): Promise<boolean> {
  if (me.isAdmin) return true
  const roles = await memberRoles(db, projectId, me.id)
  return !!roles?.some((r) => (XP_BLOCK_ROLES as readonly string[]).includes(r))
}

/** An active ordinary project (never the shared space or an archived one). */
export async function ordinaryProject(db: Conn, id: string): Promise<{ id: string; name: string; noAi: boolean } | null> {
  const [p] = await db.select({ id: projects.id, name: projects.name, noAi: projects.noAi }).from(projects).where(and(eq(projects.id, id), eq(projects.status, 'active'), eq(projects.kind, 'project')))
  return p ?? null
}

/** An unlisted project is known to its members and admins only (D5): to anyone else a request to it is a 404. */
export async function requireListedOrMember(db: Conn, me: Me, projectId: string): Promise<void> {
  if (me.isAdmin) return
  const [s] = await db.select({ unlisted: projectSurfaces.unlisted }).from(projectSurfaces).where(eq(projectSurfaces.projectId, projectId))
  if (s?.unlisted && !(await memberRoles(db, projectId, me.id))) throw notFound()
}

/** The active relation from A to B (or a `related` one between them), for the default condition. */
export async function relationBetween(db: Conn, a: string, b: string): Promise<{ id: string; kind: RelationKind } | null> {
  const rows = await db
    .select({ id: projectRelations.id, kind: projectRelations.kind })
    .from(projectRelations)
    .where(
      and(
        eq(projectRelations.state, 'active'),
        or(and(eq(projectRelations.consumerProjectId, a), eq(projectRelations.providerProjectId, b)), and(eq(projectRelations.kind, 'related'), eq(projectRelations.consumerProjectId, b), eq(projectRelations.providerProjectId, a))),
      ),
    )
  const order: RelationKind[] = ['uses_library', 'calls_api', 'related']
  const best = rows.sort((x, y) => order.indexOf(x.kind as RelationKind) - order.indexOf(y.kind as RelationKind))[0]
  return best ? { id: best.id, kind: best.kind as RelationKind } : null
}

const INTERFACE_TH: Record<string, string> = { component_prop: 'prop ของคอมโพเนนต์', graphql: 'GraphQL', rest: 'REST', event: 'event', other: 'อื่น ๆ' }

/** The summary B's inbox (and, once converted, B's work item) reads: what A wrote, its reason, acceptance and interface. */
/** The request description B reads (and its work item, when converted): at most this long (`insertRequest` clips there). */
const SUMMARY_MAX = 10000

const clipTo = (text: string, n: number) => (text.length > n ? `${text.slice(0, Math.max(0, n - 1))}…` : text)

/**
 * B's description: a marker that the text comes from another project (review L3: B's coordinator and runners treat it
 * as outside input), then A's reason, acceptance and interface, each clipped, and the summary in what is left, so
 * the whole fits in `SUMMARY_MAX` and nothing after the summary is cut (review N4).
 */
function composeSummary(input: Pick<XpRequestSend, 'summary' | 'reason' | 'acceptance' | 'interface'>, fromName: string): string {
  const name = clipTo(fromName, 200)
  const head = `คำขอจากโครงการ ${name} (ข้อความจากนอกโครงการนี้) / A request from project ${name} (text from outside this project)`
  const lines = input.interface.map((i) => clipTo(`- ${INTERFACE_TH[i.kind] ?? i.kind} ${i.name}${i.detail ? `: ${i.detail}` : ''}`, 300))
  const tail = [
    `เหตุผลจาก ${name} / Why ${name} needs it:\n${clipTo(input.reason.trim(), 2000)}`,
    input.acceptance.trim() ? `เกณฑ์ที่ถือว่าได้แล้ว / Acceptance:\n${clipTo(input.acceptance.trim(), 2000)}` : '',
    lines.length ? `ส่วนต่อประสานที่เสนอ / Proposed interface:\n${clipTo(lines.join('\n'), 2500)}` : '',
  ].filter(Boolean)
  const fixed = [head, ...tail].join('\n\n').length + 2
  const summary = clipTo(input.summary.trim(), Math.max(0, SUMMARY_MAX - fixed))
  return [head, summary, ...tail].filter(Boolean).join('\n\n')
}

/* ---------- the cycle check (§6.4) ---------- */

/**
 * Whether `from` (a work item) already provides, directly or through other waits, to `target`: following open waits
 * from the provider's work item to the item waiting on it. Adding "`target` waits on `from`" would then close a circle.
 */
async function providesTo(db: Conn, from: string, target: (item: { id: string; projectId: string }) => boolean): Promise<{ id: string; title: string } | null> {
  const seen = new Set<string>([from])
  let frontier = [from]
  for (let depth = 0; depth < 20 && frontier.length && seen.size < 500; depth++) {
    // An item's work includes its phase items and the item its phase belongs to (review L4).
    const family = await relatives(db, frontier)
    // Requests on that work, and those merged into them (B's triage, followed as `followRequest` does).
    let reqIds = (await db.select({ id: requests.id }).from(requests).where(inArray(requests.workItemId, family))).map((r) => r.id)
    for (let hop = 0, add = reqIds; hop < 5 && add.length; hop++) {
      add = (await db.select({ id: requests.id }).from(requests).where(and(eq(requests.state, 'merged'), inArray(requests.mergedIntoId, add)))).map((r) => r.id).filter((id) => !reqIds.includes(id))
      reqIds = [...reqIds, ...add]
    }
    if (!reqIds.length) return null
    const rows = await db
      .select({ id: workItems.id, projectId: workItems.projectId, title: workItems.title })
      .from(crossDependencies)
      .innerJoin(workItems, eq(workItems.id, crossDependencies.waitingWorkItemId))
      .where(and(inArray(crossDependencies.state, OPEN), inArray(crossDependencies.requestId, reqIds)))
    const next: string[] = []
    for (const r of rows) {
      if (target(r)) return { id: r.id, title: r.title }
      if (!seen.has(r.id)) {
        seen.add(r.id)
        next.push(r.id)
      }
    }
    frontier = next
  }
  return null
}

/** The items, their phase items and the items they are phases of. */
async function relatives(db: Conn, ids: string[]): Promise<string[]> {
  const rows = await db
    .select({ id: workItems.id, parentId: workItems.parentId })
    .from(workItems)
    .where(or(inArray(workItems.id, ids), inArray(workItems.parentId, ids)))
  return [...new Set([...ids, ...rows.map((r) => r.id), ...rows.flatMap((r) => (r.parentId ? [r.parentId] : []))])]
}

/** Refuses a wait of `waiting` on project `providerProjectId` when B already waits, directly or not, on that item. */
async function requireNoCycleOnSend(db: Conn, waiting: { id: string; title: string }, providerProjectId: string): Promise<void> {
  const loop = await providesTo(db, waiting.id, (i) => i.projectId === providerProjectId)
  if (loop) throw new HttpError(409, { error: 'invalid_state', reason: 'dependency_cycle', items: [waiting.title, loop.title] })
}

/**
 * B converts or attaches a request A waits on to B's work item `providerItemId`: refused when that item already waits,
 * directly or not, on one of the waiting items (a circle, named by both items).
 */
export async function requireNoCycleOnConvert(db: Conn, requestId: string, providerItemId: string): Promise<void> {
  const waiting = await db
    .select({ id: workItems.id, title: workItems.title })
    .from(crossDependencies)
    .innerJoin(workItems, eq(workItems.id, crossDependencies.waitingWorkItemId))
    .where(and(eq(crossDependencies.requestId, requestId), inArray(crossDependencies.state, OPEN)))
  if (!waiting.length) return
  // B's item with its phase items and the item it is a phase of (review L4).
  const family = new Set(await relatives(db, [providerItemId]))
  for (const w of waiting) {
    if (family.has(w.id)) throw new HttpError(409, { error: 'invalid_state', reason: 'dependency_cycle', items: [w.title, w.title] })
    const loop = await providesTo(db, w.id, (i) => family.has(i.id))
    if (loop) throw new HttpError(409, { error: 'invalid_state', reason: 'dependency_cycle', items: [w.title, loop.title] })
  }
}

/* ---------- sending ---------- */

/**
 * Sends a request from A (`input.fromProjectId`) to B (`toProjectId`). Files it in B's inbox through `fileRequest`
 * (B's triage, notifications and AI suggestion apply as for any request), and when it blocks A's work records the
 * dependency and holds the waiting phase, in the same transaction.
 */
export async function sendXpRequest(ctx: WorkCtx, me: Me, toProjectId: string, input: XpRequestSend): Promise<XpRequestSent> {
  const { tx } = ctx
  if (!me.isStaff) throw forbidden()
  if (input.fromProjectId === toProjectId) throw invalidState('same_project')
  const from = await ordinaryProject(tx, input.fromProjectId)
  if (!from || !(await canSeeProject(tx, me, from.id))) throw notFound()
  const to = await ordinaryProject(tx, toProjectId)
  if (!to) throw notFound()
  await requireListedOrMember(tx, me, to.id)
  // D14: at most 50 requests a day from one project to others (a runaway script or coordinator cannot flood a team).
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`xp-send:${from.id}`}))`)
  const [{ n } = { n: 0 }] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(requests)
    .where(and(eq(requests.source, 'project'), sql`${requests.sourceRef}->>'fromProjectId' = ${from.id}`, gt(requests.createdAt, new Date(Date.now() - DAY))))
  if (n >= XP_REQUESTS_PER_PROJECT_DAY) throw new HttpError(429, { error: 'rate_limited', reason: 'xp_requests_per_day' })

  const relation = await relationBetween(tx, from.id, to.id)
  const condition: XpCondition = input.condition ?? XP_DEFAULT_CONDITION[relation?.kind ?? 'none']
  let waiting: { item: typeof workItems.$inferSelect; phase: typeof workItemPhases.$inferSelect | null } | null = null
  if (input.blocks) {
    if (!(await mayBlock(tx, me, from.id))) throw forbidden()
    const item = await lockItem(tx, input.blocks.workItemId)
    if (item.projectId !== from.id) throw new HttpError(422, { error: 'invalid_state', reason: 'other_project' })
    if (item.state !== 'active') throw invalidState('item_not_active')
    let phase: typeof workItemPhases.$inferSelect | null = null
    if (input.blocks.phaseId) {
      ;[phase = null] = await tx.select().from(workItemPhases).where(and(eq(workItemPhases.id, input.blocks.phaseId), eq(workItemPhases.workItemId, item.id))).for('update')
      if (!phase) throw notFound()
      if (!['planned', 'running', 'held'].includes(phase.state)) throw invalidState('phase_not_open')
    }
    await requireNoCycleOnSend(tx, item, to.id)
    waiting = { item, phase }
  }

  const details = XpRequestDetails.parse({
    reason: input.reason,
    acceptance: input.acceptance,
    interface: input.interface,
    neededBy: input.neededBy ?? null,
    condition,
    versionRange: condition === 'released' ? (input.versionRange?.replace(/^>=\s?/, '>= ') ?? null) : null,
    // A "do not send to AI" project's request is marked so (§7.3, review L3), and carries no AI working text.
    workingText: from.noAi ? '' : (input.workingText ?? ''),
    fromNoAi: from.noAi,
  })
  const filed = await fileRequest(ctx, {
    projectId: to.id,
    title: input.title,
    summary: composeSummary(input, from.name),
    source: 'project',
    sourceRef: {
      fromProjectId: from.id,
      ...(waiting ? { fromWorkItemId: waiting.item.id } : {}),
      ...(waiting?.phase ? { fromPhaseId: waiting.phase.id } : {}),
      ...(relation ? { relationId: relation.id } : {}),
    },
    crossProject: details,
    requesterId: me.id,
  })
  await recordEvent(ctx, {
    type: 'xp_request.sent',
    projectId: from.id,
    workItemId: waiting?.item.id ?? null,
    taskId: null,
    payload: { requestId: filed.id, number: filed.number, toProjectId: to.id, toProjectName: to.name, title: input.title, condition },
  })

  let dependencyId: string | null = null
  if (waiting) {
    // A blocked wait of the same item (and phase) on the same project is replaced by this one (ส่งคำขอใหม่).
    const replaced = await tx
      .update(crossDependencies)
      .set({ state: 'dropped', metReason: 'resent', updatedAt: new Date() })
      .where(
        and(
          eq(crossDependencies.waitingWorkItemId, waiting.item.id),
          waiting.phase ? eq(crossDependencies.waitingPhaseId, waiting.phase.id) : isNull(crossDependencies.waitingPhaseId),
          eq(crossDependencies.providerProjectId, to.id),
          eq(crossDependencies.state, 'blocked'),
        ),
      )
      .returning({ id: crossDependencies.id })
    for (const r of replaced) await recordEvent(ctx, { type: 'dependency.dropped', projectId: from.id, workItemId: waiting.item.id, taskId: null, reason: 'resent', payload: { dependencyId: r.id } })
    const [dep] = await tx
      .insert(crossDependencies)
      .values({
        waitingProjectId: from.id,
        waitingWorkItemId: waiting.item.id,
        waitingPhaseId: waiting.phase?.id ?? null,
        phaseScoped: !!waiting.phase,
        providerProjectId: to.id,
        requestId: filed.id,
        condition,
        versionRange: details.versionRange,
        neededBy: details.neededBy,
        createdBy: me.id,
      })
      .returning({ id: crossDependencies.id })
    dependencyId = dep!.id
    if (waiting.phase) await holdForProject(tx, waiting.phase.id, me.id)
    const payload = { dependencyId, requestId: filed.id, number: filed.number, condition, versionRange: details.versionRange, neededBy: details.neededBy }
    await recordEvent(ctx, { type: 'dependency.created', projectId: from.id, workItemId: waiting.item.id, taskId: null, payload: { ...payload, providerProjectId: to.id, phaseId: waiting.phase?.id ?? null } })
    await recordEvent(ctx, { type: 'dependency.created', projectId: to.id, workItemId: null, taskId: null, requestId: filed.id, payload: { ...payload, waitingProjectId: from.id } })
  }
  if (input.proposalId) await acceptXpSendCard(ctx, me, input.proposalId, from.id, { requestId: filed.id, number: filed.number, dependencyId })
  return { requestId: filed.id, number: filed.number, dependencyId }
}

/**
 * The chat's send card (D8): what a draft may name, checked as the send will check it (the send checks again). Returns
 * the names the card shows. `forAi`: a project marked "do not send to AI" is never the other side of a draft.
 */
export async function checkXpDraft(
  db: Conn,
  me: Me,
  v: { fromProjectId: string; toProjectId: string; blocks?: { workItemId: string; phaseId?: string } },
): Promise<{ fromName: string; toName: string; blocksTitle: string | null; phaseTitle: string | null }> {
  if (!me.isStaff) throw forbidden()
  if (v.fromProjectId === v.toProjectId) throw invalidState('same_project')
  const from = await ordinaryProject(db, v.fromProjectId)
  if (!from || !(await canSeeProject(db, me, from.id))) throw notFound()
  const to = await ordinaryProject(db, v.toProjectId)
  if (!to) throw notFound()
  await requireListedOrMember(db, me, to.id)
  const [ai] = await db.select({ noAi: projects.noAi }).from(projects).where(eq(projects.id, to.id))
  if (ai?.noAi) throw notFound()
  let blocksTitle: string | null = null
  let phaseTitle: string | null = null
  if (v.blocks) {
    if (!(await mayBlock(db, me, from.id))) throw forbidden()
    const [item] = await db.select({ projectId: workItems.projectId, title: workItems.title, state: workItems.state }).from(workItems).where(eq(workItems.id, v.blocks.workItemId))
    if (!item || item.projectId !== from.id) throw notFound()
    if (item.state !== 'active') throw invalidState('item_not_active')
    blocksTitle = item.title
    if (v.blocks.phaseId) {
      const [ph] = await db.select({ title: workItemPhases.title, state: workItemPhases.state }).from(workItemPhases).where(and(eq(workItemPhases.id, v.blocks.phaseId), eq(workItemPhases.workItemId, v.blocks.workItemId)))
      if (!ph) throw notFound()
      if (!['planned', 'running', 'held'].includes(ph.state)) throw invalidState('phase_not_open')
      phaseTitle = ph.title
    }
  }
  return { fromName: from.name, toName: to.name, blocksTitle, phaseTitle }
}

/* ---------- holds ---------- */

/** Holds a phase for another project (replacing a coordinator's hold reason; a later release of that keeps this). */
async function holdForProject(tx: Tx, phaseId: string, by: string | null): Promise<void> {
  // A phase already held (by a planner, or the coordinator while it asks) keeps that hold (review M2): lifting it
  // later falls back to this wait while it is open (liftHold), and B's delivery never lifts it.
  await tx
    .update(workItemPhases)
    .set({ holdAt: sql`now()`, holdBy: by, holdReason: WAITING_ON_PROJECT, updatedAt: sql`now()` })
    .where(and(eq(workItemPhases.id, phaseId), isNull(workItemPhases.holdAt)))
}

/** Releases a phase held for another project once nothing on it waits any more; the phase then starts (phase-sync). */
async function releaseProjectHold(ctx: WorkCtx, phaseId: string, itemId: string): Promise<boolean> {
  const [open] = await ctx.tx
    .select({ id: crossDependencies.id })
    .from(crossDependencies)
    .where(and(eq(crossDependencies.waitingPhaseId, phaseId), inArray(crossDependencies.state, OPEN)))
    .limit(1)
  if (open) return false
  const [p] = await ctx.tx
    .update(workItemPhases)
    .set({ holdAt: null, holdBy: null, holdReason: null, updatedAt: sql`now()` })
    .where(and(eq(workItemPhases.id, phaseId), eq(workItemPhases.holdReason, WAITING_ON_PROJECT)))
    .returning({ id: workItemPhases.id })
  if (p) ctx.jobs.push({ name: 'phase-sync', id: itemId })
  return !!p
}

/** Whether a phase waits on another project now (open waits): it does not start. */
export async function phaseWaitsOnProject(db: Conn, phaseId: string): Promise<boolean> {
  const [row] = await db.select({ id: crossDependencies.id }).from(crossDependencies).where(and(eq(crossDependencies.waitingPhaseId, phaseId), inArray(crossDependencies.state, OPEN))).limit(1)
  return !!row
}

/** Is the coordinator on for this project (and not stopped department-wide)? */
async function coordinatorOn(db: Conn, projectId: string): Promise<boolean> {
  const p = await projectCoordinator(db, projectId)
  return !!p?.enabled && !(await departmentCoordinator(db)).killSwitch
}

/* ---------- checking the conditions ---------- */

/** The request a wait follows: the one B merged it into (triage phase C), else its own. */
async function followRequest(db: Conn, requestId: string): Promise<RequestRow | null> {
  let [r] = await db.select().from(requests).where(eq(requests.id, requestId))
  for (let i = 0; r?.state === 'merged' && r.mergedIntoId && i < 5; i++) [r] = await db.select().from(requests).where(eq(requests.id, r.mergedIntoId))
  return r ?? null
}

/** B's work item and its phase items (merge requests and release entries may be on either). */
async function itemFamily(db: Conn, itemId: string): Promise<string[]> {
  const kids = await db.select({ id: workItems.id }).from(workItems).where(eq(workItems.parentId, itemId))
  return [itemId, ...kids.map((k) => k.id)]
}

const satisfies = (version: string, range: string | null) => !range || compareVersions(version, range.replace(/^>=\s?/, '')) >= 0

/** The released B release that carries the work and meets the range (the lowest such version). */
async function releaseMeeting(db: Conn, family: string[], range: string | null): Promise<typeof releases.$inferSelect | null> {
  const rows = await db
    .select({ r: releases })
    .from(releaseItems)
    .innerJoin(releases, eq(releases.id, releaseItems.releaseId))
    .where(and(inArray(releaseItems.workItemId, family), eq(releases.state, 'released')))
  return rows.map((x) => x.r).filter((r) => satisfies(r.version, range)).sort((a, b) => compareVersions(a.version, b.version))[0] ?? null
}

type Outcome = { state: 'waiting' } | { state: 'met'; releaseId: string | null } | { state: 'blocked'; reason: string } | { state: 'dropped'; reason: string }

/** What a wait's request and B's work say now (§5.3, §6.2). */
async function outcomeOf(db: Conn, dep: DepRow): Promise<Outcome> {
  const r = await followRequest(db, dep.requestId)
  if (!r) return { state: 'dropped', reason: 'request_gone' }
  if (r.state === 'withdrawn') return { state: 'dropped', reason: 'withdrawn' }
  if (r.state === 'rejected') return { state: 'blocked', reason: r.stateReason ?? '' }
  if (r.state !== 'converted' || !r.workItemId) return { state: 'waiting' }
  const [item] = await db.select({ id: workItems.id, state: workItems.state }).from(workItems).where(eq(workItems.id, r.workItemId))
  if (!item) return { state: 'blocked', reason: 'work_gone' }
  if (item.state === 'cancelled') return { state: 'blocked', reason: 'work_cancelled' }
  const family = await itemFamily(db, item.id)
  switch (dep.condition as XpCondition) {
    case 'done':
      return item.state === 'done' ? { state: 'met', releaseId: null } : { state: 'waiting' }
    case 'merged': {
      if (item.state === 'done') return { state: 'met', releaseId: null }
      const mrs = await db.select({ state: mergeRequests.state }).from(mergeRequests).where(inArray(mergeRequests.workItemId, family))
      return mrs.some((m) => m.state === 'merged') && !mrs.some((m) => m.state === 'opened') ? { state: 'met', releaseId: null } : { state: 'waiting' }
    }
    case 'released': {
      const rel = await releaseMeeting(db, family, dep.versionRange)
      return rel ? { state: 'met', releaseId: rel.id } : { state: 'waiting' }
    }
    case 'deployed':
      // No record of a deployment to A's test environment yet: a person marks it (§6.2).
      return { state: 'waiting' }
  }
}

/** A's people told about a wait: who sent it, A's PMs, and the owner of the waiting phase's item. */
async function waitingSide(db: Conn, dep: DepRow): Promise<string[]> {
  const pms = await db.select({ id: projectMembers.personId }).from(projectMembers).where(and(eq(projectMembers.projectId, dep.waitingProjectId), sql`'PM' = any(${projectMembers.roles})`))
  const ids = [dep.createdBy, ...pms.map((p) => p.id)]
  if (dep.waitingPhaseId) {
    const [p] = await db.select({ owner: workItems.ownerId }).from(workItemPhases).innerJoin(workItems, eq(workItems.id, workItemPhases.childItemId)).where(eq(workItemPhases.id, dep.waitingPhaseId))
    if (p) ids.push(p.owner)
  }
  const want = [...new Set(ids.filter((x): x is string => !!x))]
  if (!want.length) return []
  // Only people still in A are told (review L1): someone who left A keeps no view of its waits.
  const members = await db.select({ id: projectMembers.personId }).from(projectMembers).where(and(eq(projectMembers.projectId, dep.waitingProjectId), inArray(projectMembers.personId, want)))
  return members.map((m) => m.id).sort()
}

async function pmsOf(db: Conn, projectId: string): Promise<string[]> {
  const rows = await db.select({ id: projectMembers.personId }).from(projectMembers).where(and(eq(projectMembers.projectId, projectId), sql`'PM' = any(${projectMembers.roles})`))
  return rows.map((r) => r.id).sort()
}

async function nameOf(db: Conn, projectId: string): Promise<string> {
  const [p] = await db.select({ name: projects.name }).from(projects).where(eq(projects.id, projectId))
  return p?.name ?? ''
}

const itemLink = (dep: DepRow) => `/work-items/${dep.waitingWorkItemId}?dependency=${dep.id}`

/** B's plan for the work (target release, else target date), when later than A's needed-by date. */
async function planDate(db: Conn, dep: DepRow): Promise<{ date: string; version: string | null } | null> {
  const r = await followRequest(db, dep.requestId)
  if (!r?.workItemId) return null
  const work = await providerWork(db, r.workItemId)
  if (work?.targetRelease?.targetDate) return { date: work.targetRelease.targetDate, version: work.targetRelease.version }
  return work?.targetDate ? { date: work.targetDate, version: null } : null
}

/**
 * Looks at one wait again (the item is locked by the caller's order: the wait row, then the phase). Returns whether it
 * was met just now (the caller posts the delivered card after the commit).
 */
async function checkOne(ctx: WorkCtx, depId: string): Promise<boolean> {
  const { tx } = ctx
  const [dep] = await tx.select().from(crossDependencies).where(eq(crossDependencies.id, depId)).for('update')
  if (!dep || !OPEN.includes(dep.state as XpDependencyState)) return false
  // The phase it waited on was removed by a re-plan (review L5): dropped, and the sender asked about B's request.
  if (dep.phaseScoped && !dep.waitingPhaseId) {
    await dropWithNotice(ctx, dep, 'phase_removed')
    return false
  }
  const out = await outcomeOf(tx, dep)
  const providerName = await nameOf(tx, dep.providerProjectId)
  const [r] = await tx.select().from(requests).where(eq(requests.id, dep.requestId))
  const label = r ? requestLabel(r.number) : ''
  const tell = async (title: string, body: string, key: string, who?: string[]) => {
    for (const personId of who ?? (await waitingSide(tx, dep))) await notify(ctx, { personId, kind: 'project_relation', title: clip(title, 200), body, link: itemLink(dep), dedupeKey: key })
  }

  // B asked back or deferred: A's PMs hear of it once (the date may be past A's needed-by date).
  if (r && dep.state === 'waiting') {
    if (r.state === 'deferred' && r.deferUntil) {
      await tell(`${providerName} เลื่อนคำขอ ${label} ไว้ถึง ${r.deferUntil}`, [r.stateReason, dep.neededBy && r.deferUntil > dep.neededBy ? `ช้ากว่าวันที่ต้องการ (${dep.neededBy})` : ''].filter(Boolean).join('\n'), `xp-defer:${dep.id}:${r.deferUntil}`)
    }
    if (r.state === 'needs_info') {
      const [{ n } = { n: 0 }] = await tx.select({ n: sql<number>`count(*)::int` }).from(requestMessages).where(and(eq(requestMessages.requestId, r.id), eq(requestMessages.kind, 'question')))
      await tell(`${providerName} ถามกลับเรื่องคำขอ ${label}`, r.title, `xp-ask:${dep.id}:${n}`)
    }
  }
  // B's plan is later than A's needed-by date: both PMs are told once per planned date (§6.4).
  if (dep.neededBy && out.state === 'waiting') {
    const plan = await planDate(tx, dep)
    if (plan && plan.date > dep.neededBy && dep.planLateFor !== plan.date) {
      const waitingName = await nameOf(tx, dep.waitingProjectId)
      const title = `${providerName} วางแผนไว้${plan.version ? `รุ่น ${plan.version} ` : ''}(${plan.date}) แต่ ${waitingName} ต้องการภายใน ${dep.neededBy}`
      await tell(title, r?.title ?? '', `xp-plan:${dep.id}:${plan.date}`, [...new Set([...(await waitingSide(tx, dep)), ...(await pmsOf(tx, dep.providerProjectId))])])
      await tx.update(crossDependencies).set({ planLateFor: plan.date }).where(eq(crossDependencies.id, dep.id))
    }
  }

  if (out.state === dep.state && (out.state !== 'blocked' || out.reason === dep.blockedReason)) return false
  if (out.state === 'waiting') {
    // Reopened in B (a rejected request back in triage): waiting again.
    await tx.update(crossDependencies).set({ state: 'waiting', blockedReason: null, updatedAt: new Date() }).where(eq(crossDependencies.id, dep.id))
    return false
  }
  const both = async (type: 'dependency.met' | 'dependency.blocked' | 'dependency.dropped', reason: string | null, payload: Record<string, unknown>) => {
    await recordEvent(ctx, { type, projectId: dep.waitingProjectId, workItemId: dep.waitingWorkItemId, taskId: null, reason, actorKind: 'system', payload: { dependencyId: dep.id, requestId: dep.requestId, ...payload } })
    await recordEvent(ctx, { type, projectId: dep.providerProjectId, workItemId: null, taskId: null, requestId: dep.requestId, reason, actorKind: 'system', payload: { dependencyId: dep.id, ...payload } })
  }
  if (out.state === 'blocked') {
    await tx.update(crossDependencies).set({ state: 'blocked', blockedReason: out.reason, availableIn: r?.crossProject?.availableIn ?? null, updatedAt: new Date() }).where(eq(crossDependencies.id, dep.id))
    await both('dependency.blocked', out.reason, {})
    const why = out.reason === 'work_cancelled' ? 'งานที่รับไว้ถูกยกเลิก' : out.reason === 'work_gone' ? 'งานที่รับไว้ไม่มีแล้ว' : out.reason
    const available = r?.crossProject?.availableIn ? `มีอยู่แล้วในรุ่น ${r.crossProject.availableIn}` : ''
    await tell(`${providerName} ไม่ดำเนินการตามคำขอ ${label}`, [available, why].filter(Boolean).join('\n'), `xp-blocked:${dep.id}:${out.reason.slice(0, 40)}`)
    return false
  }
  if (out.state === 'dropped') {
    await tx.update(crossDependencies).set({ state: 'dropped', metReason: out.reason, updatedAt: new Date() }).where(eq(crossDependencies.id, dep.id))
    await both('dependency.dropped', out.reason, {})
    if (dep.waitingPhaseId) await releaseProjectHold(ctx, dep.waitingPhaseId, dep.waitingWorkItemId)
    return false
  }
  await tx.update(crossDependencies).set({ state: 'met', metAt: new Date(), metBy: null, metReleaseId: out.releaseId, blockedReason: null, updatedAt: new Date() }).where(eq(crossDependencies.id, dep.id))
  const [rel] = out.releaseId ? await tx.select({ version: releases.version }).from(releases).where(eq(releases.id, out.releaseId)) : []
  await both('dependency.met', null, { condition: dep.condition, version: rel?.version ?? null })
  // The coordinator on: the phase goes on now. Off: A's PM resumes it (เริ่มเฟสต่อ), after an upgrade if needed.
  if (dep.waitingPhaseId && (await coordinatorOn(tx, dep.waitingProjectId))) await releaseProjectHold(ctx, dep.waitingPhaseId, dep.waitingWorkItemId)
  await tell(`${providerName}${rel ? ` ${rel.version}` : ''} ส่งมอบตามคำขอ ${label} แล้ว`, r?.title ?? '', `xp-met:${dep.id}`)
  return true
}

/** Posts the delivered card (§10.4) in the chat of the person who sent the wait. */
async function postDelivered(deps: WorkDeps, depId: string): Promise<void> {
  const [dep] = await deps.db.select().from(crossDependencies).where(eq(crossDependencies.id, depId))
  if (!dep?.createdBy) return
  const me = await personAsMe(deps.db, dep.createdBy)
  if (!me?.isStaff) return
  // The sender no longer in A gets no card (review L1).
  if (!(await canSeeProject(deps.db, me, dep.waitingProjectId))) return
  const conversationId = await ensurePersonalConversation(deps.db, me)
  const [r] = await deps.db.select({ number: requests.number, title: requests.title }).from(requests).where(eq(requests.id, dep.requestId))
  const text = clip(`${await nameOf(deps.db, dep.providerProjectId)} ส่งมอบตามคำขอ ${r ? requestLabel(r.number) : ''} แล้ว: ${r?.title ?? ''}`, 400)
  await runWork(deps, { id: null, kind: 'system' }, (ctx) => postMessage(ctx, { conversationId, authorKind: 'system', authorId: null, text, actions: [{ type: 'xp_delivered', dependencyId: dep.id }] }))
}

/** Job `xp-deps-check` (`id`: the provider project): every open wait on it, looked at again. Returns how many changed to met. */
export async function checkProviderDependencies(deps: WorkDeps, providerProjectId: string): Promise<number> {
  const open = await deps.db
    .select({ id: crossDependencies.id })
    .from(crossDependencies)
    .where(and(eq(crossDependencies.providerProjectId, providerProjectId), inArray(crossDependencies.state, OPEN)))
    .orderBy(asc(crossDependencies.createdAt))
  let met = 0
  for (const { id } of open) {
    try {
      if (await runWork(deps, { id: null, kind: 'system' }, (ctx) => checkOne(ctx, id))) {
        met++
        await postDelivered(deps, id).catch((err) => console.error(`xp-deps: delivered card for ${id} failed`, err))
      }
    } catch (err) {
      console.error(`xp-deps-check: ${id} failed`, err)
    }
  }
  return met
}

/**
 * Job `xp-deps-daily` (08:00 Asia/Bangkok): every open wait looked at again (a safety net for missed events, and B's
 * plan against the needed-by date), and a needed-by date that passed is recorded and told to both PMs once (§6.4).
 */
export async function dailyDependencies(deps: WorkDeps, now = new Date()): Promise<{ checked: number; late: number }> {
  const providers = await deps.db.selectDistinct({ id: crossDependencies.providerProjectId }).from(crossDependencies).where(inArray(crossDependencies.state, OPEN))
  let checked = 0
  for (const p of providers) {
    await checkProviderDependencies(deps, p.id)
    checked++
  }
  const late = await deps.db
    .select({ id: crossDependencies.id })
    .from(crossDependencies)
    .where(and(inArray(crossDependencies.state, OPEN), lt(crossDependencies.neededBy, today(now)), isNull(crossDependencies.lateNotifiedAt)))
  for (const { id } of late) {
    await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
      const [dep] = await ctx.tx.select().from(crossDependencies).where(eq(crossDependencies.id, id)).for('update')
      if (!dep || dep.lateNotifiedAt || !OPEN.includes(dep.state as XpDependencyState)) return
      await ctx.tx.update(crossDependencies).set({ lateNotifiedAt: new Date() }).where(eq(crossDependencies.id, dep.id))
      const [r] = await ctx.tx.select({ number: requests.number, title: requests.title }).from(requests).where(eq(requests.id, dep.requestId))
      const payload = { dependencyId: dep.id, requestId: dep.requestId, neededBy: dep.neededBy }
      await recordEvent(ctx, { type: 'dependency.late', projectId: dep.waitingProjectId, workItemId: dep.waitingWorkItemId, taskId: null, actorKind: 'system', payload })
      await recordEvent(ctx, { type: 'dependency.late', projectId: dep.providerProjectId, workItemId: null, taskId: null, requestId: dep.requestId, actorKind: 'system', payload })
      const title = `เลยวันที่ต้องการ (${dep.neededBy}) แล้ว: ${await nameOf(ctx.tx, dep.waitingProjectId)} ยังรอ ${await nameOf(ctx.tx, dep.providerProjectId)} ${r ? requestLabel(r.number) : ''}`
      for (const personId of new Set([...(await waitingSide(ctx.tx, dep)), ...(await pmsOf(ctx.tx, dep.providerProjectId))])) {
        await notify(ctx, { personId, kind: 'project_relation', title: clip(title, 200), body: r?.title ?? '', link: itemLink(dep), dedupeKey: `xp-late:${dep.id}` })
      }
    })
  }
  return { checked, late: late.length }
}

/* ---------- A's actions on a wait ---------- */

async function lockDep(tx: Tx, me: Me, id: string): Promise<DepRow> {
  const [dep] = await tx.select().from(crossDependencies).where(eq(crossDependencies.id, id)).for('update')
  if (!dep || !(await canSeeProject(tx, me, dep.waitingProjectId))) throw notFound()
  if (!(await mayBlock(tx, me, dep.waitingProjectId))) throw forbidden()
  return dep
}

/** A person in A marks a wait met (B shipped it outside Yoda, a workaround, the version B named, deployed). */
export async function markDependencyMet(ctx: WorkCtx, me: Me, id: string, reason: string): Promise<void> {
  const dep = await lockDep(ctx.tx, me, id)
  if (!OPEN.includes(dep.state as XpDependencyState)) throw invalidState('dependency_closed')
  await ctx.tx.update(crossDependencies).set({ state: 'met', metAt: new Date(), metBy: me.id, metReason: reason, updatedAt: new Date() }).where(eq(crossDependencies.id, dep.id))
  const payload = { dependencyId: dep.id, requestId: dep.requestId, byHand: true }
  await recordEvent(ctx, { type: 'dependency.met', projectId: dep.waitingProjectId, workItemId: dep.waitingWorkItemId, taskId: null, reason, payload })
  // A's own words stay in A (review L2): B's timeline only learns that A marked it by hand.
  await recordEvent(ctx, { type: 'dependency.met', projectId: dep.providerProjectId, workItemId: null, taskId: null, requestId: dep.requestId, reason: 'by_hand', payload })
  if (dep.waitingPhaseId) await releaseProjectHold(ctx, dep.waitingPhaseId, dep.waitingWorkItemId)
}

/**
 * A stops waiting (ยกเลิกการรอ): the hold goes. With `withdraw`, the request in B is withdrawn too while B has not
 * decided it; otherwise B's triagers see that the requester no longer needs it. Nothing in B is cancelled by A.
 */
export async function dropDependency(ctx: WorkCtx, me: Me, id: string, v: { reason: string; withdraw: boolean }): Promise<{ withdrawn: boolean }> {
  const dep = await lockDep(ctx.tx, me, id)
  if (!OPEN.includes(dep.state as XpDependencyState)) throw invalidState('dependency_closed')
  await dropOne(ctx, dep, v.reason || 'dropped')
  // Withdrawn only while B has not decided (review L6); once B has, the wait is dropped alone and the caller is told.
  let withdrawn = false
  if (v.withdraw) {
    const [r] = await ctx.tx.select({ state: requests.state }).from(requests).where(eq(requests.id, dep.requestId))
    if (r && UNDECIDED.includes(r.state as RequestState)) {
      await withdrawForProject(ctx, me, dep.requestId)
      withdrawn = true
    }
  }
  if (dep.waitingPhaseId) await releaseProjectHold(ctx, dep.waitingPhaseId, dep.waitingWorkItemId)
  return { withdrawn }
}

/** The reasons a drop is recorded under on B's timeline; anything else is A's own words and stays in A (review L2). */
const DROP_CODES = new Set(['dropped', 'resent', 'item_cancelled', 'phase_cancelled', 'phase_removed', 'request_withdrawn', 'withdrawn'])

async function dropOne(ctx: WorkCtx, dep: DepRow, reason: string): Promise<void> {
  await ctx.tx.update(crossDependencies).set({ state: 'dropped', metReason: reason, updatedAt: new Date() }).where(eq(crossDependencies.id, dep.id))
  const payload = { dependencyId: dep.id, requestId: dep.requestId }
  await recordEvent(ctx, { type: 'dependency.dropped', projectId: dep.waitingProjectId, workItemId: dep.waitingWorkItemId, taskId: null, reason, payload })
  await recordEvent(ctx, { type: 'dependency.dropped', projectId: dep.providerProjectId, workItemId: null, taskId: null, requestId: dep.requestId, reason: DROP_CODES.has(reason) ? reason : 'dropped', payload })
}

const UNDECIDED: RequestState[] = ['new', 'triaging', 'needs_info', 'ready', 'deferred', 'parked']

/** A withdraws its request in B (PM, SA or DEV of A, or the requester) while B has not decided it. */
export async function withdrawForProject(ctx: WorkCtx, me: Me, requestId: string): Promise<void> {
  const [r] = await ctx.tx.select().from(requests).where(eq(requests.id, requestId)).for('update')
  const from = r?.source === 'project' ? RequestSourceRef.safeParse(r.sourceRef).data?.fromProjectId : undefined
  if (!r || !from || !(await canSeeProject(ctx.tx, me, from))) throw notFound()
  const [mine] = await ctx.tx.select({ id: requestRequesters.personId }).from(requestRequesters).where(and(eq(requestRequesters.requestId, r.id), eq(requestRequesters.personId, me.id)))
  if (!mine && !(await mayBlock(ctx.tx, me, from))) throw forbidden()
  if (!UNDECIDED.includes(r.state as RequestState)) throw invalidState()
  await ctx.tx.update(requests).set({ state: 'withdrawn', stateReason: null, stateChangedAt: new Date(), updatedAt: new Date() }).where(eq(requests.id, r.id))
  await recordEvent(ctx, { type: 'request.state_changed', projectId: r.projectId!, workItemId: null, taskId: null, requestId: r.id, reason: 'withdrawn_by_project', payload: { requestId: r.id, from: r.state, to: 'withdrawn' } })
}

/** เริ่มเฟสต่อ: the phase a met wait still holds (the coordinator is off) goes on. */
export async function resumeAfterDependency(ctx: WorkCtx, me: Me, id: string): Promise<void> {
  const dep = await lockDep(ctx.tx, me, id)
  if (dep.state !== 'met' || !dep.waitingPhaseId) throw invalidState('nothing_held')
  if (!(await releaseProjectHold(ctx, dep.waitingPhaseId, dep.waitingWorkItemId))) throw invalidState('nothing_held')
  await recordEvent(ctx, { type: 'dependency.resumed', projectId: dep.waitingProjectId, workItemId: dep.waitingWorkItemId, taskId: null, payload: { dependencyId: dep.id, phaseId: dep.waitingPhaseId } })
}

/** A's work no longer needs it (its item, or the phase, cancelled): the waits are dropped and their senders asked about B. */
async function dropForCancelled(ctx: WorkCtx, where: { itemId: string; phaseId?: string }): Promise<void> {
  const rows = await ctx.tx
    .select()
    .from(crossDependencies)
    .where(and(eq(crossDependencies.waitingWorkItemId, where.itemId), where.phaseId ? eq(crossDependencies.waitingPhaseId, where.phaseId) : undefined, inArray(crossDependencies.state, OPEN)))
    .for('update')
  for (const dep of rows) await dropWithNotice(ctx, dep, where.phaseId ? 'phase_cancelled' : 'item_cancelled')
}

/** Drops a wait A's work no longer needs, and asks its sender whether to withdraw the request while B has not decided. */
async function dropWithNotice(ctx: WorkCtx, dep: DepRow, code: 'phase_cancelled' | 'item_cancelled' | 'phase_removed'): Promise<void> {
  await dropOne(ctx, dep, code)
  const [r] = await ctx.tx.select({ number: requests.number, state: requests.state }).from(requests).where(eq(requests.id, dep.requestId))
  const undecided = !!r && UNDECIDED.includes(r.state as RequestState)
  if (code === 'phase_removed') {
    // A re-plan removed the phase that waited (re-review R2): A's side is told whatever B's state, so the new plan can
    // wait again if it still needs B's work; the withdraw question goes with it while B has not decided.
    const providerName = await nameOf(ctx.tx, dep.providerProjectId)
    const label = r ? requestLabel(r.number) : ''
    const body = ['ถ้างานตามแผนใหม่ยังต้องรอ ส่งคำขอใหม่โดยผูกกับเฟสใหม่', undecided ? 'ถ้าไม่ต้องการแล้ว ถอนคำขอได้ที่แท็บคำขอ (ขาออก)' : ''].filter(Boolean).join('\n')
    for (const personId of await waitingSide(ctx.tx, dep)) {
      await notify(ctx, { personId, kind: 'project_relation', title: clip(`เลิกรอ ${providerName} ตามคำขอ ${label} แล้ว: เฟสที่รอถูกนำออกจากแผน`, 200), body, link: itemLink(dep), dedupeKey: `xp-phase-removed:${dep.id}` })
    }
    return
  }
  const sender = dep.createdBy ? await personAsMe(ctx.tx, dep.createdBy) : null
  // Only a sender still in A is asked (review L1).
  if (sender && r && undecided && (await canSeeProject(ctx.tx, sender, dep.waitingProjectId))) {
    const providerName = await nameOf(ctx.tx, dep.providerProjectId)
    await notify(ctx, {
      personId: sender.id,
      kind: 'project_relation',
      title: clip(`งานที่รอ ${providerName} ถูกยกเลิก: ถอนคำขอ ${requestLabel(r.number)} ด้วยไหม`, 200),
      body: 'ทีมนั้นจะเห็นว่าผู้ขอไม่ต้องการแล้ว ถอนคำขอได้ที่แท็บคำขอ (ขาออก)',
      link: `/projects/${dep.waitingProjectId}?tab=requests&xp=out`,
      dedupeKey: `xp-cancelled:${dep.id}`,
    })
  }
}

/* ---------- event hooks ---------- */

/** B's events that may meet or block a wait: the check runs after the commit, in a job per provider project. */
onRecordedEvent(['request.state_changed', 'request.converted', 'code.mr_merged', 'work_item.done', 'work_item.cancelled', 'work_item.reopened', 'release.released'], async (ctx, e) => {
  const [open] = await ctx.tx
    .select({ id: crossDependencies.id })
    .from(crossDependencies)
    .where(and(eq(crossDependencies.providerProjectId, e.projectId), inArray(crossDependencies.state, OPEN)))
    .limit(1)
  if (open && !ctx.jobs.some((j) => j.name === 'xp-deps-check' && j.id === e.projectId)) ctx.jobs.push({ name: 'xp-deps-check', id: e.projectId })
})

/** A's work cancelled (the item, or one waiting phase): its waits are dropped. */
onRecordedEvent(['work_item.cancelled', 'work_item.phase_cancelled'], async (ctx, e) => {
  if (!e.workItemId) return
  const phaseId = e.type === 'work_item.phase_cancelled' && typeof e.payload?.phaseId === 'string' ? e.payload.phaseId : undefined
  if (e.type === 'work_item.phase_cancelled' && !phaseId) return
  await dropForCancelled(ctx, { itemId: e.workItemId, phaseId })
})

/**
 * A's phases re-planned (review L5): a removed phase's waits are found by the check of their provider, after the
 * commit (some re-plans record their event before deleting the phases).
 */
onRecordedEvent(['work_item.phases_changed', 'work_item.phase_plan_confirmed', 'work_item.phase_plan_single', 'work_item.repos_planned', 'work_item.workflow_switched'], async (ctx, e) => {
  if (!e.workItemId) return
  const providers = await ctx.tx
    .selectDistinct({ id: crossDependencies.providerProjectId })
    .from(crossDependencies)
    .where(and(eq(crossDependencies.waitingWorkItemId, e.workItemId), eq(crossDependencies.phaseScoped, true), inArray(crossDependencies.state, OPEN)))
  for (const p of providers) if (!ctx.jobs.some((j) => j.name === 'xp-deps-check' && j.id === p.id)) ctx.jobs.push({ name: 'xp-deps-check', id: p.id })
})

/* ---------- reading ---------- */

/** What A may see of B's work: its state, step (the requester's name for it), target date and target release. */
async function providerWork(db: Conn, itemId: string): Promise<XpProviderWork | null> {
  const [row] = await db
    .select({ state: workItems.state, step: workItems.currentStepKey, targetDate: workItems.targetDate, def: workflowTemplates.definition })
    .from(workItems)
    .innerJoin(workflowTemplates, eq(workflowTemplates.id, workItems.templateId))
    .where(eq(workItems.id, itemId))
  if (!row) return null
  const steps = ((row.def as { steps?: { key: string; name: { th: string; en: string }; requesterName?: { th: string; en: string } }[] }).steps ?? [])
  const step = steps.find((s) => s.key === row.step)
  const family = await itemFamily(db, itemId)
  const planned = await db
    .select({ version: releases.version, targetDate: releases.targetDate, state: releases.state })
    .from(releaseItems)
    .innerJoin(releases, eq(releases.id, releaseItems.releaseId))
    .where(and(inArray(releaseItems.workItemId, family), ne(releases.state, 'released')))
    .orderBy(asc(releases.targetDate))
  return { state: row.state, stepName: step ? (step.requesterName ?? step.name) : null, targetDate: row.targetDate, targetRelease: planned[0] ?? null }
}

/** The plain history A reads: B's request states over time. */
async function historyOf(db: Conn, requestId: string): Promise<{ at: string; state: MyRequestState }[]> {
  const rows = await db
    .select({ type: events.type, payload: events.payload, at: events.createdAt })
    .from(events)
    .where(and(eq(events.requestId, requestId), inArray(events.type, ['request.filed', 'request.state_changed'])))
    .orderBy(asc(events.createdAt), asc(events.id))
  const out: { at: string; state: MyRequestState }[] = []
  for (const r of rows) {
    const to = r.type === 'request.filed' ? 'new' : (r.payload as { to?: string }).to
    if (!to) continue
    const state = myRequestState(to as RequestState)
    if (out.at(-1)?.state !== state) out.push({ at: r.at.toISOString(), state })
  }
  return out
}

const notesIn = (rel: { changelogTh: string; changelogEn: string }, l: LanguageSettings) => (l.team === 'en' ? rel.changelogEn || rel.changelogTh : rel.changelogTh || rel.changelogEn)

async function toViews(deps: Pick<WorkDeps, 'db' | 'config'>, me: Me, rows: DepRow[]): Promise<XpDependencyView[]> {
  const db = deps.db
  const out: XpDependencyView[] = []
  for (const dep of rows) {
    const r = await followRequest(db, dep.requestId)
    const [own] = await db.select().from(requests).where(eq(requests.id, dep.requestId))
    if (!own) continue
    const [item] = await db.select({ title: workItems.title }).from(workItems).where(eq(workItems.id, dep.waitingWorkItemId))
    const [phase] = dep.waitingPhaseId ? await db.select({ title: workItemPhases.title, holdReason: workItemPhases.holdReason }).from(workItemPhases).where(eq(workItemPhases.id, dep.waitingPhaseId)) : []
    const shown = r ?? own
    const [question] =
      shown.state === 'needs_info'
        ? await db.select({ text: requestMessages.text }).from(requestMessages).where(and(eq(requestMessages.requestId, shown.id), eq(requestMessages.kind, 'question'))).orderBy(desc(requestMessages.createdAt)).limit(1)
        : []
    let delivered: XpDependencyView['delivered'] = null
    if (dep.state === 'met') {
      const [rel] = dep.metReleaseId ? await db.select().from(releases).where(eq(releases.id, dep.metReleaseId)) : []
      delivered = rel ? { version: rel.version, notes: notesIn(rel, await projectLanguages(db, deps.config, dep.waitingProjectId)) } : { version: null, notes: '' }
    }
    const [metBy] = dep.metBy ? await db.select({ name: people.displayName }).from(people).where(eq(people.id, dep.metBy)) : []
    out.push(
      XpDependencyView.parse({
        id: dep.id,
        state: dep.state,
        condition: dep.condition,
        versionRange: dep.versionRange,
        neededBy: dep.neededBy,
        late: OPEN.includes(dep.state as XpDependencyState) && !!dep.neededBy && dep.neededBy < today(),
        waiting: { projectId: dep.waitingProjectId, projectName: await nameOf(db, dep.waitingProjectId), workItemId: dep.waitingWorkItemId, title: item?.title ?? '', phaseId: dep.waitingPhaseId, phaseTitle: phase?.title ?? null },
        provider: { projectId: dep.providerProjectId, projectName: await nameOf(db, dep.providerProjectId) },
        request: {
          id: own.id,
          number: own.number,
          title: own.title,
          state: myRequestState(shown.state as RequestState),
          reason: ['rejected', 'deferred', 'parked'].includes(shown.state) ? shown.stateReason : null,
          deferUntil: shown.state === 'deferred' ? shown.deferUntil : null,
          question: question?.text ?? null,
          availableIn: dep.availableIn ?? shown.crossProject?.availableIn ?? null,
        },
        providerWork: shown.state === 'converted' && shown.workItemId ? await providerWork(db, shown.workItemId) : null,
        delivered,
        blockedReason: dep.blockedReason,
        metAt: iso(dep.metAt),
        metReason: dep.metReason,
        metByName: metBy?.name ?? null,
        held: dep.state === 'met' && phase?.holdReason === WAITING_ON_PROJECT && !(dep.waitingPhaseId && (await phaseWaitsOnProject(db, dep.waitingPhaseId))),
        canAct: await mayBlock(db, me, dep.waitingProjectId),
        history: await historyOf(db, own.id),
        createdAt: dep.createdAt.toISOString(),
      }),
    )
  }
  return out
}

/** `GET /work-items/:id/dependencies`: what the item (and its phases) waits on in other projects; members of A. */
export async function itemDependencies(deps: Pick<WorkDeps, 'db' | 'config'>, me: Me, itemId: string): Promise<XpDependencyView[]> {
  const [item] = await deps.db.select({ projectId: workItems.projectId }).from(workItems).where(eq(workItems.id, itemId))
  if (!item || !me.isStaff || !(await canSeeProject(deps.db, me, item.projectId))) throw notFound()
  const rows = await deps.db.select().from(crossDependencies).where(eq(crossDependencies.waitingWorkItemId, itemId)).orderBy(asc(crossDependencies.createdAt))
  return toViews(deps, me, rows)
}

/** `GET /xp-dependencies/:id` (the delivered card): members of A. */
export async function getDependency(deps: Pick<WorkDeps, 'db' | 'config'>, me: Me, id: string): Promise<XpDependencyView> {
  const [dep] = await deps.db.select().from(crossDependencies).where(eq(crossDependencies.id, id))
  if (!dep || !me.isStaff || !(await canSeeProject(deps.db, me, dep.waitingProjectId))) throw notFound()
  return (await toViews(deps, me, [dep]))[0]!
}

const fromProjectOf = (r: RequestRow) => (r.source === 'project' ? (RequestSourceRef.safeParse(r.sourceRef).data?.fromProjectId ?? null) : null)

/** The waits on some of B's requests, as B may see them: A's item title and target date, the needed-by date. */
async function waitsOn(db: Conn, requestIds: string[]): Promise<Map<string, { title: string; targetDate: string | null; neededBy: string | null; waitingProjectId: string; state: string }[]>> {
  const out = new Map<string, { title: string; targetDate: string | null; neededBy: string | null; waitingProjectId: string; state: string }[]>()
  if (!requestIds.length) return out
  const rows = await db
    .select({ requestId: crossDependencies.requestId, title: workItems.title, targetDate: workItems.targetDate, neededBy: crossDependencies.neededBy, waitingProjectId: crossDependencies.waitingProjectId, state: crossDependencies.state })
    .from(crossDependencies)
    .innerJoin(workItems, eq(workItems.id, crossDependencies.waitingWorkItemId))
    .where(inArray(crossDependencies.requestId, requestIds))
    .orderBy(asc(crossDependencies.createdAt))
  for (const r of rows) out.set(r.requestId, [...(out.get(r.requestId) ?? []), r])
  return out
}

/** For B's inbox: the cross-project part of its requests from other projects (fills `InboxRequest.crossProject`). */
export async function inboxDetails(db: Conn, rows: RequestRow[]): Promise<Map<string, XpInboxDetails>> {
  const xp = rows.filter((r) => r.source === 'project' && r.crossProject && fromProjectOf(r))
  const out = new Map<string, XpInboxDetails>()
  if (!xp.length) return out
  const fromIds = [...new Set(xp.map((r) => fromProjectOf(r)!))]
  const names = new Map((await db.select({ id: projects.id, name: projects.name }).from(projects).where(inArray(projects.id, fromIds))).map((p) => [p.id, p.name]))
  const waits = await waitsOn(db, xp.map((r) => r.id))
  for (const r of xp) {
    const cp = r.crossProject!
    const from = fromProjectOf(r)!
    out.set(r.id, {
      fromProject: { id: from, name: names.get(from) ?? '' },
      reason: cp.reason,
      acceptance: cp.acceptance,
      interface: cp.interface,
      neededBy: cp.neededBy,
      condition: cp.condition,
      versionRange: cp.versionRange,
      blocks: (waits.get(r.id) ?? []).filter((w) => w.state !== 'dropped').map((w) => ({ title: w.title, targetDate: w.targetDate, neededBy: w.neededBy })),
    })
  }
  return out
}

/** Fills `crossProject` on inbox rows (called by the inbox reader). */
export async function withCrossProject(db: Conn, rows: RequestRow[], views: InboxRequest[]): Promise<InboxRequest[]> {
  const details = await inboxDetails(db, rows)
  return details.size ? views.map((v) => ({ ...v, crossProject: details.get(v.id) ?? null })) : views
}

/** `GET /projects/:id/xp-requests`: the incoming and outgoing panel (§10.2); members and admins. */
export async function xpPanels(db: Db, me: Me, projectId: string): Promise<XpPanels> {
  if (!me.isStaff || !(await canSeeProject(db, me, projectId))) throw notFound()
  const recent = or(inArray(requests.state, [...UNDECIDED]), sql`${requests.stateChangedAt} > now() - interval '30 days'`, and(eq(requests.state, 'converted'), sql`${requests.stateChangedAt} > now() - interval '180 days'`))

  const inRows = await db.select().from(requests).where(and(eq(requests.projectId, projectId), eq(requests.source, 'project'), recent)).orderBy(desc(requests.createdAt)).limit(200)
  const inWaits = await waitsOn(db, inRows.map((r) => r.id))
  const fromIds = [...new Set(inRows.flatMap((r) => (fromProjectOf(r) ? [fromProjectOf(r)!] : [])))]
  const fromNames = new Map(fromIds.length ? (await db.select({ id: projects.id, name: projects.name }).from(projects).where(inArray(projects.id, fromIds))).map((p) => [p.id, p.name]) : [])
  const incoming: XpIncomingRow[] = inRows
    .filter((r) => fromProjectOf(r))
    .map((r) => {
      const waits = inWaits.get(r.id) ?? []
      const live = waits.filter((w) => w.state !== 'dropped')
      return {
        requestId: r.id,
        number: r.number,
        title: r.title,
        state: r.state as RequestState,
        fromProject: { id: fromProjectOf(r)!, name: fromNames.get(fromProjectOf(r)!) ?? '' },
        blocks: live.map((w) => ({ title: w.title, targetDate: w.targetDate, neededBy: w.neededBy })),
        waitingProjects: new Set(live.map((w) => w.waitingProjectId)).size,
        neededBy: r.crossProject?.neededBy ?? null,
        noLongerNeeded: waits.length > 0 && !live.length,
        createdAt: r.createdAt.toISOString(),
      }
    })
    .sort((a, b) => b.waitingProjects - a.waitingProjects || b.createdAt.localeCompare(a.createdAt))

  const outRows = await db
    .select()
    .from(requests)
    .where(and(eq(requests.source, 'project'), sql`${requests.sourceRef}->>'fromProjectId' = ${projectId}`, recent))
    .orderBy(desc(requests.createdAt))
    .limit(200)
  const toIds = [...new Set(outRows.flatMap((r) => (r.projectId ? [r.projectId] : [])))]
  const toNames = new Map(toIds.length ? (await db.select({ id: projects.id, name: projects.name }).from(projects).where(inArray(projects.id, toIds))).map((p) => [p.id, p.name]) : [])
  const deps = outRows.length
    ? await db
        .select({ d: crossDependencies, title: workItems.title, phaseTitle: workItemPhases.title })
        .from(crossDependencies)
        .innerJoin(workItems, eq(workItems.id, crossDependencies.waitingWorkItemId))
        .leftJoin(workItemPhases, eq(workItemPhases.id, crossDependencies.waitingPhaseId))
        .where(inArray(crossDependencies.requestId, outRows.map((r) => r.id)))
    : []
  const answerer = await mayBlock(db, me, projectId)
  const outgoing: XpOutgoingRow[] = []
  for (const r of outRows) {
    const [question] =
      r.state === 'needs_info'
        ? await db.select({ text: requestMessages.text }).from(requestMessages).where(and(eq(requestMessages.requestId, r.id), eq(requestMessages.kind, 'question'))).orderBy(desc(requestMessages.createdAt)).limit(1)
        : []
    const [mine] = await db.select({ id: requestRequesters.personId }).from(requestRequesters).where(and(eq(requestRequesters.requestId, r.id), eq(requestRequesters.personId, me.id)))
    outgoing.push({
      requestId: r.id,
      number: r.number,
      title: r.title,
      toProject: { id: r.projectId ?? '', name: toNames.get(r.projectId ?? '') ?? '' },
      state: myRequestState(r.state as RequestState),
      question: question?.text ?? null,
      reason: ['rejected', 'deferred', 'parked'].includes(r.state) ? r.stateReason : null,
      providerWork: r.state === 'converted' && r.workItemId ? await providerWork(db, r.workItemId) : null,
      waiting: deps
        .filter((x) => x.d.requestId === r.id)
        .map((x) => ({ dependencyId: x.d.id, workItemId: x.d.waitingWorkItemId, title: x.title, phaseTitle: x.phaseTitle ?? null, state: x.d.state as XpDependencyState })),
      neededBy: r.crossProject?.neededBy ?? null,
      canAnswer: answerer || !!mine,
      createdAt: r.createdAt.toISOString(),
    })
  }
  // B asked back first.
  outgoing.sort((a, b) => Number(b.state === 'needs_info') - Number(a.state === 'needs_info') || b.createdAt.localeCompare(a.createdAt))
  return { incoming, outgoing }
}

/** May `me` answer B's question on this request for A (§5.3: any PM, SA or DEV of A)? */
export async function mayAnswerForProject(db: Conn, me: Me, r: RequestRow): Promise<boolean> {
  const from = fromProjectOf(r)
  return !!from && (await canSeeProject(db, me, from)) && (await mayBlock(db, me, from))
}
