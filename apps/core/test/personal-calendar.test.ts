import type { CalendarEvent, CalendarFeedCreated, FreeSlot, MeetingConflict, PersonalEntry, PersonalLogEntry } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { notifications, personalEntries, personalEntryLog } from '../src/db/schema.js'
import { personalReminders } from '../src/meetings/personal-reminders.js'
import { bangkokInstant, isoWeekday, plusDays } from '../src/meetings/recurrence.js'
import { bangkokDate } from '../src/status/health.js'
import { resetDb, testDb, testDeps } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

let app: FastifyInstance
let admin: Who
let pm: Who
let dev: Who
let requester: Who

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

async function add(who: Who, body: Record<string, unknown>): Promise<PersonalEntry> {
  const res = await call(who, 'POST', '/me/calendar-entries', { title: 'หมอฟัน', ...body })
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}
const calendar = async (who: Who, from: string, to = from) => (await call(who, 'GET', `/calendar?from=${from}&to=${to}`)).json() as CalendarEvent[]

beforeEach(async () => {
  await resetDb(await testDb())
  app = await makeApp()
  admin = await login(app, 'boss')
  pm = await login(app, 'pm', { staff: true, name: 'คุณพีเอ็ม' })
  dev = await login(app, 'dev', { staff: true, name: 'คุณเดฟ' })
  requester = await login(app, 'nurse1')
})
afterEach(async () => {
  await app.close()
})

describe('personal entries: own calendar', () => {
  it('creates, reads, changes and deletes the caller\'s own entries; they show on their calendar only, kept apart from meetings', async () => {
    const mon = monday()
    const e = await add(dev, { startsAt: iso(mon, '14:00'), endsAt: iso(mon, '15:00'), location: 'คลินิกทันตกรรม', notes: 'เอาบัตรไปด้วย', reminderMinutes: [60, 15] })
    expect(e).toMatchObject({ title: 'หมอฟัน', allDay: false, visibility: 'private', busy: true, reminderMinutes: [60, 15], startDate: mon, endDate: mon, source: 'web' })
    const allDay = await add(dev, { title: 'วันเกิดแม่', allDay: true, startDate: plusDays(mon, 2) })
    expect(allDay).toMatchObject({ allDay: true, busy: false, startDate: plusDays(mon, 2), endDate: plusDays(mon, 2) })

    const mine = await calendar(dev, mon, plusDays(mon, 6))
    const ev = mine.find((x) => x.kind === 'personal' && x.title === 'หมอฟัน')!
    expect(ev).toMatchObject({ link: null, allDay: false, personal: { entryId: e.id, occurrence: null, repeating: false, location: 'คลินิกทันตกรรม', visibility: 'private', busy: true } })
    expect(mine.find((x) => x.title === 'วันเกิดแม่')).toMatchObject({ allDay: true, start: plusDays(mon, 2), end: plusDays(mon, 2) })
    // Nobody else's calendar has them; not a project's either.
    expect((await calendar(pm, mon, plusDays(mon, 6))).filter((x) => x.kind === 'personal')).toEqual([])

    const moved = (await call(dev, 'PATCH', `/me/calendar-entries/${e.id}`, { startsAt: iso(mon, '16:00') })).json() as PersonalEntry
    // A new start keeps the length.
    expect(moved.endsAt).toBe(new Date(iso(mon, '17:00')).toISOString())
    expect((await call(dev, 'GET', `/me/calendar-entries?from=${mon}&to=${mon}`)).json()).toHaveLength(1)
    expect((await call(dev, 'DELETE', `/me/calendar-entries/${e.id}`)).statusCode).toBe(204)
    expect((await call(dev, 'GET', `/me/calendar-entries/${e.id}`)).statusCode).toBe(404)
  })

  it('is private: others, admins included, get 404 on every route; requesters have no personal calendar', async () => {
    const mon = monday()
    const e = await add(dev, { startsAt: iso(mon, '09:00') })
    for (const who of [pm, admin]) {
      expect((await call(who, 'GET', `/me/calendar-entries/${e.id}`)).statusCode).toBe(404)
      expect((await call(who, 'PATCH', `/me/calendar-entries/${e.id}`, { title: 'x' })).statusCode).toBe(404)
      expect((await call(who, 'DELETE', `/me/calendar-entries/${e.id}`)).statusCode).toBe(404)
      expect(((await call(who, 'GET', `/me/calendar-entries?from=${mon}&to=${mon}`)).json() as unknown[]).length).toBe(0)
      expect(((await call(who, 'GET', '/me/calendar-entries/log')).json() as unknown[]).length).toBe(0)
    }
    expect((await call(requester, 'GET', `/me/calendar-entries?from=${mon}&to=${mon}`)).statusCode).toBe(403)
    expect((await call(requester, 'POST', '/me/calendar-entries', { title: 'x', startsAt: iso(mon, '09:00') })).statusCode).toBe(403)
  })

  it('checks times and repeats', async () => {
    const mon = monday()
    const bad = await call(dev, 'POST', '/me/calendar-entries', { title: 'x', startsAt: iso(mon, '10:00'), endsAt: iso(mon, '09:00') })
    expect(bad.statusCode).toBe(422)
    expect(reason(bad)).toBe('time_range')
    expect(reason(await call(dev, 'POST', '/me/calendar-entries', { title: 'x', allDay: true, startDate: mon, endDate: plusDays(mon, 1), repeat: { freq: 'weekly' } }))).toBe('repeat_too_long')
    expect((await call(dev, 'POST', '/me/calendar-entries', { title: 'x', startsAt: iso(mon, '10:00'), reminderMinutes: [7] })).statusCode).toBe(400)
    expect((await call(dev, 'POST', '/me/calendar-entries', { title: 'x', startsAt: iso(mon, '10:00'), onlineUrl: 'http://meet.example.org/a' })).statusCode).toBe(400)
  })
})

