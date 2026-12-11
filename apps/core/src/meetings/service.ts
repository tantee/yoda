import {
  MEETING_MAX_MINUTES,
  MEETING_MINUTES_DEFAULT,
  MeetingCreate,
  type AttendeeRole,
  type Me,
  type MeetingCancel,
  type MeetingConflict,
  type MeetingConflictQuery,
  type MeetingPatch,
  type MeetingPrefs,
  type MeetingRespond,
  type MeetingResponse,
} from '@yoda/shared'
import { and, asc, eq, gt, inArray, lt, ne, sql, type SQL } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { agendaItems, agendas, discussions, meetingAttendees, meetingPrefs, people, projectMembers } from '../db/schema.js'
import { notify } from '../notifications/service.js'
import type { WorkCtx } from '../work/context.js'
import { isPmOrAdmin } from '../work/engine.js'
import { canSeeProject } from '../work/queries.js'
import { awayIntervals } from './freetime.js'
import { buildIcs, type IcsMethod } from './ics.js'
import { personalBusy } from './personal.js'
import { awayBetween, officeHours } from './planning.js'
import { bangkokParts } from './recurrence.js'
import { cancelFollowing, createSeries, laterInSeries, plannedStart, updateFollowing } from './series.js'

type Conn = Db | Tx
export type MeetingRow = typeof agendas.$inferSelect

/** 422 with the reason the dialog explains. */
export const refused = (reason: 'time_range' | 'chair_not_staff' | 'invalid_project' | 'not_invited' | 'cancelled') => new HttpError(422, { error: 'invalid_state', reason })

// --- Who sees and who edits ----------------------------------------------------------------------------------------

/**
 * Meetings `me` may see (§7): a `staff` meeting every member of staff; a `private` one its attendees, its creator, its
 * chair and admins. Requesters see none.
 */
export function meetingVisibleTo(me: Me): SQL {
  if (!me.isStaff) return sql`false`
  if (me.isAdmin) return sql`true`
  return sql`(${agendas.visibility} = 'staff' or ${agendas.createdBy} = ${me.id} or ${agendas.chairId} = ${me.id} or exists (select 1 from ${meetingAttendees} where ${meetingAttendees.agendaId} = ${agendas.id} and ${meetingAttendees.personId} = ${me.id}))`
}

/** Meetings `me` is in: invited (any role), chairing or created. */
export function myMeetings(personId: string): SQL {
  return sql`(${agendas.createdBy} = ${personId} or ${agendas.chairId} = ${personId} or exists (select 1 from ${meetingAttendees} where ${meetingAttendees.agendaId} = ${agendas.id} and ${meetingAttendees.personId} = ${personId}))`
}

export async function canSeeMeeting(db: Conn, me: Me, row: Pick<MeetingRow, 'id' | 'visibility' | 'createdBy' | 'chairId'>): Promise<boolean> {
  if (!me.isStaff) return false
  if (me.isAdmin || row.visibility === 'staff' || row.createdBy === me.id || row.chairId === me.id) return true
  const [a] = await db
    .select({ one: sql<number>`1` })
    .from(meetingAttendees)
    .where(and(eq(meetingAttendees.agendaId, row.id), eq(meetingAttendees.personId, me.id)))
  return !!a
}

/** The projects among `ids` that `me` sees (admin: all; else a member; the shared space only while staff). */
export async function seenProjects(db: Conn, me: Me, ids: readonly string[]): Promise<Set<string>> {
  if (!ids.length || !me.isStaff) return new Set()
  if (me.isAdmin) return new Set(ids)
  const rows = await db
    .select({ id: projectMembers.projectId })
    .from(projectMembers)
    .where(and(eq(projectMembers.personId, me.id), inArray(projectMembers.projectId, [...ids])))
  return new Set(rows.map((r) => r.id))
}

/**
 * Whether `me` reads a visible meeting's contents (minutes, description, place, online link, other points, project,
 * topics), not only its title, time and attendees (§7, review M1): admins, people in it (organiser, chair, invited),
 * and, for a project meeting, the project's members. A department meeting is open to the staff who see it.
 */
export function meetingContentsWith(me: Me, row: Pick<MeetingRow, 'createdBy' | 'chairId' | 'projectId'>, inIt: boolean, projects: Set<string>): boolean {
  if (!me.isStaff) return false
  if (me.isAdmin || inIt || row.createdBy === me.id || row.chairId === me.id) return true
  return row.projectId ? projects.has(row.projectId) : true
}

