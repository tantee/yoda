import {
  AGENDA_MINUTES_DEFAULT,
  type Agenda,
  type AgendaCreate,
  type AgendaItemOption,
  type AgendaItemsPut,
  type DiscussionBrief,
  type DiscussionState,
  type Me,
  type Priority,
} from '@yoda/shared'
import { and, asc, desc, eq, gte, inArray, sql } from 'drizzle-orm'
import { forbidden, HttpError, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { agendaItems, agendas, discussionResponses, discussions, people, projectMembers, projects } from '../db/schema.js'
import type { WorkCtx } from '../work/context.js'
import { requireDiscussionVisible, visibleTo, type DiscussionRow } from './queries.js'
import { isUndecided, unprocessable, recordDiscussionEvent } from './service.js'

type Conn = Db | Tx
type AgendaRow = typeof agendas.$inferSelect

/** Editors: admins and PMs of any project. Everyone else on staff only views. */
export async function canEditAgendas(db: Conn, me: Me): Promise<boolean> {
  if (me.isAdmin) return true
  const [row] = await db
    .select({ one: sql<number>`1` })
    .from(projectMembers)
    .where(and(eq(projectMembers.personId, me.id), sql`'PM' = any(${projectMembers.roles})`))
    .limit(1)
  return !!row
}

async function loadAgendas(db: Conn, me: Me, rows: AgendaRow[]): Promise<Agenda[]> {
  if (!rows.length) return []
  const items = await db
    .select({
      agendaId: agendaItems.agendaId,
      agendaItemId: agendaItems.id,
      discussionId: discussions.id,
      position: agendaItems.position,
      question: discussions.question,
      projectName: projects.name,
      state: discussions.state,
      priority: discussions.priority,
      minutesAllowed: agendaItems.minutesAllowed,
      outcome: agendaItems.outcome,
      deckState: agendaItems.deckState,
    })
    .from(agendaItems)
    .innerJoin(discussions, eq(discussions.id, agendaItems.discussionId))
    .leftJoin(projects, eq(projects.id, discussions.projectId))
    .where(and(inArray(agendaItems.agendaId, rows.map((r) => r.id)), visibleTo(me)))
    .orderBy(asc(agendaItems.position), asc(agendaItems.id))
  const attendeeIds = [...new Set([...rows.flatMap((r) => r.attendeeIds), ...rows.flatMap((r) => (r.chairId ? [r.chairId] : []))])]
  const names = attendeeIds.length
    ? new Map((await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, attendeeIds))).map((p) => [p.id, p.name]))
    : new Map<string, string>()
  return rows.map((a) => ({
    id: a.id,
    title: a.title,
    meetingAt: a.meetingAt.toISOString(),
    createdById: a.createdBy,
    chairId: a.chairId,
    chairName: a.chairId ? (names.get(a.chairId) ?? null) : null,
    attendees: a.attendeeIds.filter((id) => names.has(id)).map((id) => ({ id, name: names.get(id)! })),
    items: items
      .filter((i) => i.agendaId === a.id)
      .map((i, n) => ({
        discussionId: i.discussionId,
        agendaItemId: i.agendaItemId,
        position: n,
        question: i.question,
        projectName: i.projectName,
        state: i.state as DiscussionState,
        priority: i.priority as Priority,
        minutesAllowed: i.minutesAllowed,
        outcome: i.outcome as Agenda['items'][number]['outcome'],
        deckState: i.deckState as Agenda['items'][number]['deckState'],
      })),
    createdAt: a.createdAt.toISOString(),
  }))
}

/** Agendas with the discussions `me` can see; `upcoming` = meeting not yet past, soonest first (else newest first). */
export async function listAgendas(db: Conn, me: Me, upcoming: boolean): Promise<Agenda[]> {
  const rows = upcoming
    ? await db.select().from(agendas).where(gte(agendas.meetingAt, sql`now()`)).orderBy(asc(agendas.meetingAt), asc(agendas.id))
    : await db.select().from(agendas).orderBy(desc(agendas.meetingAt), asc(agendas.id))
  return loadAgendas(db, me, rows)
}

