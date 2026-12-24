import type { Bulletin, BulletinAcks, BulletinCreate, BulletinList, BulletinListQuery, BulletinPatch, BulletinSummary, Me } from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNull, ne, sql, type SQL } from 'drizzle-orm'
import { forbidden, notFound, notMember } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { notifications, people, projectBulletinAcks, projectBulletins, projectMembers, projects } from '../db/schema.js'
import { notify } from '../notifications/service.js'
import { recordEvent, type WorkCtx } from '../work/context.js'
import { canSeeProject } from '../work/queries.js'
import { canManageProject, lockProject, requireActiveProject } from './access.js'

/**
 * A project's bulletin board (ประกาศ). Staff who see the project read and post; the author edits; the author, the PMs
 * and admins delete; the PMs and admins pin. The people asked to acknowledge a post (its audience) are the project's
 * current members who can sign in as staff, except the author. An archived project's board is read only.
 */

type Conn = Db | Tx
type Row = typeof projectBulletins.$inferSelect

const excerpt = (s: string, max = 200) => {
  const line = s.replace(/\s+/g, ' ').trim()
  return line.length > max ? `${[...line].slice(0, max - 1).join('')}…` : line
}
const noticeKey = (bulletinId: string) => `bulletin:${bulletinId}:posted`

/** Members who can be asked to acknowledge: staff (or admins) whose account is on. */
const activeMember = sql`(${people.isAdmin} or coalesce(${people.staffOverride}, ${people.lastSeenStaff})) and ${people.accountDisabledAt} is null`

async function audience(db: Conn, projectId: string): Promise<{ id: string; name: string }[]> {
  return db
    .select({ id: people.id, name: people.displayName })
    .from(projectMembers)
    .innerJoin(people, eq(people.id, projectMembers.personId))
    .where(and(eq(projectMembers.projectId, projectId), activeMember))
    .orderBy(asc(people.displayName), asc(people.id))
}

/** What the reader may do on the board; 404 when they do not see the project. */
async function reader(db: Conn, me: Me, projectId: string) {
  if (!(await canSeeProject(db, me, projectId))) throw notFound()
  const [project] = await db.select({ status: projects.status, name: projects.name }).from(projects).where(eq(projects.id, projectId))
  if (!project) throw notFound()
  const [members, manages] = await Promise.all([audience(db, projectId), canManageProject(db, me, projectId)])
  return { active: project.status === 'active', projectName: project.name, members, manages, isMember: members.some((m) => m.id === me.id) }
}
type Reader = Awaited<ReturnType<typeof reader>>

/** For a change: the project stays active and its members stay put until the transaction ends (409 `project_archived`). */
async function writer(ctx: WorkCtx, me: Me, projectId: string): Promise<Reader> {
  if (!(await canSeeProject(ctx.tx, me, projectId))) throw notFound()
  await lockProject(ctx.tx, projectId, 'share')
  await requireActiveProject(ctx.tx, projectId)
  return reader(ctx.tx, me, projectId)
}

async function requireBulletin(db: Conn, projectId: string, id: string): Promise<Row> {
  const [row] = await db.select().from(projectBulletins).where(and(eq(projectBulletins.id, id), eq(projectBulletins.projectId, projectId)))
  if (!row) throw notFound()
  return row
}
/** The post, held until the transaction ends: `update` for a change to it, `key share` only so it is not deleted meanwhile. */
async function lockBulletin(tx: Tx, projectId: string, id: string, mode: 'update' | 'key share' = 'update'): Promise<Row> {
  const [row] = await tx
    .select()
    .from(projectBulletins)
    .where(and(eq(projectBulletins.id, id), eq(projectBulletins.projectId, projectId)))
    .for(mode)
  if (!row) throw notFound()
  return row
}

const unackedBy = (me: Me): SQL =>
  and(
    ne(projectBulletins.authorId, me.id),
    sql`not exists (select 1 from ${projectBulletinAcks} where ${projectBulletinAcks.bulletinId} = ${projectBulletins.id} and ${projectBulletinAcks.personId} = ${me.id})`,
  )!

const count = async (db: Conn, where: SQL | undefined): Promise<number> => {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(projectBulletins).where(where)
  return r?.n ?? 0
}

async function summaryFor(db: Conn, me: Me, projectId: string, who: Reader): Promise<BulletinSummary> {
  const inProject = eq(projectBulletins.projectId, projectId)
  const [total, unacked] = await Promise.all([count(db, inProject), who.active && who.isMember ? count(db, and(inProject, unackedBy(me))) : 0])
  return { total, unacked }
}