export async function canSeeMeetingContents(db: Conn, me: Me, row: Pick<MeetingRow, 'id' | 'createdBy' | 'chairId' | 'projectId'>): Promise<boolean> {
  if (!me.isStaff) return false
  if (me.isAdmin || row.createdBy === me.id || row.chairId === me.id || !row.projectId) return true
  const [a] = await db
    .select({ one: sql<number>`1` })
    .from(meetingAttendees)
    .where(and(eq(meetingAttendees.agendaId, row.id), eq(meetingAttendees.personId, me.id)))
  return !!a || (await seenProjects(db, me, [row.projectId])).has(row.projectId)
}

/** The meeting row, 404 unless it exists and `me` may see it (a private meeting is not probed). */
export async function requireMeetingVisible(db: Conn, me: Me, id: string, lock = false): Promise<MeetingRow> {
  const q = db.select().from(agendas).where(eq(agendas.id, id))
  const [row] = lock ? await q.for('update') : await q
  if (!row || !(await canSeeMeeting(db, me, row))) throw notFound()
  return row
}

/**
 * Who edits, cancels or deletes a meeting (§7, D9): its organiser, its chair, an admin, and the PMs of its project.
 * A department meeting (no project) has no PMs: being a PM elsewhere gives nothing (review M2).
 */
export async function canEditMeeting(db: Conn, me: Me, row: Pick<MeetingRow, 'id' | 'visibility' | 'createdBy' | 'chairId' | 'projectId'>): Promise<boolean> {
  if (!me.isStaff) return false
  if (me.isAdmin || row.createdBy === me.id || row.chairId === me.id) return true
  if (!(await canSeeMeeting(db, me, row))) return false
  return row.projectId ? isPmOrAdmin(db, me, row.projectId) : false
}

/** The projects `me` is a PM of (for `canEdit` on many meetings at once). */
export async function pmProjects(db: Conn, me: Me): Promise<Set<string>> {
  const rows = await db
    .select({ id: projectMembers.projectId })
    .from(projectMembers)
    .where(and(eq(projectMembers.personId, me.id), sql`'PM' = any(${projectMembers.roles})`))
  return new Set(rows.map((r) => r.id))
}

export function canEditWith(me: Me, pm: Set<string>, row: Pick<MeetingRow, 'createdBy' | 'chairId' | 'projectId'>): boolean {
  if (!me.isStaff) return false
  if (me.isAdmin || row.createdBy === me.id || row.chairId === me.id) return true
  return row.projectId ? pm.has(row.projectId) : false
}

export async function requireMeetingEditable(tx: Tx, me: Me, id: string): Promise<MeetingRow> {
  const row = await requireMeetingVisible(tx, me, id, true)
  if (!(await canEditMeeting(tx, me, row))) throw forbidden()
  return row
}

// --- Attendees ---------------------------------------------------------------------------------------------------

/** Staff people among `ids` (attendees are staff only, D10), once each, in the given order. */
export async function staffAmong(db: Conn, ids: readonly string[]): Promise<string[]> {
  const unique = [...new Set(ids)]
  if (!unique.length) return []
  const found = new Set(
    (
      await db
        .select({ id: people.id })
        .from(people)
        .where(and(inArray(people.id, unique), sql`(${people.isAdmin} or coalesce(${people.staffOverride}, ${people.lastSeenStaff}))`))
    ).map((p) => p.id),
  )
  return unique.filter((id) => found.has(id))
}

export type AttendeeRow = typeof meetingAttendees.$inferSelect

/**
 * Sets who is invited: the chair (role `chair`), required and optional people (staff only; a person listed twice keeps
 * the stronger role). People already invited keep their answer; the chair's own row is accepted when they set it up
 * themselves. Keeps `agendas.attendee_ids` (the 1.58 column, read-only since 1.68.0) as a mirror.
 */