export async function getAgenda(db: Conn, me: Me, id: string): Promise<Agenda> {
  const [row] = await db.select().from(agendas).where(eq(agendas.id, id))
  if (!row) throw notFound()
  return (await loadAgendas(db, me, [row]))[0]!
}

/** Only ids of people who exist, once each (a typo or a removed person is dropped, not refused). */
async function knownPeople(db: Conn, ids: readonly string[]): Promise<string[]> {
  const unique = [...new Set(ids)]
  if (!unique.length) return []
  const found = new Set((await db.select({ id: people.id }).from(people).where(inArray(people.id, unique))).map((p) => p.id))
  return unique.filter((id) => found.has(id))
}

/** A person who is on staff now (an admin, or staff by override or at their last sign-in). */
export async function isStaffPerson(db: Conn, id: string): Promise<boolean> {
  const [p] = await db
    .select({ id: people.id })
    .from(people)
    .where(and(eq(people.id, id), sql`(${people.isAdmin} or coalesce(${people.staffOverride}, ${people.lastSeenStaff}))`))
  return !!p
}

export async function createAgenda(tx: Tx, me: Me, input: Omit<AgendaCreate, 'attendeeIds'> & { attendeeIds?: string[] }): Promise<string> {
  if (!(await canEditAgendas(tx, me))) throw forbidden()
  const chairId = input.chairId ?? me.id
  if (chairId !== me.id && !(await isStaffPerson(tx, chairId))) throw new HttpError(422, { error: 'invalid_state', reason: 'chair_not_staff' })
  const [row] = await tx
    .insert(agendas)
    .values({ title: input.title, meetingAt: new Date(input.meetingAt), createdBy: me.id, chairId, attendeeIds: await knownPeople(tx, input.attendeeIds ?? []) })
    .returning({ id: agendas.id })
  return row!.id
}

/**
 * `PUT /agendas/:id/chair` (1.58): an agenda editor who created the meeting or chairs it now (or an admin) names its
 * chair, a member of staff. Chairing grants nothing on its own: see `canManageActions`.
 */
export async function setAgendaChair(tx: Tx, me: Me, id: string, chairId: string): Promise<void> {
  if (!(await canEditAgendas(tx, me))) throw forbidden()
  const row = await lockAgenda(tx, id)
  if (!me.isAdmin && row.createdBy !== me.id && row.chairId !== me.id) throw forbidden()
  if (!(await isStaffPerson(tx, chairId))) throw new HttpError(422, { error: 'invalid_state', reason: 'chair_not_staff' })
  await tx.update(agendas).set({ chairId }).where(eq(agendas.id, id))
}

export async function lockAgenda(tx: Tx, id: string): Promise<AgendaRow> {
  const [row] = await tx.select().from(agendas).where(eq(agendas.id, id)).for('update')
  if (!row) throw notFound()
  return row
}

/**
 * Lock order: agenda row, then discussion rows ordered by id, then agenda items. Never a work item lock
 * (decide/withdraw take work item -> discussion), so the two paths only ever meet on discussion rows and cannot form
 * a cycle.
 */
async function lockDiscussions(tx: Tx, ids: string[]) {
  if (!ids.length) return []
  return tx.select().from(discussions).where(inArray(discussions.id, ids)).orderBy(asc(discussions.id)).for('update')
}

