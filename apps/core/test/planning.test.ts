import type { Agenda, AwayPeriod, CalendarEvent, CalendarFeed, CalendarFeedCreated, Discussion, FreeSlot, Holiday, MeetingConflict, OfficeHours } from '@yoda/shared'
import { OFFICE_HOURS_DEFAULT, Recurrence } from '@yoda/shared'
import { and, asc, eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { maskFeedToken } from '../src/app.js'
import { agendas, meetingAttendees, meetingSeries, notifications, people } from '../src/db/schema.js'
import { awayIntervals, findFreeSlots } from '../src/meetings/freetime.js'
import { thaiFixedHolidays } from '../src/meetings/planning.js'
import { bangkokInstant, expandDates, isoWeekday, lastDateByCount, normaliseRecurrence, plusDays, toRrule } from '../src/meetings/recurrence.js'
import { topUpSeries } from '../src/meetings/series.js'
import { meetingTools } from '../src/meetings/tools.js'
import type { PendingAction } from '../src/secretary/tools.js'
import { bangkokDate } from '../src/status/health.js'
import { timesheetReminders } from '../src/timesheet/reminders.js'
import { resetDb, testDb, testDeps } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

const rec = (r: Partial<Recurrence> & Pick<Recurrence, 'freq'>) => Recurrence.parse(r)

describe('recurrence (pure)', () => {
  it('expands weekly, every two weeks and monthly on the n-th or last weekday, with until, count and skipped days', () => {
    // 2027-01-04 is a Monday.
    expect(isoWeekday('2027-01-04')).toBe(1)
    const weekly = normaliseRecurrence(rec({ freq: 'weekly', weekdays: [1, 3] }), '2027-01-04', [1, 2, 3, 4, 5])
    expect(expandDates(weekly, '2027-01-04', '2027-01-17')).toEqual(['2027-01-04', '2027-01-06', '2027-01-11', '2027-01-13'])
    expect(toRrule(weekly, '2027-01-04')).toBe('FREQ=WEEKLY;BYDAY=MO,WE;WKST=MO')

    const daily = normaliseRecurrence(rec({ freq: 'daily' }), '2027-01-04', [1, 2, 3, 4, 5])
    expect(expandDates(daily, '2027-01-04', '2027-01-11')).toEqual(['2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08', '2027-01-11'])

    const biweekly = normaliseRecurrence(rec({ freq: 'biweekly' }), '2027-01-06', [1, 2, 3, 4, 5])
    expect(biweekly.weekdays).toEqual([3])
    expect(expandDates(biweekly, '2027-01-06', '2027-02-10')).toEqual(['2027-01-06', '2027-01-20', '2027-02-03'])
    expect(toRrule(biweekly, '2027-01-06')).toBe('FREQ=WEEKLY;INTERVAL=2;BYDAY=WE;WKST=MO')

    // The 2nd Tuesday, and the last Friday (a 5th weekday reads as the last).
    const second = rec({ freq: 'monthly' })
    expect(expandDates(second, '2027-01-12', '2027-04-30')).toEqual(['2027-01-12', '2027-02-09', '2027-03-09', '2027-04-13'])
    expect(toRrule(second, '2027-01-12')).toBe('FREQ=MONTHLY;BYDAY=2TU')
    expect(expandDates(second, '2027-01-29', '2027-04-30')).toEqual(['2027-01-29', '2027-02-26', '2027-03-26', '2027-04-30'])
    expect(toRrule(second, '2027-01-29')).toBe('FREQ=MONTHLY;BYDAY=-1FR')

    // count counts skipped days too (as an RRULE COUNT with EXDATE); until closes at the end of that Bangkok day.
    const counted = rec({ freq: 'weekly', weekdays: [1], count: 3 })
    expect(expandDates(counted, '2027-01-04', '2027-12-31', new Set(['2027-01-11']))).toEqual(['2027-01-04', '2027-01-18'])
    expect(lastDateByCount(counted, '2027-01-04')).toBe('2027-01-18')
    expect(toRrule(counted, '2027-01-04')).toContain('COUNT=3')
    const until = rec({ freq: 'weekly', weekdays: [1], until: '2027-01-11' })
    expect(expandDates(until, '2027-01-04', '2027-12-31')).toEqual(['2027-01-04', '2027-01-11'])
    expect(toRrule(until, '2027-01-04')).toContain('UNTIL=20270111T165959Z')
    expect(Recurrence.safeParse({ freq: 'weekly', until: '2027-01-11', count: 3 }).success).toBe(false)
  })

  it('a series with no end keeps going past ten years; the longest monthly count still has an end (review L1)', () => {
    const weekly = rec({ freq: 'weekly', weekdays: [1] })
    // Walked from `from`, not from the series' start.
    const late = expandDates(weekly, '2027-01-04', '2039-01-31', new Set(), '2039-01-01')
    expect(late.length).toBe(5)
    expect(late.every((d) => d >= '2039-01-01' && isoWeekday(d) === 1)).toBe(true)
    // A counted rule still counts from its start: nothing is left after June.
    expect(expandDates(rec({ freq: 'weekly', weekdays: [1], count: 2 }), '2027-01-04', '2027-12-31', new Set(), '2027-06-01')).toEqual([])
    expect(lastDateByCount(rec({ freq: 'monthly', count: 200 }), '2027-01-12')).not.toBeNull()
  })
})

describe('free slots (pure)', () => {
  const day = '2027-01-04' // a Monday
  const t = (time: string, d = day) => bangkokInstant(d, time).getTime()
  const base = {
    required: ['a', 'b'],
    optional: [] as { id: string; name: string }[],
    minutes: 60,
    from: day,
    to: day,
    hours: OFFICE_HOURS_DEFAULT,
    holidays: new Set<string>(),
    now: t('00:00'),
  }
  const hhmm = (s: FreeSlot) => new Date(new Date(s.start).getTime() + 7 * 3_600_000).toISOString().slice(11, 16)

  it('finds the earliest office-hour slots everyone required is free, around lunch and meetings', () => {
    const busy = new Map([
      ['a', [{ start: t('08:30'), end: t('10:00') }]],
      ['b', [{ start: t('13:00'), end: t('14:00') }]],
    ])
    const slots = findFreeSlots({ ...base, busy, limit: 5 })
    expect(slots.map(hhmm)).toEqual(['10:00', '10:30', '11:00', '14:00', '14:30'])
    // Never across lunch (11:30 + 60 minutes would reach 12:30).
    expect(slots.map(hhmm)).not.toContain('11:30')
  })

  it('offers slots that miss only optional people after the full ones, naming them', () => {
    const busy = new Map([['c', [{ start: t('08:30'), end: t('16:30') }]]])
    const slots = findFreeSlots({ ...base, optional: [{ id: 'c', name: 'ซี' }], busy, limit: 3 })
    expect(slots).toHaveLength(3)
    expect(slots.every((s) => s.missing.map((m) => m.name).join() === 'ซี')).toBe(true)
    const someFree = findFreeSlots({ ...base, optional: [{ id: 'c', name: 'ซี' }], busy: new Map([['c', [{ start: t('08:30'), end: t('15:00') }]]]), limit: 3 })
    expect(someFree.map((s) => [hhmm(s), s.missing.length])).toEqual([
      ['15:00', 0],
      ['15:30', 0],
      ['08:30', 1],
    ])
  })

  it('skips holidays, days off and half-day away; respects other office hours and the present', () => {
    expect(findFreeSlots({ ...base, busy: new Map(), holidays: new Set([day]) })).toEqual([])
    expect(findFreeSlots({ ...base, busy: new Map(), from: '2027-01-09', to: '2027-01-10' })).toEqual([]) // a weekend
    const morning = awayIntervals({ startDate: day, endDate: day, part: 'am' }, OFFICE_HOURS_DEFAULT)
    const slots = findFreeSlots({ ...base, busy: new Map([['a', morning]]), limit: 2 })
    expect(slots.map(hhmm)).toEqual(['13:00', '13:30'])
    const pm = awayIntervals({ startDate: day, endDate: day, part: 'pm' }, OFFICE_HOURS_DEFAULT)
    expect(findFreeSlots({ ...base, busy: new Map([['b', pm]]), limit: 20 }).every((s) => hhmm(s) < '12:00')).toBe(true)
    const hours: OfficeHours = { days: [1], start: '09:00', end: '11:00', breakStart: null, breakEnd: null }
    expect(findFreeSlots({ ...base, busy: new Map(), hours, limit: 10 }).map(hhmm)).toEqual(['09:00', '09:30', '10:00'])
    expect(findFreeSlots({ ...base, busy: new Map(), hours, now: t('09:45'), limit: 10 }).map(hhmm)).toEqual(['10:00'])
  })
})

let app: FastifyInstance
let admin: Who
let pm: Who
let dev: Who
let qa: Who
let outsider: Who

const call = (who: Who | null, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: who ? auth(who) : {}, payload: payload as object | undefined })
const reason = (res: { json: () => unknown }) => (res.json() as { reason?: string }).reason
/** The first Monday at least a week from today (Bangkok). */
const monday = () => {
  let d = plusDays(bangkokDate(), 7)
  while (isoWeekday(d) !== 1) d = plusDays(d, 1)
  return d
}
const iso = (date: string, time: string) => `${date}T${time}:00+07:00`