export async function writeAttendees(
  tx: Tx,
  agendaId: string,
  chairId: string | null,
  required: readonly string[],
  optional: readonly string[],
  actorId: string,
): Promise<{ added: string[]; removed: string[] }> {
  const want = new Map<string, AttendeeRole>()
  for (const id of await staffAmong(tx, optional)) want.set(id, 'optional')
  for (const id of await staffAmong(tx, required)) want.set(id, 'required')
  if (chairId) want.set(chairId, 'chair')
  const current = await tx.select().from(meetingAttendees).where(eq(meetingAttendees.agendaId, agendaId))
  const have = new Map(current.map((r) => [r.personId, r]))
  const removed = current.filter((r) => !want.has(r.personId)).map((r) => r.personId)
  if (removed.length) await tx.delete(meetingAttendees).where(and(eq(meetingAttendees.agendaId, agendaId), inArray(meetingAttendees.personId, removed)))
  const added: string[] = []
  for (const [personId, role] of want) {
    const row = have.get(personId)
    if (!row) {
      const self = personId === actorId
      await tx.insert(meetingAttendees).values({ agendaId, personId, role, response: self ? 'accepted' : 'pending', respondedAt: self ? new Date() : null })
      added.push(personId)
    } else if (row.role !== role) {
      await tx.update(meetingAttendees).set({ role }).where(and(eq(meetingAttendees.agendaId, agendaId), eq(meetingAttendees.personId, personId)))
    }
  }
  const mirror = [...want.entries()].filter(([, r]) => r !== 'chair').map(([id]) => id)
  await tx.update(agendas).set({ attendeeIds: mirror }).where(eq(agendas.id, agendaId))
  return { added, removed }
}

export async function attendeesOf(db: Conn, agendaIds: string[]): Promise<(AttendeeRow & { name: string })[]> {
  if (!agendaIds.length) return []
  return db
    .select({
      agendaId: meetingAttendees.agendaId,
      personId: meetingAttendees.personId,
      role: meetingAttendees.role,
      response: meetingAttendees.response,
      comment: meetingAttendees.comment,
      respondedAt: meetingAttendees.respondedAt,
      name: people.displayName,
    })
    .from(meetingAttendees)
    .innerJoin(people, eq(people.id, meetingAttendees.personId))
    .where(inArray(meetingAttendees.agendaId, agendaIds))
    .orderBy(sql`case ${meetingAttendees.role} when 'chair' then 0 when 'required' then 1 else 2 end`, asc(people.displayName))
}

// --- Times and wording -------------------------------------------------------------------------------------------

/** Start and end, checked: the end after the start, at most `MEETING_MAX_MINUTES` long. */
export function meetingTimes(meetingAt: string | Date, endsAt?: string | Date | null): { start: Date; end: Date } {
  const start = new Date(meetingAt)
  const end = endsAt ? new Date(endsAt) : new Date(start.getTime() + MEETING_MINUTES_DEFAULT * 60_000)
  const minutes = (end.getTime() - start.getTime()) / 60_000
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > MEETING_MAX_MINUTES) throw refused('time_range')
  return { start, end }
}

const TH_DATE = new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
const TH_TIME = new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit', hour12: false })

/** `พฤ. 11 ธ.ค. 2569 14:00–15:00` (Asia/Bangkok). */
export function whenText(start: Date, end: Date): string {
  return `${TH_DATE.format(start)} ${TH_TIME.format(start)}–${TH_TIME.format(end)}`
}

function placeText(row: Pick<MeetingRow, 'location' | 'onlineUrl'>): string {
  return [row.location.trim(), row.onlineUrl ? 'ออนไลน์' : ''].filter(Boolean).join(' · ')
}

export async function chairName(db: Conn, row: Pick<MeetingRow, 'chairId'>): Promise<string | null> {
  if (!row.chairId) return null
  const [p] = await db.select({ name: people.displayName }).from(people).where(eq(people.id, row.chairId))
  return p?.name ?? null
}

/** The meeting's .ics for one method (the email channel adds sender and recipient). */
export async function meetingIcs(db: Conn, row: MeetingRow, method: IcsMethod, portalUrl: string | null): Promise<string> {
  // A meeting of a series (1.69.0): that instance of the series' event, by its planned start.
  const planned = await plannedStart(db, row)
  return buildIcs(
    {
      id: row.id,
      sequence: Math.max(row.sequence, planned?.sequence ?? 0),
      title: row.title,
      description: row.description,
      location: row.location,
      onlineUrl: row.onlineUrl,
      url: portalUrl ? `${portalUrl}/agendas/${row.id}` : null,
      meetingAt: row.meetingAt,
      endsAt: row.endsAt,
      organizerName: await chairName(db, row),
      cancelled: row.state === 'cancelled',
      seriesId: planned?.seriesId ?? null,
      recurrenceId: planned?.at ?? null,
    },
    method,
  )
}

