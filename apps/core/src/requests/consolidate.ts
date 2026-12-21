import {
  MAX_REQUEST_LABELS,
  matrixPriority,
  Priority,
  type Me,
  type RequestBulk,
  type RequestBulkAction,
  type RequestBulkResult,
  type RequestConvertMany,
  type RequestConvertedMany,
  type RequestMerge,
  type RequestPart,
  type RequestState,
} from '@yoda/shared'
import { randomUUID } from 'node:crypto'
import { refuseThaiIds } from './sensitive.js'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { HttpError, invalidState, notFound, projectRequired } from '../auth/plugin.js'
import type { Tx } from '../db/client.js'
import { people, phasePlans, projects, requestLinks, requestRequesters, requests, workItemPhases, type RequestMergeUndo } from '../db/schema.js'
import { notify } from '../notifications/service.js'
import { runWork, recordEvent, type WorkCtx, type WorkDeps } from '../work/context.js'
import { definitionOf, lockItem } from '../work/engine.js'
import { repeatStepOf } from '../work/phases.js'
import { usableLabelIds } from './labels.js'
import {
  acceptSuggestion,
  askRequester,
  convertRequest,
  deferRequest,
  inboxLink,
  inboxProject,
  lockRequest,
  markReady,
  notifyRequesters,
  parkRequest,
  patchRequest,
  recordRequestEvent,
  rejectRequest,
  requestAccess,
  requestLabel,
  requesterIds,
  requireAccess,
  setState,
  triagers,
  UNDECIDED,
  type RequestRow,
} from './service.js'

/**
 * Request triage phase C (1.113.0, docs/design/request-triage.md §9–§11): merge several requests into one and undo it,
 * split one into several and undo it, move one to another project's inbox, assign the person who triages it, the bulk
 * actions of the inbox, and converting many requests at once (one work item each, or one work item with a phase per
 * request). Every change is the request's own event, so each request's history stays complete.
 */

const bad = (reason: string) => new HttpError(422, { error: 'invalid_state', reason })
const PRIORITY_RANK = Priority.options
const highest = (ps: string[]) => ps.reduce((a, b) => (PRIORITY_RANK.indexOf(b as Priority) > PRIORITY_RANK.indexOf(a as Priority) ? b : a), 'low')
const today = () => new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10)

/** Locks requests in id order (two merges of overlapping requests never wait on each other in a circle). */
async function lockAll(tx: Tx, ids: string[]): Promise<Map<string, RequestRow>> {
  const out = new Map<string, RequestRow>()
  for (const id of [...new Set(ids)].sort()) out.set(id, await lockRequest(tx, id))
  return out
}

/** A request between projects (1.109.0) has its own relation and dependency: it is never merged, split or moved. */
function requireOwn(r: RequestRow): void {
  if (r.crossProject || r.source === 'project') throw bad('cross_project')
}

// ---------------------------------------------------------------------------------------------------------------
// Merge (§9.1)

/**
 * The others join the primary (D4: a triager of every one). They must wait in the same inbox and be undecided. Their
 * requesters become co-requesters of the primary (role `merged`), their files and labels join it, impact and urgency
 * become the highest given (so the priority is the highest, unless a PM pinned the primary's), and each becomes
 * `merged` with what the merge changed kept on it, so it can be undone until the primary is decided.
 */