const isThai = (s: string) => /[฀-๿]/.test(s)
const clipText = (s: string, max: number) => {
  const t = s.trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

/**
 * What a new agenda item starts with, from the topic as it is now: the summary (the brief's context, else the
 * details), its options with their votes, the opinions raised (positions) and the decision asked. People edit it on
 * the agenda item afterwards; later changes to the topic do not change it.
 */
export async function agendaSnapshot(
  db: Conn,
  d: Pick<DiscussionRow, 'id' | 'question' | 'details' | 'brief'>,
): Promise<{ summary: string; options: AgendaItemOption[]; positions: string; decisionNeeded: string }> {
  const brief = d.brief as DiscussionBrief | null
  const ready = brief && brief.status !== 'pending' ? brief : null
  const said = await db
    .select({ kind: discussionResponses.kind, optionKey: discussionResponses.optionKey, text: discussionResponses.text, name: people.displayName })
    .from(discussionResponses)
    .innerJoin(people, eq(people.id, discussionResponses.authorId))
    .where(eq(discussionResponses.discussionId, d.id))
    .orderBy(asc(discussionResponses.createdAt), asc(discussionResponses.id))
  const votes = new Map<string, number>()
  for (const r of said) if (r.kind === 'vote' && r.optionKey) votes.set(r.optionKey, (votes.get(r.optionKey) ?? 0) + 1)
  const options = (ready?.options ?? []).map((o) => ({ key: o.key, title: o.title, pros: o.pros, cons: o.cons, cost: '', risk: '', votes: votes.get(o.key) ?? 0 }))
  const th = isThai(d.question)
  const titleOf = new Map(options.map((o) => [o.key, o.title]))
  const positions = said
    .filter((r) => r.text.trim())
    .slice(-10)
    .map((r) => {
      const on = r.kind === 'vote' && r.optionKey ? ` (${th ? 'เลือก' : 'for'} ${titleOf.get(r.optionKey) ?? r.optionKey})` : ''
      return `- ${r.name}${on}: ${clipText(r.text.replace(/\s+/g, ' '), 300)}`
    })
    .join('\n')
  const summary = clipText((ready?.context.trim() ? ready.context : d.details) ?? '', 4000)
  const decisionNeeded = options.length
    ? th
      ? `เลือกแนวทางสำหรับ: ${d.question}`
      : `Choose the way forward for: ${d.question}`
    : th
      ? `พิจารณาและให้ข้อสรุป: ${d.question}`
      : `Discuss and conclude: ${d.question}`
  return { summary, options, positions: clipText(positions, 4000), decisionNeeded: clipText(decisionNeeded, 1000) }
}

/**
 * After a topic's agenda items changed (under its row lock): `discussions.agenda_id` points at its latest meeting (or
 * none). An undecided topic is `scheduled` while it is on a meeting whose item has no outcome yet, else `open`.
 */
export async function refreshTopicAgenda(tx: Tx, d: Pick<DiscussionRow, 'id' | 'state' | 'agendaId'>): Promise<void> {
  const rows = await tx
    .select({ agendaId: agendaItems.agendaId, outcome: agendaItems.outcome })
    .from(agendaItems)
    .innerJoin(agendas, eq(agendas.id, agendaItems.agendaId))
    .where(eq(agendaItems.discussionId, d.id))
    .orderBy(desc(agendas.meetingAt), desc(agendaItems.createdAt))
  const latest = rows[0]?.agendaId ?? null
  const set: Partial<typeof discussions.$inferInsert> = {}
  if (latest !== d.agendaId) set.agendaId = latest
  if (isUndecided(d.state)) {
    const next = rows.some((r) => r.outcome === null) ? 'scheduled' : 'open'
    if (next !== d.state) set.state = next
  }
  if (Object.keys(set).length) await tx.update(discussions).set({ ...set, updatedAt: sql`now()` }).where(eq(discussions.id, d.id))
}

/** Puts a topic (locked, undecided) on the agenda (locked) at `position`, prefilled from the topic. Returns the item id. */
export async function insertAgendaItem(
  ctx: WorkCtx,
  me: Me,
  agendaId: string,
  d: DiscussionRow,
  position: number,
  overrides: Partial<{ summary: string; positions: string; decisionNeeded: string; minutesAllowed: number }> = {},
): Promise<string> {
  const snap = await agendaSnapshot(ctx.tx, d)
  const [row] = await ctx.tx
    .insert(agendaItems)
    .values({
      agendaId,
      discussionId: d.id,
      position,
      summary: overrides.summary ?? snap.summary,
      options: snap.options,
      positions: overrides.positions ?? snap.positions,
      decisionNeeded: overrides.decisionNeeded || snap.decisionNeeded,
      minutesAllowed: overrides.minutesAllowed ?? AGENDA_MINUTES_DEFAULT,
      createdBy: me.id,
    })
    .returning({ id: agendaItems.id })
  await recordDiscussionEvent(ctx, d, 'discussion.scheduled', { payload: { agendaId, agendaItemId: row!.id } })
  return row!.id
}

/**
 * Sets the agenda's ordered list. Listed discussions must be visible to the editor (404) and open/scheduled (422;
 * checked under lock, so a discussion decided meanwhile changes nothing). A listed topic not yet on this agenda gets
 * a new agenda item (prefilled from the topic); a topic may stay on other meetings too (1.58: it is continued
 * there). Undecided items previously on the agenda but not listed are removed. Items the editor cannot see, and
 * decided/withdrawn ones, are left in place and sort after the listed ones.
 */
export async function putAgendaItems(ctx: WorkCtx, me: Me, id: string, input: AgendaItemsPut): Promise<void> {
  const { tx } = ctx
  if (!(await canEditAgendas(tx, me))) throw forbidden()
  if (new Set(input.discussionIds).size !== input.discussionIds.length) throw unprocessable()
  await lockAgenda(tx, id)
  const current = await tx.select().from(agendaItems).where(eq(agendaItems.agendaId, id))
  const byTopic = new Map(current.map((c) => [c.discussionId, c]))
  const ids = [...new Set([...current.map((c) => c.discussionId), ...input.discussionIds])]
  const rows = await lockDiscussions(tx, ids)
  const byId = new Map(rows.map((r) => [r.id, r]))
  for (const did of input.discussionIds) {
    const d = byId.get(did)
    if (!d) throw notFound()
    await requireDiscussionVisible(tx, me, d)
    if (!isUndecided(d.state)) throw unprocessable()
  }
  const listed = new Set(input.discussionIds)
  const kept: (typeof current)[number][] = []
  const touched: DiscussionRow[] = []
  for (const item of current) {
    if (listed.has(item.discussionId)) continue
    const d = byId.get(item.discussionId)!
    const visible = await requireDiscussionVisible(tx, me, d).then(() => true, () => false)
    if (!visible || !isUndecided(d.state)) kept.push(item)
    else {
      await tx.delete(agendaItems).where(eq(agendaItems.id, item.id))
      touched.push(d)
    }
  }
  for (const [index, did] of input.discussionIds.entries()) {
    const d = byId.get(did)!
    const existing = byTopic.get(did)
    if (existing) await tx.update(agendaItems).set({ position: index }).where(eq(agendaItems.id, existing.id))
    else await insertAgendaItem(ctx, me, id, d, index)
    touched.push(d)
  }
  kept.sort((a, b) => a.position - b.position)
  for (const [n, item] of kept.entries()) {
    await tx.update(agendaItems).set({ position: input.discussionIds.length + n }).where(eq(agendaItems.id, item.id))
  }
  for (const d of touched) {
    const [fresh] = await tx.select().from(discussions).where(eq(discussions.id, d.id))
    if (fresh) await refreshTopicAgenda(tx, fresh)
  }
}

/**
 * Deletes the agenda with its items (and their decks). Each topic on it then points at its latest other meeting;
 * an undecided one with no other open item returns to `open`. Decided/withdrawn ones keep their state.
 */
export async function deleteAgenda(tx: Tx, me: Me, id: string): Promise<void> {
  if (!(await canEditAgendas(tx, me))) throw forbidden()
  await lockAgenda(tx, id)
  const current = await tx.select({ id: agendaItems.discussionId }).from(agendaItems).where(eq(agendaItems.agendaId, id))
  const legacy = await tx.select({ id: discussions.id }).from(discussions).where(eq(discussions.agendaId, id))
  const rows = await lockDiscussions(tx, [...new Set([...current, ...legacy].map((c) => c.id))])
  await tx.delete(agendas).where(eq(agendas.id, id))
  for (const d of rows) {
    // The agenda row is gone, so `agenda_id` already went null (on delete set null): re-read before refreshing.
    const [fresh] = await tx.select().from(discussions).where(eq(discussions.id, d.id))
    if (fresh) await refreshTopicAgenda(tx, fresh)
  }
}