describe('repeating entries', () => {
  it('shows each occurrence; this, following and all change or delete the right ones', async () => {
    const mon = monday()
    const gym = await add(dev, { title: 'ฟิตเนส', startsAt: iso(mon, '18:00'), endsAt: iso(mon, '19:00'), repeat: { freq: 'weekly', weekdays: [1, 3] } })
    const occurrences = async (from = mon, to = plusDays(mon, 20)) =>
      (await calendar(dev, from, to)).filter((x) => x.kind === 'personal').map((x) => `${x.personal!.occurrence} ${x.start.slice(11, 16)} ${x.title}`)
    // Mondays and Wednesdays at 18:00 Bangkok (11:00 UTC).
    expect(await occurrences()).toEqual([
      `${mon} 11:00 ฟิตเนส`,
      `${plusDays(mon, 2)} 11:00 ฟิตเนส`,
      `${plusDays(mon, 7)} 11:00 ฟิตเนส`,
      `${plusDays(mon, 9)} 11:00 ฟิตเนส`,
      `${plusDays(mon, 14)} 11:00 ฟิตเนส`,
      `${plusDays(mon, 16)} 11:00 ฟิตเนส`,
    ])
    // This one only: it leaves the repeat as an entry of its own.
    const one = (await call(dev, 'PATCH', `/me/calendar-entries/${gym.id}`, { scope: 'this', occurrence: plusDays(mon, 2), startsAt: iso(plusDays(mon, 2), '19:00') })).json() as PersonalEntry
    expect(one).toMatchObject({ repeat: null, startDate: plusDays(mon, 2) })
    expect((await occurrences()).filter((s) => s.startsWith('null'))).toEqual([`null 12:00 ฟิตเนส`])
    // Without the occurrence a this-only change is refused.
    expect(reason(await call(dev, 'PATCH', `/me/calendar-entries/${gym.id}`, { scope: 'this', title: 'x' }))).toBe('occurrence_required')
    expect(reason(await call(dev, 'PATCH', `/me/calendar-entries/${gym.id}`, { scope: 'this', occurrence: plusDays(mon, 1), title: 'x' }))).toBe('not_an_occurrence')

    // Following: from the second week the title changes; the first week keeps its own.
    const later = (await call(dev, 'PATCH', `/me/calendar-entries/${gym.id}`, { scope: 'following', occurrence: plusDays(mon, 7), title: 'ว่ายน้ำ' })).json() as PersonalEntry
    expect(later).toMatchObject({ title: 'ว่ายน้ำ', startDate: plusDays(mon, 7), repeat: { freq: 'weekly', weekdays: [1, 3] } })
    const titles = (await occurrences()).map((s) => s.split(' ').slice(1).join(' '))
    expect(titles).toEqual(['11:00 ฟิตเนส', '12:00 ฟิตเนส', '11:00 ว่ายน้ำ', '11:00 ว่ายน้ำ', '11:00 ว่ายน้ำ', '11:00 ว่ายน้ำ'])

    // All, opened on a later occurrence: moving it a day moves every one (Tuesday and Thursday now).
    const all = (await call(dev, 'PATCH', `/me/calendar-entries/${later.id}`, { scope: 'all', occurrence: plusDays(mon, 14), startsAt: iso(plusDays(mon, 15), '17:00') })).json() as PersonalEntry
    expect(all).toMatchObject({ startDate: plusDays(mon, 8), repeat: { weekdays: [2, 4] } })
    expect((await occurrences(plusDays(mon, 7), plusDays(mon, 13))).map((s) => s.split(' ')[0])).toEqual([plusDays(mon, 8), plusDays(mon, 10)])

    // Delete this one, then the following ones.
    expect((await call(dev, 'DELETE', `/me/calendar-entries/${later.id}?scope=this&occurrence=${plusDays(mon, 10)}`)).statusCode).toBe(204)
    expect((await occurrences(plusDays(mon, 7), plusDays(mon, 13))).map((s) => s.split(' ')[0])).toEqual([plusDays(mon, 8)])
    expect((await call(dev, 'DELETE', `/me/calendar-entries/${later.id}?scope=following&occurrence=${plusDays(mon, 15)}`)).statusCode).toBe(204)
    expect((await occurrences(plusDays(mon, 14), plusDays(mon, 30))).filter((s) => s.includes('ว่ายน้ำ'))).toEqual([])
  })
})

