import { randomUUID } from 'node:crypto'
import type {
  DecisionState,
  KnowledgeAcceptVersion,
  KnowledgeCreate,
  KnowledgeEntry,
  KnowledgeSource,
  KnowledgeScope,
  KnowledgeShare,
  KnowledgeStatus,
  KnowledgeType,
  KnowledgeUpdate,
  Me,
  SourceKind,
} from '@yoda/shared'
import { restrictedReason, splitDesignDoc } from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import { AiRefused, errorSummary, type AiGateway } from '../ai/gateway.js'
import type { AttachmentRow } from '../attachments/service.js'
import type { Db, Tx } from '../db/client.js'
import { attachments, knowledgeCaptures, knowledgeChunks, knowledgeEntries, people, projectMembers, projects, workItems } from '../db/schema.js'
import { queueIssueSync } from '../gitlab/sync.js'
import type { JobRun } from '../jobs/queue.js'
import { notify } from '../notifications/service.js'
import { canSeeProject } from '../work/queries.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { chunkText } from './chunk.js'
import { assertMemoryEditor, assertNotOwnDraft, isSharedMemory, screenMemory } from './memory-gate.js'
import { dueExpr, normPath } from './due.js'

type Conn = Db | Tx
export type EntryRow = typeof knowledgeEntries.$inferSelect

export type CreateInput = KnowledgeCreate & {
  status?: KnowledgeStatus
  sourceKind?: SourceKind
  sourceRef?: string | null
  attachmentId?: string | null
  sources?: KnowledgeSource[]
  /** A proposed new version of this live entry (a draft in its own lineage, see `acceptVersion`). */
  supersedesId?: string | null
  /** Decision records (1.58): the topic recorded and the record's standing. */
  discussionId?: string | null
  decisionState?: DecisionState | null
  /** 1.112.0: shared beyond the project (an answer to another project's question, kept as shared knowledge). */
  share?: KnowledgeShare
  /** 1.118.0: a proposal that `supersedesId` is no longer true, why the AI proposes it, and the project's design document. */
  proposes?: 'retire' | null
  proposalReason?: string | null
  topic?: 'design' | null
}

/** `source_ref` of the entries file screening writes: this prefix and the first file's id. */
export const SCREEN_REF = 'screen:'
/** The same, of a text written from staff's own files only (`staffOwn`). */
export const SCREEN_STAFF_REF = `${SCREEN_REF}staff:`

/** Sources as stored: paths without a leading `./` or `/`, duplicates dropped. */
export function cleanSources(sources: KnowledgeSource[] | undefined): KnowledgeSource[] {
  const seen = new Set<string>()
  const out: KnowledgeSource[] = []
  for (const s of sources ?? []) {
    const v = 'path' in s ? { ...s, path: normPath(s.path) } : s
    const key = JSON.stringify(v)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(v)
  }
  return out
}

// ---------- reads ----------

export const entryColumns = {
  id: knowledgeEntries.id,
  lineageId: knowledgeEntries.lineageId,
  version: knowledgeEntries.version,
  scope: knowledgeEntries.scope,
  projectId: knowledgeEntries.projectId,
  workItemId: knowledgeEntries.workItemId,
  type: knowledgeEntries.type,
  title: knowledgeEntries.title,
  body: knowledgeEntries.body,
  status: knowledgeEntries.status,
  sourceKind: knowledgeEntries.sourceKind,
  sourceRef: knowledgeEntries.sourceRef,
  noAi: knowledgeEntries.noAi,
  attachmentId: knowledgeEntries.attachmentId,
  createdById: knowledgeEntries.createdBy,
  createdByName: people.displayName,
  supersededAt: knowledgeEntries.supersededAt,
  createdAt: knowledgeEntries.createdAt,
  checkedAt: knowledgeEntries.checkedAt,
  sources: knowledgeEntries.sources,
  supersedesId: knowledgeEntries.supersedesId,
  due: dueExpr(),
  discussionId: knowledgeEntries.discussionId,
  decisionState: knowledgeEntries.decisionState,
  replacedById: knowledgeEntries.replacedById,
  replacedAt: knowledgeEntries.replacedAt,
  share: knowledgeEntries.share,
  proposes: knowledgeEntries.proposes,
  proposalReason: knowledgeEntries.proposalReason,
  topic: knowledgeEntries.topic,
}

type EntrySelect = Awaited<ReturnType<typeof selectEntries>>[number]

export function toEntry(r: EntrySelect): KnowledgeEntry {
  return {
    ...r,
    scope: r.scope as KnowledgeScope,
    type: r.type as KnowledgeType,
    status: r.status as KnowledgeStatus,
    sourceKind: r.sourceKind as SourceKind,
    supersededAt: r.supersededAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
    checkedAt: r.checkedAt?.toISOString() ?? null,
    due: r.due ?? null,
    decisionState: (r.decisionState as DecisionState | null) ?? null,
    replacedAt: r.replacedAt?.toISOString() ?? null,
    share: r.share as KnowledgeShare,
  }
}

function selectEntries(db: Conn) {
  return db.select(entryColumns).from(knowledgeEntries).leftJoin(people, eq(people.id, knowledgeEntries.createdBy))
}

/**
 * Department entries: every staff member. Project / work-item entries: project members and admins; a project entry
 * shared (1.112.0, D11) with `department`: every staff member, with `related`: members of a project with an active
 * relation to its project. Only confirmed, current shared entries are read beyond the project.
 */
async function canRead(db: Conn, me: Me, row: { projectId: string | null; share?: string; status?: string; supersededAt?: Date | string | null }): Promise<boolean> {
  if (!me.isStaff) return false
  if (row.projectId === null || (await canSeeProject(db, me, row.projectId))) return true
  if (!row.share || row.share === 'none' || row.status !== 'confirmed' || row.supersededAt) return false
  if (row.share === 'department') return true
  return (await relatedReaders(db, me, row.projectId)).length > 0
}

