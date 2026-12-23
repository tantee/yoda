import {
  CLOSED_REQUEST_STATES,
  InboxRequest,
  MyOpenRequest,
  myRequestState,
  OPEN_REQUEST_STATES,
  ProjectTriage,
  REQUEST_DEFER_MAX_DAYS,
  REQUEST_REOPEN_DAYS,
  REQUEST_SHOWN_CLOSED_DAYS,
  RequestSourceRef,
  RequestAiSuggestion,
  RequestState,
  WorkItemCreate,
  WorkItemIntake,
  matrixPriority,
  SUGGESTED_FIELDS,
  type IntakeTriage,
  type Me,
  type RequestAgreement,
  type SuggestedField,
  type Priority,
  type RequestConvert,
  type RequestConverted,
  type RequestInbox,
  type RequestPatch,
  type RequestSource,
  type RequestStateFilter,
  type XpRequestDetails,
} from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, or, sql, type SQL } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound, projectRequired } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { attachments, events, people, projectMembers, projects, requestMessages, requestRequesters, requests, streams, topicActions, workItemRequesters, workItems } from '../db/schema.js'
import { checkLabelIds, labelsFor, usableLabelIds } from './labels.js'
import { linksOf } from './similar.js'
import { notify } from '../notifications/service.js'
import { isSharedSpace, sharedSpaceId } from '../projects/shared-space.js'
import { linkIntakeUploads } from '../proposals/service.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { createWorkItem, isPmOrAdmin, lockItem, memberRoles } from '../work/engine.js'
import { canSeeProject } from '../work/queries.js'
import { settleChoice } from '../workflow/select.js'
import { inboxDetails, mayAnswerForProject, requireNoCycleOnConvert } from '../relations/xp.js'
import { lockWithMerged, releaseMerged } from './consolidate.js'

/**
 * Request triage, phase A (docs/design/request-triage.md, 1.90.0). A request (คำขอ) waits in its project's inbox until
 * a person triages it. Every source files one through `fileRequest` when the project has triage on (D1); the sources
 * that still start work at once (an incident, a blocker defect, a PM's own work: §10) record one already converted
 * through `createWorkItem`'s `requestSource`, so the inbox sees everything.
 *
 * Who may do what (D4): the project's PMs and admins decide (convert, reject, defer, park, reopen); BAs, and QCs for
 * bug and defect requests, triage (edit, ask the requester, mark ready); every member sees the inbox. A request with no
 * project (no project matched) belongs to the shared space's inbox (D11), which, like the project-less proposals before
 * it, only admins and PMs read: the shared space's PMs and BAs, and the PMs of any project (every staff member is a
 * member of the shared space, so membership alone is not enough).
 */

type Conn = Db | Tx
export type RequestRow = typeof requests.$inferSelect

const OPEN = OPEN_REQUEST_STATES as readonly string[]
/** States a request may be converted, rejected, deferred or parked from. */
export const UNDECIDED = [...OPEN_REQUEST_STATES, 'deferred', 'parked'] as readonly string[]

export const requestLabel = (n: number) => `R-${n}`

/** Whether requests to `projectId` wait in an inbox (D1: on unless the PM turned it off; no project: always). */
/** Whether the project triages requests (D1: on unless a PM turned it off); no project: the shared space's setting. */
export async function triageOn(db: Conn, projectId: string | null): Promise<boolean> {
  const pid = await inboxProject(db, projectId)
  // No shared space (only a database that was never started): no inbox can hold it, so the paths without triage apply.
  if (!pid) return false
  const [row] = await db.select({ triage: projects.triage }).from(projects).where(eq(projects.id, pid))
  return ProjectTriage.parse(row?.triage ?? {}).enabled
}

/** The project's triage settings, the defaults filled in. */
export async function triageSettings(db: Conn, projectId: string): Promise<ProjectTriage> {
  const [row] = await db.select({ triage: projects.triage }).from(projects).where(eq(projects.id, projectId))
  return ProjectTriage.parse(row?.triage ?? {})
}

/**
 * Whether something `me` confirms in the chat or on a topic becomes work without triage: only with triage off, or when
 * the project's own setting lets its PMs (and admins) do so (1.116.4; before, a PM's always did, without a word).
 */
export async function startsAtOnce(db: Conn, me: Me, projectId: string): Promise<boolean> {
  if (!(await triageOn(db, projectId))) return true
  return (await triageSettings(db, projectId)).autoAccept && (await isPmOrAdmin(db, me, projectId))
}

export type Access = { see: boolean; triage: boolean; decide: boolean }
const NONE: Access = { see: false, triage: false, decide: false }

/** The project whose inbox holds a request of `projectId` (a request with none is the shared space's). */
export async function inboxProject(db: Conn, projectId: string | null): Promise<string | null> {
  return projectId ?? (await sharedSpaceId(db))
}

/** D4: what `me` may do with requests of `projectId` (null: unassigned) of category `requestType`. */
export async function requestAccess(db: Conn, me: Me, projectId: string | null, requestType: string | null = null): Promise<Access> {
  if (me.isAdmin) return { see: true, triage: true, decide: true }
  if (!me.isStaff) return NONE
  const shared = await sharedSpaceId(db)
  const pid = projectId ?? shared
  if (!pid) return NONE
  const roles = await memberRoles(db, pid, me.id)
  // The shared space's inbox (the project-less requests): admins and PMs only, as the project-less proposals were. The
  // PM of another active project reads and triages it; making one into work there is decided by the target project's
  // own rights (convertRequest), rejecting, deferring and parking stay with admins and the shared space's PMs.
  if (pid === shared) {
    if (roles?.includes('PM')) return { see: true, triage: true, decide: true }
    if (roles?.includes('BA')) return { see: true, triage: true, decide: false }
    return (await pmOfActiveProject(db, me.id)) ? { see: true, triage: true, decide: false } : NONE
  }
  if (!roles) return NONE
  const pm = roles.includes('PM')
  const qc = roles.includes('QC') && (requestType === 'bug' || requestType === 'defect')
  return { see: true, triage: pm || roles.includes('BA') || qc, decide: pm }
}

/**
 * D2 (1.90.0): with triage on, only the project's PMs (and admins) start work directly; another member files a request
 * (409 `triage_required`). Every path a person starts work by checks it: the create dialog, a GitLab issue import and a
 * branch import. The shared space stays open to its members (its general tasks are their own work).
 */
export async function requireDirectStart(tx: Conn, me: Me, projectId: string): Promise<void> {
  if (me.isAdmin || !(await memberRoles(tx, projectId, me.id))) return // a non-member gets the caller's 404
  if (await isPmOrAdmin(tx, me, projectId)) return
  if (await isSharedSpace(tx, projectId)) return
  if (await triageOn(tx, projectId)) throw new HttpError(409, { error: 'invalid_state', reason: 'triage_required' })
}

/** A PM of an active project other than the shared space (an archived project's PM rows grant nothing). */
async function pmOfActiveProject(db: Conn, personId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: projectMembers.projectId })
    .from(projectMembers)
    .innerJoin(projects, eq(projects.id, projectMembers.projectId))
    .where(and(eq(projectMembers.personId, personId), sql`'PM' = any(${projectMembers.roles})`, eq(projects.status, 'active'), sql`${projects.kind} <> 'shared'`))
    .limit(1)
  return !!row
}

export type FileRequestInput = {
  projectId: string | null
  title: string
  summary: string
  requestType?: string | null
  priority?: Priority
  templateKey?: string | null
  intake?: WorkItemIntake | null
  attachmentIds?: string[]
  source: RequestSource
  sourceRef?: RequestSourceRef
  /** The person the request is for. */
  requesterId: string | null
  /** Who filed it when not the requester. */
  filedBy?: string | null
  /** To the team (for example why the AI did not take it on itself). */
  stateNote?: string | null
  /** Phase B: the AI's triage from the chat intake (§14.5), so the filing job only embeds it. */
  triage?: IntakeTriage | null
  /** Phase B: labels and impact × urgency already settled (a request recorded as converted at once). */
  labelIds?: string[]
  impact?: number | null
  urgency?: number | null
  /** Work across projects (1.109.0): what a request from another project carries (`source: project`). */
  crossProject?: XpRequestDetails | null
}