async function project(name: string, members: [Who, string[]][]): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name })).json() as { id: string }
  for (const [who, roles] of members) expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  return id
}

async function book(who: Who, body: Record<string, unknown>): Promise<Agenda> {
  const res = await call(who, 'POST', '/agendas', { title: 'ประชุมประจำสัปดาห์', ...body })
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

async function seriesRows(seriesId: string) {
  return (await testDb()).select().from(agendas).where(eq(agendas.seriesId, seriesId)).orderBy(asc(agendas.occurrenceDate))
}

async function meetingNotes(personId: string) {
  return (await testDb())
    .select()
    .from(notifications)
    .where(and(eq(notifications.personId, personId), eq(notifications.kind, 'meeting')))
    .orderBy(notifications.createdAt)
}

beforeEach(async () => {
  await resetDb(await testDb())
  app = await makeApp()
  admin = await login(app, 'boss')
  pm = await login(app, 'pm', { staff: true, name: 'คุณพีเอ็ม' })
  dev = await login(app, 'dev', { staff: true, name: 'คุณเดฟ' })
  qa = await login(app, 'qa', { staff: true, name: 'คุณคิวเอ' })
  outsider = await login(app, 'outsider', { staff: true, name: 'คนนอก' })
})
afterEach(async () => {
  await app.close()
})

describe('recurring meetings', () => {
  it('makes the meetings 12 weeks ahead with one series invite, skipping holidays (EXDATE), and tops up daily', async () => {
    const mon = monday()
    const holiday = plusDays(mon, 14)
    expect((await call(admin, 'PUT', `/admin/holidays/${holiday.slice(0, 4)}`, { holidays: [{ date: holiday, nameTh: 'วันหยุดทดสอบ' }] })).statusCode).toBe(200)
    const first = await book(pm, { meetingAt: iso(mon, '10:00'), endsAt: iso(mon, '11:00'), attendeeIds: [dev.id], recurrence: { freq: 'weekly' } })
    expect(first.series).toMatchObject({ startDate: mon, recurrence: { freq: 'weekly', weekdays: [1], skipHolidays: true } })
    expect(first.occurrenceDate).toBe(mon)
    const rows = await seriesRows(first.series!.id)
    expect(rows.map((r) => r.occurrenceDate)).not.toContain(holiday)
    expect(rows.length).toBeGreaterThanOrEqual(10)
    expect(rows.every((r) => bangkokInstant(r.occurrenceDate!, '10:00').getTime() === r.meetingAt.getTime())).toBe(true)
    // Every meeting has the attendees; the organiser has accepted.
    const people_ = await (await testDb()).select().from(meetingAttendees).where(eq(meetingAttendees.agendaId, rows[3]!.id))
    expect(people_.map((p) => p.personId).sort()).toEqual([dev.id, pm.id].sort())

    // One invite for the series (not one per meeting), with the rule and the holiday left out.
    const invites = await meetingNotes(dev.id)
    expect(invites).toHaveLength(1)
    const ics = invites[0]!.ics!.replace(/\r\n /g, '')
    expect(ics).toContain(`UID:series-${first.series!.id}@yoda`)
    expect(ics).toContain('RRULE:FREQ=WEEKLY;BYDAY=MO;WKST=MO')
    expect(ics).toContain(`EXDATE;TZID=Asia/Bangkok:${holiday.replace(/-/g, '')}T100000`)

    // A deleted meeting never comes back; the top-up adds only what is missing.
    expect((await call(pm, 'DELETE', `/agendas/${rows[1]!.id}`)).statusCode).toBe(204)
    const deps = await testDeps()
    await topUpSeries(deps)
    expect((await seriesRows(first.series!.id)).map((r) => r.occurrenceDate)).not.toContain(rows[1]!.occurrenceDate)
    const later = await topUpSeries(deps, plusDays(bangkokDate(), 21))
    expect(later).toBeGreaterThan(0)
  })

  it('a count or an end date limits the series; a series needs a meeting on or after the chosen day', async () => {
    const mon = monday()
    const counted = await book(pm, { meetingAt: iso(mon, '09:00'), recurrence: { freq: 'weekly', weekdays: [2, 4], count: 3 } })
    // The chosen Monday is not a rule day: the series starts on the Tuesday.
    expect(counted.occurrenceDate).toBe(plusDays(mon, 1))
    expect((await seriesRows(counted.series!.id)).map((r) => r.occurrenceDate)).toEqual([plusDays(mon, 1), plusDays(mon, 3), plusDays(mon, 8)])
    const bad = await call(pm, 'POST', '/agendas', { title: 'x', meetingAt: iso(mon, '09:00'), recurrence: { freq: 'weekly', until: plusDays(mon, -1) } })
    expect(reason(bad)).toBe('time_range')
  })

  it('changes this meeting only (RECURRENCE-ID), or this and the ones after (the series splits)', async () => {
    const mon = monday()
    const first = await book(pm, { meetingAt: iso(mon, '10:00'), attendeeIds: [dev.id], recurrence: { freq: 'weekly', count: 6 } })
    const sid = first.series!.id
    const rows = await seriesRows(sid)
    expect(rows).toHaveLength(6)

    // This one only: an instance update for the series' UID.
    expect((await call(pm, 'PATCH', `/agendas/${rows[1]!.id}`, { location: 'ห้อง 5' })).statusCode).toBe(200)
    expect((await call(pm, 'PATCH', `/agendas/${rows[1]!.id}`, { meetingAt: iso(rows[1]!.occurrenceDate!, '13:00') })).statusCode).toBe(200)
    const update = (await meetingNotes(dev.id)).at(-1)!.ics!.replace(/\r\n /g, '')
    expect(update).toContain(`UID:series-${sid}@yoda`)
    expect(update).toContain(`RECURRENCE-ID;TZID=Asia/Bangkok:${rows[1]!.occurrenceDate!.replace(/-/g, '')}T100000`)

    // This and the ones after, from the 3rd: the old series ends the day before, a new one takes over at 14:00.
    const before = (await meetingNotes(dev.id)).length
    const res = await call(pm, 'PATCH', `/agendas/${rows[2]!.id}`, { meetingAt: iso(rows[2]!.occurrenceDate!, '14:00'), title: 'ประชุมใหม่', scope: 'following' })
    expect(res.statusCode, res.body).toBe(200)
    const moved = res.json() as Agenda
    expect(moved.series!.id).not.toBe(sid)
    expect(moved.series!.recurrence).toMatchObject({ until: rows[5]!.occurrenceDate, count: null })
    const db = await testDb()
    const [old] = await db.select().from(meetingSeries).where(eq(meetingSeries.id, sid))
    expect(old!.until).toBe(plusDays(rows[2]!.occurrenceDate!, -1))
    expect(old!.rule).toContain(`UNTIL=${old!.until!.replace(/-/g, '')}T165959Z`)
    const after = await seriesRows(moved.series!.id)
    expect(after.map((r) => r.occurrenceDate)).toEqual(rows.slice(2).map((r) => r.occurrenceDate))
    expect(after.every((r) => r.title === 'ประชุมใหม่' && r.meetingAt.getTime() === bangkokInstant(r.occurrenceDate!, '14:00').getTime())).toBe(true)
    // The first two stay with the old series, untouched.
    expect((await seriesRows(sid)).map((r) => r.title)).toEqual(['ประชุมประจำสัปดาห์', 'ประชุมประจำสัปดาห์'])
    // Dev hears twice: the old series cut short, the new one.
    const fresh = (await meetingNotes(dev.id)).slice(before)
    expect(fresh).toHaveLength(2)
    expect(fresh.map((n) => /UID:series-([^@]+)@/.exec(n.ics!)![1]).sort()).toEqual([sid, moved.series!.id].sort())

    // Answer this and the ones after.
    expect((await call(dev, 'POST', `/agendas/${after[1]!.id}/response`, { response: 'declined', scope: 'following' })).statusCode).toBe(200)
    const answers = await db.select().from(meetingAttendees).where(and(eq(meetingAttendees.personId, dev.id), sql`${meetingAttendees.agendaId} in (${sql.join(after.map((r) => sql`${r.id}`), sql`, `)})`))
    const byId = new Map(answers.map((a) => [a.agendaId, a.response]))
    expect(after.map((r) => byId.get(r.id))).toEqual(['pending', 'declined', 'declined', 'declined'])

    // Cancel this and the ones after, from the 5th: the series ends, those meetings are cancelled.
    expect((await call(pm, 'POST', `/agendas/${after[2]!.id}/cancel`, { scope: 'following' })).statusCode).toBe(200)
    expect((await seriesRows(moved.series!.id)).map((r) => r.state)).toEqual(['scheduled', 'scheduled', 'cancelled', 'cancelled'])
    // Cancelled from its first meeting: the whole series is off, with a series cancellation.
    expect((await call(pm, 'POST', `/agendas/${after[0]!.id}/cancel`, { scope: 'following' })).statusCode).toBe(200)
    expect((await meetingNotes(dev.id)).at(-1)!.ics).toContain('METHOD:CANCEL')
  })

  it('"this and the ones after" needs edit rights on every later meeting; the new series keeps its organiser (review M1)', async () => {
    const a = await project('ก', [
      [pm, ['PM']],
      [dev, ['DEV']],
    ])
    const b = await project('ข', [
      [qa, ['PM']],
      [pm, ['DEV']],
    ])
    const mon = monday()
    const first = await book(pm, { meetingAt: iso(mon, '10:00'), attendeeIds: [dev.id], projectId: a, recurrence: { freq: 'weekly', count: 4 } })
    const sid = first.series!.id
    const rows = await seriesRows(sid)
    // One meeting moves to project ข: its PM edits that one, but not the rest of project ก's series through it.
    expect((await call(pm, 'PATCH', `/agendas/${rows[1]!.id}`, { projectId: b })).statusCode).toBe(200)
    expect((await call(qa, 'PATCH', `/agendas/${rows[1]!.id}`, { location: 'ห้อง 2' })).statusCode).toBe(200)
    expect((await call(qa, 'PATCH', `/agendas/${rows[1]!.id}`, { title: 'ของ ข', scope: 'following' })).statusCode).toBe(403)
    expect((await call(qa, 'POST', `/agendas/${rows[1]!.id}/cancel`, { scope: 'following' })).statusCode).toBe(403)
    const after = await seriesRows(sid)
    expect(after.map((r) => [r.title, r.state, r.projectId])).toEqual(rows.map((r, i) => [r.title, 'scheduled', i === 1 ? b : a]))
    expect(after[1]!.location).toBe('ห้อง 2')

    // An admin splits it: the new series is still the organiser's, not the admin's.
    const res = await call(admin, 'PATCH', `/agendas/${rows[2]!.id}`, { title: 'ใหม่', scope: 'following' })
    expect(res.statusCode, res.body).toBe(200)
    const [split] = await (await testDb()).select().from(meetingSeries).where(eq(meetingSeries.id, (res.json() as Agenda).series!.id))
    expect(split!.createdBy).toBe(pm.id)
  })

  it('the daily top-up reads each series again: a split series makes nothing on the moved dates (review M2)', async () => {
    const mon = monday()
    const first = await book(pm, { meetingAt: iso(mon, '10:00'), attendeeIds: [dev.id], recurrence: { freq: 'weekly' } })
    const sid = first.series!.id
    const rows = await seriesRows(sid)
    const res = await call(pm, 'PATCH', `/agendas/${rows[2]!.id}`, { title: 'ใหม่', scope: 'following' })
    expect(res.statusCode, res.body).toBe(200)
    const next = (res.json() as Agenda).series!.id
    const deps = await testDeps()
    await topUpSeries(deps, plusDays(bangkokDate(), 21))
    // The old series ends the day before the split; the new one has one meeting per date, none twice.
    expect((await seriesRows(sid)).map((r) => r.occurrenceDate)).toEqual(rows.slice(0, 2).map((r) => r.occurrenceDate))
    const dates = (await seriesRows(next)).map((r) => r.occurrenceDate)
    expect(new Set(dates).size).toBe(dates.length)
    const all = await (await testDb()).select().from(agendas).where(sql`${agendas.seriesId} in (${sid}, ${next})`)
    expect(new Set(all.map((r) => r.occurrenceDate)).size).toBe(all.length)
  })

  it('holidays saved after the meetings were made cancel the ones that fall on them (review M3)', async () => {
    const mon = monday()
    const skips = await book(pm, { meetingAt: iso(mon, '10:00'), attendeeIds: [dev.id], recurrence: { freq: 'weekly', count: 4 } })
    const keeps = await book(pm, { title: 'ไม่เว้นวันหยุด', meetingAt: iso(mon, '14:00'), attendeeIds: [dev.id], recurrence: { freq: 'weekly', count: 4, skipHolidays: false } })
    const holiday = plusDays(mon, 7)
    // A meeting moved off its day stays.
    const moved = (await seriesRows(skips.series!.id))[2]!
    expect((await call(pm, 'PATCH', `/agendas/${moved.id}`, { meetingAt: iso(plusDays(moved.occurrenceDate!, 1), '10:00') })).statusCode).toBe(200)
    const before = (await meetingNotes(dev.id)).length
    const put = await call(admin, 'PUT', `/admin/holidays/${holiday.slice(0, 4)}`, {
      holidays: [
        { date: holiday, nameTh: 'วันหยุดใหม่' },
        ...(holiday.slice(0, 4) === moved.occurrenceDate!.slice(0, 4) ? [{ date: moved.occurrenceDate!, nameTh: 'อีกวัน' }] : []),
      ],
    })
    expect(put.statusCode, put.body).toBe(200)
    expect(put.json()).toMatchObject({ cancelledMeetings: 1, holidays: expect.arrayContaining([expect.objectContaining({ date: holiday })]) })
    const rows = await seriesRows(skips.series!.id)
    expect(rows.find((r) => r.occurrenceDate === holiday)!.state).toBe('cancelled')
    expect(rows.find((r) => r.id === moved.id)!.state).toBe('scheduled')
    expect((await seriesRows(keeps.series!.id)).every((r) => r.state === 'scheduled')).toBe(true)
    const [s] = await (await testDb()).select().from(meetingSeries).where(eq(meetingSeries.id, skips.series!.id))
    expect(s!.skipped).toContain(holiday)
    expect(s!.sequence).toBe(1)
    // Dev hears of that one meeting (the series' UID with its RECURRENCE-ID).
    const fresh = (await meetingNotes(dev.id)).slice(before)
    expect(fresh).toHaveLength(1)
    expect(fresh[0]!.ics!.replace(/\r\n /g, '')).toContain(`RECURRENCE-ID;TZID=Asia/Bangkok:${holiday.replace(/-/g, '')}T100000`)
    expect(fresh[0]!.ics).toContain('METHOD:CANCEL')
    // Saving the same list again changes nothing.
    expect((await call(admin, 'PUT', `/admin/holidays/${holiday.slice(0, 4)}`, { holidays: [{ date: holiday, nameTh: 'วันหยุดใหม่' }] })).json()).toMatchObject({ cancelledMeetings: 0 })
  })

  it('a topic continued (ต่อครั้งหน้า) goes on the next meeting of the series', async () => {
    const p = await project('ก', [
      [pm, ['PM']],
      [dev, ['DEV']],
    ])
    const mon = monday()
    const first = await book(pm, { meetingAt: iso(mon, '10:00'), attendeeIds: [dev.id], projectId: p, recurrence: { freq: 'weekly', count: 3 } })
    const d = (await call(pm, 'POST', '/discussions', { projectId: p, question: 'เลือกระบบ', details: 'x', requestBrief: false })).json() as Discussion
    const item = (await call(pm, 'POST', `/discussions/${d.id}/agenda-items`, { agendaId: first.id, makeDeck: false })).json() as { id: string }
    expect((await call(pm, 'PATCH', `/agenda-items/${item.id}`, { outcome: 'continued' })).statusCode).toBe(200)
    const rows = await seriesRows(first.series!.id)
    const next = (await call(pm, 'GET', `/agendas/${rows[1]!.id}`)).json() as Agenda
    expect(next.items.map((i) => i.discussionId)).toEqual([d.id])
    // Once only.
    expect((await call(pm, 'PATCH', `/agenda-items/${item.id}`, { outcome: 'deferred' })).statusCode).toBe(200)
    expect((await call(pm, 'PATCH', `/agenda-items/${item.id}`, { outcome: 'continued' })).statusCode).toBe(200)
    expect(((await call(pm, 'GET', `/agendas/${rows[1]!.id}`)).json() as Agenda).items).toHaveLength(1)
  })
})

describe('chair writes the minutes', () => {
  it("the meeting's chair writes a topic's minutes without managing the topic, but not its outcome", async () => {
    const p = await project('ก', [
      [pm, ['PM']],
      [dev, ['DEV']],
      [qa, ['DEV']],
    ])
    const d = (await call(pm, 'POST', '/discussions', { projectId: p, question: 'เลือกระบบ', details: 'x', requestBrief: false })).json() as Discussion
    const m = await book(pm, { meetingAt: iso(monday(), '10:00'), attendeeIds: [dev.id], chairId: qa.id, projectId: p })
    const item = (await call(pm, 'POST', `/discussions/${d.id}/agenda-items`, { agendaId: m.id, makeDeck: false })).json() as { id: string }
    expect((await call(qa, 'PATCH', `/agenda-items/${item.id}`, { notes: 'ที่ประชุมเลือก A' })).statusCode).toBe(200)
    expect((await call(qa, 'PATCH', `/agenda-items/${item.id}`, { outcome: 'decided' })).statusCode).toBe(403)
    // An attendee who neither chairs nor manages the topic: no.
    expect((await call(dev, 'PATCH', `/agenda-items/${item.id}`, { notes: 'x' })).statusCode).toBe(403)
    const seen = (await call(qa, 'GET', `/agendas/${m.id}`)).json() as Agenda
    expect(seen.items[0]).toMatchObject({ notes: 'ที่ประชุมเลือก A', canWriteMinutes: true })
    expect(((await call(dev, 'GET', `/agendas/${m.id}`)).json() as Agenda).items[0]!.canWriteMinutes).toBe(false)
    expect(((await call(pm, 'GET', `/agendas/${m.id}`)).json() as Agenda).items[0]!.canWriteMinutes).toBe(true)
  })
})

describe('away and holidays', () => {
  it('each person keeps their own away days; others see only "ไม่อยู่"; conflicts and free time count them', async () => {
    const mon = monday()
    const p = await project('ก', [
      [pm, ['PM']],
      [dev, ['DEV']],
    ])
    const res = await call(dev, 'POST', '/me/away', { startDate: mon, endDate: plusDays(mon, 1), kind: 'training', note: 'อบรม AWS' })
    expect(res.statusCode, res.body).toBe(201)
    const away = res.json() as AwayPeriod
    expect((await call(dev, 'POST', '/me/away', { startDate: mon, endDate: plusDays(mon, 1), part: 'am' })).statusCode).toBe(400)
    expect(((await call(dev, 'GET', `/me/away?from=${mon}&to=${plusDays(mon, 6)}`)).json() as AwayPeriod[]).map((a) => a.id)).toEqual([away.id])
    expect((await call(pm, 'DELETE', `/me/away/${away.id}`)).statusCode).toBe(404)

    // Own calendar: with the kind. Project calendar: the member's name, no kind for a PM; admins see the kind.
    const own = (await call(dev, 'GET', `/calendar?from=${mon}&to=${plusDays(mon, 6)}`)).json() as CalendarEvent[]
    expect(own.find((e) => e.kind === 'away')).toMatchObject({ start: mon, end: plusDays(mon, 1), away: { kind: 'training', part: 'full' } })
    const proj = (await call(pm, 'GET', `/calendar?from=${mon}&to=${plusDays(mon, 6)}&scope=project&projectId=${p}`)).json() as CalendarEvent[]
    const band = proj.find((e) => e.kind === 'away')!
    expect(band).toMatchObject({ title: 'คุณเดฟ', away: { kind: null } })
    expect(JSON.stringify(band)).not.toContain('AWS')
    const asAdmin = (await call(admin, 'GET', `/calendar?from=${mon}&to=${plusDays(mon, 6)}&scope=project&projectId=${p}`)).json() as CalendarEvent[]
    expect(asAdmin.find((e) => e.kind === 'away')!.away!.kind).toBe('training')

    const conflicts = (await call(pm, 'POST', '/meetings/conflicts', { personIds: [dev.id], meetingAt: iso(mon, '10:00'), endsAt: iso(mon, '11:00') })).json() as MeetingConflict[]
    expect(conflicts).toEqual([expect.objectContaining({ personId: dev.id, away: true, title: null, agendaId: null })])

    const slots = (await call(pm, 'POST', '/meetings/free-time', { personIds: [dev.id], minutes: 60, from: mon, to: plusDays(mon, 2) })).json() as FreeSlot[]
    expect(slots.length).toBeGreaterThan(0)
    expect(slots.every((s) => s.start >= bangkokInstant(plusDays(mon, 2), '00:00').toISOString())).toBe(true)
    expect(reason(await call(pm, 'POST', '/meetings/free-time', { personIds: [], minutes: 60, from: mon, to: plusDays(mon, 20) }))).toBe('range_too_long')

    expect((await call(dev, 'DELETE', `/me/away/${away.id}`)).statusCode).toBe(204)
  })

  it('admins keep the holidays and office hours; the calendar shades holidays; free time follows the hours', async () => {
    const mon = monday()
    const year = Number(mon.slice(0, 4))
    expect((await call(pm, 'PUT', `/admin/holidays/${year}`, { holidays: [] })).statusCode).toBe(403)
    const thai = (await call(admin, 'GET', `/admin/holidays/${year}/thai`)).json() as Holiday[]
    expect(thai.find((h) => h.date === `${year}-04-13`)?.nameTh).toBe('วันสงกรานต์')
    expect(thaiFixedHolidays(year)).toHaveLength(thai.length)
    expect(reason(await call(admin, 'PUT', `/admin/holidays/${year}`, { holidays: [{ date: `${year + 1}-01-01`, nameTh: 'x' }] }))).toBe('holiday_year')
    const put = await call(admin, 'PUT', `/admin/holidays/${year}`, { holidays: [...thai, { date: mon, nameTh: 'วันหยุดพิเศษ', nameEn: 'Special' }] })
    expect(put.statusCode, put.body).toBe(200)
    const cal = (await call(dev, 'GET', `/calendar?from=${mon}&to=${plusDays(mon, 1)}`)).json() as CalendarEvent[]
    expect(cal.find((e) => e.kind === 'holiday')).toMatchObject({ title: 'วันหยุดพิเศษ', titleEn: 'Special', start: mon, allDay: true })
    expect(((await call(dev, 'GET', `/holidays?from=${mon}&to=${mon}`)).json() as Holiday[]).map((h) => h.nameTh)).toEqual(['วันหยุดพิเศษ'])

    expect((await call(pm, 'PUT', '/admin/office-hours', OFFICE_HOURS_DEFAULT)).statusCode).toBe(403)
    expect((await call(admin, 'PUT', '/admin/office-hours', { ...OFFICE_HOURS_DEFAULT, start: '17:00' })).statusCode).toBe(400)
    const hours = { days: [2], start: '09:00', end: '10:00', breakStart: null, breakEnd: null }
    expect((await call(admin, 'PUT', '/admin/office-hours', hours)).json()).toEqual(hours)
    const slots = (await call(dev, 'POST', '/meetings/free-time', { minutes: 30, from: mon, to: plusDays(mon, 6) })).json() as FreeSlot[]
    // The holiday Monday and every day but Tuesday are out; Tuesday 09:00–10:00 gives two half hours.
    expect(slots.map((s) => s.start)).toEqual([bangkokInstant(plusDays(mon, 1), '09:00').toISOString(), bangkokInstant(plusDays(mon, 1), '09:30').toISOString()])
    expect((await call(dev, 'GET', '/office-hours')).json()).toEqual(hours)
  })

  it('timesheet reminders skip holidays and days away', async () => {
    const mon = monday()
    const deps = await testDeps()
    const evening = new Date(`${mon}T18:00:00+07:00`)
    const sent = async () =>
      (await (await testDb()).select().from(notifications).where(and(eq(notifications.personId, dev.id), eq(notifications.kind, 'timesheet')))).length
    await call(admin, 'PUT', `/admin/holidays/${mon.slice(0, 4)}`, { holidays: [{ date: mon, nameTh: 'หยุด' }] })
    await timesheetReminders(deps, evening)
    expect(await sent()).toBe(0)
    await call(admin, 'PUT', `/admin/holidays/${mon.slice(0, 4)}`, { holidays: [] })
    await call(dev, 'POST', '/me/away', { startDate: mon, endDate: mon })
    await timesheetReminders(deps, evening)
    expect(await sent()).toBe(0)
    await timesheetReminders(deps, new Date(`${plusDays(mon, 1)}T18:00:00+07:00`))
    expect(await sent()).toBe(1)
  })
})

describe('calendar feeds', () => {
  it('a secret address serves the person\'s calendar; busy-only hides titles; revoked or no longer staff is 404', async () => {
    const mon = monday()
    await book(pm, { title: 'ทบทวนระบบ', meetingAt: iso(mon, '10:00'), attendeeIds: [dev.id] })
    await book(pm, { title: 'ไม่ไปแน่', meetingAt: iso(mon, '13:00'), attendeeIds: [dev.id] })
    const declined = (await call(dev, 'GET', `/calendar?from=${mon}&to=${mon}`)).json() as CalendarEvent[]
    const no = declined.find((e) => e.title === 'ไม่ไปแน่')!
    await call(dev, 'POST', `${no.link}/response`, { response: 'declined' })

    const created = await call(dev, 'POST', '/me/calendar-feeds', { scope: 'me' })
    expect(created.statusCode, created.body).toBe(201)
    const { url, feed } = created.json() as CalendarFeedCreated
    expect(url).toMatch(/\/api\/cal\/[A-Za-z0-9_-]{43}\.ics$/)
    const path = url.slice(url.indexOf('/cal/'))
    const res = await call(null, 'GET', path)
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('text/calendar')
    const body = res.body.replace(/\r\n /g, '')
    expect(body).toContain('SUMMARY:ทบทวนระบบ')
    expect(body).not.toContain('ไม่ไปแน่')
    expect(body).toContain(`DTSTART;TZID=Asia/Bangkok:${mon.replace(/-/g, '')}T100000`)
    // Only the hash is kept, and the list never shows the address again.
    expect(JSON.stringify((await call(dev, 'GET', '/me/calendar-feeds')).json())).not.toContain(path.slice(5, 48))
    expect(((await call(dev, 'GET', '/me/calendar-feeds')).json() as CalendarFeed[])[0]!.lastUsedAt).not.toBeNull()

    const busy = (await call(dev, 'POST', '/me/calendar-feeds', { scope: 'me', busyOnly: true })).json() as CalendarFeedCreated
    const busyBody = (await call(null, 'GET', busy.url.slice(busy.url.indexOf('/cal/')))).body
    expect(busyBody).toContain('SUMMARY:ไม่ว่าง')
    expect(busyBody).not.toContain('ทบทวนระบบ')

    expect((await call(null, 'GET', '/cal/not-a-token.ics')).statusCode).toBe(404)
    expect((await call(pm, 'DELETE', `/me/calendar-feeds/${feed.id}`)).statusCode).toBe(404)
    expect((await call(dev, 'DELETE', `/me/calendar-feeds/${feed.id}`)).statusCode).toBe(204)
    expect((await call(null, 'GET', path)).statusCode).toBe(404)

    // Admins list and revoke any; a person no longer on staff gets nothing.
    expect((await call(pm, 'GET', '/admin/calendar-feeds')).statusCode).toBe(403)
    expect(((await call(admin, 'GET', '/admin/calendar-feeds')).json() as CalendarFeed[]).map((f) => f.personName)).toEqual(['คุณเดฟ'])
    const busyPath = busy.url.slice(busy.url.indexOf('/cal/'))
    await (await testDb()).update(people).set({ staffOverride: false }).where(eq(people.id, dev.id))
    expect((await call(null, 'GET', busyPath)).statusCode).toBe(404)
    expect((await call(admin, 'DELETE', `/admin/calendar-feeds/${busy.feed.id}`)).statusCode).toBe(204)

    expect(maskFeedToken(`/api${path}`)).toBe('/api/cal/[redacted]')
  })

  it('one feed is limited on its own, whatever the address (review L6)', async () => {
    const { url } = (await call(dev, 'POST', '/me/calendar-feeds', { scope: 'me' })).json() as CalendarFeedCreated
    const path = url.slice(url.indexOf('/cal/'))
    for (let i = 0; i < 10; i++) expect((await app.inject({ method: 'GET', url: path, remoteAddress: `10.0.0.${i + 1}` })).statusCode).toBe(200)
    const over = await app.inject({ method: 'GET', url: path, remoteAddress: '10.0.0.99' })
    expect(over.statusCode).toBe(429)
    expect(over.headers['retry-after']).toBeDefined()
  })

  it('a project feed is for members; private meetings only for the people in them', async () => {
    const mon = monday()
    const p = await project('ก', [
      [pm, ['PM']],
      [dev, ['DEV']],
    ])
    await book(pm, { title: 'ประชุมโครงการ', meetingAt: iso(mon, '10:00'), projectId: p })
    await book(pm, { title: 'เรื่องลับ', meetingAt: iso(mon, '11:00'), projectId: p, visibility: 'private', attendeeIds: [qa.id] })
    expect(reason(await call(outsider, 'POST', '/me/calendar-feeds', { scope: 'project', projectId: p }))).toBe('invalid_project')
    // Admins too: a feed shows what the person is a member of.
    expect(reason(await call(admin, 'POST', '/me/calendar-feeds', { scope: 'project', projectId: p }))).toBe('invalid_project')
    const { url } = (await call(dev, 'POST', '/me/calendar-feeds', { scope: 'project', projectId: p })).json() as CalendarFeedCreated
    const path = url.slice(url.indexOf('/cal/'))
    const body = (await call(null, 'GET', path)).body
    expect(body).toContain('ประชุมโครงการ')
    expect(body).not.toContain('เรื่องลับ')
    expect(body).toContain('X-WR-CALNAME:Yoda: ก')
    // No longer a member: the feed stops answering.
    expect((await call(admin, 'DELETE', `/projects/${p}/members/${dev.id}`)).statusCode).toBeLessThan(300)
    expect((await call(null, 'GET', path)).statusCode).toBe(404)
  })
})

describe('chat tools', () => {
  it('set_away saves the person\'s own days; find_free_time reads the calendar; my_calendar lists away days', async () => {
    const mon = monday()
    const db = await testDb()
    const [row] = await db.select().from(people).where(eq(people.id, dev.id))
    const me = { id: dev.id, username: row!.username, displayName: row!.displayName, email: row!.email, isAdmin: false, isStaff: true }
    const pending: PendingAction[] = []
    const tools = (await meetingTools(db, me, pending, { thai: true })) as Record<string, { execute: (input: unknown, opts: unknown) => Promise<unknown> }>
    const opts = { toolCallId: 't', messages: [] }
    const saved = (await tools.set_away!.execute({ startDate: mon, part: 'pm', kind: 'offsite' }, opts)) as { status: string; away: { part: string } }
    expect(saved).toMatchObject({ status: 'saved', away: { part: 'pm' } })
    await expect(tools.set_away!.execute({ startDate: mon, endDate: plusDays(mon, 1), part: 'am' }, opts)).rejects.toThrow()
    const cal = (await tools.my_calendar!.execute({ from: mon, to: mon }, opts)) as { events: { kind: string; part?: string }[] }
    expect(cal.events.find((e) => e.kind === 'away')).toMatchObject({ part: 'pm' })
    const free = (await tools.find_free_time!.execute({ personIds: [pm.id], minutes: 60, from: mon, to: mon }, opts)) as { slots: { start: string }[] }
    expect(free.slots.length).toBeGreaterThan(0)
    expect(free.slots.every((s) => s.start < bangkokInstant(mon, '13:00').toISOString())).toBe(true)
    expect(pending).toHaveLength(0)
  })
})