export async function bulletinSummary(db: Db, me: Me, projectId: string): Promise<BulletinSummary> {
  return summaryFor(db, me, projectId, await reader(db, me, projectId))
}

async function views(db: Conn, me: Me, who: Reader, rows: Row[]): Promise<Bulletin[]> {
  if (!rows.length) return []
  const [acks, authors] = await Promise.all([
    db.select().from(projectBulletinAcks).where(inArray(projectBulletinAcks.bulletinId, rows.map((r) => r.id))),
    db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, [...new Set(rows.map((r) => r.authorId))])),
  ])
  const memberIds = new Set(who.members.map((m) => m.id))
  const names = new Map(authors.map((a) => [a.id, a.name]))
  const byBulletin = new Map<string, typeof acks>()
  for (const a of acks) {
    const list = byBulletin.get(a.bulletinId)
    if (list) list.push(a)
    else byBulletin.set(a.bulletinId, [a])
  }
  return rows.map((r) => {
    const mine = r.authorId === me.id
    const of = byBulletin.get(r.id) ?? []
    const my = of.find((a) => a.personId === me.id)
    return {
      id: r.id,
      projectId: r.projectId,
      author: { id: r.authorId, name: names.get(r.authorId) ?? '' },
      title: r.title,
      body: r.body,
      pinned: r.pinned,
      createdAt: r.createdAt.toISOString(),
      editedAt: r.editedAt?.toISOString() ?? null,
      ackedAt: my?.ackedAt.toISOString() ?? null,
      needsAck: who.active && who.isMember && !mine && !my,
      ackedCount: of.filter((a) => a.personId !== r.authorId && memberIds.has(a.personId)).length,
      audienceCount: memberIds.size - (memberIds.has(r.authorId) ? 1 : 0),
      canEdit: who.active && mine,
      canDelete: who.active && (mine || who.manages),
      canPin: who.active && who.manages,
      canSeePending: mine || who.manages,
    }
  })
}

const viewOf = async (db: Conn, me: Me, who: Reader, row: Row): Promise<Bulletin> => (await views(db, me, who, [row]))[0]!

export async function listBulletins(db: Db, me: Me, projectId: string, q: BulletinListQuery): Promise<BulletinList> {
  const who = await reader(db, me, projectId)
  const summary = await summaryFor(db, me, projectId, who)
  const onlyUnacked = q.filter === 'unacked'
  const matching = onlyUnacked ? summary.unacked : summary.total
  const rows = matching
    ? await db
        .select()
        .from(projectBulletins)
        .where(and(eq(projectBulletins.projectId, projectId), onlyUnacked ? unackedBy(me) : undefined))
        .orderBy(desc(projectBulletins.pinned), desc(projectBulletins.createdAt), desc(projectBulletins.id))
        .limit(q.limit)
    : []
  return { ...summary, items: await views(db, me, who, rows), matching, canPost: who.active, canPin: who.active && who.manages }
}

/** Who acknowledged (every reader), and who has not (the author, the PMs and admins). */
export async function bulletinAcks(db: Db, me: Me, projectId: string, id: string): Promise<BulletinAcks> {
  const who = await reader(db, me, projectId)
  const row = await requireBulletin(db, projectId, id)
  const acks = await db.select().from(projectBulletinAcks).where(eq(projectBulletinAcks.bulletinId, id)).orderBy(asc(projectBulletinAcks.ackedAt), asc(projectBulletinAcks.personId))
  const asked = new Map(who.members.filter((m) => m.id !== row.authorId).map((m) => [m.id, m.name]))
  const acked = acks.flatMap((a) => (asked.has(a.personId) ? [{ id: a.personId, name: asked.get(a.personId)!, at: a.ackedAt.toISOString() }] : []))
  const done = new Set(acked.map((a) => a.id))
  const pending = row.authorId === me.id || who.manages ? [...asked].filter(([p]) => !done.has(p)).map(([p, name]) => ({ id: p, name })) : null
  return { acked, pending }
}

const changed = (ctx: WorkCtx, projectId: string) =>
  ctx.emitted.push({ type: 'bulletin.changed', projectId, workItemId: null, taskId: null, conversationId: null, personId: null })

