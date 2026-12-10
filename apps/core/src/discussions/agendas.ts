import {
  AGENDA_MINUTES_DEFAULT,
  Agenda,
  type AttendeeRole,
  type MeetingResponse,
  type MeetingState,
  type MeetingVisibility,
  type AgendaItemOption,
  type AgendaItemsPut,
  type DiscussionBrief,
  type DiscussionState,
  type Me,
  type Priority,
} from '@yoda/shared'
import { and, asc, desc, eq, gte, inArray, ne, sql } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { agendaItems, agendas, discussionResponses, discussions, meetingAttendees, people, projectMembers, projects } from '../db/schema.js'
import {
  attendeesOf,
  canEditMeeting,
  canEditWith,
  createMeeting,
  meetingVisibleTo,
  myMeetings,
  meetingContentsWith,
  pmProjects,
  requireMeetingVisible,
  seenProjects,
  staffAmong,
  tellDeleted,
  writeAttendees,
} from '../meetings/service.js'
import { forgetOccurrence, seriesInfo } from '../meetings/series.js'
import type { WorkCtx } from '../work/context.js'
import { requireDiscussionVisible, visibleTo, type DiscussionRow } from './queries.js'
import { isUndecided, unprocessable, recordDiscussionEvent } from './service.js'

type Conn = Db | Tx
type AgendaRow = typeof agendas.$inferSelect

/**
 * Edits every meeting: admins only. Since 1.68.0 any member of staff books meetings, and each meeting says whether
 * `me` edits it (`canEdit`: organiser, chair, the project's PMs, admins; `canEditMeeting`).
 */
export async function canEditAgendas(_db: Conn, me: Me): Promise<boolean> {
  return me.isAdmin
}

async function loadAgendas(db: Conn, me: Me, rows: AgendaRow[]): Promise<Agenda[]> {
  if (!rows.length) return []
  const ids = rows.map((r) => r.id)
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
      notes: agendaItems.notes,
      raisedBy: discussions.raisedBy,
      topicProjectId: discussions.projectId,
    })
    .from(agendaItems)
    .innerJoin(discussions, eq(discussions.id, agendaItems.discussionId))
    .leftJoin(projects, eq(projects.id, discussions.projectId))
    .where(and(inArray(agendaItems.agendaId, ids), visibleTo(me)))
    .orderBy(asc(agendaItems.position), asc(agendaItems.id))
  const attendees = await attendeesOf(db, ids)
  const personIds = [...new Set(rows.flatMap((r) => [r.createdBy, ...(r.chairId ? [r.chairId] : [])]))]
  const names = new Map((await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, personIds))).map((p) => [p.id, p.name]))
  const projectIds = [...new Set(rows.flatMap((r) => (r.projectId ? [r.projectId] : [])))]
  const projectNames = projectIds.length
    ? new Map((await db.select({ id: projects.id, name: projects.name }).from(projects).where(inArray(projects.id, projectIds))).map((p) => [p.id, p.name]))
    : new Map<string, string>()
  const pm = await pmProjects(db, me)
  const seen = await seenProjects(db, me, projectIds)
  const series = await seriesInfo(db, rows.flatMap((r) => (r.seriesId ? [r.seriesId] : [])))
  return rows.map((a) => {
    const mine = attendees.filter((x) => x.agendaId === a.id)
    const full = meetingContentsWith(me, a, mine.some((x) => x.personId === me.id), seen)
    if (!full) {
      // Title, time and attendees only (§7, review M1): nothing of the project's meeting itself.
      return Agenda.parse({
        id: a.id,
        title: a.title,
        meetingAt: a.meetingAt.toISOString(),
        endsAt: a.endsAt.toISOString(),
        createdById: a.createdBy,
        createdByName: names.get(a.createdBy) ?? null,
        chairId: a.chairId,
        chairName: a.chairId ? (names.get(a.chairId) ?? null) : null,
        attendees: mine.map((x) => ({ id: x.personId, name: x.name, role: x.role, response: x.response, comment: '' })),
        state: a.state,
        visibility: a.visibility,
        limited: true,
        series: a.seriesId ? (series.get(a.seriesId) ?? null) : null,
        occurrenceDate: a.occurrenceDate,
        items: [],
        createdAt: a.createdAt.toISOString(),
      })
    }
    return {
      id: a.id,
      title: a.title,
      meetingAt: a.meetingAt.toISOString(),
      endsAt: a.endsAt.toISOString(),
      createdById: a.createdBy,
      createdByName: names.get(a.createdBy) ?? null,
      chairId: a.chairId,
      chairName: a.chairId ? (names.get(a.chairId) ?? null) : null,
      attendees: mine.map((x) => ({
        id: x.personId,
        name: x.name,
        role: x.role as AttendeeRole,
        response: x.response as MeetingResponse,
        comment: x.comment,
      })),
      projectId: a.projectId,
      projectName: a.projectId ? (projectNames.get(a.projectId) ?? null) : null,
      location: a.location,
      onlineUrl: a.onlineUrl,
      description: a.description,
      extraPoints: a.extraPoints,
      generalNotes: a.generalNotes,
      state: a.state as MeetingState,
      visibility: a.visibility as MeetingVisibility,
      reminderMinutes: a.reminderMinutes,
      myResponse: (mine.find((x) => x.personId === me.id)?.response as MeetingResponse | undefined) ?? null,
      canEdit: canEditWith(me, pm, a),
      limited: false,
      series: a.seriesId ? (series.get(a.seriesId) ?? null) : null,
      occurrenceDate: a.occurrenceDate,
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
          notes: i.notes,
          // The topic's managers, and the meeting's chair (1.69.0), write the topic's minutes on this meeting. Keep in
          // step with `managesTopic` in agenda-items.ts (the raiser, a PM of the topic's project, an admin).
          canWriteMinutes: me.isAdmin || a.chairId === me.id || i.raisedBy === me.id || (!!i.topicProjectId && pm.has(i.topicProjectId)),
        })),
      createdAt: a.createdAt.toISOString(),
    }
  })
}