/** `me`'s projects with an active relation to `projectId` (they read its `related` entries). */
async function relatedReaders(db: Conn, me: Me, projectId: string): Promise<string[]> {
  const rows = await db.execute<{ id: string }>(sql`
    select pm.project_id as id from project_members pm
    join project_relations r on r.state = 'active'
      and ((r.consumer_project_id = pm.project_id and r.provider_project_id = ${projectId})
        or (r.provider_project_id = pm.project_id and r.consumer_project_id = ${projectId}))
    where pm.person_id = ${me.id}`)
  return (Array.isArray(rows) ? rows : (rows as { rows: { id: string }[] }).rows).map((r) => r.id)
}

/** SQL: a project entry shared beyond its project that `me` may read (1.112.0): department-wide, or related to theirs. */
export function sharedTo(me: Me): SQL {
  return sql`(${knowledgeEntries.scope} = 'project' and ${knowledgeEntries.status} = 'confirmed' and ${knowledgeEntries.supersededAt} is null and (
    ${knowledgeEntries.share} = 'department'
    or (${knowledgeEntries.share} = 'related' and exists (
      select 1 from project_members pm join project_relations r on r.state = 'active'
        and ((r.consumer_project_id = pm.project_id and r.provider_project_id = ${knowledgeEntries.projectId})
          or (r.provider_project_id = pm.project_id and r.consumer_project_id = ${knowledgeEntries.projectId}))
      where pm.person_id = ${me.id}))))`
}

/**
 * `PUT /knowledge/:id/share` (1.112.0, D11): a PM of the entry's project (or an admin) sets who outside the project
 * reads it. Project entries only; the current version, and every later version, carry it.
 */
export async function setShare(ctx: WorkCtx, me: Me, id: string, share: KnowledgeShare): Promise<void> {
  const { tx } = ctx
  const [row] = await tx.select().from(knowledgeEntries).where(eq(knowledgeEntries.id, id)).for('update')
  if (!row || !(await canRead(tx, me, row))) throw notFound()
  if (!row.projectId || row.scope !== 'project') throw invalidState('not_project_entry')
  if (row.supersededAt) throw invalidState('superseded')
  if (!me.isAdmin) {
    const [pm] = await tx
      .select({ id: projectMembers.personId })
      .from(projectMembers)
      .where(and(eq(projectMembers.projectId, row.projectId), eq(projectMembers.personId, me.id), sql`'PM' = any(${projectMembers.roles})`))
    if (!pm) throw forbidden()
  }
  if (row.share === share) return
  // Nothing with patient data leaves the project (§7.3, review M2).
  if (share !== 'none' && restrictedReason(`${row.title}\n${row.body}`)) throw new HttpError(422, { error: 'invalid_state', reason: 'xp_restricted' })
  await tx.update(knowledgeEntries).set({ share }).where(eq(knowledgeEntries.id, row.id))
  await recordEvent(ctx, { type: 'knowledge.shared', projectId: row.projectId, workItemId: null, taskId: null, payload: { entryId: row.id, share } })
}

/**
 * SQL condition for anything sent to the AI: not an unreviewed GitLab draft (comment text from developers is
 * untrusted input until staff confirm it).
 */
export function notGitLabDraft(): SQL {
  return sql`not (${knowledgeEntries.sourceKind} in ('gitlab', 'github') and ${knowledgeEntries.status} = 'draft')`
}

/** SQL condition: entries `me` may read. */
export function visibleTo(me: Me): SQL | undefined {
  if (me.isAdmin) return undefined
  return or(
    isNull(knowledgeEntries.projectId),
    inArray(
      knowledgeEntries.projectId,
      sql`(select ${projectMembers.projectId} from ${projectMembers} where ${projectMembers.personId} = ${me.id})`,
    ),
  )
}

/** Any version, or null when missing or not visible. */
export async function getEntry(db: Conn, me: Me, id: string): Promise<KnowledgeEntry | null> {
  const [r] = await selectEntries(db).where(eq(knowledgeEntries.id, id))
  if (!r || !(await canRead(db, me, r))) return null
  return toEntry(r)
}

/** All versions of the entry's lineage, oldest first; null when not visible. */
export async function listVersions(db: Conn, me: Me, id: string): Promise<KnowledgeEntry[] | null> {
  const entry = await getEntry(db, me, id)
  if (!entry) return null
  // A shared entry read from another project (1.112.0): its current version only, never the earlier ones.
  if (entry.projectId && !(await canSeeProject(db, me, entry.projectId))) return [entry]
  const rows = await selectEntries(db)
    .where(eq(knowledgeEntries.lineageId, entry.lineageId))
    .orderBy(asc(knowledgeEntries.version))
  return rows.map(toEntry)
}

/** Current versions, newest first. Callers check project / work item visibility for the filters. */
export interface ListFilter {
  projectId?: string
  workItemId?: string
  type?: KnowledgeType
  status?: KnowledgeStatus
  /** Only entries due for review. */
  due?: boolean
  /** Decision records by standing (1.58); `active` includes decisions recorded before 1.58 (no standing). */
  decisionState?: DecisionState
  limit?: number
  offset?: number
}

function listConds(me: Me, f: ListFilter): SQL | undefined {
  const conds: (SQL | undefined)[] = [isNull(knowledgeEntries.supersededAt), visibleTo(me)]
  if (f.projectId) conds.push(eq(knowledgeEntries.projectId, f.projectId))
  if (f.workItemId) conds.push(eq(knowledgeEntries.workItemId, f.workItemId))
  if (f.type) conds.push(eq(knowledgeEntries.type, f.type))
  if (f.status) conds.push(eq(knowledgeEntries.status, f.status))
  if (f.due) conds.push(sql`(${dueExpr()}) is not null`)
  if (f.decisionState) {
    conds.push(eq(knowledgeEntries.type, 'decision'))
    conds.push(f.decisionState === 'active' ? sql`coalesce(${knowledgeEntries.decisionState}, 'active') = 'active'` : eq(knowledgeEntries.decisionState, f.decisionState))
  }
  return and(...conds)
}

export async function listEntries(db: Conn, me: Me, f: ListFilter): Promise<KnowledgeEntry[]> {
  const rows = await selectEntries(db)
    .where(listConds(me, f))
    .orderBy(desc(knowledgeEntries.createdAt), desc(knowledgeEntries.id))
    .limit(f.limit ?? 200)
    .offset(f.offset ?? 0)
  return rows.map(toEntry)
}

