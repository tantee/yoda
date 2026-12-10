import { SERIES_AHEAD_DAYS, type Me, type MeetingCancel, type MeetingCreate, type MeetingPatch, type MeetingSeriesInfo, type Recurrence } from '@yoda/shared'
import { and, asc, eq, gt, gte, inArray, ne, sql } from 'drizzle-orm'
import type { AppDeps } from '../app.js'
import { forbidden } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { agendas, meetingAttendees, meetingSeries, type SeriesTemplate } from '../db/schema.js'
import { notify } from '../notifications/service.js'
import { bangkokDate } from '../status/health.js'
import type { WorkCtx } from '../work/context.js'
import { buildIcs, type IcsMethod } from './ics.js'
import { holidaySet, officeHours } from './planning.js'
import { bangkokInstant, bangkokParts, expandDates, isoWeekday, lastDateByCount, nthOfMonth, normaliseRecurrence, plusDays, toRrule } from './recurrence.js'
import { canEditMeeting, chairName, meetingTimes, NOTICE_TITLE, refreshMeetingTopics, refused, tell, updateMeeting, writeAttendees, type MeetingRow, type Notice } from './service.js'

/**
 * ประชุมประจำ (§4.6, 1.69.0). A series is a rule and a template; its meetings are ordinary `agendas` rows made
 * `SERIES_AHEAD_DAYS` ahead and topped up daily, so reminders, topics, minutes and answers work per meeting. Attendees
 * get one invite for the whole series (an .ics with RRULE); a single meeting changed or cancelled goes out as that
 * instance (RECURRENCE-ID). "This and the ones after" ends the series the day before and starts a new one.
 */

type Conn = Db | Tx
export type SeriesRow = typeof meetingSeries.$inferSelect

/** Longest look-ahead for holidays written into the series invite (EXDATE). */
const EXDATE_DAYS = 730

const today = () => bangkokDate()

/** Everyone a template invites: the chair, required and optional people, once each. */
const templatePeople = (t: SeriesTemplate) => [...new Set([...(t.chairId ? [t.chairId] : []), ...t.attendeeIds, ...t.optionalIds])]

/** The last date the series may have a meeting on (its `until`, or where its count runs out), or null (never ends). */
function seriesEnd(s: Pick<SeriesRow, 'until' | 'recurrence' | 'startDate'>): string | null {
  return s.until ?? lastDateByCount(s.recurrence, s.startDate)
}

/** The series' first start (its first date at the template's time). */
const firstStart = (s: SeriesRow) => bangkokInstant(s.startDate, s.template.startTime)

/** When one meeting of the series was planned to start (its RECURRENCE-ID). */
export async function plannedStart(db: Conn, row: Pick<MeetingRow, 'seriesId' | 'occurrenceDate'>): Promise<{ seriesId: string; at: Date; sequence: number } | null> {
  if (!row.seriesId || !row.occurrenceDate) return null
  const [s] = await db.select({ template: meetingSeries.template, sequence: meetingSeries.sequence }).from(meetingSeries).where(eq(meetingSeries.id, row.seriesId))
  if (!s) return null
  return { seriesId: row.seriesId, at: bangkokInstant(row.occurrenceDate, s.template.startTime), sequence: s.sequence }
}

// --- Wording ------------------------------------------------------------------------------------------------------