const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max) : s)

async function insertRequest(
  ctx: WorkCtx,
  input: FileRequestInput,
  state: { state: 'new' } | { state: 'converted'; workItemId: string; convertedBy: 'person' | 'auto' },
): Promise<{ id: string; number: number }> {
  const [row] = await ctx.tx
    .insert(requests)
    .values({
      projectId: input.projectId,
      title: clip(input.title.trim() || 'คำขอ', 200),
      summary: clip(input.summary, 10000),
      requestType: input.requestType && /^[a-z][a-z0-9-]{1,39}$/.test(input.requestType) ? input.requestType : null,
      priority: input.priority ?? 'normal',
      templateKey: input.templateKey ?? null,
      intake: input.intake ?? null,
      attachmentIds: [...new Set(input.attachmentIds ?? [])],
      source: input.source,
      sourceRef: RequestSourceRef.parse(input.sourceRef ?? {}),
      state: state.state,
      stateNote: input.stateNote ?? null,
      crossProject: input.crossProject ?? null,
      filedBy: input.filedBy && input.filedBy !== input.requesterId ? input.filedBy : null,
      ...(state.state === 'converted' ? { workItemId: state.workItemId, convertedBy: state.convertedBy } : {}),
      aiSuggestion: input.triage?.suggestion ?? null,
      workingText: input.triage?.workingText ?? null,
      labelIds: input.labelIds ?? [],
      impact: input.impact ?? null,
      urgency: input.urgency ?? null,
    })
    .returning({ id: requests.id, number: requests.number })
  const { id, number } = row!
  // Phase B: the AI's suggestion (unless the intake gave one), the embedding and the duplicate search, after commit.
  if (state.state === 'new') ctx.jobs.push({ name: 'request-suggest', id })
  if (input.requesterId) await ctx.tx.insert(requestRequesters).values({ requestId: id, personId: input.requesterId, role: 'original' }).onConflictDoNothing()
  const eventProject = await inboxProject(ctx.tx, input.projectId)
  if (eventProject) {
    await recordEvent(ctx, {
      type: 'request.filed',
      projectId: eventProject,
      workItemId: state.state === 'converted' ? state.workItemId : null,
      taskId: null,
      requestId: id,
      payload: { requestId: id, number, source: input.source, ...(state.state === 'converted' ? { converted: state.convertedBy } : {}) },
    })
  }
  return { id, number }
}

/**
 * Files a request into its project's inbox (or the shared space's, with no project) and tells its triagers; `quiet`:
 * the caller tells them once for many (a bulk import).
 */
export async function fileRequest(ctx: WorkCtx, input: FileRequestInput, opts: { quiet?: boolean } = {}): Promise<{ id: string; number: number }> {
  const r = await insertRequest(ctx, input, { state: 'new' })
  if (!opts.quiet) await notifyTriagers(ctx, { id: r.id, number: r.number, projectId: input.projectId, title: input.title }, 'filed', [input.requesterId, input.filedBy])
  return r
}

/**
 * A request that became work at once (§10 "When auto mode still skips triage"), recorded so the inbox's numbers see
 * it; only in a project with triage on (off keeps everything as before).
 */
export async function recordConvertedRequest(
  ctx: WorkCtx,
  input: Omit<FileRequestInput, 'projectId'> & { projectId: string; workItemId: string; convertedBy: 'person' | 'auto' },
): Promise<string | null> {
  if (!(await triageOn(ctx.tx, input.projectId))) return null
  const r = await insertRequest(ctx, input, { state: 'converted', workItemId: input.workItemId, convertedBy: input.convertedBy })
  await ctx.tx.update(workItems).set({ requestId: r.id }).where(and(eq(workItems.id, input.workItemId), isNull(workItems.requestId)))
  return r.id
}

// ---------------------------------------------------------------------------------------------------------------
// Notifications (Thai, like the rest of core)

/** Who hears about new requests and answers (D4): the inbox project's PMs and BAs; admins when it has none. */
export async function triagers(ctx: WorkCtx, projectId: string | null): Promise<string[]> {
  const pid = await inboxProject(ctx.tx, projectId)
  const ids: string[] = []
  if (pid) {
    const rows = await ctx.tx
      .select({ id: projectMembers.personId })
      .from(projectMembers)
      .where(and(eq(projectMembers.projectId, pid), sql`${projectMembers.roles} && array['PM', 'BA']::text[]`))
    ids.push(...rows.map((r) => r.id))
  }
  if (!ids.length || !projectId) {
    const admins = await ctx.tx.select({ id: people.id }).from(people).where(eq(people.isAdmin, true))
    ids.push(...admins.map((r) => r.id))
  }
  return [...new Set(ids)].sort()
}

export async function inboxLink(db: Conn, r: { id: string; projectId: string | null }): Promise<string> {
  const pid = await inboxProject(db, r.projectId)
  return pid ? `/projects/${pid}?tab=requests&request=${r.id}` : '/todo'
}

async function notifyTriagers(
  ctx: WorkCtx,
  r: { id: string; number: number; projectId: string | null; title: string },
  event: 'filed' | 'answered' | 'returned',
  except: (string | null | undefined)[] = [],
): Promise<void> {
  const link = await inboxLink(ctx.tx, r)
  const title =
    event === 'filed' ? `คำขอใหม่รอคัดแยก ${requestLabel(r.number)}`
    : event === 'returned' ? `คำขอที่เลื่อนไว้ครบกำหนดแล้ว ${requestLabel(r.number)}`
    : `ผู้ขอตอบคำถามแล้ว ${requestLabel(r.number)}`
  for (const personId of await triagers(ctx, r.projectId)) {
    if (except.includes(personId) || personId === ctx.actorId) continue
    await notify(ctx, { personId, kind: 'proposal_pending', title, body: r.title, link, dedupeKey: event === 'filed' ? `request:${r.id}:filed` : null })
  }
}

export async function requesterIds(db: Conn, requestId: string): Promise<string[]> {
  const rows = await db.select({ id: requestRequesters.personId }).from(requestRequesters).where(eq(requestRequesters.requestId, requestId))
  return rows.map((r) => r.id).sort()
}