/** How many current versions match the list filter (limit and offset ignored). */
export async function countEntries(db: Conn, me: Me, f: ListFilter): Promise<number> {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(knowledgeEntries).where(listConds(me, f))
  return r?.n ?? 0
}

/** Project of a work item, or null when it does not exist. */
export async function workItemProject(db: Conn, workItemId: string): Promise<string | null> {
  const [w] = await db.select({ projectId: workItems.projectId }).from(workItems).where(eq(workItems.id, workItemId))
  return w?.projectId ?? null
}

// ---------- writes ----------

/**
 * Write = project members (any role) or admin; department = admin. `me` null is the system (no checks).
 * Non-visible projects answer 404 so ids are never probed.
 */
async function assertWritable(tx: Tx, me: Me | null, projectId: string | null): Promise<void> {
  if (!me) return
  if (!me.isStaff) throw forbidden()
  if (projectId === null) {
    if (!me.isAdmin) throw forbidden()
    return
  }
  if (!(await canSeeProject(tx, me, projectId))) throw notFound()
  // People make no new or changed knowledge in an archived project (an AI run already under way may still record its draft).
  const [p] = await tx.select({ status: projects.status }).from(projects).where(eq(projects.id, projectId))
  if (p?.status === 'archived') throw invalidState('project_archived')
}

async function recordKnowledgeEvent(
  ctx: WorkCtx,
  type: 'knowledge.created' | 'knowledge.updated' | 'knowledge.confirmed' | 'knowledge.checked' | 'knowledge.discarded' | 'knowledge.retired' | 'knowledge.restored',
  row: EntryRow,
  extra: Record<string, unknown> = {},
): Promise<void> {
  // Department entries record no events: events belong to a project.
  if (!row.projectId) return
  await recordEvent(ctx, {
    type,
    projectId: row.projectId,
    workItemId: row.workItemId,
    taskId: null,
    payload: { entryId: row.id, lineageId: row.lineageId, version: row.version, title: row.title, ...extra },
  })
}

export async function createEntry(ctx: WorkCtx, me: Me | null, input: CreateInput): Promise<string> {
  const { tx } = ctx
  let projectId: string | null = null
  let workItemId: string | null = null
  if (input.scope === 'project') {
    if (!input.projectId) throw notFound()
    const [p] = await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, input.projectId))
    if (!p) throw notFound()
    projectId = p.id
  } else if (input.scope === 'work_item') {
    if (!input.workItemId) throw notFound()
    projectId = await workItemProject(tx, input.workItemId)
    if (!projectId || (input.projectId && input.projectId !== projectId)) throw notFound()
    workItemId = input.workItemId
  }
  await assertWritable(tx, me, projectId)
  const sourceKind = input.sourceKind ?? 'person'
  const status = input.status ?? (sourceKind === 'ai' ? 'draft' : 'confirmed')
  // 1.83.0: shared memory has one gate, whatever writes it (memory-gate.ts). An AI's draft (a runner's
  // `write_knowledge`) may come from any member's run; anything a person writes, or that is confirmed, needs the PM.
  if (isSharedMemory({ type: input.type, projectId, workItemId })) {
    if (sourceKind !== 'ai' || status !== 'draft') await assertMemoryEditor(tx, me, { type: input.type, projectId, workItemId })
    screenMemory(input.title, input.body ?? '')
  }
  const [row] = await tx
    .insert(knowledgeEntries)
    .values({
      lineageId: randomUUID(),
      version: 1,
      scope: input.scope,
      projectId,
      workItemId,
      type: input.type,
      title: input.title,
      body: input.body ?? '',
      status,
      sourceKind,
      sourceRef: input.sourceRef ?? null,
      noAi: input.noAi ?? false,
      attachmentId: input.attachmentId ?? null,
      sources: cleanSources(input.sources),
      supersedesId: input.supersedesId ?? null,
      discussionId: input.discussionId ?? null,
      decisionState: input.decisionState ?? null,
      share: input.scope === 'project' ? (input.share ?? 'none') : 'none',
      proposes: input.proposes ?? null,
      proposalReason: input.proposalReason ?? null,
      topic: input.topic ?? null,
      createdBy: ctx.actorId,
    })
    .returning()
  await recordKnowledgeEvent(ctx, 'knowledge.created', row!)
  ctx.jobs.push({ name: 'embed-entry', id: row!.id })
  await queueIssueResync(ctx, row!)
  return row!.id
}

/**
 * An AI draft written once per task and title (`write_knowledge` from a run, `sourceRef` = the task). A retried run
 * that writes the same entry again (same task, type and title, where it lives) updates the earlier draft instead of
 * adding a duplicate: the same text is a no-op, changed text a new draft version. An entry a person has confirmed
 * meanwhile is left as it is (AI text never replaces a person's confirmation; a run proposes changes with
 * `supersedes`). Callers hold the task's lock, so two writes of one title cannot race. Returns the current id.
 */
export async function createAiEntryOnce(ctx: WorkCtx, me: Me | null, input: CreateInput & { sourceRef: string }): Promise<string> {
  const k = knowledgeEntries
  const [prior] = await ctx.tx
    .select()
    .from(k)
    .where(
      and(
        eq(k.sourceKind, 'ai'),
        eq(k.sourceRef, input.sourceRef),
        eq(k.type, input.type),
        eq(k.title, input.title),
        isNull(k.supersededAt),
        isNull(k.supersedesId),
        input.workItemId ? eq(k.workItemId, input.workItemId) : isNull(k.workItemId),
      ),
    )
    .orderBy(desc(k.createdAt))
    .limit(1)
    .for('update')
  if (!prior) return createEntry(ctx, me, { ...input, sourceKind: 'ai', status: 'draft' })
  await assertWritable(ctx.tx, me, prior.projectId)
  if (prior.status !== 'draft') return prior.id
  const body = input.body ?? ''
  const sources = cleanSources(input.sources)
  if (prior.body === body && JSON.stringify(prior.sources) === JSON.stringify(sources)) return prior.id
  return insertNextVersion(ctx, prior, { body, sources, status: 'draft', proposalReason: input.proposalReason ?? null }, 'knowledge.updated')
}