export async function createBulletin(ctx: WorkCtx, me: Me, projectId: string, input: BulletinCreate): Promise<Bulletin> {
  const who = await writer(ctx, me, projectId)
  if (input.pinned && !who.manages) throw forbidden()
  const [row] = await ctx.tx.insert(projectBulletins).values({ ...input, projectId, authorId: me.id }).returning()
  await recordEvent(ctx, { type: 'bulletin.posted', projectId, workItemId: null, taskId: null, payload: { bulletinId: row!.id } })
  for (const m of who.members) {
    if (m.id === me.id) continue
    await notify(ctx, {
      personId: m.id,
      kind: 'bulletin',
      title: `ประกาศใหม่ใน ${who.projectName}: ${row!.title}`,
      body: excerpt(row!.body),
      link: `/projects/${projectId}?tab=status`,
      dedupeKey: noticeKey(row!.id),
    })
  }
  return viewOf(ctx.tx, me, who, row!)
}

/** Its author changes the text. Acknowledgements stay and nobody is notified again; the post shows when it was edited. */
export async function editBulletin(ctx: WorkCtx, me: Me, projectId: string, id: string, patch: BulletinPatch): Promise<Bulletin> {
  const who = await writer(ctx, me, projectId)
  const row = await lockBulletin(ctx.tx, projectId, id)
  if (row.authorId !== me.id) throw forbidden()
  const next = { title: patch.title ?? row.title, body: patch.body ?? row.body }
  if (next.title === row.title && next.body === row.body) return viewOf(ctx.tx, me, who, row)
  const [saved] = await ctx.tx.update(projectBulletins).set({ ...next, editedAt: new Date() }).where(eq(projectBulletins.id, id)).returning()
  changed(ctx, projectId)
  return viewOf(ctx.tx, me, who, saved!)
}

export async function pinBulletin(ctx: WorkCtx, me: Me, projectId: string, id: string, pinned: boolean): Promise<Bulletin> {
  const who = await writer(ctx, me, projectId)
  if (!who.manages) throw forbidden()
  const row = await lockBulletin(ctx.tx, projectId, id)
  if (row.pinned === pinned) return viewOf(ctx.tx, me, who, row)
  const [saved] = await ctx.tx.update(projectBulletins).set({ pinned }).where(eq(projectBulletins.id, id)).returning()
  changed(ctx, projectId)
  return viewOf(ctx.tx, me, who, saved!)
}

/** Deletes the post with its acknowledgements, and its notices, which quote it. */
export async function deleteBulletin(ctx: WorkCtx, me: Me, projectId: string, id: string): Promise<void> {
  const who = await writer(ctx, me, projectId)
  const row = await lockBulletin(ctx.tx, projectId, id)
  if (row.authorId !== me.id && !who.manages) throw forbidden()
  await ctx.tx.delete(projectBulletins).where(eq(projectBulletins.id, id))
  await ctx.tx.delete(notifications).where(and(eq(notifications.kind, 'bulletin'), eq(notifications.dedupeKey, noticeKey(id))))
  await recordEvent(ctx, { type: 'bulletin.deleted', projectId, workItemId: null, taskId: null, payload: { bulletinId: id } })
}

/**
 * The reader has read it. Repeating it keeps the first time; the author's own does nothing (posting it is enough). Only
 * members are asked: 422 `not_member` for an admin outside the project. Their notice of the post is marked read.
 */
export async function acknowledgeBulletin(ctx: WorkCtx, me: Me, projectId: string, id: string): Promise<Bulletin> {
  const who = await writer(ctx, me, projectId)
  if (!who.isMember) throw notMember()
  const row = await lockBulletin(ctx.tx, projectId, id, 'key share')
  if (row.authorId === me.id) return viewOf(ctx.tx, me, who, row)
  const added = await ctx.tx.insert(projectBulletinAcks).values({ bulletinId: id, personId: me.id }).onConflictDoNothing().returning({ id: projectBulletinAcks.personId })
  if (added.length) {
    await ctx.tx
      .update(notifications)
      .set({ readAt: new Date() })
      .where(and(eq(notifications.personId, me.id), eq(notifications.dedupeKey, noticeKey(id)), isNull(notifications.readAt)))
    changed(ctx, projectId)
    ctx.emitted.push({ type: 'bulletin.acknowledged', projectId, workItemId: null, taskId: null, conversationId: null, personId: me.id })
  }
  return viewOf(ctx.tx, me, who, row)
}