export async function notifyRequesters(ctx: WorkCtx, r: RequestRow, title: string, body: string, link = '/requests'): Promise<void> {
  for (const personId of await requesterIds(ctx.tx, r.id)) {
    if (personId === ctx.actorId) continue
    await notify(ctx, { personId, kind: 'request_update', title, body: [r.title, body].filter(Boolean).join('\n'), link, dedupeKey: null })
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Reading

/**
 * `can`: what the reader may do with a row (D4); its team note (stateNote), the AI's view and the possible duplicates are
 * for the people who triage that request.
 */
export async function toInbox(db: Conn, me: Me, rows: RequestRow[], can: (r: RequestRow) => { triage: boolean; decide: boolean }): Promise<InboxRequest[]> {
  if (!rows.length) return []
  const notes = (r: RequestRow) => can(r).triage
  const ids = rows.map((r) => r.id)
  const refs = await requestRefs(db, me, rows)
  const triagerIds = [...new Set(rows.flatMap((r) => (r.triagerId ? [r.triagerId] : [])))]
  const triagerNames = triagerIds.length ? await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, triagerIds)) : []
  const reqs = await db
    .select({ requestId: requestRequesters.requestId, id: people.id, name: people.displayName, role: requestRequesters.role })
    .from(requestRequesters)
    .innerJoin(people, eq(people.id, requestRequesters.personId))
    .where(inArray(requestRequesters.requestId, ids))
    .orderBy(asc(requestRequesters.addedAt), asc(people.displayName))
  const msgs = await db
    .select({ m: requestMessages, name: people.displayName })
    .from(requestMessages)
    .leftJoin(people, eq(people.id, requestMessages.authorId))
    .where(inArray(requestMessages.requestId, ids))
    .orderBy(asc(requestMessages.createdAt), asc(requestMessages.id))
  const personIds = [...new Set(rows.flatMap((r) => (r.filedBy ? [r.filedBy] : [])))]
  const named = personIds.length ? await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, personIds)) : []
  const projectIds = [...new Set(rows.flatMap((r) => (r.projectId ? [r.projectId] : [])))]
  const projectNames = projectIds.length ? await db.select({ id: projects.id, name: projects.name }).from(projects).where(inArray(projects.id, projectIds)) : []
  const itemIds = [...new Set(rows.flatMap((r) => (r.workItemId ? [r.workItemId] : [])))]
  const items = itemIds.length ? await db.select({ id: workItems.id, title: workItems.title }).from(workItems).where(inArray(workItems.id, itemIds)) : []
  const fileIds = [...new Set(rows.flatMap((r) => r.attachmentIds))]
  const files = fileIds.length ? await db.select({ id: attachments.id, fileName: attachments.fileName }).from(attachments).where(inArray(attachments.id, fileIds)) : []
  const pinners = [...new Set(rows.flatMap((r) => (r.priorityOverride?.by ? [r.priorityOverride.by] : [])))]
  const pinnedBy = pinners.length ? await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, pinners)) : []
  // The AI's view and the possible duplicates are for the people who triage (never a requester's, D10).
  // Only targets the reader may read themselves (security review of #219, M1).
  const links = await linksOf(db, rows.filter((r) => notes(r)).map((r) => r.id), async (t) =>
    t.kind === 'request' ? (await requestAccess(db, me, t.projectId, t.requestType)).see : !!t.projectId && me.isStaff && (await canSeeProject(db, me, t.projectId)),
  )
  const xp = await inboxDetails(db, rows)
  return rows.map((r) =>
    InboxRequest.parse({
      id: r.id,
      number: r.number,
      projectId: r.projectId,
      projectName: projectNames.find((p) => p.id === r.projectId)?.name ?? null,
      title: r.title,
      summary: r.summary,
      requestType: r.requestType,
      priority: r.priority,
      templateKey: r.templateKey,
      state: r.state,
      stateReason: r.stateReason,
      stateNote: notes(r) ? r.stateNote : null,
      deferUntil: r.deferUntil,
      source: r.source,
      requesters: reqs.filter((x) => x.requestId === r.id).map((x) => ({ id: x.id, name: x.name, role: x.role })),
      filedBy: r.filedBy ? { id: r.filedBy, name: named.find((p) => p.id === r.filedBy)?.name ?? '' } : null,
      intake: r.intake ? { complete: r.intake.complete, confidence: r.intake.confidence, missing: r.intake.missing } : null,
      attachments: r.attachmentIds.flatMap((id) => {
        const f = files.find((x) => x.id === id)
        return f ? [{ id: f.id, fileName: f.fileName }] : []
      }),
      workItem: r.workItemId ? { id: r.workItemId, title: items.find((i) => i.id === r.workItemId)?.title ?? '' } : null,
      convertedBy: r.convertedBy as 'person' | 'auto' | null,
      messages: msgs
        .filter((x) => x.m.requestId === r.id)
        .map((x) => ({ id: x.m.id, kind: x.m.kind, text: x.m.text, authorId: x.m.authorId, authorName: x.name ?? null, createdAt: x.m.createdAt.toISOString() })),
      labelIds: r.labelIds,
      streamId: r.streamId,
      impact: r.impact,
      urgency: r.urgency,
      priorityOverride: r.priorityOverride ? { note: r.priorityOverride.note, byName: pinnedBy.find((p) => p.id === r.priorityOverride!.by)?.name ?? null, at: r.priorityOverride.at } : null,
      aiSuggestion: notes(r) && r.aiSuggestion ? parseSuggestion(r.aiSuggestion) : null,
      links: links.get(r.id) ?? [],
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
      stateChangedAt: r.stateChangedAt.toISOString(),
      crossProject: xp.get(r.id) ?? null,
      ...refs.get(r.id),
      triager: r.triagerId ? { id: r.triagerId, name: triagerNames.find((p) => p.id === r.triagerId)?.name ?? '' } : null,
      can: UNDECIDED.includes(r.state) || ['merged', 'split', 'rejected'].includes(r.state) ? can(r) : { triage: false, decide: false },
    }),
  )
}

type Refs = Pick<InboxRequest, 'mergedInto' | 'mergedFrom' | 'splitFrom' | 'splitInto' | 'undoable'>

/**
 * Phase C (§9): the requests named on each row (merged into, merged from, split from and into), only those the reader
 * may read themselves (a request moved to another inbox since), and whether the merge or split may still be undone:
 * its result is not decided yet.
 */
async function requestRefs(db: Conn, me: Me, rows: RequestRow[]): Promise<Map<string, Refs>> {
  const ids = rows.map((r) => r.id)
  const up = [...new Set(rows.flatMap((r) => [r.mergedIntoId, r.splitFromId].filter((x): x is string => !!x)))]
  const cols = { id: requests.id, number: requests.number, title: requests.title, state: requests.state, projectId: requests.projectId, requestType: requests.requestType, mergedIntoId: requests.mergedIntoId, splitFromId: requests.splitFromId, mergeUndo: requests.mergeUndo }
  const parents = up.length ? await db.select(cols).from(requests).where(inArray(requests.id, up)) : []
  const children = await db.select(cols).from(requests).where(or(inArray(requests.mergedIntoId, ids), inArray(requests.splitFromId, ids))).orderBy(asc(requests.number))
  const seen = new Map<string, boolean>()
  const visible = async (x: { projectId: string | null; requestType: string | null }) => {
    const k = `${x.projectId}:${x.requestType}`
    if (!seen.has(k)) seen.set(k, (await requestAccess(db, me, x.projectId, x.requestType)).see)
    return seen.get(k)!
  }
  const ref = (x: (typeof parents)[number]) => ({ id: x.id, number: x.number, title: x.title, state: x.state as RequestState })
  const out = new Map<string, Refs>()
  for (const r of rows) {
    const into = r.mergedIntoId ? parents.find((p) => p.id === r.mergedIntoId) : undefined
    const from = r.splitFromId ? parents.find((p) => p.id === r.splitFromId) : undefined
    const mergedFrom = children.filter((c) => c.mergedIntoId === r.id && c.splitFromId !== r.id)
    const splitInto = children.filter((c) => c.splitFromId === r.id)
    const undoable =
      (r.state === 'merged' && !!r.mergeUndo && !!into && UNDECIDED.includes(into.state)) ||
      (r.state === 'split' && splitInto.length > 0 && splitInto.every((c) => UNDECIDED.includes(c.state) && c.projectId === r.projectId))
    out.set(r.id, {
      mergedInto: into && (await visible(into)) ? ref(into) : null,
      splitFrom: from && (await visible(from)) ? ref(from) : null,
      mergedFrom: (await Promise.all(mergedFrom.map(async (c) => ((await visible(c)) ? ref(c) : null)))).filter((x) => !!x),
      splitInto: (await Promise.all(splitInto.map(async (c) => ((await visible(c)) ? ref(c) : null)))).filter((x) => !!x),
      undoable,
    })
  }
  return out
}

function parseSuggestion(v: unknown): RequestAiSuggestion | null {
  const p = RequestAiSuggestion.safeParse(v)
  return p.success ? p.data : null
}

const FILTERS: Record<RequestStateFilter, readonly string[] | null> = {
  open: OPEN,
  waiting: ['needs_info'],
  deferred: ['deferred', 'parked'],
  closed: CLOSED_REQUEST_STATES,
  all: null,
}