/** Locks the row; 404 unless it exists and is visible, 403/404 unless writable, 409 if superseded. */
async function lockCurrent(ctx: WorkCtx, me: Me | null, id: string): Promise<EntryRow> {
  const [row] = await ctx.tx.select().from(knowledgeEntries).where(eq(knowledgeEntries.id, id)).for('update')
  if (!row) throw notFound()
  if (me && !(await canRead(ctx.tx, me, row))) throw notFound()
  await assertWritable(ctx.tx, me, row.projectId)
  await assertMemoryEditor(ctx.tx, me, row)
  if (row.supersededAt) throw invalidState()
  return row
}

/**
 * Knowledge capture (1.49): a capture's AI draft was decided where it lives (the knowledge page, the capture panel,
 * an automatic confirm), or replaced by a newer proposal. Captures still `drafted` on that draft follow it.
 */
export async function settleCaptures(
  ctx: WorkCtx,
  draftId: string,
  state: 'confirmed' | 'dropped' | 'skipped',
  opts: { entryId?: string; reason?: string; me?: Me | null } = {},
): Promise<void> {
  const settled = await ctx.tx
    .update(knowledgeCaptures)
    .set({
      state,
      reason: opts.reason ?? null,
      ...(opts.entryId ? { entryId: opts.entryId } : {}),
      ...(state === 'skipped' ? {} : { decidedBy: ctx.actorKind === 'person' ? ctx.actorId : null, decidedAt: new Date() }),
      updatedAt: new Date(),
    })
    .where(and(eq(knowledgeCaptures.entryId, draftId), eq(knowledgeCaptures.state, 'drafted')))
    .returning({ discussionId: knowledgeCaptures.discussionId, kind: knowledgeCaptures.kind, material: knowledgeCaptures.material })
  // A topic's decision record confirmed (1.58): it replaces the earlier decision on the same question it names, and the
  // topic's own ประเด็นเปิด summaries (the question is decided now).
  if (state !== 'confirmed' || !opts.entryId) return
  for (const c of settled) {
    if (!c.discussionId || c.kind !== 'decision') continue
    const replaces = (c.material as { replacesId?: string }).replacesId
    await markReplaced(ctx, opts.me ?? null, opts.entryId, { discussionId: c.discussionId, replacesId: replaces ?? null })
  }
}

/**
 * Marks decision records replaced by `byId` (แทนที่ข้อตัดสินใจเดิม): the live version of `replacesId`'s lineage (a
 * decision of another topic on the same question) and the topic's own open-question summaries. History is kept: the
 * entry stays readable, its standing `superseded`. Returns how many were marked.
 */
export async function markReplaced(ctx: WorkCtx, me: Me | null, byId: string, w: { discussionId: string; replacesId: string | null }): Promise<number> {
  const k = knowledgeEntries
  const [by] = await ctx.tx.select({ lineageId: k.lineageId, projectId: k.projectId }).from(k).where(eq(k.id, byId))
  if (!by) return 0
  const targets: SQL[] = [and(eq(k.discussionId, w.discussionId), eq(k.decisionState, 'open'))!]
  // The replaced decision must be of the same scope, or a department decision replaced by someone who may write
  // department knowledge (an admin): a project decision never supersedes another project's or the department's.
  const [old] = w.replacesId ? await ctx.tx.select({ projectId: k.projectId }).from(k).where(eq(k.id, w.replacesId)) : []
  if (old && mayReplace(me, by.projectId, old.projectId)) targets.push(sql`${k.lineageId} = (select lineage_id from knowledge_entries where id = ${w.replacesId})`)
  const done = await ctx.tx
    .update(k)
    .set({ decisionState: 'superseded', replacedById: byId, replacedAt: new Date() })
    .where(and(isNull(k.supersededAt), eq(k.type, 'decision'), sql`${k.lineageId} <> ${by.lineageId}`, or(...targets)))
    .returning()
  for (const r of done) await recordKnowledgeEvent(ctx, 'knowledge.updated', r, { replacedById: byId })
  return done.length
}

/** May a decision record of `byProjectId`, confirmed by `me` (null: the system), replace one of `oldProjectId`. */
export function mayReplace(me: Me | null, byProjectId: string | null, oldProjectId: string | null): boolean {
  if (oldProjectId === null) return byProjectId === null ? (!me || me.isAdmin) : !!me?.isAdmin
  return oldProjectId === byProjectId
}

type VersionChanges = Partial<Pick<EntryRow, 'title' | 'body' | 'noAi' | 'status' | 'sources' | 'share' | 'proposalReason' | 'topic'>>

/**
 * The next version of a lineage. A confirmed version written by a person counts as checked (the review period
 * starts again and a changed source no longer makes it due); an AI version is never checked.
 */
async function insertNextVersion(
  ctx: WorkCtx,
  old: EntryRow,
  changes: VersionChanges,
  event: 'knowledge.updated' | 'knowledge.confirmed' | 'knowledge.restored',
): Promise<string> {
  // The design document's tokens live in its text (1.118.0): a version that breaks them is refused, never stored.
  if ((changes.topic ?? old.topic) === 'design' && changes.body !== undefined) assertDesignDoc(changes.body)
  if (isSharedMemory(old)) screenMemory(changes.title ?? old.title, changes.body ?? old.body)
  // A shared lineage keeps its share level (review M2): a version that adds patient data is refused to a person, and
  // stops being shared when the AI or the system writes it.
  let unshared: 'restricted' | 'not_pm' | null = null
  if (old.share !== 'none' && restrictedReason(`${changes.title ?? old.title}\n${changes.body ?? old.body}`)) {
    if (ctx.actorKind === 'person') throw new HttpError(422, { error: 'invalid_state', reason: 'xp_restricted' })
    changes = { ...changes, share: 'none' }
    unshared = 'restricted'
  } else if (old.share !== 'none' && old.projectId && newSharedText(old, changes) && !(await sharesFor(ctx, old.projectId))) {
    // D11 (re-review N1 of PR #222): sharing is the PM's call, for each text that leaves the project. A confirmed version
    // with new text from anyone else (a member's edit, the AI's version a member accepted) stays in the project until
    // a PM shares it again.
    changes = { ...changes, share: 'none' }
    unshared = 'not_pm'
  }
  // An entry brought back (`keepFileEntry`) keeps the time it was retired.
  await ctx.tx.update(knowledgeEntries).set({ supersededAt: sql`coalesce(${knowledgeEntries.supersededAt}, now())` }).where(eq(knowledgeEntries.id, old.id))
  const { id: _id, createdAt: _c, supersededAt: _s, createdBy: _b, checkedAt: _k, dueAt: _d, dueReason: _r, ...rest } = old
  const byPerson = ctx.actorKind === 'person' && (changes.status ?? old.status) === 'confirmed'
  const [row] = await ctx.tx
    .insert(knowledgeEntries)
    .values({
      ...rest,
      // What the AI proposed and why belongs to the draft, not to the version a person confirmed.
      proposes: null,
      proposalReason: null,
      ...changes,
      version: old.version + 1,
      createdBy: ctx.actorId,
      checkedAt: byPerson ? new Date() : null,
      dueAt: byPerson ? null : old.dueAt,
      dueReason: byPerson ? null : old.dueReason,
    })
    .returning()
  await recordKnowledgeEvent(ctx, event, row!)
  ctx.jobs.push({ name: 'embed-entry', id: row!.id })
  await queueIssueResync(ctx, row!)
  if (unshared) await tellPmsUnshared(ctx, row!, unshared)
  return row!.id
}

