import { ACTIVE_TASK_STATES, CALENDAR_MAX_DAYS, nextDeparture, type AwayKind, type AwayPart, type CalendarEvent, type CalendarQuery, type Me, type MeetingResponse, type MeetingState, type PersonalVisibility, type TrainCadence } from '@yoda/shared'
import { and, asc, eq, gt, gte, inArray, lt, lte, ne, or, sql } from 'drizzle-orm'
import { forbidden, HttpError, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { agendas, discussions, meetingAttendees, people, projectMembers, projects, releases, releaseTrains, tasks, topicActions, workItems } from '../db/schema.js'
import { visibleTo } from '../discussions/queries.js'
import { addDays, daysBetween, dayStart } from '../timesheet/service.js'
import { canSeeProject } from '../work/queries.js'
import { personalOccurrences } from './personal.js'
import { awayBetween, holidaysBetween } from './planning.js'
import { bangkokParts } from './recurrence.js'
import { meetingVisibleTo, myMeetings } from './service.js'
import { hrCalendarEvents } from '../staff/cycles.js'

type Conn = Db | Tx

/** Projects whose dates show on `me`'s own calendar: the ones they are a member of (the shared space: staff only). */
async function myProjectIds(db: Conn, me: Me): Promise<string[]> {
  const rows = await db
    .select({ id: projects.id, kind: projects.kind })
    .from(projectMembers)
    .innerJoin(projects, eq(projects.id, projectMembers.projectId))
    .where(eq(projectMembers.personId, me.id))
  return rows.filter((r) => r.kind !== 'shared' || me.isStaff).map((r) => r.id)
}

/**
 * `GET /calendar` (§4.2): a read model over meetings and dates, nothing copied. `scope=me`: meetings `me` is in,
 * target dates of items they own or hold an open task in, trains and releases of their projects, their own open
 * topic actions. `scope=project`: the project's meetings (those `me` may see), open items, trains, releases and open
 * actions on topics `me` may see. Staff only; at most `CALENDAR_MAX_DAYS` days.
 */
/** `hr`: include the staff and competency cycle dates (default yes: the portal; feeds only when asked, the AI tool never). */
export async function calendarEvents(db: Conn, me: Me, q: CalendarQuery, opts: { maxDays?: number; personal?: boolean; hr?: boolean } = {}): Promise<CalendarEvent[]> {
  if (!me.isStaff) throw forbidden()
  if (daysBetween(q.from, q.to) + 1 > (opts.maxDays ?? CALENDAR_MAX_DAYS)) throw new HttpError(422, { error: 'invalid_state', reason: 'range_too_long' })
  const projectScope = q.scope === 'project'
  if (projectScope && !(await canSeeProject(db, me, q.projectId!))) throw notFound()
  const projectIds = projectScope ? [q.projectId!] : await myProjectIds(db, me)
  const start = dayStart(q.from)
  const end = dayStart(addDays(q.to, 1))
  const names = new Map<string, string>()
  const out: Ev[] = []

  // Meetings overlapping the range.
  const meetings = await db
    .select({ a: agendas, projectName: projects.name })
    .from(agendas)
    .leftJoin(projects, eq(projects.id, agendas.projectId))
    .where(and(meetingVisibleTo(me), lt(agendas.meetingAt, end), gt(agendas.endsAt, start), projectScope ? eq(agendas.projectId, q.projectId!) : myMeetings(me.id)))
    .orderBy(asc(agendas.meetingAt))
    .limit(1000)
  const mine = meetings.length
    ? new Map(
        (
          await db
            .select({ id: meetingAttendees.agendaId, response: meetingAttendees.response })
            .from(meetingAttendees)
            .where(and(eq(meetingAttendees.personId, me.id), inArray(meetingAttendees.agendaId, meetings.map((m) => m.a.id))))
        ).map((r) => [r.id, r.response as MeetingResponse]),
      )
    : new Map<string, MeetingResponse>()
  for (const { a, projectName } of meetings) {
    out.push({
      key: `meeting:${a.id}`,
      kind: 'meeting',
      title: a.title,
      start: a.meetingAt.toISOString(),
      end: a.endsAt.toISOString(),
      allDay: false,
      link: `/agendas/${a.id}`,
      projectId: a.projectId,
      projectName,
      response: mine.get(a.id) ?? null,
      state: a.state as MeetingState,
      busy: false,
    })
  }
  // นัดหมายส่วนตัว (1.71.0): the caller's own entries, on their own calendar only (never a project's).
  if (!projectScope && opts.personal !== false) {
    for (const o of await personalOccurrences(db, [me.id], q.from, q.to)) {
      const allDay = o.row.allDay
      out.push({
        key: `personal:${o.row.id}:${o.date}`,
        kind: 'personal',
        title: o.row.title,
        start: allDay ? o.date : o.start.toISOString(),
        end: allDay ? bangkokParts(new Date(o.end.getTime() - 1)).date : o.end.toISOString(),
        allDay,
        link: null,
        projectId: null,
        projectName: null,
        response: null,
        state: null,
        busy: o.row.busy,
        personal: { entryId: o.row.id, occurrence: o.row.repeat ? o.date : null, repeating: !!o.row.repeat, location: o.row.location, onlineUrl: o.row.onlineUrl, visibility: o.row.visibility as PersonalVisibility, busy: o.row.busy },
      })
    }
  }
  // Public holidays (1.69.0): shaded days on every calendar.
  for (const h of await holidaysBetween(db, q.from, q.to)) {
    out.push({ key: `holiday:${h.date}`, kind: 'holiday', title: h.nameTh, titleEn: h.nameEn || null, start: h.date, end: null, allDay: true, link: null, projectId: null, projectName: null, response: null, state: null, busy: false })
  }

  // Away (1.69.0, §4.7): one's own with its kind on `me`; the project's members as "ไม่อยู่" on a project calendar
  // (the kind for admins only). Never the note.
  const awayOf = projectScope
    ? (await db.select({ id: projectMembers.personId }).from(projectMembers).where(eq(projectMembers.projectId, q.projectId!))).map((r) => r.id)
    : [me.id]
  const awayRows = await awayBetween(db, awayOf, q.from, q.to)
  const awayNames = awayRows.length ? new Map((await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, [...new Set(awayRows.map((a) => a.personId))]))).map((p) => [p.id, p.name])) : new Map<string, string>()
  for (const a of awayRows) {
    const own = a.personId === me.id
    out.push({
      key: `away:${a.id}`,
      kind: 'away',
      title: awayNames.get(a.personId) ?? '',
      start: a.startDate,
      end: a.endDate,
      allDay: true,
      link: null,
      projectId: null,
      projectName: null,
      response: null,
      state: null,
      busy: false,
      away: { personId: a.personId, part: a.part as AwayPart, kind: own || me.isAdmin ? (a.kind as AwayKind) : null },
    })
  }

  if (!projectIds.length && projectScope) return sortEvents(out)

  if (projectIds.length) {
    for (const p of await db.select({ id: projects.id, name: projects.name }).from(projects).where(inArray(projects.id, projectIds))) names.set(p.id, p.name)
  }

  // Work item target dates (open items).
  if (projectIds.length) {
    const mineOnly = projectScope
      ? undefined
      : or(
          eq(workItems.ownerId, me.id),
          sql`exists (select 1 from ${tasks} where ${tasks.workItemId} = ${workItems.id} and ${tasks.assigneeId} = ${me.id} and ${tasks.state} in (${sql.join(
            ACTIVE_TASK_STATES.map((s) => sql`${s}`),
            sql`, `,
          )}))`,
        )
    const items = await db
      .select({ id: workItems.id, title: workItems.title, projectId: workItems.projectId, targetDate: workItems.targetDate })
      .from(workItems)
      .where(and(inArray(workItems.projectId, projectIds), eq(workItems.state, 'active'), gte(workItems.targetDate, q.from), lte(workItems.targetDate, q.to), mineOnly))
      .orderBy(asc(workItems.targetDate))
      .limit(1000)
    for (const w of items) {
      out.push({ key: `due:${w.id}`, kind: 'due', title: w.title, start: w.targetDate!, end: null, allDay: true, link: `/work-items/${w.id}`, projectId: w.projectId, projectName: names.get(w.projectId) ?? null, response: null, state: null, busy: false })
    }

    // Release trains: departures and cutoffs (departure − lead days) in the range.
    const trains = await db.select().from(releaseTrains).where(and(inArray(releaseTrains.projectId, projectIds), eq(releaseTrains.active, true)))
    const rangeStart = new Date(`${q.from}T00:00:00+07:00`)
    const rangeEnd = new Date(`${addDays(q.to, 1)}T00:00:00+07:00`)
    for (const t of trains) {
      const cadence = { cadence: t.cadence as TrainCadence, day: t.day, time: t.time }
      // Departures up to `leadDays` after the range still put their cutoff inside it.
      let after = new Date(rangeStart.getTime() - 1)
      for (let i = 0; i < 40; i++) {
        const dep = nextDeparture(cadence, after, t.createdAt)
        const cutoff = new Date(dep.getTime() - t.leadDays * 86_400_000)
        if (cutoff >= rangeEnd) break
        if (dep < rangeEnd) {
          out.push({ key: `train_departure:${t.id}:${dep.toISOString()}`, kind: 'train_departure', title: t.name, start: dep.toISOString(), end: null, allDay: false, link: `/projects/${t.projectId}?tab=releases`, projectId: t.projectId, projectName: names.get(t.projectId) ?? null, response: null, state: null, busy: false })
        }
        if (t.leadDays > 0 && cutoff >= rangeStart) {
          out.push({ key: `train_cutoff:${t.id}:${dep.toISOString()}`, kind: 'train_cutoff', title: t.name, start: cutoff.toISOString(), end: null, allDay: false, link: `/projects/${t.projectId}?tab=releases`, projectId: t.projectId, projectName: names.get(t.projectId) ?? null, response: null, state: null, busy: false })
        }
        after = dep
      }
    }

    // Releases' target dates (not yet released).
    const rels = await db
      .select({ id: releases.id, version: releases.version, name: releases.name, projectId: releases.projectId, targetDate: releases.targetDate })
      .from(releases)
      .where(and(inArray(releases.projectId, projectIds), ne(releases.state, 'released'), gte(releases.targetDate, q.from), lte(releases.targetDate, q.to)))
      .limit(500)
    for (const r of rels) {
      out.push({ key: `release:${r.id}`, kind: 'release', title: r.name.trim() ? `${r.version} ${r.name}` : r.version, start: r.targetDate!, end: null, allDay: true, link: `/releases/${r.id}`, projectId: r.projectId, projectName: names.get(r.projectId) ?? null, response: null, state: null, busy: false })
    }
  }

  // Open topic actions due in the range: one's own, or the project's (on topics `me` may see).
  const actions = await db
    .select({ id: topicActions.id, title: topicActions.title, dueDate: topicActions.dueDate, projectId: topicActions.projectId, discussionId: topicActions.discussionId, projectName: projects.name })
    .from(topicActions)
    .innerJoin(discussions, eq(discussions.id, topicActions.discussionId))
    .leftJoin(projects, eq(projects.id, topicActions.projectId))
    .where(
      and(
        eq(topicActions.state, 'open'),
        gte(topicActions.dueDate, q.from),
        lte(topicActions.dueDate, q.to),
        projectScope ? eq(topicActions.projectId, q.projectId!) : eq(topicActions.ownerId, me.id),
        visibleTo(me),
      ),
    )
    .limit(500)
  for (const a of actions) {
    out.push({ key: `action:${a.id}`, kind: 'action', title: a.title, start: a.dueDate!, end: null, allDay: true, link: `/discussions/${a.discussionId}`, projectId: a.projectId, projectName: a.projectName, response: null, state: null, busy: false })
  }
  // บุคลากรและสมรรถนะ (1.74.0): cycle phases opening and closing, on one's own calendar only.
  if (!projectScope && opts.hr !== false) out.push(...(await hrCalendarEvents(db, me, q.from, q.to)))
  return sortEvents(out)
}

type Ev = Omit<CalendarEvent, 'away' | 'titleEn' | 'personal' | 'hr'> & Partial<Pick<CalendarEvent, 'away' | 'titleEn' | 'personal' | 'hr'>>

function sortEvents(list: Ev[]): CalendarEvent[] {
  return list
    .map((e) => ({ ...e, away: e.away ?? null, titleEn: e.titleEn ?? null, personal: e.personal ?? null, hr: e.hr ?? null }))
    .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.title.localeCompare(b.title)))
}