export async function mergeRequests(ctx: WorkCtx, me: Me, input: RequestMerge): Promise<void> {
  const { tx } = ctx
  const ids = [input.primaryId, ...input.otherIds]
  if (new Set(ids).size !== ids.length) throw bad('duplicate_ids')
  const rows = await lockAll(tx, ids)
  const primary = rows.get(input.primaryId)!
  const others = input.otherIds.map((id) => rows.get(id)!)
  for (const r of rows.values()) {
    await requireAccess(tx, me, r, 'triage')
    if (!UNDECIDED.includes(r.state)) throw invalidState()
    requireOwn(r)
    if (r.projectId !== primary.projectId) throw bad('other_inbox')
  }
  // The text the triager wrote for the merged request carries no national ID (N2).
  refuseThaiIds(input.title, input.summary)
  const had = new Set(await requesterIds(tx, primary.id))
  const labels = [...primary.labelIds]
  const files = [...primary.attachmentIds]
  // §9.1: the highest priority of them all; impact and urgency the highest given, so the matrix agrees.
  const all = [primary, ...others]
  const levels = (k: 'impact' | 'urgency') => {
    const v = all.map((r) => r[k]).filter((x): x is number => x !== null)
    return v.length ? Math.max(...v) : null
  }
  const impact = levels('impact')
  const urgency = levels('urgency')
  const priority = primary.priorityOverride ? primary.priority : impact !== null && urgency !== null ? matrixPriority(impact, urgency) : highest(all.map((r) => r.priority))
  const snapshot = {
    mergeId: randomUUID(),
    before: { title: primary.title, summary: primary.summary, impact: primary.impact, urgency: primary.urgency, priority: primary.priority },
    after: { title: input.title ?? primary.title, summary: input.summary ?? primary.summary, impact, urgency, priority },
  }
  for (const o of others) {
    const undo: RequestMergeUndo = { fromState: o.state, deferUntil: o.deferUntil, stateReason: o.stateReason, requesters: [], attachmentIds: [], labelIds: [], primary: snapshot }
    const theirs = await tx.select({ id: requestRequesters.personId }).from(requestRequesters).where(eq(requestRequesters.requestId, o.id)).orderBy(asc(requestRequesters.addedAt))
    for (const { id } of theirs) {
      if (had.has(id)) continue
      await tx.insert(requestRequesters).values({ requestId: primary.id, personId: id, role: 'merged' }).onConflictDoNothing()
      had.add(id)
      undo.requesters.push(id)
    }
    for (const f of o.attachmentIds) {
      if (files.includes(f)) continue
      files.push(f)
      undo.attachmentIds.push(f)
    }
    for (const l of o.labelIds) {
      if (labels.includes(l) || labels.length >= MAX_REQUEST_LABELS) continue
      labels.push(l)
      undo.labelIds.push(l)
    }
    await setState(ctx, o, 'merged', { mergedIntoId: primary.id, mergeUndo: undo, deferUntil: null, stateReason: null }, null)
  }
  const set: Partial<typeof requests.$inferInsert> = {
    labelIds: labels,
    attachmentIds: files,
    impact,
    urgency,
    priority,
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.summary !== undefined ? { summary: input.summary } : {}),
    updatedAt: new Date(),
  }
  if (primary.state === 'new') await setState(ctx, primary, 'triaging', set)
  else await tx.update(requests).set(set).where(eq(requests.id, primary.id))
  // The pairs found between them are settled by the merge.
  await tx.delete(requestLinks).where(and(inArray(requestLinks.requestId, ids), inArray(requestLinks.targetRequestId, ids)))
  const projectId = await inboxProject(tx, primary.projectId)
  if (projectId) {
    await recordEvent(ctx, {
      type: 'request.merged',
      projectId,
      workItemId: null,
      taskId: null,
      requestId: primary.id,
      payload: { requestId: primary.id, number: primary.number, merged: others.map((o) => o.id), numbers: others.map((o) => o.number) },
    })
  }
  // The merged text is embedded again, so its similar requests follow what it now says.
  if (input.title !== undefined || input.summary !== undefined) {
    await tx.update(requests).set({ workingText: null }).where(eq(requests.id, primary.id))
    ctx.jobs.push({ name: 'request-suggest', id: primary.id })
  }
  for (const o of others) {
    await notifyRequesters(ctx, o, `คำขอของคุณถูกรวมกับคำขอที่คล้ายกันเป็น ${requestLabel(primary.number)}`, 'เพื่อให้ทีมทำครั้งเดียว คุณจะได้รับความคืบหน้าทุกครั้ง')
  }
}

/**
 * "แยกออก" (§9.1): a merged request comes back on its own, with its requesters, files and labels, while the request it
 * was merged into is still undecided. A person who is also on another request merged into the same primary stays.
 */