/** 422 with what is wrong when a design document's tokens block is missing or can not be read. */
function assertDesignDoc(body: string): void {
  const { error } = splitDesignDoc(body)
  if (error) throw new HttpError(422, { error: 'invalid_state', reason: `design_tokens_invalid: ${error.slice(0, 500)}` })
}

/** Does the new version put text other projects have not read yet (a confirmed version with new or newly confirmed text)? */
function newSharedText(old: EntryRow, changes: VersionChanges): boolean {
  if ((changes.status ?? old.status) !== 'confirmed') return false
  if (old.status !== 'confirmed') return true
  return (changes.title !== undefined && changes.title !== old.title) || (changes.body !== undefined && changes.body !== old.body)
}

/** May the version's author keep it shared: a person who is an admin or a PM of the project. */
async function sharesFor(ctx: WorkCtx, projectId: string): Promise<boolean> {
  if (ctx.actorKind !== 'person' || !ctx.actorId) return false
  const [p] = await ctx.tx.select({ isAdmin: people.isAdmin }).from(people).where(eq(people.id, ctx.actorId))
  if (p?.isAdmin) return true
  const [pm] = await ctx.tx
    .select({ id: projectMembers.personId })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.personId, ctx.actorId), sql`'PM' = any(${projectMembers.roles})`))
  return !!pm
}

/** A shared entry stopped being shared by a new version (re-review N1/N2 of PR #222): its project's PMs are told. */
async function tellPmsUnshared(ctx: WorkCtx, row: EntryRow, why: 'restricted' | 'not_pm'): Promise<void> {
  if (!row.projectId) return
  const pms = await ctx.tx
    .select({ id: projectMembers.personId })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, row.projectId), sql`'PM' = any(${projectMembers.roles})`))
  for (const { id } of pms) {
    if (id === ctx.actorId) continue
    await notify(ctx, {
      personId: id,
      kind: 'project_relation',
      title:
        why === 'restricted'
          ? 'ความรู้ที่แชร์ถูกหยุดแชร์ เพราะฉบับใหม่มีข้อความคล้ายเลขบัตรประชาชน'
          : 'ความรู้ที่แชร์มีฉบับใหม่ หยุดแชร์ไว้ก่อน รอ PM ตรวจและแชร์อีกครั้ง',
      body: row.title.slice(0, 300),
      link: `/projects/${row.projectId}/knowledge/${row.id}`,
      dedupeKey: `knowledge-unshared:${row.lineageId}:${row.version}`,
    })
  }
}

/** A confirmed document / decision on a work item that already has GitLab issues refreshes their section. */
async function queueIssueResync(ctx: WorkCtx, row: EntryRow): Promise<void> {
  if (!row.workItemId || row.status !== 'confirmed' || (row.type !== 'document' && row.type !== 'decision')) return
  await queueIssueSync(ctx, row.workItemId, { withIssues: true })
}

/**
 * New version with the patch applied; a person's edit verifies the entry (status confirmed). A person editing a
 * proposed new version accepts it with the edits (`acceptVersion`).
 */
export async function updateEntry(ctx: WorkCtx, me: Me | null, id: string, patch: KnowledgeUpdate): Promise<string> {
  const old = await lockCurrent(ctx, me, id)
  if (me && old.supersedesId && old.status === 'draft') {
    if (patch.noAi !== undefined && patch.title === undefined && patch.body === undefined) throw invalidState()
    return acceptLocked(ctx, me, old, { title: patch.title, body: patch.body })
  }
  const changes: VersionChanges = {}
  if (patch.title !== undefined) changes.title = patch.title
  if (patch.body !== undefined) changes.body = patch.body
  if (patch.noAi !== undefined) changes.noAi = patch.noAi
  if (me) changes.status = 'confirmed'
  if (old.status === 'draft' && changes.status === 'confirmed') assertNotOwnDraft(me, old)
  const newId = await insertNextVersion(ctx, old, changes, 'knowledge.updated')
  if (old.status === 'draft' && changes.status === 'confirmed') await settleCaptures(ctx, old.id, 'confirmed', { entryId: newId, me })
  return newId
}

/**
 * System rewrite of an AI-authored entry (a regenerated weekly summary): a new version with the new text, back
 * to `draft` whatever the old status, so AI text never carries a person's confirmation.
 */
export async function redraftEntry(ctx: WorkCtx, id: string, changes: { title: string; body: string; sources?: KnowledgeSource[]; proposalReason?: string | null }): Promise<string> {
  const old = await lockCurrent(ctx, null, id)
  const { sources, ...text } = changes
  return insertNextVersion(ctx, old, { ...text, ...(sources ? { sources: cleanSources(sources) } : {}), status: 'draft' }, 'knowledge.updated')
}

/**
 * Drops an AI draft that is not a proposal (ไม่บันทึก on a capture): it stays in the history, superseded, and is never
 * listed or searched. Returns nothing; 409 unless it is a live draft.
 */