export type Notice = 'invite' | 'update' | 'cancel' | 'removed'

export const NOTICE_TITLE: Record<Notice, string> = {
  invite: 'คุณได้รับเชิญประชุม',
  update: 'การประชุมมีการเปลี่ยนแปลง',
  cancel: 'ยกเลิกการประชุม',
  removed: 'คุณไม่ได้อยู่ในรายชื่อประชุมนี้แล้ว',
}

/** Invite, update or cancellation to each person (never the one acting), with the .ics for email. */
export async function tell(ctx: WorkCtx, row: MeetingRow, kind: Notice, personIds: string[], extra = ''): Promise<void> {
  const to = personIds.filter((id) => id !== ctx.actorId)
  // A meeting already over (booked or changed afterwards, to keep its record): no invitations or updates (review L5).
  if (!to.length || row.endsAt.getTime() <= Date.now()) return
  const ics = await meetingIcs(ctx.tx, row, kind === 'cancel' || kind === 'removed' ? 'CANCEL' : 'REQUEST', null)
  const where = placeText(row)
  const body = [whenText(row.meetingAt, row.endsAt), where, extra.trim(), kind === 'invite' || kind === 'update' ? 'ตอบรับ / ไม่แน่ใจ / ปฏิเสธ ได้ที่หน้าการประชุม' : '']
    .filter(Boolean)
    .join('\n')
  for (const personId of to) {
    await notify(ctx, {
      personId,
      kind: 'meeting',
      title: `${NOTICE_TITLE[kind]}: ${row.title}`,
      body,
      link: kind === 'removed' ? null : `/agendas/${row.id}`,
      dedupeKey: `meeting-${kind}:${row.id}:${personId}:${row.sequence}`,
      ics,
    })
  }
}

// --- Create, change, cancel, answer ------------------------------------------------------------------------------

/**
 * Books a meeting (§4.3, D9: any member of staff). Attendees are staff (others are dropped); the chair is the creator
 * unless they name another member of staff. Everyone invited but the creator gets an invite with the .ics.
 */
export async function createMeeting(ctx: WorkCtx, me: Me, raw: unknown): Promise<string> {
  const { tx } = ctx
  if (!me.isStaff) throw forbidden()
  const input = MeetingCreate.parse(raw)
  const { start, end } = meetingTimes(input.meetingAt, input.endsAt)
  const chairId = input.chairId ?? me.id
  if (chairId !== me.id && !(await staffAmong(tx, [chairId])).length) throw refused('chair_not_staff')
  const projectId = input.projectId ?? null
  if (projectId && !(await canSeeProject(tx, me, projectId))) throw refused('invalid_project')
  // ประชุมประจำ (1.69.0): the series makes its meetings and sends one invite for them all.
  if (input.recurrence) return createSeries(ctx, me, { ...input, recurrence: input.recurrence }, chairId, projectId)
  const [row] = await tx
    .insert(agendas)
    .values({
      title: input.title,
      meetingAt: start,
      endsAt: end,
      createdBy: me.id,
      chairId,
      projectId,
      location: input.location,
      onlineUrl: input.onlineUrl ?? null,
      description: input.description,
      extraPoints: input.extraPoints,
      visibility: input.visibility,
      reminderMinutes: input.reminderMinutes,
    })
    .returning()
  const { added } = await writeAttendees(tx, row!.id, chairId, input.attendeeIds, input.optionalIds, me.id)
  await tell(ctx, row!, 'invite', added)
  return row!.id
}

/** Fields whose change attendees are told about (SEQUENCE + 1). */
const MATERIAL = ['title', 'meetingAt', 'endsAt', 'location', 'onlineUrl'] as const

/**
 * `PATCH /agendas/:id`: the creator, chair, the project's PMs or an admin. A change of title, time or place bumps the
 * .ics SEQUENCE and sends attendees an update (a new time also asks them again); people added get an invite, people
 * removed a cancellation. Saving minutes (`generalNotes`) marks the meeting held. A cancelled meeting is read-only.
 */
