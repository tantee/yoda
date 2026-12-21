import { CLOSED_REQUEST_STATES, CrossInbox, InboxFilters, MAX_SAVED_VIEWS, OPEN_REQUEST_STATES, SavedView, type Me, type RequestLabel, type RequestState, type RequestStateFilter, type SavedViewCreate, type SavedViewPatch } from '@yoda/shared'
import { and, desc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm'
import { forbidden, HttpError, notFound } from '../auth/plugin.js'
import type { Db } from '../db/client.js'
import { people, projectMembers, projects, requests, requestViews } from '../db/schema.js'
import { sharedSpaceId } from '../projects/shared-space.js'
import { isPmOrAdmin, memberRoles } from '../work/engine.js'
import { canSeeProject } from '../work/queries.js'
import { labelsFor } from './labels.js'
import { requestAccess, toInbox, UNDECIDED, type Access } from './service.js'

/**
 * Request triage phase C (1.113.0, §4.2, §11): the cross-project inbox (`/inbox`: every inbox the person may read) and
 * saved views (a person's own filters, or one a PM shares with the project).
 */

/** At most this many requests in the cross-project inbox (the newest first). */
export const CROSS_LIMIT = 500

const FILTERS: Record<RequestStateFilter, readonly string[] | null> = {
  open: OPEN_REQUEST_STATES,
  waiting: ['needs_info'],
  deferred: ['deferred', 'parked'],
  closed: CLOSED_REQUEST_STATES,
  all: null,
}

/** The inboxes `me` reads: an admin every active project's; staff the projects they are members of, and the shared space's when they may. */
async function readableInboxes(db: Db, me: Me): Promise<{ id: string; name: string; shared: boolean; access: Access; qc: boolean }[]> {
  if (!me.isStaff) return []
  const shared = await sharedSpaceId(db)
  const rows = me.isAdmin
    ? await db.select({ id: projects.id, name: projects.name, kind: projects.kind }).from(projects).where(eq(projects.status, 'active'))
    : await db
        .select({ id: projects.id, name: projects.name, kind: projects.kind })
        .from(projects)
        .innerJoin(projectMembers, and(eq(projectMembers.projectId, projects.id), eq(projectMembers.personId, me.id)))
        .where(eq(projects.status, 'active'))
  if (shared && !rows.some((r) => r.id === shared)) {
    const [s] = await db.select({ id: projects.id, name: projects.name, kind: projects.kind }).from(projects).where(eq(projects.id, shared))
    if (s) rows.push(s)
  }
  const out: { id: string; name: string; shared: boolean; access: Access; qc: boolean }[] = []
  for (const p of rows) {
    const access = await requestAccess(db, me, p.id)
    const roles = me.isAdmin ? null : await memberRoles(db, p.id, me.id)
    // The shared space's inbox: only those who may read it (B1), not every member.
    if (!access.see) continue
    out.push({ id: p.id, name: p.name, shared: p.id === shared, access, qc: !!roles?.includes('QC') })
  }
  return out.sort((a, b) => Number(a.shared) - Number(b.shared) || a.name.localeCompare(b.name))
}

export async function crossInbox(db: Db, me: Me, filter: RequestStateFilter = 'open'): Promise<CrossInbox> {
  const inboxes = await readableInboxes(db, me)
  const empty = { requests: [], projects: [], counts: {} as Record<RequestState, number>, labels: [], truncated: false }
  if (!inboxes.length) return CrossInbox.parse(empty)
  const shared = inboxes.find((p) => p.shared)?.id ?? null
  const ids = inboxes.map((p) => p.id)
  const own: SQL = shared ? or(inArray(requests.projectId, ids), isNull(requests.projectId))! : inArray(requests.projectId, ids)
  const states = FILTERS[filter]
  const rows = await db
    .select()
    .from(requests)
    .where(
      and(
        own,
        states ? inArray(requests.state, [...states]) : undefined,
        filter === 'closed' || filter === 'all' ? or(inArray(requests.state, [...UNDECIDED]), sql`${requests.stateChangedAt} > now() - interval '90 days'`) : undefined,
      ),
    )
    .orderBy(desc(requests.createdAt), desc(requests.id))
    .limit(CROSS_LIMIT + 1)
  const truncated = rows.length > CROSS_LIMIT
  const shown = rows.slice(0, CROSS_LIMIT)
  const byId = new Map(inboxes.map((p) => [p.id, p]))
  const can = (r: (typeof rows)[number]) => {
    const p = byId.get(r.projectId ?? shared ?? '')
    if (!p) return { triage: false, decide: false }
    return { triage: p.access.triage || (p.qc && (r.requestType === 'bug' || r.requestType === 'defect')), decide: p.access.decide }
  }
  const counted = await db
    .select({ state: requests.state, n: sql<number>`count(*)::int` })
    .from(requests)
    .where(and(own, inArray(requests.state, [...UNDECIDED])))
    .groupBy(requests.state)
  const labels = new Map<string, RequestLabel>()
  for (const p of inboxes) for (const l of await labelsFor(db, p.id, { archived: true })) labels.set(l.id, l)
  return CrossInbox.parse({
    requests: await toInbox(db, me, shown, can),
    projects: inboxes.map((p) => ({ id: p.id, name: p.name, shared: p.shared, canTriage: p.access.triage || p.qc, canDecide: p.access.decide })),
    counts: Object.fromEntries(counted.map((c) => [c.state, c.n])),
    labels: [...labels.values()],
    truncated,
  })
}

// ---------------------------------------------------------------------------------------------------------------
// Saved views

type ViewRow = typeof requestViews.$inferSelect

function toView(me: Me, v: ViewRow, ownerName: string | null): SavedView {
  const f = InboxFilters.safeParse(v.filters)
  return SavedView.parse({ id: v.id, name: v.name, projectId: v.projectId, shared: v.shared, mine: v.ownerId === me.id, ownerName, filters: f.success ? f.data : InboxFilters.parse({}), createdAt: v.createdAt.toISOString() })
}

/** A project's views (mine, and the ones shared with it), or with no project my views of the cross-project inbox. */
export async function listViews(db: Db, me: Me, projectId: string | null): Promise<SavedView[]> {
  if (projectId && !(await requestAccess(db, me, projectId)).see) throw notFound()
  const rows = await db
    .select({ v: requestViews, ownerName: people.displayName })
    .from(requestViews)
    .innerJoin(people, eq(people.id, requestViews.ownerId))
    .where(
      projectId
        ? and(eq(requestViews.projectId, projectId), or(eq(requestViews.ownerId, me.id), eq(requestViews.shared, true)))
        : and(isNull(requestViews.projectId), eq(requestViews.ownerId, me.id)),
    )
    .orderBy(requestViews.name, requestViews.id)
  return rows.map((r) => toView(me, r.v, r.ownerName))
}

async function mayShare(db: Db, me: Me, projectId: string): Promise<boolean> {
  return isPmOrAdmin(db, me, projectId)
}

export async function createView(db: Db, me: Me, input: SavedViewCreate): Promise<SavedView> {
  if (input.projectId && !(await requestAccess(db, me, input.projectId)).see) throw notFound()
  if (input.shared && (!input.projectId || !(await mayShare(db, me, input.projectId)))) throw forbidden()
  const [{ n }] = (await db.select({ n: sql<number>`count(*)::int` }).from(requestViews).where(eq(requestViews.ownerId, me.id))) as [{ n: number }]
  if (n >= MAX_SAVED_VIEWS) throw new HttpError(422, { error: 'invalid_state', reason: 'too_many_views' })
  const [row] = await db.insert(requestViews).values({ ownerId: me.id, projectId: input.projectId, name: input.name, shared: input.shared, filters: input.filters }).returning()
  return toView(me, row!, me.displayName)
}

/** The owner changes their view; a PM (or an admin) may also stop sharing, rename or delete a view shared with their project. */
async function editable(db: Db, me: Me, id: string): Promise<ViewRow> {
  const [v] = await db.select().from(requestViews).where(eq(requestViews.id, id))
  if (!v) throw notFound()
  if (v.ownerId === me.id) return v
  if (v.shared && v.projectId && (await canSeeProject(db, me, v.projectId))) {
    if (await mayShare(db, me, v.projectId)) return v
    throw forbidden()
  }
  throw notFound()
}

export async function patchView(db: Db, me: Me, id: string, patch: SavedViewPatch): Promise<SavedView> {
  const v = await editable(db, me, id)
  if (patch.shared && (!v.projectId || !(await mayShare(db, me, v.projectId)))) throw forbidden()
  // Someone else's view: only what a PM keeps in order (the name, sharing), not the owner's filters.
  if (v.ownerId !== me.id && patch.filters !== undefined) throw forbidden()
  const [row] = await db
    .update(requestViews)
    .set({ ...(patch.name !== undefined ? { name: patch.name } : {}), ...(patch.shared !== undefined ? { shared: patch.shared } : {}), ...(patch.filters !== undefined ? { filters: patch.filters } : {}), updatedAt: new Date() })
    .where(eq(requestViews.id, id))
    .returning()
  const [owner] = await db.select({ name: people.displayName }).from(people).where(eq(people.id, row!.ownerId))
  return toView(me, row!, owner?.name ?? null)
}

export async function deleteView(db: Db, me: Me, id: string): Promise<void> {
  await editable(db, me, id)
  await db.delete(requestViews).where(eq(requestViews.id, id))
}