export async function discardDraft(ctx: WorkCtx, me: Me | null, id: string): Promise<void> {
  const row = await lockCurrent(ctx, me, id)
  if (row.status !== 'draft') throw invalidState()
  if (row.supersedesId) {
    await keepVersion(ctx, me, id)
    return
  }
  await ctx.tx.update(knowledgeEntries).set({ supersededAt: new Date() }).where(eq(knowledgeEntries.id, row.id))
  await settleCaptures(ctx, row.id, 'dropped')
  await followFiles(ctx, row, false)
  await recordKnowledgeEvent(ctx, 'knowledge.discarded', row)
}

/** draft → confirmed as a new version; a proposed new version is accepted into the entry it replaces. */
export async function confirmEntry(ctx: WorkCtx, me: Me | null, id: string): Promise<string> {
  const old = await lockCurrent(ctx, me, id)
  if (old.status !== 'draft') throw invalidState()
  assertNotOwnDraft(me, old)
  if (old.supersedesId) return acceptLocked(ctx, me, old, {})
  const newId = await insertNextVersion(ctx, old, { status: 'confirmed' }, 'knowledge.confirmed')
  await settleCaptures(ctx, old.id, 'confirmed', { entryId: newId, me })
  return newId
}

// ---------- review (agent tasks §5.4, §8.4) ----------

/**
 * The live version of the entry a proposal replaces (the entry may have been edited since: its newest version); null
 * when it was taken out of use meanwhile.
 */
async function lockTarget(ctx: WorkCtx, me: Me | null, draft: EntryRow): Promise<EntryRow | null> {
  const [first] = await ctx.tx.select({ lineageId: knowledgeEntries.lineageId }).from(knowledgeEntries).where(eq(knowledgeEntries.id, draft.supersedesId!))
  if (!first) return null
  const [live] = await ctx.tx
    .select()
    .from(knowledgeEntries)
    .where(and(eq(knowledgeEntries.lineageId, first.lineageId), isNull(knowledgeEntries.supersededAt)))
    .for('update')
  if (!live) return null
  await assertWritable(ctx.tx, me, live.projectId)
  await assertMemoryEditor(ctx.tx, me, live)
  return live
}

/** Retires a proposal once decided: it stays in the history (superseded), never listed or searched. */
async function retireProposal(ctx: WorkCtx, draft: EntryRow): Promise<void> {
  await ctx.tx.update(knowledgeEntries).set({ supersededAt: new Date() }).where(eq(knowledgeEntries.id, draft.id))
}

async function acceptLocked(ctx: WorkCtx, me: Me | null, draft: EntryRow, edits: KnowledgeAcceptVersion): Promise<string> {
  assertNotOwnDraft(me, draft)
  const target = await lockTarget(ctx, me, draft)
  if (!target) throw invalidState('target_retired')
  // "No longer true" (1.118.0), accepted as it is: the entry goes out of use. Edited first, it is a new version instead.
  if (draft.proposes === 'retire' && edits.title === undefined && edits.body === undefined) {
    await ctx.tx.update(knowledgeEntries).set({ supersededAt: new Date() }).where(eq(knowledgeEntries.id, target.id))
    await recordKnowledgeEvent(ctx, 'knowledge.retired', target, { proposalId: draft.id, ...(draft.proposalReason ? { why: draft.proposalReason.slice(0, 500) } : {}) })
    await queueIssueResync(ctx, target)
    await followFiles(ctx, target, false)
    await retireProposal(ctx, draft)
    await settleCaptures(ctx, draft.id, 'confirmed', { entryId: target.id, me })
    return target.id
  }
  const id = await insertNextVersion(
    ctx,
    target,
    { title: edits.title ?? draft.title, body: edits.body ?? draft.body, sources: draft.sources, status: 'confirmed', ...(draft.topic ? { topic: draft.topic } : {}) },
    'knowledge.confirmed',
  )
  await retireProposal(ctx, draft)
  await settleCaptures(ctx, draft.id, 'confirmed', { entryId: id, me })
  return id
}

/**
 * ยืนยันฉบับใหม่ / แก้ไขก่อนยืนยัน: a proposed new version (`supersedesId`) becomes the next version of the entry it
 * replaces, confirmed and checked, as written or with the person's edits. Returns the new version's id.
 */
export async function acceptVersion(ctx: WorkCtx, me: Me | null, draftId: string, edits: KnowledgeAcceptVersion = {}): Promise<string> {
  const draft = await lockCurrent(ctx, me, draftId)
  if (draft.status !== 'draft' || !draft.supersedesId) throw invalidState()
  return acceptLocked(ctx, me, draft, edits)
}

/** คงฉบับเดิม: the proposal is dropped and the current entry counts as checked. Returns the current entry's id. */
export async function keepVersion(ctx: WorkCtx, me: Me | null, draftId: string): Promise<string> {
  const draft = await lockCurrent(ctx, me, draftId)
  if (draft.status !== 'draft' || !draft.supersedesId) throw invalidState()
  const target = await lockTarget(ctx, me, draft)
  await retireProposal(ctx, draft)
  await settleCaptures(ctx, draft.id, 'dropped')
  await recordKnowledgeEvent(ctx, 'knowledge.discarded', draft, { supersedesId: draft.supersedesId })
  if (!target) return draft.id
  await ctx.tx.update(knowledgeEntries).set({ checkedAt: new Date(), dueAt: null, dueReason: null }).where(eq(knowledgeEntries.id, target.id))
  return target.id
}

/**
 * Still correct: a person (or a refresh run, `me` null) checked the live confirmed entry; the review period starts
 * again. No new version: the text did not change.
 */
export async function markChecked(ctx: WorkCtx, me: Me | null, id: string, how: { commit?: string; note?: string } = {}): Promise<void> {
  const row = await lockCurrent(ctx, me, id)
  if (row.status !== 'confirmed') throw invalidState()
  await ctx.tx.update(knowledgeEntries).set({ checkedAt: new Date(), dueAt: null, dueReason: null }).where(eq(knowledgeEntries.id, row.id))
  await recordKnowledgeEvent(ctx, 'knowledge.checked', row, {
    ...(how.commit ? { commit: how.commit } : {}),
    ...(how.note ? { note: how.note.slice(0, 500) } : {}),
  })
}

/**
 * Brings back an entry that was taken out of use (1.118.0, `knowledge.retired`): its last confirmed text as a new
 * confirmed version. 409 while a version of it is in force, or when it never was (a draft someone dropped).
 */