export async function updateMeeting(ctx: WorkCtx, me: Me, id: string, patch: MeetingPatch, opts: { quiet?: boolean } = {}): Promise<void> {
  const { tx } = ctx
  const row = await requireMeetingEditable(tx, me, id)
  if (row.state === 'cancelled') throw refused('cancelled')
  // This meeting and the later ones of its series (1.69.0): the series sends one update for them all.
  if (patch.scope === 'following' && row.seriesId) return updateFollowing(ctx, me, row, patch)
  const set: Partial<typeof agendas.$inferInsert> = {}
  if (patch.meetingAt !== undefined || patch.endsAt !== undefined) {
    const start = patch.meetingAt ?? row.meetingAt
    // A new start with no end keeps the length.
    const end = patch.endsAt ?? (patch.meetingAt ? new Date(new Date(patch.meetingAt).getTime() + (row.endsAt.getTime() - row.meetingAt.getTime())) : row.endsAt)
    const t = meetingTimes(start, end)
    set.meetingAt = t.start
    set.endsAt = t.end
  }
  if (patch.projectId !== undefined && patch.projectId !== row.projectId) {
    if (patch.projectId && !(await canSeeProject(tx, me, patch.projectId))) throw refused('invalid_project')
    set.projectId = patch.projectId
  }
  for (const k of ['title', 'location', 'description', 'extraPoints', 'visibility', 'reminderMinutes', 'generalNotes'] as const) {
    if (patch[k] !== undefined) (set as Record<string, unknown>)[k] = patch[k]
  }
  if (patch.onlineUrl !== undefined) set.onlineUrl = patch.onlineUrl
  if (patch.generalNotes?.trim() && row.state === 'scheduled') set.state = 'held'
  const material = MATERIAL.some((k) => {
    const v = set[k]
    if (v === undefined) return false
    const old = row[k]
    return v instanceof Date && old instanceof Date ? v.getTime() !== old.getTime() : v !== old
  })
  const retimed = (set.meetingAt && set.meetingAt.getTime() !== row.meetingAt.getTime()) || (set.endsAt && set.endsAt.getTime() !== row.endsAt.getTime())
  let people_: { added: string[]; removed: string[] } = { added: [], removed: [] }
  if (patch.attendeeIds !== undefined || patch.optionalIds !== undefined) {
    const current = await tx.select().from(meetingAttendees).where(eq(meetingAttendees.agendaId, id))
    const required = patch.attendeeIds ?? current.filter((a) => a.role === 'required').map((a) => a.personId)
    const optional = patch.optionalIds ?? current.filter((a) => a.role === 'optional').map((a) => a.personId)
    people_ = await writeAttendees(tx, id, row.chairId, required, optional, me.id)
  }
  if (material) set.sequence = row.sequence + 1
  if (!Object.keys(set).length && !people_.added.length && !people_.removed.length) return
  const [fresh] = await tx
    .update(agendas)
    .set({ ...set, updatedAt: sql`now()` })
    .where(eq(agendas.id, id))
    .returning()
  if (retimed) {
    // A new time asks everyone again (the chair keeps their answer).
    await tx
      .update(meetingAttendees)
      .set({ response: 'pending', respondedAt: null })
      .where(and(eq(meetingAttendees.agendaId, id), ne(meetingAttendees.role, 'chair'), ne(meetingAttendees.personId, me.id)))
  }
  if (retimed || set.title !== undefined) await refreshMeetingTopics(tx, id)
  if (opts.quiet) return
  if (people_.removed.length) await tell(ctx, { ...fresh!, sequence: fresh!.sequence + 1 }, 'removed', people_.removed)
  if (people_.added.length) await tell(ctx, fresh!, 'invite', people_.added)
  if (material) {
    const everyone = (await tx.select({ id: meetingAttendees.personId }).from(meetingAttendees).where(eq(meetingAttendees.agendaId, id))).map((r) => r.id)
    await tell(
      ctx,
      fresh!,
      'update',
      everyone.filter((p) => !people_.added.includes(p)),
    )
  }
}

/** Each topic on the meeting points at its latest live meeting again (a cancelled or moved meeting changes it). */
export async function refreshMeetingTopics(tx: Tx, agendaId: string): Promise<void> {
  const { refreshTopicAgenda } = await import('../discussions/agendas.js')
  const ids = (await tx.select({ id: agendaItems.discussionId }).from(agendaItems).where(eq(agendaItems.agendaId, agendaId))).map((r) => r.id)
  if (!ids.length) return
  const rows = await tx.select().from(discussions).where(inArray(discussions.id, ids)).orderBy(asc(discussions.id)).for('update')
  for (const d of rows) await refreshTopicAgenda(tx, d)
}