export async function unmergeRequest(ctx: WorkCtx, me: Me, id: string): Promise<void> {
  const { tx } = ctx
  const [peek] = await tx.select({ into: requests.mergedIntoId }).from(requests).where(eq(requests.id, id))
  if (!peek) throw notFound()
  if (!peek.into) throw invalidState()
  const rows = await lockAll(tx, [id, peek.into])
  const r = rows.get(id)!
  const primary = rows.get(peek.into)!
  await requireAccess(tx, me, r, 'triage')
  await requireAccess(tx, me, primary, 'triage')
  if (r.state !== 'merged' || !r.mergeUndo || r.mergedIntoId !== primary.id) throw invalidState()
  if (!UNDECIDED.includes(primary.state)) throw invalidState('primary_decided')
  await restoreMerged(ctx, r, primary)
  await notifyRequesters(ctx, r, 'คำขอของคุณถูกแยกออกมาพิจารณาต่างหากอีกครั้ง', `${requestLabel(r.number)}`)
}

/**
 * The undo itself (both rows locked; rights checked by the caller): `r` comes back as it was, the people, files and
 * labels it brought leave the primary, and when it is the last request of its merge the primary's own title, summary,
 * impact, urgency and priority come back where the merge's values are still there.
 */
async function restoreMerged(ctx: WorkCtx, r: RequestRow, primary: RequestRow): Promise<void> {
  const { tx } = ctx
  const undo = r.mergeUndo!
  // People who came with another request still merged into the primary stay on it.
  const siblings = await tx
    .select({ personId: requestRequesters.personId })
    .from(requestRequesters)
    .innerJoin(requests, eq(requests.id, requestRequesters.requestId))
    .where(and(eq(requests.mergedIntoId, primary.id), eq(requests.state, 'merged'), sql`${requests.id} <> ${r.id}`))
  const stay = new Set(siblings.map((s) => s.personId))
  const leave = undo.requesters.filter((p) => !stay.has(p))
  if (leave.length) await tx.delete(requestRequesters).where(and(eq(requestRequesters.requestId, primary.id), inArray(requestRequesters.personId, leave), eq(requestRequesters.role, 'merged')))
  const [now] = await tx.select().from(requests).where(eq(requests.id, primary.id))
  const set: Partial<typeof requests.$inferInsert> = {
    attachmentIds: now!.attachmentIds.filter((f) => !undo.attachmentIds.includes(f)),
    labelIds: now!.labelIds.filter((l) => !undo.labelIds.includes(l)),
    updatedAt: new Date(),
  }
  const snap = undo.primary
  if (snap) {
    const rest = await tx
      .select({ undo: requests.mergeUndo })
      .from(requests)
      .where(and(eq(requests.mergedIntoId, primary.id), eq(requests.state, 'merged'), sql`${requests.id} <> ${r.id}`))
    if (!rest.some((x) => x.undo?.primary?.mergeId === snap.mergeId)) {
      const { before, after } = snap
      if (now!.title === after.title) set.title = before.title
      if (now!.summary === after.summary) set.summary = before.summary
      if (now!.impact === after.impact) set.impact = before.impact
      if (now!.urgency === after.urgency) set.urgency = before.urgency
      if (now!.priority === after.priority && !now!.priorityOverride) set.priority = before.priority as Priority
      if (set.title !== undefined || set.summary !== undefined) {
        set.workingText = null
        ctx.jobs.push({ name: 'request-suggest', id: primary.id })
      }
    }
  }
  await tx.update(requests).set(set).where(eq(requests.id, primary.id))
  // Back where it was; a deferral whose date passed meanwhile is triaged again.
  const back = undo.fromState === 'deferred' && (!undo.deferUntil || undo.deferUntil <= today()) ? 'triaging' : undo.fromState
  await setState(ctx, r, back as RequestState, {
    mergedIntoId: null,
    mergeUndo: null,
    deferUntil: back === 'deferred' ? undo.deferUntil : null,
    stateReason: back === 'deferred' || back === 'parked' ? undo.stateReason : null,
  })
  const projectId = await inboxProject(tx, primary.projectId)
  if (projectId) await recordEvent(ctx, { type: 'request.unmerged', projectId, workItemId: null, taskId: null, requestId: primary.id, payload: { requestId: primary.id, from: r.id, number: r.number } })
  ctx.jobs.push({ name: 'request-suggest', id: r.id })
}