/** The project's inbox (the shared space's also holds the unassigned requests); members only (404 otherwise). */
export async function listInbox(db: Db, me: Me, projectId: string, filter: RequestStateFilter = 'open'): Promise<RequestInbox> {
  const [project] = await db.select({ kind: projects.kind, triage: projects.triage }).from(projects).where(eq(projects.id, projectId))
  if (!project) throw notFound()
  const access = await requestAccess(db, me, projectId)
  if (!access.see) throw notFound()
  const own: SQL = project.kind === 'shared' ? or(eq(requests.projectId, projectId), isNull(requests.projectId))! : eq(requests.projectId, projectId)
  const states = FILTERS[filter]
  const rows = await db
    .select()
    .from(requests)
    .where(
      and(
        own,
        states ? inArray(requests.state, [...states]) : undefined,
        // Closed requests: the last 90 days are enough for the inbox.
        filter === 'closed' || filter === 'all' ? or(inArray(requests.state, [...UNDECIDED]), sql`${requests.stateChangedAt} > now() - interval '90 days'`) : undefined,
      ),
    )
    .orderBy(desc(requests.createdAt), desc(requests.id))
    .limit(500)
  const counted = await db
    .select({ state: requests.state, n: sql<number>`count(*)::int` })
    .from(requests)
    .where(and(own, inArray(requests.state, [...UNDECIDED])))
    .groupBy(requests.state)
  const counts = Object.fromEntries(counted.map((c) => [c.state, c.n])) as Record<RequestState, number>
  // QCs triage bug and defect requests only: their inbox shows the buttons, each request is checked again.
  const roles = me.isAdmin ? null : await memberRoles(db, projectId, me.id)
  const qc = !!roles?.includes('QC')
  const canTriage = access.triage || qc
  const triagesRow = (r: RequestRow) => access.triage || (qc && (r.requestType === 'bug' || r.requestType === 'defect'))
  return {
    requests: await toInbox(db, me, rows, (r) => ({ triage: triagesRow(r), decide: access.decide })),
    canTriage,
    canDecide: access.decide,
    triage: ProjectTriage.parse(project.triage ?? {}),
    counts,
    labels: await labelsFor(db, projectId, { archived: true }),
  }
}

/** Requests waiting for a decision per project `me` triages (the to-do page's card). */
export async function waitingCounts(db: Db, me: Me): Promise<{ projectId: string; projectName: string; waiting: number; oldest: string }[]> {
  if (!me.isStaff) return []
  const shared = await sharedSpaceId(db)
  const rows = await db
    .select({
      projectId: sql<string | null>`coalesce(${requests.projectId}, ${shared}::uuid)`,
      waiting: sql<number>`count(*)::int`,
      oldest: sql<Date>`min(${requests.createdAt})`,
    })
    .from(requests)
    .where(inArray(requests.state, ['new', 'triaging']))
    .groupBy(sql`1`)
  const out: { projectId: string; projectName: string; waiting: number; oldest: string }[] = []
  for (const r of rows) {
    if (!r.projectId) continue
    const access = await requestAccess(db, me, r.projectId)
    if (!access.triage) continue
    const [p] = await db.select({ name: projects.name }).from(projects).where(eq(projects.id, r.projectId))
    out.push({ projectId: r.projectId, projectName: p?.name ?? '', waiting: r.waiting, oldest: new Date(r.oldest).toISOString() })
  }
  return out.sort((a, b) => a.oldest.localeCompare(b.oldest))
}

export async function getInboxRequest(db: Conn, me: Me, id: string): Promise<InboxRequest> {
  const [row] = await db.select().from(requests).where(eq(requests.id, id))
  const access = row ? await requestAccess(db, me, row.projectId, row.requestType) : NONE
  if (!row || !access.see) throw notFound()
  return (await toInbox(db, me, [row], () => ({ triage: access.triage, decide: access.decide })))[0]!
}

// ---------------------------------------------------------------------------------------------------------------
// Triage

export async function lockRequest(tx: Tx, id: string): Promise<RequestRow> {
  const [row] = await tx.select().from(requests).where(eq(requests.id, id)).for('update')
  if (!row) throw notFound()
  return row
}

export async function requireAccess(tx: Tx, me: Me, r: RequestRow, need: 'triage' | 'decide'): Promise<void> {
  const a = await requestAccess(tx, me, r.projectId, r.requestType)
  if (!a.see) throw notFound()
  if (!a[need]) throw forbidden()
}

export async function setState(
  ctx: WorkCtx,
  r: RequestRow,
  to: RequestState,
  set: Partial<typeof requests.$inferInsert> = {},
  reason: string | null = null,
): Promise<void> {
  await ctx.tx
    .update(requests)
    .set({ ...set, state: to, stateChangedAt: new Date(), updatedAt: new Date() })
    .where(eq(requests.id, r.id))
  // A request with no project is audited in the shared space's timeline (its inbox).
  const projectId = await inboxProject(ctx.tx, (set.projectId as string | undefined) ?? r.projectId)
  if (projectId) {
    await recordEvent(ctx, {
      type: 'request.state_changed',
      projectId,
      workItemId: (set.workItemId as string | undefined) ?? null,
      taskId: null,
      requestId: r.id,
      reason,
      payload: { requestId: r.id, from: r.state, to },
    })
  }
}

/** An event about the request, in its project's timeline (the shared space's for a request with no project). */
export async function recordRequestEvent(ctx: WorkCtx, r: RequestRow, type: 'request.edited' | 'request.asked' | 'request.answered' | 'request.assigned', payload: Record<string, unknown> = {}): Promise<void> {
  const projectId = await inboxProject(ctx.tx, r.projectId)
  if (projectId) await recordEvent(ctx, { type, projectId, workItemId: null, taskId: null, requestId: r.id, payload: { requestId: r.id, ...payload } })
}

/** Edits what the request says (D4: a triager); a new request is then being triaged. */
export async function patchRequest(ctx: WorkCtx, me: Me, id: string, patch: RequestPatch): Promise<void> {
  const r = await lockRequest(ctx.tx, id)
  await requireAccess(ctx.tx, me, r, 'triage')
  if (!UNDECIDED.includes(r.state)) throw invalidState()
  // §7: pinning the priority by hand is the PM's (the people who decide).
  // A priority on a pinned request is the pin's (security review of #219, M2): a BA's would show under the PM's name.
  if (patch.priorityOverride !== undefined || (patch.priority !== undefined && r.priorityOverride)) await requireAccess(ctx.tx, me, r, 'decide')
  const set: Partial<typeof requests.$inferInsert> = { updatedAt: new Date() }
  if (patch.title !== undefined) set.title = patch.title
  if (patch.summary !== undefined) set.summary = patch.summary
  if (patch.requestType !== undefined) set.requestType = patch.requestType
  if (patch.templateKey !== undefined) set.templateKey = patch.templateKey
  // Phase B (§6): labels of the department and of the request's inbox project; one archived since may stay.
  if (patch.labelIds !== undefined) set.labelIds = await checkLabelIds(ctx.tx, await inboxProject(ctx.tx, r.projectId), patch.labelIds, { keep: r.labelIds })
  if (patch.streamId !== undefined) set.streamId = patch.streamId === null ? null : await checkStream(ctx.tx, r.projectId, patch.streamId)
  Object.assign(set, priorityChange(r, patch, me.id))
  const fields = Object.keys(patch)
  if (!fields.length) return
  // A person changing a field the AI suggested settles the suggestion (§7: changed).
  const settled = settleSuggestion(r, { ...r, ...set }, 'changed', me.id, fields)
  if (settled) set.aiSuggestion = settled
  if (r.state === 'new') {
    await setState(ctx, r, 'triaging', set)
  } else {
    await ctx.tx.update(requests).set(set).where(eq(requests.id, r.id))
  }
  // What it said before: a triager's rewrite of the requester's words stays on record.
  const before: Record<string, unknown> = {}
  for (const f of fields) before[f] = r[f as keyof RequestRow] ?? null
  await recordRequestEvent(ctx, r, 'request.edited', { fields, before })
}

/** A stream of the request's project (422 otherwise). */
async function checkStream(db: Conn, projectId: string | null, streamId: string): Promise<string> {
  const [s] = projectId ? await db.select({ id: streams.id }).from(streams).where(and(eq(streams.id, streamId), eq(streams.projectId, projectId))) : []
  if (!s) throw new HttpError(422, { error: 'invalid_state', reason: 'unknown_stream' })
  return s.id
}

/**
 * §7: impact × urgency gives the priority unless a PM pinned it with a note. A pin needs the right to decide; with
 * both levels set and no pin, a priority alone is refused (the matrix decides it).
 */
