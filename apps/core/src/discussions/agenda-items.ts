import type { AgendaItem, AgendaItemCreate, AgendaItemOutcome, AgendaItemPatch, DeckPlainReason, DeckState, Me } from '@yoda/shared'
import { and, asc, desc, eq, sql } from 'drizzle-orm'
import { forbidden, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { agendaDeckVersions, agendaItems, agendas, discussions, projects } from '../db/schema.js'
import type { WorkCtx } from '../work/context.js'
import { isPmOrAdmin } from '../work/engine.js'
import { createAgenda, insertAgendaItem, refreshTopicAgenda } from './agendas.js'
import { canEditMeeting, canSeeMeeting, meetingVisibleTo, requireMeetingVisible, type MeetingRow } from '../meetings/service.js'
import { nextInSeries } from '../meetings/series.js'
import { requireDiscussionVisible, type DiscussionRow } from './queries.js'
import { isUndecided, lockDiscussion } from './service.js'
import { requestActionProposals } from './actions.js'
import { recordAfterMinutes } from './decision-records.js'

type Conn = Db | Tx
export type AgendaItemRow = typeof agendaItems.$inferSelect

/**
 * Topic → meeting (1.58). A topic (ประเด็นหารือ) is put on a meeting as an agenda item that carries what the meeting
 * needs. One topic can be on several meetings. Who may: whoever edits the meeting (1.68.0: its organiser, chair, the
 * PMs of its project, admins) adds topics to it; they and the topic's managers (its raiser, a PM of its project, an
 * admin) edit an item; only the topic's managers write its minutes and set its outcome. Everyone else on staff who sees the topic's project reads it.
 */

/** The raiser, a PM of the topic's project or an admin (department topics: admins). */
async function managesTopic(db: Conn, me: Me, d: Pick<DiscussionRow, 'projectId' | 'raisedBy'>): Promise<boolean> {
  if (d.raisedBy === me.id || me.isAdmin) return true
  return d.projectId ? isPmOrAdmin(db, me, d.projectId) : false
}

/** Whether `me` may edit this item, its minutes and its deck: whoever edits the meeting, or manages the topic. */
export async function canEditItem(db: Conn, me: Me, d: Pick<DiscussionRow, 'projectId' | 'raisedBy'>, meeting: MeetingRow): Promise<boolean> {
  return (await canEditMeeting(db, me, meeting)) || (await managesTopic(db, me, d))
}

/** Why the topic may not go to the AI at all (D6 of task views, applied to decks), or null. */
export type Withheld = Extract<DeckPlainReason, 'no_ai' | 'sensitive' | 'restricted'>

const select = (db: Conn) =>
  db
    .select({
      item: agendaItems,
      agendaTitle: agendas.title,
      meetingAt: agendas.meetingAt,
      question: discussions.question,
      projectId: discussions.projectId,
      projectName: projects.name,
      noAi: projects.noAi,
      version: sql<number | null>`(select max(${agendaDeckVersions.version}) from ${agendaDeckVersions} where ${agendaDeckVersions.agendaItemId} = ${agendaItems.id})`,
    })
    .from(agendaItems)
    .innerJoin(agendas, eq(agendas.id, agendaItems.agendaId))
    .innerJoin(discussions, eq(discussions.id, agendaItems.discussionId))
    .leftJoin(projects, eq(projects.id, discussions.projectId))

type Selected = Awaited<ReturnType<ReturnType<typeof select>['where']>>[number]

function toItem(r: Selected, withheld: Withheld | null): AgendaItem {
  const i = r.item
  return {
    id: i.id,
    agendaId: i.agendaId,
    agendaTitle: r.agendaTitle,
    meetingAt: r.meetingAt.toISOString(),
    discussionId: i.discussionId,
    question: r.question,
    projectId: r.projectId,
    projectName: r.projectName,
    position: i.position,
    summary: i.summary,
    options: i.options,
    positions: i.positions,
    decisionNeeded: i.decisionNeeded,
    minutesAllowed: i.minutesAllowed,
    notes: i.notes,
    outcome: i.outcome as AgendaItemOutcome | null,
    deckState: i.deckState as DeckState,
    deckVersion: r.version === null ? null : Number(r.version),
    deckWithheld: withheld,
    createdAt: i.createdAt.toISOString(),
    updatedAt: i.updatedAt.toISOString(),
  }
}

/** The item's row, its topic and its meeting, 404 unless all exist and `me` may see the topic and the meeting. */
export async function visibleItem(db: Conn, me: Me, id: string): Promise<{ item: AgendaItemRow; d: DiscussionRow; meeting: MeetingRow }> {
  const [row] = await db
    .select({ item: agendaItems, d: discussions, meeting: agendas })
    .from(agendaItems)
    .innerJoin(discussions, eq(discussions.id, agendaItems.discussionId))
    .innerJoin(agendas, eq(agendas.id, agendaItems.agendaId))
    .where(eq(agendaItems.id, id))
  if (!row || !(await canSeeMeeting(db, me, row.meeting))) throw notFound()
  await requireDiscussionVisible(db, me, row.d)
  return row
}

/** The topic's meetings, newest meeting first. */
export async function listTopicItems(db: Conn, me: Me, discussionId: string, withheldOf: (d: DiscussionRow) => Promise<Withheld | null>): Promise<AgendaItem[]> {
  const [d] = await db.select().from(discussions).where(eq(discussions.id, discussionId))
  if (!d) throw notFound()
  await requireDiscussionVisible(db, me, d)
  const rows = await select(db)
    .where(and(eq(agendaItems.discussionId, discussionId), meetingVisibleTo(me)))
    .orderBy(desc(agendas.meetingAt), desc(agendaItems.createdAt))
  const withheld = await withheldOf(d)
  return rows.map((r) => toItem(r, withheld))
}

export async function getAgendaItem(db: Conn, me: Me, id: string, withheldOf: (d: DiscussionRow) => Promise<Withheld | null>): Promise<AgendaItem> {
  const { d } = await visibleItem(db, me, id)
  const [r] = await select(db).where(eq(agendaItems.id, id))
  if (!r) throw notFound()
  return toItem(r, await withheldOf(d))
}

/** The items of one meeting that `me` may see, in agenda order. */
export async function meetingItems(db: Conn, me: Me, agendaId: string, withheldOf: (d: DiscussionRow) => Promise<Withheld | null>): Promise<AgendaItem[]> {
  await requireMeetingVisible(db, me, agendaId)
  const rows = await select(db).where(eq(agendaItems.agendaId, agendaId)).orderBy(asc(agendaItems.position), asc(agendaItems.id))
  const out: AgendaItem[] = []
  for (const r of rows) {
    const [d] = await db.select().from(discussions).where(eq(discussions.id, r.item.discussionId))
    if (!d) continue
    const visible = await requireDiscussionVisible(db, me, d).then(() => true, () => false)
    if (visible) out.push(toItem(r, await withheldOf(d)))
  }
  return out
}

/**
 * `POST /discussions/:id/agenda-items`: puts an undecided topic (409 otherwise) on an existing meeting or a new one
 * (`newAgenda`, with its attendees), last on that agenda. Whoever edits the meeting (403 otherwise; a new meeting: any
 * member of staff). The same topic twice on one
 * meeting is 409 `already_on_agenda`. Returns the new item's id.
 */
export async function addTopicToAgenda(ctx: WorkCtx, me: Me, discussionId: string, input: AgendaItemCreate): Promise<string> {
  const { tx } = ctx
  if (!me.isStaff) throw forbidden()
  const [ref] = await tx.select().from(discussions).where(eq(discussions.id, discussionId))
  if (!ref) throw notFound()
  await requireDiscussionVisible(tx, me, ref)
  const agendaId = input.newAgenda ? await createAgenda(ctx, me, input.newAgenda) : input.agendaId!
  // Lock order as putAgendaItems: the agenda, then the discussion. Whoever edits the meeting adds topics to it.
  const meeting = await requireMeetingVisible(tx, me, agendaId, true)
  if (!(await canEditMeeting(tx, me, meeting))) throw forbidden()
  if (meeting.state === 'cancelled') throw invalidState('cancelled')
  const d = await lockDiscussion(tx, discussionId)
  await requireDiscussionVisible(tx, me, d)
  if (!isUndecided(d.state)) throw invalidState()
  const [dup] = await tx
    .select({ id: agendaItems.id })
    .from(agendaItems)
    .where(and(eq(agendaItems.agendaId, agendaId), eq(agendaItems.discussionId, discussionId)))
  if (dup) throw invalidState('already_on_agenda')
  const [last] = await tx
    .select({
      n: sql<number>`coalesce(max(${agendaItems.position}) + 1, 0)::int`,
    })
    .from(agendaItems)
    .where(eq(agendaItems.agendaId, agendaId))
  const id = await insertAgendaItem(ctx, me, agendaId, d, last?.n ?? 0, {
    summary: input.summary,
    positions: input.positions,
    decisionNeeded: input.decisionNeeded,
    minutesAllowed: input.minutesAllowed,
  })
  await refreshTopicAgenda(tx, d)
  return id
}

/**
 * `PATCH /agenda-items/:id`: whoever edits the meeting and the topic's managers (403 otherwise) edit what the meeting
 * sees; the topic's managers and the meeting's chair (1.69.0) write the minutes (`notes`), only the managers set the outcome. A topic no longer undecided keeps its items readable but its outcome
 * and minutes may still be written (the minutes of the meeting that decided it). Setting an outcome other than
 * `decided` takes the topic back to `open` when it is on no other meeting still to come.
 */
export async function patchAgendaItem(ctx: WorkCtx, me: Me, id: string, patch: AgendaItemPatch): Promise<void> {
  const { tx } = ctx
  const ref = await visibleItem(tx, me, id)
  if (!(await canEditItem(tx, me, ref.d, ref.meeting))) throw forbidden()
  // The outcome speaks for the topic and starts its AI follow-ups: its managers only (raiser, a PM of its project, an
  // admin), not whoever booked a meeting it is on (review L3). The minutes also the meeting's chair (1.69.0): they run
  // the meeting and record what was said, even on a topic they do not manage.
  const manages = patch.notes !== undefined || patch.outcome !== undefined ? await managesTopic(tx, me, ref.d) : false
  if (patch.outcome !== undefined && !manages) throw forbidden()
  if (patch.notes !== undefined && !manages && ref.meeting.chairId !== me.id) throw forbidden()
  const d = await lockDiscussion(tx, ref.d.id)
  const [item] = await tx.select().from(agendaItems).where(eq(agendaItems.id, id)).for('update')
  if (!item) throw notFound()
  if (patch.options && !isUndecided(d.state)) throw invalidState()
  const set: Partial<typeof agendaItems.$inferInsert> = {}
  for (const k of ['summary', 'options', 'positions', 'decisionNeeded', 'minutesAllowed', 'notes', 'outcome'] as const) {
    if (patch[k] !== undefined) (set as Record<string, unknown>)[k] = patch[k]
  }
  if (!Object.keys(set).length) return
  await tx.update(agendaItems).set({ ...set, updatedAt: sql`now()` }).where(eq(agendaItems.id, id))
  // ต่อครั้งหน้า on a meeting of a series (§4.6, 1.69.0): the topic goes on the series' next meeting too.
  if (patch.outcome === 'continued' && item.outcome !== 'continued') await carryToNext(ctx, me, ref.meeting, d, item)
  if (patch.outcome !== undefined) await refreshTopicAgenda(tx, d)
  // Minutes written for the first time, or the item decided here: the AI proposes the actions that follow (1.58). Only
  // the topic's managers start the AI: a chair who does not manage the topic records the minutes, nothing more (any
  // member of staff can book a meeting and chair it, review L2 of 1.69.0).
  const minutesNow = manages && patch.notes !== undefined && !!patch.notes.trim() && !item.notes.trim()
  if (minutesNow || (patch.outcome === 'decided' && item.outcome !== 'decided')) await requestActionProposals(ctx, null, d)
  // Minutes on a topic become decision knowledge (1.58): its record is drafted again, or a ประเด็นเปิด summary.
  if (minutesNow) await recordAfterMinutes(ctx, d, id, patch.notes!)
  emitTopicLive(ctx, d)
}

/** The topic on the next meeting of the same series still to come, unless it is there already. */
async function carryToNext(ctx: WorkCtx, me: Me, meeting: MeetingRow, d: DiscussionRow, item: AgendaItemRow): Promise<void> {
  const { tx } = ctx
  const next = await nextInSeries(tx, meeting)
  if (!next) return
  // Never onto a meeting the person cannot see (a private one they are not in, review L4).
  const [nextRow] = await tx.select().from(agendas).where(eq(agendas.id, next))
  if (!nextRow || !(await canSeeMeeting(tx, me, nextRow))) return
  const [there] = await tx
    .select({ id: agendaItems.id })
    .from(agendaItems)
    .where(and(eq(agendaItems.agendaId, next), eq(agendaItems.discussionId, d.id)))
  if (there) return
  const [last] = await tx
    .select({ n: sql<number>`coalesce(max(${agendaItems.position}) + 1, 0)::int` })
    .from(agendaItems)
    .where(eq(agendaItems.agendaId, next))
  await insertAgendaItem(ctx, me, next, d, last?.n ?? 0, { summary: item.summary, positions: item.positions, decisionNeeded: item.decisionNeeded, minutesAllowed: item.minutesAllowed })
}

/** Removes the topic from that meeting (whoever edits the meeting); its deck goes with it. */
export async function removeAgendaItem(ctx: WorkCtx, me: Me, id: string): Promise<void> {
  const { tx } = ctx
  const ref = await visibleItem(tx, me, id)
  const meeting = await requireMeetingVisible(tx, me, ref.item.agendaId, true)
  if (!(await canEditMeeting(tx, me, meeting))) throw forbidden()
  const d = await lockDiscussion(tx, ref.d.id)
  await tx.delete(agendaItems).where(eq(agendaItems.id, id))
  await refreshTopicAgenda(tx, d)
  emitTopicLive(ctx, d)
}

/**
 * A decision recorded "in this meeting" (`DiscussionDecide.agendaItemId`, same transaction, topic locked): the
 * item's outcome becomes `decided`. An item of another topic is 422.
 */
export async function markDecidedInMeeting(tx: Tx, discussionId: string, agendaItemId: string): Promise<boolean> {
  const done = await tx
    .update(agendaItems)
    .set({ outcome: 'decided', updatedAt: sql`now()` })
    .where(and(eq(agendaItems.id, agendaItemId), eq(agendaItems.discussionId, discussionId)))
    .returning({ id: agendaItems.id })
  return done.length > 0
}

/** Live-only: open topic, agenda and deck pages refresh. */
export function emitTopicLive(ctx: WorkCtx, d: Pick<DiscussionRow, 'projectId' | 'workItemId' | 'taskId'>): void {
  ctx.emitted.push({
    type: 'discussion.agenda_item',
    projectId: d.projectId,
    workItemId: d.projectId ? d.workItemId : null,
    taskId: d.projectId ? d.taskId : null,
    conversationId: null,
    personId: null,
  })
}