export async function restoreEntry(ctx: WorkCtx, me: Me | null, id: string): Promise<string> {
  const k = knowledgeEntries
  const [asked] = await ctx.tx.select().from(k).where(eq(k.id, id))
  if (!asked || (me && !(await canRead(ctx.tx, me, asked)))) throw notFound()
  const lineage = await ctx.tx.select().from(k).where(eq(k.lineageId, asked.lineageId)).orderBy(desc(k.version)).for('update')
  const last = lineage[0]!
  await assertWritable(ctx.tx, me, last.projectId)
  await assertMemoryEditor(ctx.tx, me, last)
  if (!last.supersededAt || last.status !== 'confirmed') throw invalidState()
  await followFiles(ctx, last, true)
  return insertNextVersion(ctx, last, {}, 'knowledge.restored')
}

/**
 * An AI-proposed new version of a live confirmed entry (`write_knowledge` with `supersedes`): a draft next to it
 * (same scope and type), shown side by side until a person accepts, edits or drops it. A newer proposal for the
 * same entry replaces an older one still waiting. `projectId`: the run's project, which the entry must belong to.
 */
export async function proposeVersion(
  ctx: WorkCtx,
  me: Me | null,
  input: {
    targetId: string
    projectId: string
    title: string
    body: string
    sources?: KnowledgeSource[]
    sourceRef: string
    /** 1.118.0: `retire`: propose that the entry is no longer true; why; the project's design document. */
    proposes?: 'retire'
    reason?: string
    topic?: 'design'
    /**
     * Knowledge capture: replace only the waiting proposals this work item's captures wrote; any other proposal (a
     * refresh run's, another item's) stays for its reviewer and the new one waits beside it.
     */
    replaceOnlyCapturesOf?: string
    /** File screening (1.122.0): replace only the waiting proposals screening itself wrote. */
    replaceOnlyScreenings?: boolean
  },
): Promise<string> {
  const [target] = await ctx.tx.select().from(knowledgeEntries).where(eq(knowledgeEntries.id, input.targetId)).for('update')
  if (!target || target.projectId !== input.projectId) throw notFound()
  if (target.supersededAt || target.status !== 'confirmed' || target.noAi) throw invalidState('not_current')
  const own = input.replaceOnlyCapturesOf
    ? sql`exists (select 1 from knowledge_captures kc where kc.entry_id = ${knowledgeEntries.id} and kc.work_item_id = ${input.replaceOnlyCapturesOf})`
    : input.replaceOnlyScreenings
      ? sql`${knowledgeEntries.sourceRef} like ${`${SCREEN_REF}%`}`
      : undefined
  const replaced = await ctx.tx
    .update(knowledgeEntries)
    .set({ supersededAt: new Date() })
    .where(and(eq(knowledgeEntries.supersedesId, target.id), eq(knowledgeEntries.status, 'draft'), isNull(knowledgeEntries.supersededAt), own))
    .returning({ id: knowledgeEntries.id })
  // A capture waiting on an older proposal of this entry: the newer one replaces it (the capture job re-points its own).
  for (const r of replaced) await settleCaptures(ctx, r.id, 'skipped', { reason: 'replaced' })
  return createEntry(ctx, me, {
    scope: target.scope as KnowledgeScope,
    projectId: target.projectId ?? undefined,
    workItemId: target.workItemId ?? undefined,
    type: target.type as KnowledgeType,
    title: input.title,
    body: input.body,
    noAi: false,
    status: 'draft',
    sourceKind: 'ai',
    sourceRef: input.sourceRef,
    sources: input.sources,
    supersedesId: target.id,
    proposes: input.proposes ?? null,
    proposalReason: input.reason ?? null,
    topic: input.topic ?? target.topic,
  })
}

// ---------- attachments ----------

/**
 * 1.122.0: a file no longer becomes an entry by itself. `keepFileEntry` is a person's "keep as knowledge" (its full
 * text, a confirmed `document`); the AI's screening writes summaries instead (knowledge/screen.ts). The file's text entry,
 * live or retired, is the one of `attachmentId` with source `upload`.
 */
const fileEntry = (attachmentId: string) => and(eq(knowledgeEntries.attachmentId, attachmentId), eq(knowledgeEntries.sourceKind, 'upload'))!

/** The file's live text entry, locked; null when it has none. */
export async function lockFileEntry(tx: Tx, attachmentId: string): Promise<EntryRow | null> {
  const [row] = await tx.select().from(knowledgeEntries).where(and(fileEntry(attachmentId), isNull(knowledgeEntries.supersededAt))).limit(1).for('update')
  return row ?? null
}

/** The file's full text as a confirmed entry: the live one, the one screening retired brought back, or a new one. */
export async function keepFileEntry(ctx: WorkCtx, me: Me, a: AttachmentRow, noAi: boolean): Promise<EntryRow> {
  if (!a.projectId || a.draft) throw invalidState()
  await assertWritable(ctx.tx, me, a.projectId)
  const live = await lockFileEntry(ctx.tx, a.id)
  if (live) return live
  const [last] = await ctx.tx.select().from(knowledgeEntries).where(fileEntry(a.id)).orderBy(desc(knowledgeEntries.createdAt), desc(knowledgeEntries.version)).limit(1).for('update')
  const id = last
    ? await insertNextVersion(ctx, last, { status: 'confirmed', noAi: last.noAi || noAi }, 'knowledge.restored')
    : await createEntry(ctx, me, {
        scope: a.workItemId ? 'work_item' : 'project',
        projectId: a.projectId,
        workItemId: a.workItemId ?? undefined,
        type: 'document',
        title: a.fileName,
        body: a.extractedText ?? '',
        noAi,
        status: 'confirmed',
        sourceKind: 'upload',
        attachmentId: a.id,
      })
  const [row] = await ctx.tx.select().from(knowledgeEntries).where(eq(knowledgeEntries.id, id))
  return row!
}

/**
 * Takes a live entry out of the knowledge base: superseded, so no list, search or AI reads it; the row and its history
 * stay (`knowledge.retired` says why) and `keepFileEntry` brings a file's text back.
 */