export function priorityChange(r: RequestRow, patch: RequestPatch, by: string): Partial<typeof requests.$inferInsert> {
  const set: Partial<typeof requests.$inferInsert> = {}
  if (patch.impact !== undefined) set.impact = patch.impact
  if (patch.urgency !== undefined) set.urgency = patch.urgency
  const impact = patch.impact !== undefined ? patch.impact : r.impact
  const urgency = patch.urgency !== undefined ? patch.urgency : r.urgency
  let pinned = !!r.priorityOverride
  if (patch.priorityOverride !== undefined) {
    if (patch.priorityOverride === null) {
      set.priorityOverride = null
      pinned = false
    } else {
      set.priorityOverride = { note: patch.priorityOverride.note, by, at: new Date().toISOString() }
      pinned = true
    }
  }
  if (patch.priority !== undefined) {
    if (impact !== null && urgency !== null && !pinned) throw new HttpError(422, { error: 'invalid_state', reason: 'priority_from_matrix' })
    set.priority = patch.priority
  } else if (!pinned && impact !== null && urgency !== null) {
    set.priority = matrixPriority(impact, urgency)
  }
  return set
}

type Settled = Pick<RequestRow, 'requestType' | 'labelIds' | 'impact' | 'urgency' | 'templateKey' | 'streamId' | 'aiSuggestion'>

/** Whether the request's own value of `field` is the AI's. */
function agrees(s: RequestAiSuggestion, field: SuggestedField, v: Settled): boolean | null {
  switch (field) {
    case 'type':
      return s.type === null ? null : s.type === v.requestType
    case 'labels':
      return !s.labelIds.length ? null : [...s.labelIds].sort().join() === [...(v.labelIds ?? [])].sort().join()
    case 'impact':
      return s.impact === null ? null : s.impact === v.impact
    case 'urgency':
      return s.urgency === null ? null : s.urgency === v.urgency
    case 'workflow':
      return s.workflow === null ? null : s.workflow === v.templateKey
    case 'stream':
      return s.streamId === null ? null : s.streamId === v.streamId
  }
}

const PATCH_FIELD: Partial<Record<keyof RequestPatch, SuggestedField>> = { requestType: 'type', labelIds: 'labels', impact: 'impact', urgency: 'urgency', templateKey: 'workflow', streamId: 'stream' }

/**
 * §7 agreement: the suggestion as settled by a person (`how`), with per field whether they kept the AI's value. A
 * change counts only when it touches a suggested field; a converted request is settled with what it became. Null
 * when nothing changes.
 */
export function settleSuggestion(r: Settled, now: Settled, how: 'accepted' | 'changed' | 'converted', by: string | null, fields?: string[]): RequestAiSuggestion | null {
  const s = r.aiSuggestion ? parseSuggestion(r.aiSuggestion) : null
  if (!s) return null
  if (how === 'changed' && !fields?.some((f) => PATCH_FIELD[f as keyof RequestPatch])) return null
  const agreement: Record<string, boolean> = {}
  for (const f of SUGGESTED_FIELDS) {
    const a = agrees(s, f, now)
    if (a !== null) agreement[f] = a
  }
  return { ...s, confirmed: s.confirmed ?? { by, at: new Date().toISOString(), how }, agreement }
}

/** "ใช้ทั้งหมด" (§7): the AI's values become the request's (only `fields`, when given); D4: a triager. */
export async function acceptSuggestion(ctx: WorkCtx, me: Me, id: string, fields?: SuggestedField[]): Promise<void> {
  const r = await lockRequest(ctx.tx, id)
  await requireAccess(ctx.tx, me, r, 'triage')
  if (!UNDECIDED.includes(r.state)) throw invalidState()
  const s = r.aiSuggestion ? parseSuggestion(r.aiSuggestion) : null
  if (!s) throw new HttpError(422, { error: 'invalid_state', reason: 'no_suggestion' })
  const want = (f: SuggestedField) => !fields || fields.includes(f)
  const patch: RequestPatch = {}
  if (want('type') && s.type) patch.requestType = s.type
  if (want('labels') && s.labelIds.length) patch.labelIds = await usableLabelIds(ctx.tx, await inboxProject(ctx.tx, r.projectId), s.labelIds)
  if (want('impact') && s.impact) patch.impact = s.impact
  if (want('urgency') && s.urgency) patch.urgency = s.urgency
  if (want('workflow') && s.workflow) patch.templateKey = s.workflow
  if (want('stream') && s.streamId && r.projectId) {
    const [st] = await ctx.tx.select({ id: streams.id }).from(streams).where(and(eq(streams.id, s.streamId), eq(streams.projectId, r.projectId)))
    if (st) patch.streamId = st.id
  }
  const set: Partial<typeof requests.$inferInsert> = { updatedAt: new Date() }
  if (patch.requestType !== undefined) set.requestType = patch.requestType
  if (patch.labelIds !== undefined) set.labelIds = patch.labelIds
  if (patch.templateKey !== undefined) set.templateKey = patch.templateKey
  if (patch.streamId !== undefined) set.streamId = patch.streamId
  Object.assign(set, priorityChange(r, { impact: patch.impact, urgency: patch.urgency }, me.id))
  if (patch.impact === undefined) delete set.impact
  if (patch.urgency === undefined) delete set.urgency
  set.aiSuggestion = settleSuggestion(r, { ...r, ...set } as Settled, 'accepted', me.id)
  if (r.state === 'new') await setState(ctx, r, 'triaging', set)
  else await ctx.tx.update(requests).set(set).where(eq(requests.id, r.id))
  await recordRequestEvent(ctx, r, 'request.edited', { fields: Object.keys(patch), accepted: true })
}

/** §7: per suggested field, how many settled suggestions of the project's requests kept the AI's value (90 days). */
export async function agreementReport(db: Db, me: Me, projectId: string): Promise<RequestAgreement> {
  const access = await requestAccess(db, me, projectId)
  if (!access.see) throw notFound()
  const [project] = await db.select({ kind: projects.kind }).from(projects).where(eq(projects.id, projectId))
  if (!project) throw notFound()
  const own: SQL = project.kind === 'shared' ? or(eq(requests.projectId, projectId), isNull(requests.projectId))! : eq(requests.projectId, projectId)
  const rows = await db
    .select({ s: requests.aiSuggestion })
    .from(requests)
    .where(and(own, isNotNull(requests.aiSuggestion), sql`${requests.updatedAt} > now() - interval '90 days'`))
  const fields = Object.fromEntries(SUGGESTED_FIELDS.map((f) => [f, { suggested: 0, agreed: 0 }])) as RequestAgreement['fields']
  for (const { s } of rows) {
    const p = parseSuggestion(s)
    if (!p?.agreement) continue
    for (const [f, a] of Object.entries(p.agreement)) {
      const slot = fields[f as SuggestedField]
      if (!slot) continue
      slot.suggested++
      if (a) slot.agreed++
    }
  }
  return { days: 90, fields }
}

/** Triaged and agreed, not yet made into work (D4: a triager). */
export async function markReady(ctx: WorkCtx, me: Me, id: string): Promise<void> {
  const r = await lockRequest(ctx.tx, id)
  await requireAccess(ctx.tx, me, r, 'triage')
  if (!['new', 'triaging', 'needs_info'].includes(r.state)) throw invalidState()
  await setState(ctx, r, 'ready')
}

/** §12.2: the team asks the requesters; the request waits for their answer (D4: a triager). */
export async function askRequester(ctx: WorkCtx, me: Me, id: string, question: string): Promise<void> {
  const r = await lockRequest(ctx.tx, id)
  await requireAccess(ctx.tx, me, r, 'triage')
  if (!OPEN.includes(r.state)) throw invalidState()
  if (!(await requesterIds(ctx.tx, r.id)).length) throw new HttpError(422, { error: 'invalid_state', reason: 'no_requester' })
  await ctx.tx.insert(requestMessages).values({ requestId: r.id, kind: 'question', text: question, authorId: me.id })
  await setState(ctx, r, 'needs_info')
  await recordRequestEvent(ctx, r, 'request.asked')
  await notifyRequesters(ctx, r, 'ทีมขอข้อมูลเพิ่มเติมสำหรับคำขอของคุณ', question)
}

function addDays(d: Date, n: number): string {
  return new Date(d.getTime() + n * 86_400_000 + 7 * 3_600_000).toISOString().slice(0, 10)
}