/**
 * Meetings `me` may see (private ones only when they are in them), with the discussions they can see. `upcoming` =
 * not yet ended, soonest first (else newest first); `mine` = only meetings they are invited to, chair or created;
 * `projectId` = that project's meetings.
 */
export async function listAgendas(db: Conn, me: Me, upcoming: boolean, opts: { mine?: boolean; projectId?: string } = {}): Promise<Agenda[]> {
  // A project's meetings only for someone who sees the project (review M1), not probed.
  if (opts.projectId && !(await seenProjects(db, me, [opts.projectId])).has(opts.projectId)) throw notFound()
  const where = and(
    meetingVisibleTo(me),
    upcoming ? gte(agendas.endsAt, sql`now()`) : undefined,
    opts.mine ? myMeetings(me.id) : undefined,
    opts.projectId ? eq(agendas.projectId, opts.projectId) : undefined,
  )
  const rows = upcoming
    ? await db.select().from(agendas).where(where).orderBy(asc(agendas.meetingAt), asc(agendas.id)).limit(500)
    : await db.select().from(agendas).where(where).orderBy(desc(agendas.meetingAt), asc(agendas.id)).limit(500)
  return loadAgendas(db, me, rows)
}

export async function getAgenda(db: Conn, me: Me, id: string): Promise<Agenda> {
  const row = await requireMeetingVisible(db, me, id)
  return (await loadAgendas(db, me, [row]))[0]!
}

/** A person who is on staff now (an admin, or staff by override or at their last sign-in). */
export async function isStaffPerson(db: Conn, id: string): Promise<boolean> {
  return (await staffAmong(db, [id])).length > 0
}

/** A new meeting (1.68.0: any member of staff, D9); see `createMeeting`. */
export async function createAgenda(ctx: WorkCtx, me: Me, input: unknown): Promise<string> {
  return createMeeting(ctx, me, input)
}

/**
 * `PUT /agendas/:id/chair` (1.58): whoever may edit the meeting names its chair, a member of staff. Chairing grants
 * nothing on its own: see `canManageActions`. The old chair stays invited as a required attendee.
 */