/**
 * The primary leaves the inbox without a decision of the team (its requester withdrew it): the requests merged into it
 * come back on their own, so one requester never takes the others' asks along (M2 of the PR #223 review). Their
 * requesters and the triagers are told.
 */
/**
 * Locks a request about to be withdrawn together with the requests merged into it, in id order as every other
 * multi-request lock here (`lockAll`): a concurrent unmerge of one of them then waits instead of deadlocking (re-review
 * of PR #223, N4). Returns the request itself.
 */
export async function lockWithMerged(tx: Tx, id: string): Promise<RequestRow> {
  const kids = await tx.select({ id: requests.id }).from(requests).where(and(eq(requests.mergedIntoId, id), eq(requests.state, 'merged')))
  const rows = await lockAll(tx, [id, ...kids.map((k) => k.id)])
  return rows.get(id)!
}

export async function releaseMerged(ctx: WorkCtx, primary: RequestRow): Promise<void> {
  const { tx } = ctx
  const kids = await tx.select({ id: requests.id }).from(requests).where(and(eq(requests.mergedIntoId, primary.id), eq(requests.state, 'merged')))
  if (!kids.length) return
  const back: number[] = []
  for (const k of kids) {
    const r = await lockRequest(tx, k.id)
    if (r.state !== 'merged' || !r.mergeUndo || r.mergedIntoId !== primary.id) continue
    await restoreMerged(ctx, r, primary)
    back.push(r.number)
    await notifyRequesters(ctx, r, 'ผู้ขอหลักถอนคำขอแล้ว คำขอของคุณกลับมารอทีมพิจารณาต่างหาก', requestLabel(r.number))
  }
  if (!back.length) return
  const projectId = await inboxProject(tx, primary.projectId)
  if (!projectId) return
  const link = await inboxLink(tx, primary)
  for (const personId of await triagers(ctx, projectId)) {
    await notify(ctx, { personId, kind: 'proposal_pending', title: `ผู้ขอถอน ${requestLabel(primary.number)} คำขอที่รวมไว้กลับมารอคัดแยก`, body: back.map(requestLabel).join(', '), link, dedupeKey: `request:${primary.id}:released` })
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Split (§9.3)

/**
 * "แยกคำขอ": the request becomes `split` and each part a new request with its requesters (same roles), files, labels,
 * stream, impact, urgency and priority, and `split_from_id`. Each child is suggested and searched for duplicates.
 */
export async function splitRequest(ctx: WorkCtx, me: Me, id: string, parts: RequestPart[]): Promise<{ id: string; number: number }[]> {
  const { tx } = ctx
  const r = await lockRequest(tx, id)
  await requireAccess(tx, me, r, 'triage')
  if (!UNDECIDED.includes(r.state)) throw invalidState()
  requireOwn(r)
  refuseThaiIds(...parts.flatMap((p) => [p.title, p.summary]))
  const reqs = await tx.select().from(requestRequesters).where(eq(requestRequesters.requestId, r.id)).orderBy(asc(requestRequesters.addedAt))
  const projectId = await inboxProject(tx, r.projectId)
  const children: { id: string; number: number }[] = []
  for (const p of parts) {
    const [row] = await tx
      .insert(requests)
      .values({
        projectId: r.projectId,
        title: p.title,
        summary: p.summary,
        requestType: r.requestType,
        priority: r.priority,
        templateKey: r.templateKey,
        attachmentIds: r.attachmentIds,
        source: r.source,
        sourceRef: {},
        state: 'new',
        filedBy: r.filedBy,
        splitFromId: r.id,
        labelIds: r.labelIds,
        streamId: r.streamId,
        impact: r.impact,
        urgency: r.urgency,
        priorityOverride: r.priorityOverride,
      })
      .returning({ id: requests.id, number: requests.number })
    const child = row!
    children.push(child)
    for (const q of reqs) await tx.insert(requestRequesters).values({ requestId: child.id, personId: q.personId, role: q.role, addedAt: q.addedAt }).onConflictDoNothing()
    ctx.jobs.push({ name: 'request-suggest', id: child.id })
    if (projectId) {
      await recordEvent(ctx, { type: 'request.filed', projectId, workItemId: null, taskId: null, requestId: child.id, payload: { requestId: child.id, number: child.number, source: r.source, splitFrom: r.id } })
    }
  }
  await setState(ctx, r, 'split', { deferUntil: null })
  if (projectId) {
    await recordEvent(ctx, { type: 'request.split', projectId, workItemId: null, taskId: null, requestId: r.id, payload: { requestId: r.id, number: r.number, into: children.map((c) => c.id), numbers: children.map((c) => c.number) } })
  }
  await notifyRequesters(ctx, r, `คำขอของคุณถูกแยกเป็น ${children.length} เรื่อง`, children.map((c, i) => `${requestLabel(c.number)} ${parts[i]!.title}`).join('\n'))
  return children
}

/**
 * Undo a split while none of its parts is decided: the parts are merged back into the request (state `merged`, so their
 * numbers still lead to it), people who joined a part meanwhile join the request, and it is triaged again.
 */
export async function unsplitRequest(ctx: WorkCtx, me: Me, id: string): Promise<void> {
  const { tx } = ctx
  const kids = await tx.select({ id: requests.id }).from(requests).where(eq(requests.splitFromId, id))
  const rows = await lockAll(tx, [id, ...kids.map((k) => k.id)])
  const r = rows.get(id)
  if (!r) throw notFound()
  await requireAccess(tx, me, r, 'triage')
  if (r.state !== 'split' || !kids.length) throw invalidState()
  const children = kids.map((k) => rows.get(k.id)!)
  // A part moved to another inbox since belongs to that inbox's team: undoing the split would take it (and the people
  // who joined it there) back without them, so it is refused; every part must also be the caller's to triage.
  if (children.some((c) => c.projectId !== r.projectId)) throw bad('part_moved')
  for (const c of children) {
    requireOwn(c)
    await requireAccess(tx, me, c, 'triage')
  }
  if (children.some((c) => !UNDECIDED.includes(c.state))) throw invalidState('part_decided')
  const had = new Set(await requesterIds(tx, r.id))
  for (const c of children) {
    for (const p of await requesterIds(tx, c.id)) {
      if (had.has(p)) continue
      await tx.insert(requestRequesters).values({ requestId: r.id, personId: p, role: 'merged' }).onConflictDoNothing()
      had.add(p)
    }
    await setState(ctx, c, 'merged', { mergedIntoId: r.id, mergeUndo: null, deferUntil: null, stateReason: null })
  }
  await tx.delete(requestLinks).where(inArray(requestLinks.requestId, children.map((c) => c.id)))
  await setState(ctx, r, 'triaging')
  const projectId = await inboxProject(tx, r.projectId)
  if (projectId) await recordEvent(ctx, { type: 'request.unsplit', projectId, workItemId: null, taskId: null, requestId: r.id, payload: { requestId: r.id, parts: children.map((c) => c.id) } })
  await notifyRequesters(ctx, r, 'ทีมรวมคำขอที่แยกไว้กลับเป็นเรื่องเดียว', requestLabel(r.number))
}

// ---------------------------------------------------------------------------------------------------------------
// Move, assign, start triage

/**
 * To another project's inbox (§14.3): the decision of the inbox it leaves (a triager of the shared space's, for one no
 * project matched) and a triager of the one it goes to. Labels of the old project and the stream are dropped, the AI
 * suggests again for the new project, and the requests merged into it go with it. Its requesters learn the new
 * project's name only.
 */
export async function moveRequest(ctx: WorkCtx, me: Me, id: string, toProjectId: string): Promise<void> {
  const { tx } = ctx
  const r = await lockRequest(tx, id)
  await requireAccess(tx, me, r, r.projectId ? 'decide' : 'triage')
  if (!UNDECIDED.includes(r.state)) throw invalidState()
  requireOwn(r)
  const [target] = await tx.select({ id: projects.id, name: projects.name, status: projects.status }).from(projects).where(eq(projects.id, toProjectId))
  const to = target ? await requestAccess(tx, me, target.id, r.requestType) : null
  if (!target || !to?.see) throw notFound()
  if (!to.triage) throw new HttpError(403, { error: 'forbidden' })
  if (target.status !== 'active') throw invalidState()
  const fromInbox = await inboxProject(tx, r.projectId)
  if (fromInbox === target.id) throw bad('already_there')
  // The requester filed it into an inbox that keeps its text from the AI: it is not moved where the AI would read it
  // (an admin may, deciding for the department).
  const ai = await tx.select({ id: projects.id, noAi: projects.noAi }).from(projects).where(inArray(projects.id, [fromInbox, target.id].filter((x): x is string => !!x)))
  const noAiOf = (pid: string | null) => !pid || ai.find((x) => x.id === pid)?.noAi !== false
  if (noAiOf(fromInbox) && !noAiOf(target.id) && !me.isAdmin) throw bad('no_ai_source')
  const labels = await usableLabelIds(tx, target.id, r.labelIds)
  await tx
    .update(requests)
    .set({ projectId: target.id, labelIds: labels, streamId: null, triagerId: null, aiSuggestion: null, workingText: null, updatedAt: new Date() })
    .where(eq(requests.id, r.id))
  // The requests merged into it go along; labels of the old project are dropped from them and from what their undo
  // would give back.
  const merged = await tx.select().from(requests).where(and(eq(requests.mergedIntoId, r.id), eq(requests.state, 'merged')))
  for (const m of merged) {
    const undo = m.mergeUndo ? { ...m.mergeUndo, labelIds: await usableLabelIds(tx, target.id, m.mergeUndo.labelIds) } : null
    await tx.update(requests).set({ projectId: target.id, labelIds: await usableLabelIds(tx, target.id, m.labelIds), mergeUndo: undo }).where(eq(requests.id, m.id))
  }
  await tx.delete(requestLinks).where(eq(requestLinks.requestId, r.id))
  ctx.jobs.push({ name: 'request-suggest', id: r.id })
  const payload = { requestId: r.id, number: r.number, from: fromInbox, to: target.id }
  for (const projectId of [fromInbox, target.id]) {
    if (projectId) await recordEvent(ctx, { type: 'request.moved', projectId, workItemId: null, taskId: null, requestId: r.id, payload })
  }
  await notifyRequesters(ctx, r, `คำขอของคุณย้ายไปให้ทีมโครงการ ${target.name} พิจารณา`, requestLabel(r.number))
  const link = await inboxLink(tx, { id: r.id, projectId: target.id })
  for (const personId of await triagers(ctx, target.id)) {
    if (personId === me.id) continue
    await notify(ctx, { personId, kind: 'proposal_pending', title: `คำขอย้ายมารอคัดแยก ${requestLabel(r.number)}`, body: r.title, link, dedupeKey: `request:${r.id}:moved:${target.id}` })
  }
}

/** Whether person `personId` may triage request `r` (an admin, or a triager of its inbox). */
async function mayTriage(tx: Tx, personId: string, r: RequestRow): Promise<boolean> {
  const [p] = await tx
    .select({ id: people.id, isAdmin: people.isAdmin, staff: sql<boolean>`(${people.isAdmin} or coalesce(${people.staffOverride}, ${people.lastSeenStaff}, false))` })
    .from(people)
    .where(eq(people.id, personId))
  if (!p) return false
  const them: Me = { id: p.id, username: '', displayName: '', email: null, isAdmin: p.isAdmin, isStaff: p.staff }
  return (await requestAccess(tx, them, r.projectId, r.requestType)).triage
}

/** §11: the person who triages it (one who may triage it), or nobody; a new request is then being triaged. */
export async function assignTriager(ctx: WorkCtx, me: Me, id: string, triagerId: string | null): Promise<void> {
  const { tx } = ctx
  const r = await lockRequest(tx, id)
  await requireAccess(tx, me, r, 'triage')
  if (!UNDECIDED.includes(r.state)) throw invalidState()
  if (triagerId && !(await mayTriage(tx, triagerId, r))) throw bad('not_triager')
  if (triagerId === r.triagerId) return
  if (r.state === 'new' && triagerId) await setState(ctx, r, 'triaging', { triagerId, updatedAt: new Date() })
  else await tx.update(requests).set({ triagerId, updatedAt: new Date() }).where(eq(requests.id, r.id))
  await recordRequestEvent(ctx, r, 'request.assigned', { triagerId })
  if (triagerId && triagerId !== me.id) {
    await notify(ctx, { personId: triagerId, kind: 'proposal_pending', title: `คุณได้รับมอบหมายให้คัดแยกคำขอ ${requestLabel(r.number)}`, body: r.title, link: await inboxLink(tx, r), dedupeKey: null })
  }
}

/** The board's "กำลังพิจารณา" (§11): a new request is picked up, a ready one goes back to triage (D4: a triager). */
export async function startTriage(ctx: WorkCtx, me: Me, id: string): Promise<void> {
  const r = await lockRequest(ctx.tx, id)
  await requireAccess(ctx.tx, me, r, 'triage')
  if (r.state !== 'new' && r.state !== 'ready') throw invalidState()
  await setState(ctx, r, 'triaging')
}

// ---------------------------------------------------------------------------------------------------------------
// Bulk actions (§11)

/** One request of a bulk action, in its own transaction (so one that may not be changed does not undo the others). */
async function applyOne(ctx: WorkCtx, me: Me, id: string, a: RequestBulkAction): Promise<void> {
  switch (a.kind) {
    case 'labels': {
      const [r] = await ctx.tx.select({ labelIds: requests.labelIds }).from(requests).where(eq(requests.id, id))
      if (!r) throw notFound()
      const next = [...new Set([...r.labelIds, ...a.add])].filter((l) => !a.remove.includes(l)).slice(0, MAX_REQUEST_LABELS)
      return patchRequest(ctx, me, id, { labelIds: next })
    }
    case 'category':
      return patchRequest(ctx, me, id, { requestType: a.requestType })
    case 'levels':
      return patchRequest(ctx, me, id, { ...(a.impact ? { impact: a.impact } : {}), ...(a.urgency ? { urgency: a.urgency } : {}) })
    case 'priority':
      return patchRequest(ctx, me, id, { priority: a.priority })
    case 'accept_suggestion':
      return acceptSuggestion(ctx, me, id)
    case 'assign':
      return assignTriager(ctx, me, id, a.triagerId)
    case 'ready':
      return markReady(ctx, me, id)
    case 'ask':
      return askRequester(ctx, me, id, a.question)
    case 'defer':
      return deferRequest(ctx, me, id, { until: a.until, reason: a.reason, note: a.note })
    case 'park':
      return parkRequest(ctx, me, id, { reason: a.reason, note: a.note })
    case 'reject':
      return rejectRequest(ctx, me, id, { reason: a.reason, note: a.note })
    case 'move':
      return moveRequest(ctx, me, id, a.projectId)
  }
}

export const errorCode = (err: unknown): string | null => {
  if (!(err instanceof HttpError)) return null
  const b = err.body as { error: string; reason?: string }
  return b.reason ?? b.error
}

/** Each request on its own; a request that may not be changed is reported with why (404s look the same as 403s). */
export async function bulkAction(deps: WorkDeps, me: Me, input: RequestBulk): Promise<RequestBulkResult> {
  const results: RequestBulkResult['results'] = []
  for (const id of [...new Set(input.ids)]) {
    try {
      await runWork(deps, { id: me.id, kind: 'person' }, (ctx) => applyOne(ctx, me, id, input.action))
      results.push({ id, ok: true, error: null })
    } catch (err) {
      const code = errorCode(err)
      if (!code) throw err
      results.push({ id, ok: false, error: code === 'forbidden' ? 'not_found' : code })
    }
  }
  return { results }
}

// ---------------------------------------------------------------------------------------------------------------
// Convert many (§10, §9.4)

/** `each`: one work item per request, each converted on its own (like the panel's convert). */
async function convertEach(deps: WorkDeps, me: Me, input: Extract<RequestConvertMany, { mode: 'each' }>): Promise<RequestConvertedMany> {
  const results: RequestConvertedMany['results'] = []
  for (const it of input.items) {
    try {
      const out = await runWork(deps, { id: me.id, kind: 'person' }, (ctx) =>
        convertRequest(ctx, me, it.requestId, { mode: 'new', templateKey: it.templateKey, title: it.title, priority: it.priority, projectId: input.projectId }),
      )
      results.push({ requestId: it.requestId, workItemId: out.workItemId, error: null })
    } catch (err) {
      const code = errorCode(err)
      if (!code) throw err
      results.push({ requestId: it.requestId, workItemId: null, error: code === 'forbidden' ? 'not_found' : code })
    }
  }
  return { results, workItemId: null }
}

/**
 * `phases` (§9.4): one work item made from the first request, the others added to it, and a proposed phase plan with
 * one phase per request (titles and scope from the requests), which a person confirms as for any phase plan. The
 * workflow must run a step per phase. All or nothing.
 */
async function convertPhases(ctx: WorkCtx, me: Me, input: Extract<RequestConvertMany, { mode: 'phases' }>): Promise<RequestConvertedMany> {
  const { tx } = ctx
  if (new Set(input.requestIds).size !== input.requestIds.length) throw bad('duplicate_ids')
  const rows = await lockAll(tx, input.requestIds)
  const first = rows.get(input.requestIds[0]!)!
  // Rights on every request before anything about its shape is told (security review PR #223 L5).
  for (const r of rows.values()) await requireAccess(tx, me, r, r.projectId ? 'decide' : 'triage')
  for (const r of rows.values()) {
    requireOwn(r)
    if (r.projectId !== first.projectId) throw bad('other_inbox')
  }
  if (!first.projectId && !input.projectId) throw projectRequired()
  const { workItemId } = await convertRequest(ctx, me, first.id, { mode: 'new', title: input.title, templateKey: input.templateKey, priority: input.priority, projectId: input.projectId })
  const item = await lockItem(tx, workItemId)
  const step = repeatStepOf(await definitionOf(tx, item))
  if (!step) throw bad('no_repeat_step')
  for (const id of input.requestIds.slice(1)) await convertRequest(ctx, me, id, { mode: 'attach', workItemId })
  const ordered = input.requestIds.map((id) => rows.get(id)!)
  await tx
    .insert(phasePlans)
    .values({ workItemId, state: 'proposed', source: 'person', reason: { th: 'หนึ่งเฟสต่อหนึ่งคำขอ จากการคัดแยกคำขอ', en: 'One phase per request, from request triage' } })
    .onConflictDoNothing()
  for (const [i, r] of ordered.entries()) {
    await tx.insert(workItemPhases).values({ workItemId, position: i, title: r.title.slice(0, 200), scope: `${r.summary.slice(0, 4000)}\n\n(${requestLabel(r.number)})`.trim() })
  }
  await recordEvent(ctx, {
    type: 'work_item.phase_plan_proposed',
    projectId: item.projectId,
    workItemId,
    taskId: null,
    reason: 'from_requests',
    payload: { phases: ordered.map((r, i) => `${i + 1}. ${r.title}`), requests: ordered.map((r) => r.id) },
  })
  return { results: ordered.map((r) => ({ requestId: r.id, workItemId, error: null })), workItemId }
}

export async function convertMany(deps: WorkDeps, me: Me, input: RequestConvertMany): Promise<RequestConvertedMany> {
  if (input.mode === 'each') return convertEach(deps, me, input)
  return runWork(deps, { id: me.id, kind: 'person' }, (ctx) => convertPhases(ctx, me, input))
}

/** The requests a merge would join, for the AI's draft: each read by a person who triages them all. */
export async function mergeCandidates(tx: Tx, me: Me, ids: string[]): Promise<RequestRow[]> {
  const rows = await tx.select().from(requests).where(inArray(requests.id, ids))
  if (rows.length !== new Set(ids).size) throw notFound()
  for (const r of rows) {
    const a = await requestAccess(tx, me, r.projectId, r.requestType)
    if (!a.see) throw notFound()
    if (!a.triage) throw new HttpError(403, { error: 'forbidden' })
  }
  return ids.map((id) => rows.find((r) => r.id === id)!)
}