/**
 * The daily `request-deferred-due` job: a deferred request whose date has come is back in the inbox (triaging),
 * and the people who triage are told. Returns how many came back.
 */
export async function returnDueDeferred(deps: WorkDeps, now = new Date()): Promise<number> {
  const today = addDays(now, 0)
  const due = await deps.db.select({ id: requests.id }).from(requests).where(and(eq(requests.state, 'deferred'), lte(requests.deferUntil, today)))
  let n = 0
  for (const { id } of due) {
    const back = await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
      const r = await lockRequest(ctx.tx, id)
      if (r.state !== 'deferred' || !r.deferUntil || r.deferUntil > today) return false
      await setState(ctx, r, 'triaging', { deferUntil: null }, 'defer_due')
      await notifyTriagers(ctx, r, 'returned')
      return true
    })
    if (back) n++
  }
  return n
}

/** Not now: back on a date (D17: at most 6 months ahead), with a reason the requester reads (D4: PM). */
export async function deferRequest(ctx: WorkCtx, me: Me, id: string, v: { until: string; reason: string; note?: string }): Promise<void> {
  const r = await lockRequest(ctx.tx, id)
  await requireAccess(ctx.tx, me, r, 'decide')
  if (!UNDECIDED.includes(r.state)) throw invalidState()
  const now = new Date()
  if (v.until <= addDays(now, 0) || v.until > addDays(now, REQUEST_DEFER_MAX_DAYS)) throw new HttpError(422, { error: 'invalid_state', reason: 'defer_date' })
  await setState(ctx, r, 'deferred', { deferUntil: v.until, stateReason: v.reason, stateNote: v.note ?? r.stateNote }, v.reason)
  await notifyRequesters(ctx, r, `คำขอของคุณถูกเลื่อนไว้ถึง ${v.until}`, `เหตุผล: ${v.reason}`)
}

/** Kept with no date, with a reason (D4: PM). */
export async function parkRequest(ctx: WorkCtx, me: Me, id: string, v: { reason: string; note?: string }): Promise<void> {
  const r = await lockRequest(ctx.tx, id)
  await requireAccess(ctx.tx, me, r, 'decide')
  if (!UNDECIDED.includes(r.state)) throw invalidState()
  await setState(ctx, r, 'parked', { deferUntil: null, stateReason: v.reason, stateNote: v.note ?? r.stateNote }, v.reason)
  await notifyRequesters(ctx, r, 'คำขอของคุณถูกพักไว้', `เหตุผล: ${v.reason}`)
}

/** The team will not do it: the requester reads the reason; the note stays with the team (D4: PM). */
export async function rejectRequest(ctx: WorkCtx, me: Me, id: string, v: { reason: string; note?: string; availableIn?: string }): Promise<void> {
  const r = await lockRequest(ctx.tx, id)
  await requireAccess(ctx.tx, me, r, 'decide')
  if (!UNDECIDED.includes(r.state)) throw invalidState()
  // A request from another project (1.109.0) may be rejected as already there: the version that has it.
  if (r.crossProject) await ctx.tx.update(requests).set({ crossProject: { ...r.crossProject, availableIn: v.availableIn ?? null } }).where(eq(requests.id, r.id))
  await setState(ctx, r, 'rejected', { deferUntil: null, stateReason: v.reason, stateNote: v.note ?? r.stateNote }, v.reason)
  await notifyRequesters(ctx, r, 'ทีมไม่ดำเนินการตามคำขอของคุณ', [r.crossProject && v.availableIn ? `มีอยู่แล้วในรุ่น ${v.availableIn}` : '', `เหตุผล: ${v.reason}`].filter(Boolean).join('\n'))
}

/** Back to triage: a deferred or parked request, or one rejected in the last 30 days (D17; D4: PM). */
export async function reopenRequest(ctx: WorkCtx, me: Me, id: string): Promise<void> {
  const r = await lockRequest(ctx.tx, id)
  await requireAccess(ctx.tx, me, r, 'decide')
  const recent = r.stateChangedAt.getTime() > Date.now() - REQUEST_REOPEN_DAYS * 86_400_000
  if (!(r.state === 'deferred' || r.state === 'parked' || (r.state === 'rejected' && recent))) throw invalidState()
  await setState(ctx, r, 'triaging', { deferUntil: null, stateReason: null })
  await notifyRequesters(ctx, r, 'ทีมกลับมาพิจารณาคำขอของคุณอีกครั้ง', '')
}

export async function firstPm(tx: Tx, projectId: string): Promise<string | null> {
  const [row] = await tx
    .select({ id: projectMembers.personId })
    .from(projectMembers)
    .innerJoin(people, eq(people.id, projectMembers.personId))
    .where(and(eq(projectMembers.projectId, projectId), sql`'PM' = any(${projectMembers.roles})`))
    .orderBy(asc(people.displayName), asc(people.id))
    .limit(1)
  return row?.id ?? null
}

/**
 * §10: makes the request into one new work item, or adds it to an active work item of its project (D4: PM). A new
 * item's intake step counts as done by this triage when its summary is complete (D15), unless `closeIntake` says no.
 */