describe('busy time for others', () => {
  it('meeting conflicts and free time count busy entries: "ไม่ว่าง" to others, the title only when visible, nothing more for admins', async () => {
    const mon = monday()
    const secret = await add(dev, { title: 'นัดส่วนตัว', startsAt: iso(mon, '10:00'), endsAt: iso(mon, '11:00'), notes: 'ห้ามบอก' })
    await add(dev, { title: 'รับลูก', startsAt: iso(mon, '15:00'), endsAt: iso(mon, '16:00'), visibility: 'visible' })
    await add(dev, { title: 'ไม่นับ', startsAt: iso(mon, '13:00'), endsAt: iso(mon, '14:00'), busy: false })
    const conflicts = async (who: Who, start: string, end: string, extra: Record<string, unknown> = {}) =>
      (await call(who, 'POST', '/meetings/conflicts', { personIds: [dev.id], meetingAt: iso(mon, start), endsAt: iso(mon, end), ...extra })).json() as MeetingConflict[]

    for (const who of [pm, admin]) {
      const c = await conflicts(who, '09:30', '16:30')
      expect(c.map((x) => [x.personal, x.title, x.entryId])).toEqual([
        [true, null, null],
        [true, 'รับลูก', null],
      ])
      expect(JSON.stringify(c)).not.toContain('นัดส่วนตัว')
      expect(JSON.stringify(c)).not.toContain('ห้ามบอก')
    }
    // The owner sees their own, and an edited entry is not a clash with itself.
    const own = await conflicts(dev, '09:30', '10:30')
    expect(own).toMatchObject([{ personal: true, title: 'นัดส่วนตัว', entryId: secret.id }])
    expect(await conflicts(dev, '09:30', '10:30', { excludeEntryId: secret.id })).toEqual([])

    const slots = (await call(pm, 'POST', '/meetings/free-time', { personIds: [dev.id], minutes: 60, from: mon, to: mon })).json() as FreeSlot[]
    const starts = slots.map((s) => new Date(new Date(s.start).getTime() + 7 * 3_600_000).toISOString().slice(11, 16))
    expect(starts).not.toContain('10:00')
    expect(starts).not.toContain('15:00')
    // A free (not busy) entry is not in the way.
    expect(starts).toContain('13:00')
    expect(JSON.stringify(slots)).not.toContain('รับลูก')
  })
})