const TH_DAYS = ['', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์', 'อาทิตย์']

/** "ทุกสัปดาห์ วันจันทร์, พุธ" (the notices and the chat). */
export function recurrenceText(r: Recurrence, startDate: string): string {
  const days = r.weekdays.map((w) => TH_DAYS[w]).join(', ')
  const head =
    r.freq === 'daily'
      ? 'ทุกวันทำงาน'
      : r.freq === 'weekly'
        ? `ทุกสัปดาห์ วัน${days}`
        : r.freq === 'biweekly'
          ? `ทุก 2 สัปดาห์ วัน${days}`
          : nthOfMonth(startDate) === -1
            ? `ทุกเดือน วัน${TH_DAYS[isoWeekday(startDate)]}สุดท้ายของเดือน`
            : `ทุกเดือน วัน${TH_DAYS[isoWeekday(startDate)]}ที่ ${nthOfMonth(startDate)}`
  const end = r.until ? ` ถึง ${r.until}` : r.count !== null ? ` ${r.count} ครั้ง` : ''
  return `${head}${end}${r.skipHolidays ? ' (เว้นวันหยุด)' : ''}`
}

// --- Invites ------------------------------------------------------------------------------------------------------

export async function seriesIcs(db: Conn, s: SeriesRow, method: IcsMethod): Promise<string> {
  const start = firstStart(s)
  return buildIcs(
    {
      id: s.id,
      seriesId: s.id,
      sequence: s.sequence,
      title: s.template.title,
      description: s.template.description,
      location: s.template.location,
      onlineUrl: s.template.onlineUrl,
      url: null,
      meetingAt: start,
      endsAt: new Date(start.getTime() + s.template.minutes * 60_000),
      organizerName: await chairName(db, { chairId: s.template.chairId }),
      cancelled: method === 'CANCEL',
      rrule: s.rule,
      exdates: s.skipped.map((d) => bangkokInstant(d, s.template.startTime)),
    },
    method,
  )
}

/** The series invite, update or cancellation to each person (never the one acting), linking its next meeting. */
async function tellSeries(ctx: WorkCtx, s: SeriesRow, kind: Notice, personIds: string[], extra = ''): Promise<void> {
  const to = personIds.filter((id) => id !== ctx.actorId)
  if (!to.length) return
  const [next] = await ctx.tx
    .select({ id: agendas.id })
    .from(agendas)
    .where(and(eq(agendas.seriesId, s.id), gt(agendas.endsAt, new Date())))
    .orderBy(asc(agendas.meetingAt))
    .limit(1)
  const ics = await seriesIcs(ctx.tx, s, kind === 'cancel' || kind === 'removed' ? 'CANCEL' : 'REQUEST')
  const t = s.template
  const end = bangkokParts(new Date(firstStart(s).getTime() + t.minutes * 60_000)).time
  const body = [`ประชุมประจำ ${recurrenceText({ ...s.recurrence, until: s.until ?? s.recurrence.until }, s.startDate)} เวลา ${t.startTime}–${end} เริ่ม ${s.startDate}`, t.location.trim(), extra.trim()]
    .filter(Boolean)
    .join('\n')
  for (const personId of to) {
    await notify(ctx, {
      personId,
      kind: 'meeting',
      title: `${NOTICE_TITLE[kind]}: ${t.title}`,
      body,
      link: kind === 'removed' || !next ? null : `/agendas/${next.id}`,
      dedupeKey: `meeting-series-${kind}:${s.id}:${personId}:${s.sequence}`,
      ics,
    })
  }
}

// --- Making meetings ----------------------------------------------------------------------------------------------

/**
 * The series' meetings up to `through` that are not there yet (holidays skipped when the series says so, deleted
 * meetings never come back). No notices: the series invite covers them. → the ids made.
 */
export async function materialise(tx: Tx, s: SeriesRow, through: string, actorId: string): Promise<string[]> {
  const end = s.until && s.until < through ? s.until : through
  if (end < s.startDate) return []
  const have = new Set((await tx.select({ d: agendas.occurrenceDate }).from(agendas).where(eq(agendas.seriesId, s.id))).map((r) => r.d))
  // The walk starts after the last meeting made: earlier dates are made or deliberately gone (review L1).
  const lastMade = [...have].reduce<string | null>((m, d) => (d && (!m || d > m) ? d : m), null)
  const from = lastMade ? plusDays(lastMade, 1) : s.startDate
  const skip = new Set(s.skipped)
  if (s.recurrence.skipHolidays) for (const d of await holidaySet(tx, from, end)) skip.add(d)
  const t = s.template
  const made: string[] = []
  for (const d of expandDates(s.recurrence, s.startDate, end, skip, from)) {
    if (have.has(d)) continue
    const start = bangkokInstant(d, t.startTime)
    const [row] = await tx
      .insert(agendas)
      .values({
        title: t.title,
        meetingAt: start,
        endsAt: new Date(start.getTime() + t.minutes * 60_000),
        createdBy: s.createdBy,
        chairId: t.chairId,
        projectId: t.projectId,
        location: t.location,
        onlineUrl: t.onlineUrl,
        description: t.description,
        extraPoints: t.extraPoints,
        visibility: t.visibility,
        reminderMinutes: t.reminderMinutes,
        seriesId: s.id,
        occurrenceDate: d,
      })
      .onConflictDoNothing()
      .returning({ id: agendas.id })
    if (!row) continue
    await writeAttendees(tx, row.id, t.chairId, t.attendeeIds, t.optionalIds, actorId)
    made.push(row.id)
  }
  return made
}

/**
 * A new series from the booking dialog or the chat card: `input` already checked by `createMeeting` (chair, project).
 * Its first meeting is the rule's first date on or after the chosen day. → the first meeting's id.
 */
export async function createSeries(ctx: WorkCtx, me: Me, input: MeetingCreate & { recurrence: Recurrence }, chairId: string, projectId: string | null): Promise<string> {
  const { tx } = ctx
  const { start, end } = meetingTimes(input.meetingAt, input.endsAt)
  const chosen = bangkokParts(start)
  const hours = await officeHours(tx)
  const rec = normaliseRecurrence(input.recurrence, chosen.date, hours.days)
  if (rec.freq !== 'monthly' && !rec.weekdays.length) throw refused('time_range')
  const first = expandDates({ ...rec, count: null }, chosen.date, plusDays(chosen.date, 400))[0]
  if (!first || (rec.until && first > rec.until)) throw refused('time_range')
  // The rule counts from the first meeting (an RRULE's DTSTART is its first instance).
  const template: SeriesTemplate = {
    title: input.title,
    startTime: chosen.time,
    minutes: Math.round((end.getTime() - start.getTime()) / 60_000),
    projectId,
    location: input.location,
    onlineUrl: input.onlineUrl ?? null,
    description: input.description,
    extraPoints: input.extraPoints,
    visibility: input.visibility,
    reminderMinutes: input.reminderMinutes,
    chairId,
    attendeeIds: input.attendeeIds,
    optionalIds: input.optionalIds,
  }
  const last = rec.until ?? lastDateByCount(rec, first)
  const horizon = last ?? plusDays(first, EXDATE_DAYS)
  const holidays = rec.skipHolidays ? await holidaySet(tx, first, horizon) : new Set<string>()
  // The holidays the series skips, written into its invite (EXDATE).
  const skipped = expandDates(rec, first, horizon).filter((d) => holidays.has(d))
  const [s] = await tx
    .insert(meetingSeries)
    .values({ recurrence: rec, rule: toRrule(rec, first), startDate: first, until: last, template, skipped, createdBy: me.id })
    .returning()
  const ids = await materialise(tx, s!, plusDays(first > today() ? first : today(), SERIES_AHEAD_DAYS), me.id)
  if (!ids.length) throw refused('time_range')
  await tellSeries(ctx, s!, 'invite', templatePeople(template))
  return ids[0]!
}

/**
 * `meeting-series` (daily): every series still running gets its meetings up to `SERIES_AHEAD_DAYS` ahead. → how many
 * meetings were made.
 */
export async function topUpSeries(deps: Pick<AppDeps, 'db'>, day: string = today()): Promise<number> {
  const live = await deps.db
    .select({ id: meetingSeries.id })
    .from(meetingSeries)
    .where(sql`${meetingSeries.until} is null or ${meetingSeries.until} >= ${day}`)
  let made = 0
  for (const { id } of live) {
    made += await deps.db.transaction(async (tx) => {
      // Read again under the lock: a split, a deleted meeting or a template change since the list was read wins (review M2).
      const s = await lockSeries(tx, id)
      if (!s || (s.until !== null && s.until < day)) return 0
      return (await materialise(tx, s, plusDays(day, SERIES_AHEAD_DAYS), s.createdBy)).length
    })
  }
  return made
}

// --- This and the ones after --------------------------------------------------------------------------------------

/**
 * "This and the ones after" acts on every later meeting, so `me` must be able to edit each of them, not only the one
 * clicked (a single meeting may have moved to another project, review M1).
 */
async function requireEditableAll(tx: Tx, me: Me, rows: MeetingRow[]): Promise<void> {
  for (const r of rows) if (!(await canEditMeeting(tx, me, r))) throw forbidden()
}

async function lockSeries(tx: Tx, id: string): Promise<SeriesRow | null> {
  const [s] = await tx.select().from(meetingSeries).where(eq(meetingSeries.id, id)).for('update')
  return s ?? null
}

/** The series ended the day before `date`: its rule gets an UNTIL, its later dates go. */
async function endSeriesBefore(tx: Tx, s: SeriesRow, date: string): Promise<SeriesRow> {
  const until = plusDays(date, -1)
  const rec = { ...s.recurrence, until, count: null }
  const [fresh] = await tx
    .update(meetingSeries)
    .set({ until, rule: toRrule(rec, s.startDate), sequence: s.sequence + 1, updatedAt: sql`now()` })
    .where(eq(meetingSeries.id, s.id))
    .returning()
  return fresh!
}

/**
 * `PATCH /agendas/:id` with `scope: 'following'` on a meeting of a series: this meeting changes as asked, and every
 * later meeting still to come takes the same title, time of day, length, place, details and people. On the first
 * meeting the series itself changes; on a later one the series ends the day before and a new one starts here.
 */
export async function updateFollowing(ctx: WorkCtx, me: Me, row: MeetingRow, patch: MeetingPatch): Promise<void> {
  const { tx } = ctx
  const old = await lockSeries(tx, row.seriesId!)
  if (!old || !row.occurrenceDate) return updateMeeting(ctx, me, row.id, { ...patch, scope: 'this' })
  await requireEditableAll(
    tx,
    me,
    await tx
      .select()
      .from(agendas)
      .where(and(eq(agendas.seriesId, old.id), gt(agendas.occurrenceDate, row.occurrenceDate), eq(agendas.state, 'scheduled'), gt(agendas.meetingAt, new Date())))
      .for('update'),
  )
  await updateMeeting(ctx, me, row.id, { ...patch, scope: 'this' }, { quiet: true })
  const [fresh] = await tx.select().from(agendas).where(eq(agendas.id, row.id))
  const people_ = await tx.select().from(meetingAttendees).where(eq(meetingAttendees.agendaId, row.id))
  const parts = bangkokParts(fresh!.meetingAt)
  const template: SeriesTemplate = {
    title: fresh!.title,
    startTime: parts.time,
    minutes: Math.round((fresh!.endsAt.getTime() - fresh!.meetingAt.getTime()) / 60_000),
    projectId: fresh!.projectId,
    location: fresh!.location,
    onlineUrl: fresh!.onlineUrl,
    description: fresh!.description,
    extraPoints: fresh!.extraPoints,
    visibility: fresh!.visibility,
    reminderMinutes: fresh!.reminderMinutes,
    chairId: fresh!.chairId,
    attendeeIds: people_.filter((p) => p.role === 'required').map((p) => p.personId),
    optionalIds: people_.filter((p) => p.role === 'optional').map((p) => p.personId),
  }
  const date = row.occurrenceDate
  const oldPeople = templatePeople(old.template)
  let target: SeriesRow
  if (date <= old.startDate) {
    const [s] = await tx
      .update(meetingSeries)
      .set({ template, sequence: old.sequence + 1, updatedAt: sql`now()` })
      .where(eq(meetingSeries.id, old.id))
      .returning()
    target = s!
  } else {
    const end = seriesEnd(old)
    const cut = await endSeriesBefore(tx, old, date)
    const rec = { ...old.recurrence, until: end, count: null }
    const [s] = await tx
      .insert(meetingSeries)
      .values({ recurrence: rec, rule: toRrule(rec, date), startDate: date, until: end, template, skipped: old.skipped.filter((d) => d >= date), createdBy: old.createdBy })
      .returning()
    target = s!
    await tx
      .update(agendas)
      .set({ seriesId: target.id })
      .where(and(eq(agendas.seriesId, old.id), gte(agendas.occurrenceDate, date)))
    // Everyone's calendar ends the old series the day before.
    await tellSeries(ctx, cut, 'update', oldPeople, `เปลี่ยนตั้งแต่ ${date}`)
  }
  // The later meetings still to come follow the new template.
  const later = await tx
    .select()
    .from(agendas)
    .where(and(eq(agendas.seriesId, target.id), gt(agendas.occurrenceDate, date), eq(agendas.state, 'scheduled'), gt(agendas.meetingAt, new Date())))
    .for('update')
  const peopleChanged = patch.attendeeIds !== undefined || patch.optionalIds !== undefined
  for (const r of later) {
    const start = bangkokInstant(r.occurrenceDate!, template.startTime)
    const end = new Date(start.getTime() + template.minutes * 60_000)
    const retimed = start.getTime() !== r.meetingAt.getTime() || end.getTime() !== r.endsAt.getTime()
    await tx
      .update(agendas)
      .set({
        title: template.title,
        meetingAt: start,
        endsAt: end,
        projectId: template.projectId,
        location: template.location,
        onlineUrl: template.onlineUrl,
        description: template.description,
        extraPoints: template.extraPoints,
        visibility: template.visibility,
        reminderMinutes: template.reminderMinutes,
        sequence: r.sequence + 1,
        updatedAt: sql`now()`,
      })
      .where(eq(agendas.id, r.id))
    if (peopleChanged) await writeAttendees(tx, r.id, template.chairId, template.attendeeIds, template.optionalIds, me.id)
    if (retimed) {
      await tx
        .update(meetingAttendees)
        .set({ response: 'pending', respondedAt: null })
        .where(and(eq(meetingAttendees.agendaId, r.id), ne(meetingAttendees.role, 'chair'), ne(meetingAttendees.personId, me.id)))
    }
    if (retimed || template.title !== r.title) await refreshMeetingTopics(tx, r.id)
  }
  const newPeople = templatePeople(template)
  if (target.id === old.id) {
    await tellSeries(ctx, target, 'removed', oldPeople.filter((p) => !newPeople.includes(p)))
    await tellSeries(ctx, target, 'invite', newPeople.filter((p) => !oldPeople.includes(p)))
    await tellSeries(ctx, target, 'update', newPeople.filter((p) => oldPeople.includes(p)))
  } else {
    await tellSeries(ctx, target, 'invite', newPeople)
  }
}

/**
 * `POST /agendas/:id/cancel` with `scope: 'following'`: this meeting and the later ones still to come are cancelled
 * and the series ends the day before (from its first meeting: the whole series is off).
 */
export async function cancelFollowing(ctx: WorkCtx, me: Me, row: MeetingRow, input: MeetingCancel): Promise<void> {
  const { tx } = ctx
  const s = row.seriesId ? await lockSeries(tx, row.seriesId) : null
  const date = row.occurrenceDate
  if (!s || !date) return
  await requireEditableAll(
    tx,
    me,
    await tx
      .select()
      .from(agendas)
      .where(and(eq(agendas.seriesId, s.id), gte(agendas.occurrenceDate, date), eq(agendas.state, 'scheduled')))
      .for('update'),
  )
  const cut = await endSeriesBefore(tx, s, date)
  const off = await tx
    .update(agendas)
    .set({ state: 'cancelled', sequence: sql`${agendas.sequence} + 1`, updatedAt: sql`now()` })
    .where(and(eq(agendas.seriesId, s.id), gte(agendas.occurrenceDate, date), eq(agendas.state, 'scheduled')))
    .returning({ id: agendas.id })
  for (const r of off) await refreshMeetingTopics(tx, r.id)
  const reason = input.reason ? `เหตุผล: ${input.reason}` : ''
  if (date <= s.startDate) await tellSeries(ctx, cut, 'cancel', templatePeople(s.template), reason)
  else await tellSeries(ctx, cut, 'update', templatePeople(s.template), [`ยกเลิกตั้งแต่ ${date}`, reason].filter(Boolean).join('\n'))
}

/**
 * Holidays saved after a series' meetings were made (review M3): a series that skips holidays loses its meetings
 * still to come on those dates. Each is cancelled (its topics and history stay) with the usual cancellation, the date
 * joins the series' skipped days (EXDATE) and the series' sequence goes up. A meeting moved to another day is left
 * alone. → how many meetings were cancelled.
 */
export async function skipHolidayMeetings(ctx: WorkCtx, names: ReadonlyMap<string, string>): Promise<number> {
  const { tx } = ctx
  const dates = [...names.keys()]
  if (!dates.length) return 0
  const rows = await tx
    .select({ a: agendas })
    .from(agendas)
    .innerJoin(meetingSeries, eq(meetingSeries.id, agendas.seriesId))
    .where(
      and(
        inArray(agendas.occurrenceDate, dates),
        eq(agendas.state, 'scheduled'),
        gt(agendas.meetingAt, new Date()),
        sql`coalesce((${meetingSeries.recurrence}->>'skipHolidays')::boolean, false)`,
      ),
    )
  const hit = rows.map((r) => r.a).filter((r) => bangkokParts(r.meetingAt).date === r.occurrenceDate)
  const bySeries = new Map<string, string[]>()
  for (const r of hit) bySeries.set(r.seriesId!, [...(bySeries.get(r.seriesId!) ?? []), r.occurrenceDate!])
  for (const [id, days] of bySeries) {
    const s = await lockSeries(tx, id)
    if (!s) continue
    await tx
      .update(meetingSeries)
      .set({ skipped: [...new Set([...s.skipped, ...days])].sort(), sequence: s.sequence + 1, updatedAt: sql`now()` })
      .where(eq(meetingSeries.id, id))
  }
  for (const r of hit) {
    const [fresh] = await tx
      .update(agendas)
      .set({ state: 'cancelled', sequence: sql`${agendas.sequence} + 1`, updatedAt: sql`now()` })
      .where(and(eq(agendas.id, r.id), eq(agendas.state, 'scheduled')))
      .returning()
    if (!fresh) continue
    await refreshMeetingTopics(tx, r.id)
    const everyone = (await tx.select({ id: meetingAttendees.personId }).from(meetingAttendees).where(eq(meetingAttendees.agendaId, r.id))).map((p) => p.id)
    await tell(ctx, fresh, 'cancel', everyone, `ตรงกับวันหยุด: ${names.get(r.occurrenceDate!) ?? ''}`)
  }
  return hit.length
}

/** A deleted meeting of a series never comes back (the top-up skips its date). */
export async function forgetOccurrence(tx: Tx, row: Pick<MeetingRow, 'seriesId' | 'occurrenceDate'>): Promise<void> {
  if (!row.seriesId || !row.occurrenceDate) return
  await tx
    .update(meetingSeries)
    .set({ skipped: sql`array_append(${meetingSeries.skipped}, ${row.occurrenceDate}::date)`, updatedAt: sql`now()` })
    .where(eq(meetingSeries.id, row.seriesId))
}

/** The meetings after this one in its series that are still to come (answers for "this and the ones after"). */
export async function laterInSeries(tx: Tx, row: Pick<MeetingRow, 'seriesId' | 'occurrenceDate'>): Promise<string[]> {
  if (!row.seriesId || !row.occurrenceDate) return []
  return (
    await tx
      .select({ id: agendas.id })
      .from(agendas)
      .where(and(eq(agendas.seriesId, row.seriesId), gt(agendas.occurrenceDate, row.occurrenceDate), eq(agendas.state, 'scheduled'), gt(agendas.meetingAt, new Date())))
  ).map((r) => r.id)
}

/** The next meeting of the series still to come after this one (topics carried on, §4.6). */
export async function nextInSeries(tx: Tx, row: Pick<MeetingRow, 'seriesId' | 'meetingAt'>): Promise<string | null> {
  if (!row.seriesId) return null
  const [next] = await tx
    .select({ id: agendas.id })
    .from(agendas)
    .where(and(eq(agendas.seriesId, row.seriesId), gt(agendas.meetingAt, row.meetingAt), eq(agendas.state, 'scheduled')))
    .orderBy(asc(agendas.meetingAt))
    .limit(1)
  return next?.id ?? null
}

/** What the meeting page shows about each series. */
export async function seriesInfo(db: Conn, ids: readonly string[]): Promise<Map<string, MeetingSeriesInfo>> {
  const unique = [...new Set(ids)]
  if (!unique.length) return new Map()
  const rows = await db.select().from(meetingSeries).where(inArray(meetingSeries.id, unique))
  return new Map(
    rows.map((s) => {
      const byCount = lastDateByCount(s.recurrence, s.startDate)
      // A count still running reads as a count; a series cut short reads as ending on its last date.
      const recurrence = s.recurrence.count !== null && s.until === byCount ? s.recurrence : { ...s.recurrence, until: s.until, count: null }
      return [s.id, { id: s.id, recurrence, startDate: s.startDate }]
    }),
  )
}