export async function convertRequest(ctx: WorkCtx, me: Me, id: string, input: RequestConvert): Promise<RequestConverted> {
  const { tx } = ctx
  const r = await lockRequest(tx, id)
  // One with no project: the decision is the target project's (checked below, for a new item or an existing one).
  await requireAccess(tx, me, r, r.projectId ? 'decide' : 'triage')
  if (!UNDECIDED.includes(r.state)) throw invalidState()
  const ref = RequestSourceRef.safeParse(r.sourceRef ?? {})
  const sourceRef = ref.success ? ref.data : {}
  const reqs = await tx
    .select({ id: requestRequesters.personId })
    .from(requestRequesters)
    .where(eq(requestRequesters.requestId, r.id))
    .orderBy(asc(requestRequesters.addedAt))
  const primary = reqs[0]?.id ?? null

  if (input.mode === 'attach') {
    const item = await lockItem(tx, input.workItemId)
    if (item.state !== 'active') throw invalidState()
    if (r.projectId ? item.projectId !== r.projectId : !(await requestAccess(tx, me, item.projectId)).decide) throw new HttpError(422, { error: 'invalid_state', reason: 'other_project' })
    // Work across projects (§6.4): the item must not itself wait, directly or not, on the work waiting on this request.
    await requireNoCycleOnConvert(tx, r.id, item.id)
    await setState(ctx, r, 'converted', { workItemId: item.id, convertedBy: 'person', projectId: item.projectId, aiSuggestion: settleSuggestion(r, r, 'converted', me.id) ?? r.aiSuggestion })
    // Phase B: the request's labels join the work item's.
    const carried = await usableLabelIds(tx, item.projectId, r.labelIds)
    if (carried.length) await tx.update(workItems).set({ labels: sql`(select array(select distinct unnest(${workItems.labels} || ${`{${carried.join(',')}}`}::uuid[])))` }).where(eq(workItems.id, item.id))
    await recordEvent(ctx, {
      type: 'request.converted',
      projectId: item.projectId,
      workItemId: item.id,
      taskId: null,
      requestId: r.id,
      reason: input.note || null,
      payload: { requestId: r.id, number: r.number, mode: 'attach', title: r.title, summary: clip(r.summary, 2000) },
    })
    if (sourceRef.topicActionId) await tx.update(topicActions).set({ workItemId: item.id, updatedAt: new Date() }).where(eq(topicActions.requestId, r.id))
    // Another person's work: its title is not told to this requester (it may name them or a system). So attaching does
    // not make them co-requesters either (that would list the item, its steps and its title on their "My requests"):
    // they keep seeing their own request and its plain state. Only a request's own work item (converted with
    // mode `new`) takes its people as co-requesters.
    const theirs = !!item.requesterId && reqs.length === 1 && item.requesterId === primary
    await notifyRequesters(ctx, r, 'คำขอของคุณถูกรวมเข้ากับงานที่ทีมกำลังทำอยู่', theirs ? `งาน: ${item.title}` : '', theirs ? `/requests/${item.id}` : '/requests')
    return { requestId: r.id, workItemId: item.id }
  }

  const projectId = r.projectId ?? input.projectId
  if (!projectId) throw projectRequired()
  if (!r.projectId && !(await requestAccess(tx, me, projectId)).decide) throw forbidden()
  const [project] = await tx.select({ status: projects.status }).from(projects).where(eq(projects.id, projectId))
  if (!project || project.status !== 'active') throw invalidState()
  const ownerId = input.ownerId ?? ((await memberRoles(tx, projectId, me.id)) ? me.id : await firstPm(tx, projectId))
  if (!ownerId) throw new HttpError(422, { error: 'not_member' })
  // With no intake summary (filed by hand, migrated) nothing stands for the intake step unless the PM says so.
  const closeIntake = input.closeIntake ?? (r.intake ? r.intake.complete && !r.intake.missing.length : false)
  const create = WorkItemCreate.parse({
    title: input.title ?? r.title,
    description: r.summary,
    templateKey: input.templateKey,
    priority: input.priority ?? r.priority,
    ownerId,
    requesterId: primary ?? undefined,
  })
  const intake = r.intake ? WorkItemIntake.safeParse({ ...r.intake, completeByAi: false }) : null
  const workItemId = await createWorkItem(ctx, me, projectId, create, {
    ...(intake?.success ? { intake: intake.data } : {}),
    floor: { type: r.requestType },
    request: { id: r.id, triagedBy: closeIntake ? me.id : null },
  })
  // Phase B (§6): the labels and the stream go with it (a stream only of the project it lands in).
  const stream = r.streamId && r.projectId === projectId ? r.streamId : null
  const carried = await usableLabelIds(tx, projectId, r.labelIds)
  if (carried.length || stream) await tx.update(workItems).set({ labels: carried, ...(stream ? { streamId: stream } : {}) }).where(eq(workItems.id, workItemId))
  // Each file by its own uploader, when that person is one the request is for (or filed it): a merged request's files
  // came with its own requester (security review PR #223 L3).
  if (r.attachmentIds.length) {
    const uploaders = [...new Set([r.filedBy, ...reqs.map((p) => p.id)].filter((x): x is string => !!x))]
    for (const uploader of uploaders) await linkIntakeUploads(tx, uploader, r.attachmentIds, projectId, workItemId)
    // A split part: the parent's files another part's work item took are copied for this one after the commit (N1).
    if (r.splitFromId) ctx.jobs.push({ name: 'request-split-files', id: r.id })
  }
  if (sourceRef.choiceId) await settleChoice(tx, sourceRef.choiceId, { projectId, workItemId, chosenKey: create.templateKey, by: me.id })
  await tx.update(topicActions).set({ workItemId, templateKey: create.templateKey, updatedAt: new Date() }).where(eq(topicActions.requestId, r.id))
  const final = { ...r, templateKey: create.templateKey }
  await setState(ctx, r, 'converted', { workItemId, convertedBy: 'person', projectId, templateKey: create.templateKey, aiSuggestion: settleSuggestion(r, final, 'converted', me.id) ?? r.aiSuggestion })
  // Phase C (§12.3): everyone else the request is for (merged in, me too) follows the work item.
  await addCoRequesters(tx, workItemId, r.id)
  await recordEvent(ctx, {
    type: 'request.converted',
    projectId,
    workItemId,
    taskId: null,
    requestId: r.id,
    payload: { requestId: r.id, number: r.number, mode: 'new', intakeByTriage: closeIntake },
  })
  await notifyRequesters(ctx, r, 'ทีมเริ่มงานตามคำขอของคุณแล้ว', '', `/requests/${workItemId}`)
  return { requestId: r.id, workItemId }
}

/**
 * Phase C (§12.3): the people of request `requestId` (and of the requests merged into it) follow work item `workItemId`
 * as co-requesters, all but the item's own requester.
 */
/**
 * Whether work item `workItemId` was made from request `requestId` (mode `new`), not a request attached to someone
 * else's work: only then do the request's people follow the item as co-requesters (the attach path keeps hiding it).
 */
async function isOwnWorkItem(tx: Conn, requestId: string, workItemId: string): Promise<boolean> {
  const [row] = await tx.execute<{ ok: boolean }>(sql`
    select exists (
      select 1 from ${events} e
      where e.request_id = ${requestId}::uuid and e.work_item_id = ${workItemId}::uuid and e.type = 'request.converted'
        and coalesce(e.payload->>'mode', 'new') <> 'attach'
    ) as ok`)
  return !!row?.ok
}

export async function addCoRequesters(tx: Conn, workItemId: string, requestId: string): Promise<number> {
  const [row] = await tx.execute<{ n: number }>(sql`
    with ins as (
      insert into ${workItemRequesters} (work_item_id, person_id, from_request_id)
      select ${workItemId}::uuid, rr.person_id, ${requestId}::uuid
      from ${requestRequesters} rr
      join ${workItems} w on w.id = ${workItemId}::uuid
      where rr.request_id = ${requestId}::uuid and rr.person_id is distinct from w.requester_id
      on conflict do nothing
      returning 1
    ) select count(*)::int as n from ins`)
  return row?.n ?? 0
}

// ---------------------------------------------------------------------------------------------------------------
// The requester's side

async function lockOwnRequest(tx: Tx, me: Me, id: string): Promise<RequestRow> {
  const r = await lockRequest(tx, id)
  const [mine] = await tx
    .select({ id: requestRequesters.personId })
    .from(requestRequesters)
    .where(and(eq(requestRequesters.requestId, id), eq(requestRequesters.personId, me.id)))
  if (!mine) throw notFound()
  return r
}

/** The requester answers the team's question; the request goes back to triage and the asker is told. */
export async function answerRequest(ctx: WorkCtx, me: Me, id: string, text: string): Promise<void> {
  // A request from another project (1.109.0): any PM, SA or DEV of that project answers for it (§5.3).
  const r = await lockRequest(ctx.tx, id).then(async (row) => ((await mayAnswerForProject(ctx.tx, me, row)) ? row : lockOwnRequest(ctx.tx, me, id)))
  if (r.state !== 'needs_info') throw invalidState()
  await ctx.tx.insert(requestMessages).values({ requestId: r.id, kind: 'answer', text, authorId: me.id })
  await setState(ctx, r, 'triaging')
  await recordRequestEvent(ctx, r, 'request.answered')
  const [asked] = await ctx.tx
    .select({ authorId: requestMessages.authorId })
    .from(requestMessages)
    .where(and(eq(requestMessages.requestId, r.id), eq(requestMessages.kind, 'question')))
    .orderBy(desc(requestMessages.createdAt))
    .limit(1)
  const link = await inboxLink(ctx.tx, r)
  if (asked?.authorId && asked.authorId !== me.id) {
    await notify(ctx, { personId: asked.authorId, kind: 'proposal_pending', title: `ผู้ขอตอบคำถามแล้ว ${requestLabel(r.number)}`, body: r.title, link, dedupeKey: null })
  } else {
    await notifyTriagers(ctx, { id: r.id, number: r.number, projectId: r.projectId, title: r.title }, 'answered', [me.id])
  }
}

/**
 * The requester takes the request back while the team has not decided it. One a team member filed naming them as the
 * requester is the filer's to withdraw (or the PM's to reject): being named does not let someone close it.
 */
export async function withdrawRequest(ctx: WorkCtx, me: Me, id: string): Promise<void> {
  const r = await lockWithMerged(ctx.tx, id)
  // The person who filed it for someone else (from My requests too, without inbox access to it).
  if (r.filedBy === me.id) return withdrawAsFiler(ctx, me, r)
  const [mine] = await ctx.tx
    .select({ role: requestRequesters.role })
    .from(requestRequesters)
    .where(and(eq(requestRequesters.requestId, r.id), eq(requestRequesters.personId, me.id)))
  if (!mine) throw notFound()
  // Phase C: someone who joined the request (merged into it, me too) leaves it; the request stays for the others.
  if (mine.role !== 'original') {
    if (!UNDECIDED.includes(r.state)) throw invalidState()
    await ctx.tx.delete(requestRequesters).where(and(eq(requestRequesters.requestId, r.id), eq(requestRequesters.personId, me.id)))
    await ctx.tx.update(requests).set({ updatedAt: new Date() }).where(eq(requests.id, r.id))
    return
  }
  if (r.filedBy) throw forbidden()
  if (!UNDECIDED.includes(r.state)) throw invalidState()
  // The requests merged into it come back on their own first, with their people (who then are not told twice).
  await releaseMerged(ctx, r)
  await setState(ctx, r, 'withdrawn', { stateReason: null })
  // The others who asked for it (me too) learn it was taken back.
  await notifyRequesters(ctx, r, 'ผู้ขอหลักถอนคำขอที่คุณร่วมอยู่แล้ว', requestLabel(r.number))
}