export async function setAgendaChair(tx: Tx, me: Me, id: string, chairId: string): Promise<void> {
  const row = await requireMeetingVisible(tx, me, id, true)
  if (!(await canEditMeeting(tx, me, row))) throw forbidden()
  if (!(await isStaffPerson(tx, chairId)))
    throw new HttpError(422, {
      error: 'invalid_state',
      reason: 'chair_not_staff',
    })
  await tx
    .update(agendas)
    .set({ chairId, updatedAt: sql`now()` })
    .where(eq(agendas.id, id))
  const current = await tx.select().from(meetingAttendees).where(eq(meetingAttendees.agendaId, id))
  const required = current.filter((a) => a.role === 'required' || a.role === 'chair').map((a) => a.personId)
  const optional = current.filter((a) => a.role === 'optional').map((a) => a.personId)
  await writeAttendees(tx, id, chairId, required, optional, me.id)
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
): Promise<{
  summary: string
  options: AgendaItemOption[]
  positions: string
  decisionNeeded: string
}> {
  const brief = d.brief as DiscussionBrief | null
  const ready = brief && brief.status !== 'pending' ? brief : null
  const said = await db
    .select({
      kind: discussionResponses.kind,
      optionKey: discussionResponses.optionKey,
      text: discussionResponses.text,
      name: people.displayName,
    })
    .from(discussionResponses)
    .innerJoin(people, eq(people.id, discussionResponses.authorId))
    .where(eq(discussionResponses.discussionId, d.id))
    .orderBy(asc(discussionResponses.createdAt), asc(discussionResponses.id))
  const votes = new Map<string, number>()
  for (const r of said) if (r.kind === 'vote' && r.optionKey) votes.set(r.optionKey, (votes.get(r.optionKey) ?? 0) + 1)
  const options = (ready?.options ?? []).map((o) => ({
    key: o.key,
    title: o.title,
    pros: o.pros,
    cons: o.cons,
    cost: '',
    risk: '',
    votes: votes.get(o.key) ?? 0,
  }))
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
  return {
    summary,
    options,
    positions: clipText(positions, 4000),
    decisionNeeded: clipText(decisionNeeded, 1000),
  }
}

/**
 * After a topic's agenda items changed (under its row lock): `discussions.agenda_id` points at its latest meeting (or
 * none). An undecided topic is `scheduled` while it is on a meeting whose item has no outcome yet, else `open`.
 */
export async function refreshTopicAgenda(tx: Tx, d: Pick<DiscussionRow, 'id' | 'state' | 'agendaId'>): Promise<void> {
  const rows = await tx
    .select({ agendaId: agendaItems.agendaId, outcome: agendaItems.outcome, visibility: agendas.visibility })
    .from(agendaItems)
    .innerJoin(agendas, eq(agendas.id, agendaItems.agendaId))
    // A cancelled meeting no longer holds the topic (1.68.0).
    .where(and(eq(agendaItems.discussionId, d.id), ne(agendas.state, 'cancelled')))
    .orderBy(desc(agendas.meetingAt), desc(agendaItems.createdAt))
  // The topic's link is to a meeting everyone who sees the topic can open: a private one only when there is no other
  // (review L4); the topic page lists the meetings each reader sees.
  const latest = (rows.find((r) => r.visibility === 'staff') ?? rows[0])?.agendaId ?? null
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
  overrides: Partial<{
    summary: string
    positions: string
    decisionNeeded: string
    minutesAllowed: number
  }> = {},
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
  await recordDiscussionEvent(ctx, d, 'discussion.scheduled', {
    payload: { agendaId, agendaItemId: row!.id },
  })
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
  if (new Set(input.discussionIds).size !== input.discussionIds.length) throw unprocessable()
  const meeting = await requireMeetingVisible(tx, me, id, true)
  if (!(await canEditMeeting(tx, me, meeting))) throw forbidden()
  if (meeting.state === 'cancelled') throw invalidState('cancelled')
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
export async function deleteAgenda(ctx: WorkCtx, me: Me, id: string): Promise<void> {
  const { tx } = ctx
  const meeting = await requireMeetingVisible(tx, me, id, true)
  if (!(await canEditMeeting(tx, me, meeting))) throw forbidden()
  // A meeting still to come: its attendees hear it is off (with the .ics cancellation).
  await tellDeleted(ctx, meeting)
  // A meeting of a series: the daily top-up never makes it again (1.69.0).
  await forgetOccurrence(tx, meeting)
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