/**
 * `POST /agendas/:id/cancel`: the meeting stays (its topics, minutes and history), marked cancelled; attendees get a
 * cancellation (.ics `METHOD:CANCEL`); its topics go back to open unless on another meeting still to come.
 */
export async function cancelMeeting(ctx: WorkCtx, me: Me, id: string, input: MeetingCancel): Promise<void> {
  const { tx } = ctx
  const row = await requireMeetingEditable(tx, me, id)
  if (row.state === 'cancelled') return
  // This meeting and the later ones of its series (1.69.0): the series ends the day before.
  if (input.scope === 'following' && row.seriesId) return cancelFollowing(ctx, me, row, input)
  const [fresh] = await tx
    .update(agendas)
    .set({ state: 'cancelled', sequence: row.sequence + 1, updatedAt: sql`now()` })
    .where(eq(agendas.id, id))
    .returning()
  await refreshMeetingTopics(tx, id)
  if (fresh!.endsAt.getTime() > Date.now()) {
    const everyone = (await tx.select({ id: meetingAttendees.personId }).from(meetingAttendees).where(eq(meetingAttendees.agendaId, id))).map((r) => r.id)
    await tell(ctx, fresh!, 'cancel', everyone, input.reason ? `เหตุผล: ${input.reason}` : '')
  }
}

/** Before a meeting row is deleted: a meeting still to come tells its attendees it is off. */
export async function tellDeleted(ctx: WorkCtx, row: MeetingRow): Promise<void> {
  if (row.state === 'cancelled' || row.endsAt.getTime() <= Date.now()) return
  const everyone = (await ctx.tx.select({ id: meetingAttendees.personId }).from(meetingAttendees).where(eq(meetingAttendees.agendaId, row.id))).map((r) => r.id)
  await tell(ctx, { ...row, state: 'cancelled', sequence: row.sequence + 1 }, 'cancel', everyone)
}

/**
 * `POST /agendas/:id/response`: the caller's own answer (only someone invited). The chair hears once when someone
 * declines.
 */
export async function respondMeeting(ctx: WorkCtx, me: Me, id: string, input: MeetingRespond): Promise<MeetingResponse> {
  const { tx } = ctx
  const row = await requireMeetingVisible(tx, me, id)
  if (row.state === 'cancelled') throw refused('cancelled')
  const [mine] = await tx
    .select()
    .from(meetingAttendees)
    .where(and(eq(meetingAttendees.agendaId, id), eq(meetingAttendees.personId, me.id)))
    .for('update')
  if (!mine) throw refused('not_invited')
  // "This and the ones after" (1.69.0): the same answer on the later meetings of the series they are invited to.
  const ids = input.scope === 'following' ? [id, ...(await laterInSeries(tx, row))] : [id]
  await tx
    .update(meetingAttendees)
    .set({ response: input.response, comment: input.comment, respondedAt: new Date() })
    .where(and(inArray(meetingAttendees.agendaId, ids), eq(meetingAttendees.personId, me.id)))
  if (input.response === 'declined' && mine.response !== 'declined' && row.chairId && row.chairId !== me.id) {
    await notify(ctx, {
      personId: row.chairId,
      kind: 'meeting',
      title: `${me.displayName} ไม่เข้าร่วมประชุม: ${row.title}`,
      body: [whenText(row.meetingAt, row.endsAt), input.comment].filter(Boolean).join('\n'),
      link: `/agendas/${row.id}`,
      dedupeKey: `meeting-declined:${row.id}:${me.id}`,
    })
  }
  return input.response
}

// --- Conflicts ---------------------------------------------------------------------------------------------------

/**
 * Who among `personIds` is in another meeting at that time (§4.3: warn, never block): meetings not cancelled where
 * they are invited and did not decline. A private meeting the caller may not see is shown without its title.
 */