describe('history and feeds', () => {
  it('records every change for the owner only', async () => {
    const mon = monday()
    const e = await add(dev, { startsAt: iso(mon, '09:00') })
    await call(dev, 'PATCH', `/me/calendar-entries/${e.id}`, { title: 'หมอตา', location: 'ตึก 2' })
    await call(dev, 'DELETE', `/me/calendar-entries/${e.id}`)
    const log = (await call(dev, 'GET', `/me/calendar-entries/log?entryId=${e.id}`)).json() as PersonalLogEntry[]
    expect(log.map((l) => [l.action, l.title, l.via])).toEqual([
      ['deleted', 'หมอตา', 'web'],
      ['updated', 'หมอตา', 'web'],
      ['created', 'หมอฟัน', 'web'],
    ])
    expect(log[1]!.changes).toEqual({ title: { from: 'หมอฟัน', to: 'หมอตา' }, location: { from: '', to: 'ตึก 2' } })
    // In the database it is the owner's; the admin's own history is empty.
    expect(await (await testDb()).select().from(personalEntryLog).where(eq(personalEntryLog.personId, admin.id))).toEqual([])
  })

  it('a me feed carries personal entries only when made with them: titles and times, never notes or places', async () => {
    const mon = monday()
    await add(dev, { title: 'หมอฟัน', startsAt: iso(mon, '14:00'), location: 'คลินิกลับ', notes: 'โน้ตลับ' })
    const plain = (await call(dev, 'POST', '/me/calendar-feeds', { scope: 'me' })).json() as CalendarFeedCreated
    const withPersonal = (await call(dev, 'POST', '/me/calendar-feeds', { scope: 'me', includePersonal: true })).json() as CalendarFeedCreated
    const busy = (await call(dev, 'POST', '/me/calendar-feeds', { scope: 'me', includePersonal: true, busyOnly: true })).json() as CalendarFeedCreated
    expect(withPersonal.feed.includePersonal).toBe(true)
    const get = async (url: string) => (await app.inject({ url: url.replace(/^.*\/api/, '') })).body
    expect(await get(plain.url)).not.toContain('หมอฟัน')
    const ics = await get(withPersonal.url)
    expect(ics).toContain('SUMMARY:หมอฟัน')
    expect(ics).toContain('TRANSP:OPAQUE')
    expect(ics).not.toContain('คลินิกลับ')
    expect(ics).not.toContain('โน้ตลับ')
    const hidden = await get(busy.url)
    expect(hidden).toContain('SUMMARY:ไม่ว่าง')
    expect(hidden).not.toContain('หมอฟัน')
    // Not on a project feed.
    expect((await call(dev, 'POST', '/me/calendar-feeds', { scope: 'project', projectId: dev.id, includePersonal: true })).statusCode).toBe(400)
  })
})

describe('reminders', () => {
  it('tell the owner once per occurrence and offset, as "personal" notifications', async () => {
    const mon = monday()
    const e = await add(dev, { title: 'กินยา', startsAt: iso(mon, '08:00'), endsAt: iso(mon, '08:15'), reminderMinutes: [15], repeat: { freq: 'daily' } })
    await add(dev, { title: 'ไม่เตือน', startsAt: iso(mon, '08:00') })
    const deps = await testDeps()
    const at = bangkokInstant(mon, '07:47')
    expect(await personalReminders(deps, at)).toBe(1)
    expect(await personalReminders(deps, at)).toBe(0)
    // The next day's occurrence.
    expect(await personalReminders(deps, bangkokInstant(plusDays(mon, 1), '07:50'))).toBe(1)
    const sent = await (await testDb()).select().from(notifications).where(and(eq(notifications.personId, dev.id), eq(notifications.kind, 'personal')))
    expect(sent.map((n) => n.title)).toEqual(['อีก 15 นาที: กินยา', 'อีก 15 นาที: กินยา'])
    expect(sent[0]!.link).toBe(`/calendar?date=${mon}`)
    // Nobody else hears of it.
    expect(await (await testDb()).select().from(notifications).where(eq(notifications.kind, 'personal'))).toHaveLength(2)
    // Gone with the entry.
    await call(dev, 'DELETE', `/me/calendar-entries/${e.id}`)
    expect(await personalReminders(deps, bangkokInstant(plusDays(mon, 2), '07:50'))).toBe(0)
    expect(await (await testDb()).select().from(personalEntries)).toHaveLength(1)
  })
})