/**
 * May the filer of `r` still withdraw it: they can see it now (still a member of its project), or it is in the shared
 * space's inbox (no project, or filed into the shared space), which every staff member files into from the chat but
 * only PMs read (B1).
 */
async function filerMayWithdraw(db: Conn, me: Me, r: RequestRow): Promise<boolean> {
  if (!me.isStaff || r.filedBy !== me.id) return false
  if ((await requestAccess(db, me, r.projectId, r.requestType)).see) return true
  const shared = await sharedSpaceId(db)
  return !!shared && (r.projectId ?? shared) === shared
}

async function withdrawAsFiler(ctx: WorkCtx, me: Me, r: RequestRow): Promise<void> {
  if (!(await filerMayWithdraw(ctx.tx, me, r))) throw notFound()
  if (!UNDECIDED.includes(r.state)) throw invalidState()
  await releaseMerged(ctx, r)
  await setState(ctx, r, 'withdrawn', { stateReason: null })
  await notifyRequesters(ctx, r, 'คำขอที่ยื่นแทนคุณถูกถอนแล้ว', '')
}

/** The team member who filed a request naming someone else as the requester takes it back (L6 of the 1.90 review). */
export async function withdrawFiledRequest(ctx: WorkCtx, me: Me, id: string): Promise<void> {
  const r = await lockWithMerged(ctx.tx, id)
  if (r.filedBy !== me.id) {
    await requireAccess(ctx.tx, me, r, 'decide')
    throw forbidden() // the PM rejects it instead, with a reason the requester reads
  }
  await withdrawAsFiler(ctx, me, r)
}

/**
 * My requests with no work item of mine yet: waiting, deferred or parked; closed ones (rejected, withdrawn, added to
 * someone else's work) for 30 days. Never the team's notes, priority or the AI's view (D10).
 */
export async function myOpenRequests(db: Db, me: Me): Promise<MyOpenRequest[]> {
  const rows = await db
    .select({ r: requests, mine: requestRequesters.personId, role: requestRequesters.role, projectName: projects.name, itemRequester: workItems.requesterId, filedByName: people.displayName })
    .from(requests)
    .leftJoin(requestRequesters, and(eq(requestRequesters.requestId, requests.id), eq(requestRequesters.personId, me.id)))
    .leftJoin(projects, eq(projects.id, requests.projectId))
    .leftJoin(workItems, eq(workItems.id, requests.workItemId))
    .leftJoin(people, eq(people.id, requests.filedBy))
    .where(
      and(
        // Mine, or one I filed for someone else (shown so I can follow and withdraw it).
        or(isNotNull(requestRequesters.personId), eq(requests.filedBy, me.id)),
        or(
          inArray(requests.state, [...UNDECIDED]),
          and(
            sql`${requests.stateChangedAt} > now() - make_interval(days => ${REQUEST_SHOWN_CLOSED_DAYS})`,
            or(
              inArray(requests.state, ['rejected', 'withdrawn']),
              // Converted into an item I am not the requester of (added to existing work): not its title.
              and(isNotNull(requestRequesters.personId), eq(requests.state, 'converted'), sql`${workItems.requesterId} is distinct from ${me.id}`, eq(requests.convertedBy, 'person')),
            ),
          ),
          // Phase B (§8.2): a request I joined from the chat stays on my list while its work is active.
          and(eq(requestRequesters.role, 'me_too'), eq(requests.state, 'converted'), eq(workItems.state, 'active')),
        ),
      ),
    )
    .orderBy(desc(requests.createdAt), desc(requests.id))
  if (!rows.length) return []
  const ids = rows.map((x) => x.r.id)
  const questions = await db
    .select({ requestId: requestMessages.requestId, text: requestMessages.text, kind: requestMessages.kind })
    .from(requestMessages)
    .where(inArray(requestMessages.requestId, ids))
    .orderBy(desc(requestMessages.createdAt), desc(requestMessages.id))
  const filedFor = rows.filter((x) => !x.mine).map((x) => x.r.id)
  const named = filedFor.length
    ? await db
        .select({ requestId: requestRequesters.requestId, name: people.displayName })
        .from(requestRequesters)
        .innerJoin(people, eq(people.id, requestRequesters.personId))
        .where(inArray(requestRequesters.requestId, filedFor))
        .orderBy(asc(requestRequesters.addedAt))
    : []
  const out: MyOpenRequest[] = []
  for (const { r, mine, role, projectName, itemRequester, filedByName } of rows) {
    const last = questions.find((q) => q.requestId === r.id)
    const asFiler = !mine
    // One who joined (merged, me too) may leave it whoever filed it.
    const canWithdraw = UNDECIDED.includes(r.state) && (asFiler ? await filerMayWithdraw(db, me, r) : !r.filedBy || (role !== null && role !== 'original'))
    out.push(MyOpenRequest.parse({
      id: r.id,
      number: r.number,
      title: r.title,
      projectName: projectName ?? null,
      state: myRequestState(r.state as RequestState),
      reason: ['rejected', 'deferred', 'parked'].includes(r.state) ? r.stateReason : null,
      deferUntil: r.state === 'deferred' ? r.deferUntil : null,
      question: !asFiler && r.state === 'needs_info' && last?.kind === 'question' ? last.text : null,
      filedByName: !asFiler && r.filedBy && r.filedBy !== me.id ? (filedByName ?? null) : null,
      filedForName: asFiler ? (named.find((n) => n.requestId === r.id)?.name ?? null) : null,
      workItemId: !asFiler && r.state === 'converted' && itemRequester === me.id ? r.workItemId : null,
      canWithdraw,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    }))
  }
  return out
}

// ---------------------------------------------------------------------------------------------------------------
// Me-too (phase B, §8.2)

/**
 * A person joins an open request, or the request of an active work item, from the chat: they become a co-requester
 * (`me_too`) and their words are kept with it (to the team). The secretary's `join_request` calls this only for the
 * request its intake found for this person. Returns what the person may read: the team's title and the plain state.
 */
export async function joinRequest(ctx: WorkCtx, personId: string, requestId: string, words: string): Promise<{ number: number; title: string; state: MyOpenRequest['state'] }> {
  const r = await lockRequest(ctx.tx, requestId)
  const [item] = r.workItemId ? await ctx.tx.select({ state: workItems.state }).from(workItems).where(eq(workItems.id, r.workItemId)) : []
  const open = UNDECIDED.includes(r.state) || (r.state === 'converted' && item?.state === 'active')
  if (!open) throw invalidState()
  await ctx.tx.insert(requestRequesters).values({ requestId: r.id, personId, role: 'me_too' }).onConflictDoNothing()
  // Phase C (§12.3): joining a request that is work already follows the work item.
  if (r.state === 'converted' && r.workItemId && (await isOwnWorkItem(ctx.tx, r.id, r.workItemId))) await addCoRequesters(ctx.tx, r.workItemId, r.id)
  const text = clip(words.trim(), 2000)
  if (text) await ctx.tx.insert(requestMessages).values({ requestId: r.id, kind: 'me_too', text, authorId: personId })
  await ctx.tx.update(requests).set({ updatedAt: new Date() }).where(eq(requests.id, r.id))
  const projectId = await inboxProject(ctx.tx, r.projectId)
  if (projectId) await recordEvent(ctx, { type: 'request.joined', projectId, workItemId: r.workItemId, taskId: null, requestId: r.id, payload: { requestId: r.id, personId } })
  return { number: r.number, title: r.title, state: myRequestState(r.state as RequestState) }
}