export async function meetingConflicts(db: Conn, me: Me, q: MeetingConflictQuery): Promise<MeetingConflict[]> {
  if (!me.isStaff) throw forbidden()
  const ids = [...new Set(q.personIds)]
  if (!ids.length) return []
  const start = new Date(q.meetingAt)
  const end = new Date(q.endsAt)
  if (!(end > start)) return []
  // One slot at a time (review L2): not a way to map colleagues' busy times over months.
  if (end.getTime() - start.getTime() > MEETING_MAX_MINUTES * 60_000) throw refused('time_range')
  const rows = await db
    .select({
      personId: meetingAttendees.personId,
      name: people.displayName,
      response: meetingAttendees.response,
      a: agendas,
    })
    .from(meetingAttendees)
    .innerJoin(agendas, eq(agendas.id, meetingAttendees.agendaId))
    .innerJoin(people, eq(people.id, meetingAttendees.personId))
    .where(
      and(
        inArray(meetingAttendees.personId, ids),
        ne(meetingAttendees.response, 'declined'),
        ne(agendas.state, 'cancelled'),
        lt(agendas.meetingAt, end),
        gt(agendas.endsAt, start),
        q.excludeId ? ne(agendas.id, q.excludeId) : undefined,
      ),
    )
    .orderBy(asc(agendas.meetingAt), asc(people.displayName))
    .limit(200)
  const out: MeetingConflict[] = []
  for (const r of rows) {
    const visible = await canSeeMeeting(db, me, r.a)
    out.push({
      personId: r.personId,
      name: r.name,
      agendaId: visible ? r.a.id : null,
      title: visible ? r.a.title : null,
      meetingAt: r.a.meetingAt.toISOString(),
      endsAt: r.a.endsAt.toISOString(),
      // Someone's answer only on a meeting the caller sees.
      response: visible ? (r.response as MeetingResponse) : null,
      away: false,
      personal: false,
      entryId: null,
    })
  }
  // Away then (1.69.0): "ไม่อยู่" only, never the kind or the note.
  const away = await awayBetween(db, ids, bangkokParts(start).date, bangkokParts(end).date)
  if (away.length) {
    const hours = await officeHours(db)
    const names = new Map((await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, [...new Set(away.map((a) => a.personId))]))).map((p) => [p.id, p.name]))
    for (const a of away) {
      const hit = awayIntervals(a, hours).find((i) => i.start < end.getTime() && i.end > start.getTime())
      if (!hit) continue
      out.push({ personId: a.personId, name: names.get(a.personId) ?? '', agendaId: null, title: null, meetingAt: new Date(hit.start).toISOString(), endsAt: new Date(hit.end).toISOString(), response: null, away: true, personal: false, entryId: null })
    }
  }
  // Personal entries (1.71.0): busy ones only. The owner sees their own title; others see "ไม่ว่าง", or the title when
  // the owner made the entry visible. Admins get nothing more.
  const entries = await personalBusy(db, ids, start, end, q.excludeEntryId)
  if (entries.length) {
    const names = new Map((await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, [...new Set(entries.map((e) => e.row.personId))]))).map((p) => [p.id, p.name]))
    for (const e of entries) {
      const own = e.row.personId === me.id
      out.push({
        personId: e.row.personId,
        name: names.get(e.row.personId) ?? '',
        agendaId: null,
        title: own || e.row.visibility === 'visible' ? e.row.title : null,
        meetingAt: e.start.toISOString(),
        endsAt: e.end.toISOString(),
        response: null,
        away: false,
        personal: true,
        entryId: own ? e.row.id : null,
      })
    }
  }
  return out
}

// --- Prefs -------------------------------------------------------------------------------------------------------

export async function getMeetingPrefs(db: Conn, me: Me): Promise<MeetingPrefs> {
  const [row] = await db.select({ digest: meetingPrefs.digest }).from(meetingPrefs).where(eq(meetingPrefs.personId, me.id))
  return { digest: row?.digest ?? false }
}

export async function putMeetingPrefs(db: Conn, me: Me, prefs: MeetingPrefs): Promise<MeetingPrefs> {
  if (!me.isStaff) throw forbidden()
  await db
    .insert(meetingPrefs)
    .values({ personId: me.id, digest: prefs.digest })
    .onConflictDoUpdate({ target: meetingPrefs.personId, set: { digest: prefs.digest, updatedAt: sql`now()` } })
  return getMeetingPrefs(db, me)
}

/** A cancelled meeting refuses changes (409 for routes that edit topics on it). */
export function requireLive(row: Pick<MeetingRow, 'state'>): void {
  if (row.state === 'cancelled') throw invalidState('cancelled')
}