export async function retireEntry(ctx: WorkCtx, row: EntryRow, why: string, attachmentId: string | null): Promise<void> {
  await ctx.tx.update(knowledgeEntries).set({ supersededAt: new Date() }).where(and(eq(knowledgeEntries.id, row.id), isNull(knowledgeEntries.supersededAt)))
  await recordKnowledgeEvent(ctx, 'knowledge.retired', row, { attachmentId, why })
  await queueIssueResync(ctx, row)
}

/**
 * A person dropped an entry made of files, or brought it back (one at a time or many, 1.118.0): its files say so too,
 * and the AI does not decide on them again.
 */
async function followFiles(ctx: WorkCtx, row: EntryRow, back: boolean): Promise<void> {
  const a = attachments
  const own = row.sourceKind === 'upload' && row.attachmentId ? row.attachmentId : null
  if (!own && !row.sourceRef?.startsWith(SCREEN_REF)) return
  await ctx.tx
    .update(a)
    .set({
      knowledgeState: back ? (own ? 'kept' : 'summarized') : 'skipped',
      knowledgeReason: 'person',
      knowledgeNote: null,
      knowledgeBy: 'person',
      knowledgePersonId: ctx.actorId,
      knowledgeAt: sql`now()`,
      ...(back ? { knowledgeLineageId: row.lineageId } : {}),
    })
    .where(
      and(
        own ? eq(a.id, own) : eq(a.knowledgeLineageId, row.lineageId),
        back ? and(eq(a.knowledgeState, 'skipped'), eq(a.knowledgeReason, 'person')) : own ? undefined : eq(a.knowledgeState, 'summarized'),
      ),
    )
}

/** The next version of an AI-written file summary, by the system (never as a person's check). */
export async function rewriteSummary(ctx: WorkCtx, old: EntryRow, changes: { title: string; body: string; status: KnowledgeStatus; sourceRef: string }): Promise<string> {
  return insertNextVersion(ctx, old, changes, 'knowledge.updated')
}

/**
 * Applies an attachment's noAi change to its current entry. Setting it copies `true` onto the entry in place
 * (a handling rule, not content, so no new version). Clearing it never clears the entry's own flag: the
 * entry may have been marked noAi itself. Either way the entry is re-chunked so embeddings follow the
 * effective flag (entry noAi OR attachment noAi), which embedEntry and forAi search check separately.
 */
export async function propagateAttachmentNoAi(ctx: WorkCtx, attachmentId: string, noAi: boolean): Promise<void> {
  // 1.122.0: also the AI summary the file went into, and a new version of it waiting for a person.
  const lineage = sql`(select a.knowledge_lineage_id from attachments a where a.id = ${attachmentId})`
  const current = and(
    isNull(knowledgeEntries.supersededAt),
    or(
      eq(knowledgeEntries.attachmentId, attachmentId),
      sql`${knowledgeEntries.lineageId} = ${lineage}`,
      sql`${knowledgeEntries.supersedesId} in (select k.id from knowledge_entries k where k.lineage_id = ${lineage})`,
    ),
  )
  const rows = noAi
    ? await ctx.tx.update(knowledgeEntries).set({ noAi: true }).where(current).returning({ id: knowledgeEntries.id })
    : await ctx.tx.select({ id: knowledgeEntries.id }).from(knowledgeEntries).where(current)
  for (const r of rows) ctx.jobs.push({ name: 'embed-entry', id: r.id })
}

// ---------- embedding job ----------

/**
 * Re-chunks the entry and embeds the chunks. `noAi` entries (or entries of `noAi` attachments) are chunked
 * but never embedded; refusals (noAi project, budget) store chunks without vectors; other AI failures are
 * retried, and on the final attempt chunks are stored without vectors so trigram search still works.
 */
export async function embedEntry(deps: { db: Db; ai: Pick<AiGateway, 'embed'> }, run: JobRun): Promise<void> {
  const { db, ai } = deps
  const [row] = await db
    .select({
      id: knowledgeEntries.id,
      projectId: knowledgeEntries.projectId,
      title: knowledgeEntries.title,
      body: knowledgeEntries.body,
      noAi: knowledgeEntries.noAi,
      attachmentNoAi: attachments.noAi,
      supersededAt: knowledgeEntries.supersededAt,
      gitlabDraft: sql<boolean>`not ${notGitLabDraft()}`,
    })
    .from(knowledgeEntries)
    .leftJoin(attachments, eq(attachments.id, knowledgeEntries.attachmentId))
    .where(eq(knowledgeEntries.id, run.id))
  if (!row || row.supersededAt) return

  const texts = chunkText(`${row.title}\n\n${row.body}`)
  let vectors: number[][] | null = null
  // Confirming (or editing) the entry re-queues this job, so a reviewed GitLab note is embedded then.
  if (texts.length && !row.noAi && !row.attachmentNoAi && !row.gitlabDraft) {
    try {
      vectors = await ai.embed({ feature: 'knowledge-index', projectId: row.projectId, texts })
    } catch (err) {
      if (!(err instanceof AiRefused)) {
        if (!run.isFinalAttempt) throw err
        console.warn(`embed-entry ${row.id}: storing chunks without embeddings after final attempt: ${errorSummary(err)}`)
      }
      vectors = null
    }
  }

  await db.transaction(async (tx) => {
    // Serialize concurrent re-chunks of one entry; recheck it is still there.
    const [locked] = await tx
      .select({ noAi: knowledgeEntries.noAi, attachmentNoAi: attachments.noAi, supersededAt: knowledgeEntries.supersededAt, gitlabDraft: sql<boolean>`not ${notGitLabDraft()}` })
      .from(knowledgeEntries)
      .leftJoin(attachments, eq(attachments.id, knowledgeEntries.attachmentId))
      .where(eq(knowledgeEntries.id, row.id))
      .for('update', { of: knowledgeEntries })
    if (!locked || locked.supersededAt) return
    // A flag may have been set while embedding ran; never keep vectors for noAi content.
    if (locked.noAi || locked.attachmentNoAi || locked.gitlabDraft) vectors = null
    await tx.delete(knowledgeChunks).where(eq(knowledgeChunks.entryId, row.id))
    if (!texts.length) return
    await tx.insert(knowledgeChunks).values(
      texts.map((text, idx) => ({ entryId: row.id, idx, text, embedding: vectors?.[idx] ?? null })),
    )
  })
}
